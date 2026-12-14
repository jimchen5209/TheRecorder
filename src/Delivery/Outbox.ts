import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import dayjs from 'dayjs'
import customParseFormat from 'dayjs/plugin/customParseFormat'
import timezone from 'dayjs/plugin/timezone'
import utc from 'dayjs/plugin/utc'
import type { ILogObj, Logger } from 'tslog'
import { getApp } from '../App/App'
import type { IRecordFile } from '../Recording/RecordSaver'
import type { DiscordChannel, FileDestination } from '../Shared/Config'
import { redact } from '../Shared/Redact'
import { Delivery, destKey, sendAdminMessage } from './Delivery'

dayjs.extend(utc)
dayjs.extend(timezone)
dayjs.extend(customParseFormat)

// Wait before the first scheduled pass after startup, so Discord/Fluxer/Telegram can connect
export const INITIAL_RUN_DELAY_MS = 30 * 1000
// Minimum polling interval between scheduled passes
export const MIN_POLL_INTERVAL_MS = 30 * 1000
// Delay between consecutive jobs in one scheduled pass
export const JOB_SPACING_MS = 1000
// Scheduled retry backoff: 1m, 5m, 15m, 1h, then every 1h
export const BACKOFF_SCHEDULE_MS = [60 * 1000, 5 * 60 * 1000, 15 * 60 * 1000, 60 * 60 * 1000]
// Maximum age before an undelivered job becomes permanently failed (72 hours)
export const MAX_JOB_AGE_MS = 72 * 60 * 60 * 1000
// Consecutive scheduled 4xx (non-408/429) failures on the same destination before permanent failure
export const PERMANENT_FAIL_THRESHOLD = 3
// Retention period for temp/failed/ and legacy temp/kept/ entries (7 days)
export const FAILED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
// Hourly check for expired failed/kept files
export const CLEANUP_INTERVAL_MS = 60 * 60 * 1000
// Non-startup orphan scans ignore files modified more recently than this (still being written)
export const ORPHAN_SETTLE_MS = 60 * 1000

const TIME_FORMAT = 'YYYY-MM-DD HH-mm-ss'
const JOB_SUFFIX = '.job.json'
// Parses optional "<user>-" (user may contain "-"), trailing timestamp, and optional "-2" collision suffix
const MP3_NAME_PATTERN = /^(?:(.+)-)?(\d{4}-\d{2}-\d{2} \d{2}-\d{2}-\d{2})(-\d+)?\.mp3$/

let tmpSeq = 0

export interface OutboxUserFile {
  user: string
  audioFileName: string
  tag: string
}

export interface OutboxJob {
  version: 1
  channelId: string
  storageKey: string
  platform: 'discord' | 'fluxer'
  instanceId?: string
  start: string
  end: string
  tags: string[]
  audioFileName: string
  perUserFiles: OutboxUserFile[]
  state: 'pending' | 'done' | 'failed'
  sent: string[]
  attempts: number
  createdAt: number
  firstFailedAt?: number
  lastAttemptAt?: number
  nextRetryAt?: number
  failedAt?: number
  lastError?: string
  recovered: boolean
  jobFileName?: string
  permanentFailCounts?: Record<string, number>
  immediateOnRestart?: boolean
}

export interface OutboxStats {
  pending: { count: number; bytes: number }
  failed: { count: number; bytes: number }
}

export interface EnqueueMeta {
  channelId: string
  storageKey: string
  platform: 'discord' | 'fluxer'
  instanceId?: string
}

interface ResolvedChannel {
  channel: DiscordChannel
  platform: 'discord' | 'fluxer'
  instanceId?: string
}

interface ErrorClassification {
  isPermanent4xx: boolean
  retryAfterMs?: number
  message: string
}

export function classifyError(error: unknown): ErrorClassification {
  const err = error as
    | {
        message?: string
        status?: unknown
        statusCode?: unknown
        code?: unknown
        retryAfter?: unknown
        // biome-ignore lint/style/useNamingConvention: external API field name
        retry_after?: unknown
        res?: { statusCode?: unknown }
        response?: {
          status?: unknown
          statusCode?: unknown
          // biome-ignore lint/style/useNamingConvention: Discord API field name
          retry_after?: unknown
          body?: {
            // biome-ignore lint/style/useNamingConvention: Telegram API field name
            error_code?: unknown
            parameters?: {
              // biome-ignore lint/style/useNamingConvention: Telegram API field name
              retry_after?: unknown
            }
          }
        }
      }
    | undefined
  const message = redact(error instanceof Error ? error.message : String(error))

  const statusCandidate = [err?.status, err?.statusCode, err?.res?.statusCode, err?.response?.status, err?.response?.statusCode, err?.response?.body?.error_code, err?.code].find(
    (v) => typeof v === 'number'
  ) as number | undefined

  const retryCandidate = [err?.retryAfter, err?.retry_after, err?.response?.retry_after, err?.response?.body?.parameters?.retry_after].find(
    (v) => typeof v === 'number' && Number.isFinite(v) && v > 0
  ) as number | undefined
  const retryAfterMs = retryCandidate !== undefined ? retryCandidate * 1000 : undefined

  const isPermanent4xx =
    statusCandidate === 40005 || (statusCandidate !== undefined && statusCandidate >= 400 && statusCandidate < 500 && statusCandidate !== 408 && statusCandidate !== 429)

  return { isPermanent4xx, retryAfterMs, message }
}

export function writeJobAtomic(jobPath: string, job: OutboxJob) {
  const dir = jobPath.slice(0, jobPath.lastIndexOf('/'))
  if (dir) mkdirSync(dir, { recursive: true })
  const tmpPath = `${jobPath}.tmp.${process.pid}.${++tmpSeq}`
  const fd = openSync(tmpPath, 'w')
  try {
    writeFileSync(fd, JSON.stringify(job, null, 2), 'utf8')
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(tmpPath, jobPath)
  if (dir) {
    try {
      const dirFd = openSync(dir, 'r')
      try {
        fsyncSync(dirFd)
      } finally {
        closeSync(dirFd)
      }
    } catch {
      // Directory fsync is best-effort (not supported on all filesystems)
    }
  }
}

function safeFileSize(filePath: string): number {
  try {
    return statSync(filePath).size
  } catch {
    return 0
  }
}

export class Outbox {
  private tempDir: string
  private logger: Logger<ILogObj>
  private active = new Set<string>()
  private pollTimer: NodeJS.Timeout | undefined
  private cleanupTimer: NodeJS.Timeout | undefined
  private stopped = false
  private running = false

  constructor(options: { tempDir?: string; logger?: Logger<ILogObj> } = {}) {
    this.tempDir = options.tempDir ?? 'temp'
    this.logger = (options.logger ?? getApp().mainLogger).getSubLogger({ name: 'Outbox' })
  }

  public jobId(job: Pick<OutboxJob, 'storageKey' | 'audioFileName' | 'jobFileName'>) {
    return `${job.storageKey}/${job.jobFileName ?? job.audioFileName}`
  }

  public jobPath(job: Pick<OutboxJob, 'storageKey' | 'audioFileName' | 'jobFileName'>) {
    return `${this.tempDir}/${job.storageKey}/${job.jobFileName ?? job.audioFileName}${JOB_SUFFIX}`
  }

  public audioPath(storageKey: string, fileName: string) {
    return `${this.tempDir}/${storageKey}/${fileName}`
  }

  public tryAcquire(id: string): boolean {
    if (this.active.has(id)) return false
    this.active.add(id)
    return true
  }

  public release(id: string) {
    this.active.delete(id)
  }

  public enqueue(file: IRecordFile, meta: EnqueueMeta): OutboxJob {
    const job: OutboxJob = {
      version: 1,
      channelId: meta.channelId,
      storageKey: meta.storageKey,
      platform: meta.platform,
      ...(meta.instanceId ? { instanceId: meta.instanceId } : {}),
      start: file.start,
      end: file.end,
      tags: [...file.tags],
      audioFileName: file.audioFileName,
      perUserFiles: file.perUserFiles.map(({ user, audioFileName, tag }) => ({ user, audioFileName, tag })),
      state: 'pending',
      sent: [],
      attempts: 0,
      createdAt: Date.now(),
      recovered: false
    }
    writeJobAtomic(this.jobPath(job), job)
    return job
  }

  public persist(job: OutboxJob) {
    writeJobAtomic(this.jobPath(job), job)
  }

  // Completes a job in crash-safe order: state=done (atomic) -> delete audio files -> delete job file
  public completeJob(job: OutboxJob) {
    const path = this.jobPath(job)
    if (job.state !== 'done') {
      job.state = 'done'
      writeJobAtomic(path, job)
    }
    for (const fileName of this.jobFileNames(job)) {
      const p = this.audioPath(job.storageKey, fileName)
      if (existsSync(p)) {
        this.logger.debug(`Removing record file ${p}`)
        unlinkSync(p)
      }
    }
    if (existsSync(path)) unlinkSync(path)
  }

  // Startup scan: cleans expired failed/kept, finishes done jobs, synthesizes orphan mp3 jobs, never uploads
  public recoverAll(now = Date.now()): OutboxStats {
    mkdirSync(this.tempDir, { recursive: true })
    this.cleanupExpired(now)

    for (const entry of readdirSync(this.tempDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === 'failed' || entry.name === 'kept') continue
      this.scanChannelDir(entry.name, true, now)
    }

    return this.getStats()
  }

  public formatStartupSummary(stats: OutboxStats): string | undefined {
    if (stats.pending.count === 0) return undefined
    const mb = (stats.pending.bytes / (1024 * 1024)).toFixed(2)
    return `${stats.pending.count} recording${stats.pending.count > 1 ? 's' : ''} (${mb} MB) from previous run queued for resend`
  }

  public start() {
    this.stopped = false
    this.schedulePoll(INITIAL_RUN_DELAY_MS)
    this.cleanupTimer = setInterval(() => this.cleanupExpired(Date.now()), CLEANUP_INTERVAL_MS)
  }

  public stop() {
    this.stopped = true
    if (this.pollTimer) {
      clearTimeout(this.pollTimer)
      this.pollTimer = undefined
    }
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer)
      this.cleanupTimer = undefined
    }
  }

  private schedulePoll(delayMs: number) {
    if (this.stopped) return
    if (this.pollTimer) clearTimeout(this.pollTimer)
    this.pollTimer = setTimeout(() => {
      this.pollTimer = undefined
      void this.runOnce()
        .catch((error) => {
          this.logger.error(`Outbox poll failed: ${redact(error instanceof Error ? error.message : String(error))}`)
          return MIN_POLL_INTERVAL_MS
        })
        .then((nextDelay) => {
          if (!this.stopped) this.schedulePoll(Math.max(MIN_POLL_INTERVAL_MS, nextDelay))
        })
    }, delayMs)
  }

  public async runOnce(): Promise<number> {
    if (this.running) return MIN_POLL_INTERVAL_MS
    this.running = true
    try {
      const now = Date.now()
      this.cleanupExpired(now)
      if (!existsSync(this.tempDir)) return MIN_POLL_INTERVAL_MS

      // Scan for any settled orphans (> 60 s old)
      for (const entry of readdirSync(this.tempDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name === 'failed' || entry.name === 'kept') continue
        this.scanChannelDir(entry.name, false, now)
      }

      const jobs = this.loadPendingAndDoneJobs().sort((a, b) => a.createdAt - b.createdAt)
      let earliestNextRetry = Number.POSITIVE_INFINITY
      let processedAny = false

      for (const job of jobs) {
        if (this.stopped) break
        const id = this.jobId(job)
        if (!this.tryAcquire(id)) continue
        try {
          if (job.state === 'done') {
            this.completeJob(job)
            continue
          }

          const currentNow = Date.now()
          const resolved = this.resolveChannel(job.storageKey)
          if (!resolved) {
            await this.failPermanently(job, 'Channel removed from config', currentNow)
            continue
          }
          if (currentNow - job.createdAt > MAX_JOB_AGE_MS) {
            await this.failPermanently(job, 'Exceeded 72-hour delivery window', currentNow)
            continue
          }
          const missing = this.findMissingRequiredFile(job, resolved.channel.fileDest)
          if (missing) {
            await this.failPermanently(job, `Missing audio file ${missing}`, currentNow)
            continue
          }

          if (!job.immediateOnRestart && job.nextRetryAt !== undefined && currentNow < job.nextRetryAt) {
            earliestNextRetry = Math.min(earliestNextRetry, job.nextRetryAt)
            continue
          }

          if (processedAny) {
            await new Promise((resolve) => setTimeout(resolve, JOB_SPACING_MS))
            if (this.stopped) break
          }
          processedAny = true

          await this.attemptScheduledJob(job, resolved)
          if (job.state === 'pending' && job.nextRetryAt !== undefined) {
            earliestNextRetry = Math.min(earliestNextRetry, job.nextRetryAt)
          }
        } catch (error) {
          this.logger.error(`Outbox failed to process job ${id}: ${redact(error instanceof Error ? error.message : String(error))}`)
        } finally {
          this.release(id)
        }
      }

      if (Number.isFinite(earliestNextRetry)) {
        return Math.max(MIN_POLL_INTERVAL_MS, earliestNextRetry - Date.now())
      }
      return MIN_POLL_INTERVAL_MS
    } finally {
      this.running = false
    }
  }

  private async attemptScheduledJob(job: OutboxJob, resolved: ResolvedChannel) {
    const now = Date.now()
    job.immediateOnRestart = false
    const hadPreviousFailure = job.firstFailedAt !== undefined || job.attempts > 0

    const delivery = new Delivery(resolved.channel, this.logger, (msg) => this.notifyJobAdmins(job, msg), {
      storageKey: job.storageKey,
      platform: resolved.platform,
      instanceId: resolved.instanceId,
      outbox: this
    })

    const result = await delivery.sendOnceForJob(job, this.tempDir)
    if (result.ok) {
      this.completeJob(job)
      if (hadPreviousFailure) {
        await this.notifyJobAdmins(job, `Recording ${job.audioFileName} resent successfully`)
      }
      return
    }

    const attemptNow = Date.now()
    job.attempts += 1
    job.firstFailedAt ??= attemptNow
    job.lastAttemptAt = attemptNow

    const classified = classifyError(result.error)
    job.lastError = classified.message
    if (!job.permanentFailCounts) job.permanentFailCounts = {}
    const counts = job.permanentFailCounts

    let permanent = false
    if (result.failedDestKey) {
      if (classified.isPermanent4xx) {
        counts[result.failedDestKey] = (counts[result.failedDestKey] ?? 0) + 1
        if (counts[result.failedDestKey] >= PERMANENT_FAIL_THRESHOLD) permanent = true
      } else {
        counts[result.failedDestKey] = 0
      }
    }

    if (permanent || attemptNow - job.createdAt > MAX_JOB_AGE_MS) {
      await this.failPermanently(job, classified.message, attemptNow)
      return
    }

    const backoffIdx = Math.min(job.attempts - 1, BACKOFF_SCHEDULE_MS.length - 1)
    const backoffMs = BACKOFF_SCHEDULE_MS[backoffIdx]
    const waitMs = classified.retryAfterMs !== undefined ? Math.max(backoffMs, classified.retryAfterMs) : backoffMs
    job.nextRetryAt = now + waitMs
    this.persist(job)
  }

  private async failPermanently(job: OutboxJob, reason: string, now: number) {
    const safeReason = redact(reason)
    const failedDir = `${this.tempDir}/failed/${job.storageKey}`
    mkdirSync(failedDir, { recursive: true })

    for (const fileName of this.jobFileNames(job)) {
      const src = this.audioPath(job.storageKey, fileName)
      if (existsSync(src)) renameSync(src, `${failedDir}/${fileName}`)
    }
    const origJobPath = this.jobPath(job)
    if (existsSync(origJobPath)) unlinkSync(origJobPath)

    job.state = 'failed'
    job.failedAt = now
    job.lastError = safeReason
    writeJobAtomic(`${failedDir}/${job.jobFileName ?? job.audioFileName}${JOB_SUFFIX}`, job)

    const deleteDate = dayjs(now + FAILED_RETENTION_MS).format('YYYY-MM-DD')
    const notice = `Channel ${job.channelId} recording ${job.audioFileName} permanently failed (${safeReason}); moved to ${failedDir}/, scheduled for deletion on ${deleteDate}`
    this.logger.error(notice)
    await this.notifyJobAdmins(job, notice)
  }

  private async notifyJobAdmins(job: Pick<OutboxJob, 'platform' | 'instanceId'>, message: string) {
    const app = getApp()
    if (job.platform === 'discord') {
      await sendAdminMessage(app.discord?.client, this.logger, message)
      return
    }
    const tasks: Promise<unknown>[] = [sendAdminMessage(undefined, this.logger, message)]
    const fluxer = job.instanceId ? app.fluxer.find((f) => f.instance.id === job.instanceId) : undefined
    if (fluxer) tasks.push(fluxer.sendAdminMessage(message))
    await Promise.all(tasks)
  }

  private scanChannelDir(storageKey: string, isStartup: boolean, now: number) {
    const dir = `${this.tempDir}/${storageKey}`
    if (!existsSync(dir)) return
    const entries = readdirSync(dir)
    const resolved = this.resolveChannel(storageKey)
    const referencedFiles = new Set<string>()

    // 1. Inspect existing job files
    for (const name of entries) {
      if (!name.endsWith(JOB_SUFFIX)) continue
      const fullPath = `${dir}/${name}`
      let job: OutboxJob
      try {
        job = JSON.parse(readFileSync(fullPath, 'utf8')) as OutboxJob
      } catch (error) {
        this.logger.warn(`Corrupt job file ${fullPath}: ${error instanceof Error ? error.message : error}`)
        continue
      }
      if (job.state === 'done') {
        this.completeJob(job)
        continue
      }
      if (job.state === 'pending') {
        for (const f of this.jobFileNames(job)) referencedFiles.add(f)
        if (!resolved) {
          void this.failPermanently(job, 'Channel removed from config', now)
        } else if (isStartup) {
          job.immediateOnRestart = true
          this.persist(job)
        }
      }
    }

    // 2. Scan orphan .mp3 files not referenced by any job
    const groups = new Map<string, { start: string; suffix: string; mixed?: { name: string; mtimeMs: number }; users: { user: string; name: string; mtimeMs: number }[] }>()
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.mp3') || referencedFiles.has(name)) continue
      const fullPath = `${dir}/${name}`
      let stats: ReturnType<typeof statSync>
      try {
        stats = statSync(fullPath)
      } catch {
        continue
      }
      if (!isStartup && now - stats.mtimeMs <= ORPHAN_SETTLE_MS) continue
      if (stats.size === 0) {
        unlinkSync(fullPath)
        this.logger.warn(`Deleted 0-byte orphan recording: ${fullPath}`)
        continue
      }
      const match = MP3_NAME_PATTERN.exec(name)
      if (!match) continue
      const [, user, start, suffix = ''] = match
      const groupKey = `${start}${suffix}`
      let group = groups.get(groupKey)
      if (!group) {
        group = { start, suffix, users: [] }
        groups.set(groupKey, group)
      }
      if (user) group.users.push({ user, name, mtimeMs: stats.mtimeMs })
      else group.mixed = { name, mtimeMs: stats.mtimeMs }
    }

    for (const group of groups.values()) {
      const allMtimes = [...(group.mixed ? [group.mixed.mtimeMs] : []), ...group.users.map((u) => u.mtimeMs)]
      if (allMtimes.length === 0) continue
      const maxMtime = Math.max(...allMtimes)
      const tz = resolved?.channel.timeZone ?? 'UTC'
      const time = dayjs.tz(group.start, TIME_FORMAT, tz)
      const end = dayjs.utc(maxMtime).tz(tz).format(TIME_FORMAT)
      const primaryName = group.mixed?.name ?? group.users[0].name
      const inferredFluxer = storageKey.startsWith('fluxer-')
      const job: OutboxJob = {
        version: 1,
        channelId: resolved?.channel.id ?? storageKey,
        storageKey,
        platform: resolved?.platform ?? (inferredFluxer ? 'fluxer' : 'discord'),
        ...(resolved?.instanceId ? { instanceId: resolved.instanceId } : {}),
        start: group.start,
        end,
        tags: [`#Date${time.format('YYYYMMDD')}`, `#Time${time.format('HHmm')}`, `#Year${time.format('YYYY')}`, '#Recovered'],
        audioFileName: group.mixed ? group.mixed.name : '',
        perUserFiles: group.users.map((u) => ({ user: u.user, audioFileName: u.name, tag: `#User${u.user}` })),
        state: 'pending',
        sent: [],
        attempts: 0,
        createdAt: now,
        recovered: true,
        ...(group.mixed ? {} : { jobFileName: primaryName }),
        immediateOnRestart: isStartup
      }
      if (!resolved) {
        void this.failPermanently(job, 'Channel removed from config', now)
      } else {
        writeJobAtomic(this.jobPath(job), job)
      }
    }
  }

  private loadPendingAndDoneJobs(): OutboxJob[] {
    const jobs: OutboxJob[] = []
    if (!existsSync(this.tempDir)) return jobs
    for (const entry of readdirSync(this.tempDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === 'failed' || entry.name === 'kept') continue
      const dir = `${this.tempDir}/${entry.name}`
      for (const name of readdirSync(dir)) {
        if (!name.endsWith(JOB_SUFFIX)) continue
        try {
          const job = JSON.parse(readFileSync(`${dir}/${name}`, 'utf8')) as OutboxJob
          if (job.state === 'pending' || job.state === 'done') jobs.push(job)
        } catch {
          // ignored: corrupt job already warned in scan
        }
      }
    }
    return jobs
  }

  public cleanupExpired(now = Date.now()) {
    // 1. Clean temp/failed/ entries older than 7 days
    const failedRoot = `${this.tempDir}/failed`
    if (existsSync(failedRoot)) {
      for (const entry of readdirSync(failedRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        const dir = `${failedRoot}/${entry.name}`
        const handledFiles = new Set<string>()
        for (const name of readdirSync(dir)) {
          if (!name.endsWith(JOB_SUFFIX)) continue
          const jobPath = `${dir}/${name}`
          try {
            const job = JSON.parse(readFileSync(jobPath, 'utf8')) as OutboxJob
            const ageBase = job.failedAt ?? statSync(jobPath).mtimeMs
            for (const f of this.jobFileNames(job)) handledFiles.add(f)
            if (now - ageBase > FAILED_RETENTION_MS) {
              for (const f of this.jobFileNames(job)) {
                if (existsSync(`${dir}/${f}`)) unlinkSync(`${dir}/${f}`)
              }
              unlinkSync(jobPath)
            }
          } catch {
            // ignore unreadable failed job
          }
        }
        // Standalone failed files (e.g. broken per-user files from S2-1)
        for (const name of readdirSync(dir)) {
          if (name.endsWith(JOB_SUFFIX) || handledFiles.has(name)) continue
          const p = `${dir}/${name}`
          try {
            if (now - statSync(p).mtimeMs > FAILED_RETENTION_MS) unlinkSync(p)
          } catch {
            // ignore
          }
        }
        if (readdirSync(dir).length === 0) rmSync(dir, { recursive: true, force: true })
      }
    }

    // 2. Clean legacy temp/kept/ folders older than 7 days (never resend)
    const keptRoot = `${this.tempDir}/kept`
    if (existsSync(keptRoot)) {
      for (const old of readdirSync(keptRoot)) {
        const p = `${keptRoot}/${old}`
        try {
          if (now - statSync(p).mtimeMs > FAILED_RETENTION_MS) rmSync(p, { recursive: true, force: true })
        } catch {
          // ignore
        }
      }
    }
  }

  public getStats(): OutboxStats {
    const pending = { count: 0, bytes: 0 }
    const failed = { count: 0, bytes: 0 }
    if (!existsSync(this.tempDir)) return { pending, failed }

    for (const entry of readdirSync(this.tempDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === 'failed' || entry.name === 'kept') continue
      const dir = `${this.tempDir}/${entry.name}`
      for (const name of readdirSync(dir)) {
        if (!name.endsWith(JOB_SUFFIX)) continue
        try {
          const job = JSON.parse(readFileSync(`${dir}/${name}`, 'utf8')) as OutboxJob
          if (job.state !== 'pending') continue
          pending.count += 1
          for (const f of this.jobFileNames(job)) pending.bytes += safeFileSize(`${dir}/${f}`)
        } catch {
          // ignore
        }
      }
    }

    const failedRoot = `${this.tempDir}/failed`
    if (existsSync(failedRoot)) {
      for (const entry of readdirSync(failedRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        const dir = `${failedRoot}/${entry.name}`
        for (const name of readdirSync(dir)) {
          if (name.endsWith(JOB_SUFFIX)) failed.count += 1
          else failed.bytes += safeFileSize(`${dir}/${name}`)
        }
      }
    }
    return { pending, failed }
  }

  private resolveChannel(storageKey: string): ResolvedChannel | undefined {
    const config = getApp().config
    if (config.discordEnabled) {
      const dc = config.discord.channels.find((c) => c.id === storageKey)
      if (dc) return { channel: dc, platform: 'discord' }
    }
    for (const inst of config.fluxer) {
      if (!inst.enabled) continue
      const prefix = `fluxer-${inst.id}-`
      if (!storageKey.startsWith(prefix)) continue
      const channelId = storageKey.slice(prefix.length)
      const fc = inst.channels.find((c) => c.id === channelId)
      if (fc) return { channel: fc, platform: 'fluxer', instanceId: inst.id }
    }
    return undefined
  }

  private findMissingRequiredFile(job: OutboxJob, fileDest: FileDestination[]): string | undefined {
    const sent = new Set(job.sent)
    for (const dest of fileDest) {
      if (dest.id === '') continue
      const dk = destKey(dest)
      if (dest.sendAll && job.audioFileName) {
        if (!sent.has(`${dk}|${job.audioFileName}`) && !existsSync(this.audioPath(job.storageKey, job.audioFileName))) {
          return job.audioFileName
        }
      }
      if (dest.sendPerUser) {
        for (const u of job.perUserFiles) {
          if (!sent.has(`${dk}|${u.audioFileName}`) && !existsSync(this.audioPath(job.storageKey, u.audioFileName))) {
            return u.audioFileName
          }
        }
      }
    }
    return undefined
  }

  private jobFileNames(job: Pick<OutboxJob, 'audioFileName' | 'perUserFiles'>): string[] {
    return [...(job.audioFileName ? [job.audioFileName] : []), ...job.perUserFiles.map((u) => u.audioFileName)]
  }
}
