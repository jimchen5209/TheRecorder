import { existsSync, unlinkSync } from 'node:fs'
import type { Client } from '@projectdysnomia/dysnomia'
import type { ILogObj, Logger } from 'tslog'
import { getApp } from '../App/App'
import type { IRecordFile } from '../Recording/RecordSaver'
import type { DiscordChannel, FileDestination } from '../Shared/Config'
import { redact } from '../Shared/Redact'
import type { Outbox, OutboxJob } from './Outbox'

// A place messages and recordings can go: Telegram, Discord, or one Fluxer instance (through Fluxer.send)
export interface Sink {
  sendMessage(id: string, text: string): Promise<unknown>
  // Throws when the upload fails
  sendFile(id: string, caption: string, file: { name: string; path: string }): Promise<unknown>
}

export interface DeliverResult {
  ok: boolean
  error?: unknown
  failedDestKey?: string
}

export interface DeliveryMeta {
  storageKey: string
  platform: 'discord' | 'fluxer'
  instanceId?: string
  outbox?: Outbox
}

const MAX_ATTEMPTS = 3
const RETRY_DELAY_MS = 5000
const INITIAL_SCHEDULED_RETRY_MS = 60 * 1000

// Stable destination identity independent of config array order
export function destKey(dest: FileDestination) {
  return `${dest.type}:${dest.instance ?? ''}:${dest.id}`
}

// The sink a destination goes to; undefined skips it (no id, Discord off, or an unknown type)
function sinkFor(dest: FileDestination): Sink | undefined {
  if (dest.id === '') return undefined
  const app = getApp()
  if (dest.type === 'telegram') return app.telegram
  if (dest.type === 'discord') return app.discord
  if (dest.type !== 'fluxer') return undefined
  // Looked up when used: an instance that is not running fails like a failed upload
  const fluxer = () => {
    const instance = app.fluxer.find((running) => running.instance.id === dest.instance)
    if (!instance) throw new Error(`Fluxer instance ${dest.instance} is not running`)
    return instance
  }
  return {
    sendMessage: async (id, text) => fluxer().send(id, text),
    sendFile: async (id, caption, file) => fluxer().send(id, caption, file)
  }
}

const describe = (dest: FileDestination) => (dest.type === 'fluxer' ? `fluxer ${dest.instance}/${dest.id}` : `${dest.type} ${dest.id}`)

// The channel id comes first, so recordings of several channels sent to one place can be told apart
function recordCaption(channelId: string, meta: { start: string; end: string; tags: readonly string[] }, userFile?: { user: string; tag: string }) {
  const user = userFile ? `\nUser:${userFile.user}` : ''
  const tags = userFile ? [...meta.tags, userFile.tag] : meta.tags
  return `Channel:${channelId}\nStart:${meta.start}\nEnd:${meta.end}${user}\n\n${tags.join(' ')}`
}

// Telegram, Discord and Fluxer admins who asked for error messages. Discord admins only when discord is given (Discord channels).
export async function sendAdminMessage(discord: Client | undefined, logger: Logger<ILogObj>, message: string) {
  const safeMessage = redact(message)
  if (getApp().config.discord.logErrorsToAdmin && discord) {
    for (const admin of getApp().config.discord.admins) {
      try {
        const dmChannel = await discord.getDMChannel(admin)
        await discord.createMessage(dmChannel.id, safeMessage)
      } catch (error) {
        if (error instanceof Error) {
          logger.error(`Message "${safeMessage}" send to discord admin ${admin} failed: ${redact(error.message)}`, error)
        }
      }
    }
  }
  if (getApp().config.telegram.logErrorsToAdmin && getApp().telegram) {
    for (const admin of getApp().config.telegram.admins) {
      try {
        await getApp().telegram.sendMessage(admin, safeMessage, true)
      } catch (error) {
        if (error instanceof Error) {
          logger.error(`Message "${safeMessage}" send to telegram admin ${admin} failed: ${redact(error.message)}`, error)
        }
      }
    }
  }
}

// Messages and recordings of one channel to its fileDest, in config order
export class Delivery {
  private channelConfig: DiscordChannel
  private logger: Logger<ILogObj>
  // Told when a recording could not be sent after every live attempt
  private notifyAdmins: (message: string) => unknown
  private meta?: DeliveryMeta

  constructor(channelConfig: DiscordChannel, logger: Logger<ILogObj>, notifyAdmins: (message: string) => unknown, meta?: DeliveryMeta) {
    this.channelConfig = channelConfig
    this.logger = logger
    this.notifyAdmins = notifyAdmins
    this.meta = meta
  }

  // Prefixed with the channel id. Telegram and Discord failures are thrown; a fluxer one is logged, as callers do not wait
  public async sendMessage(message: string) {
    const text = `[${this.channelConfig.id}] ${message}`
    for (const dest of this.channelConfig.fileDest) {
      const sink = sinkFor(dest)
      if (!sink) continue
      if (dest.type !== 'fluxer') {
        await sink.sendMessage(dest.id, text)
        continue
      }
      await sink.sendMessage(dest.id, text).catch((error) => getApp().mainLogger.error(`Message to ${describe(dest)} failed: ${error instanceof Error ? error.message : error}`))
    }
  }

  // Enqueues a durable outbox job (when Outbox is active), tries 3 times 5 s apart, and returns { ok, error } without throwing.
  // Unfinished jobs remain pending on disk for Outbox's scheduled retry loop.
  public async deliver(file: IRecordFile): Promise<DeliverResult> {
    const outbox = this.meta?.outbox ?? getApp().outbox
    if (outbox) {
      const storageKey = this.meta?.storageKey ?? this.channelConfig.id
      let job: OutboxJob
      try {
        job = outbox.enqueue(file, {
          channelId: this.channelConfig.id,
          storageKey,
          platform: this.meta?.platform ?? 'discord',
          instanceId: this.meta?.instanceId
        })
      } catch (error) {
        this.logger.error(`Error enqueueing ${file.audioFileName} into outbox:`, error)
        this.notifyAdmins(`Failed to send ${file.audioFileName} after ${MAX_ATTEMPTS} attempts; will retry automatically`)
        return { ok: false, error }
      }
      const id = outbox.jobId(job)
      if (!outbox.tryAcquire(id)) return { ok: false, error: new Error(`Job ${id} is already active`) }
      try {
        let lastResult: DeliverResult = { ok: false }
        for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
          lastResult = await this.sendOnceForJob(job, 'temp', outbox)
          if (lastResult.ok) {
            outbox.completeJob(job)
            return { ok: true }
          }
          this.logger.error(`Error sending ${file.audioFileName} (attempt ${attempt}/${MAX_ATTEMPTS}):`, lastResult.error)
          if (attempt < MAX_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS))
        }
        const now = Date.now()
        job.attempts += 1
        job.firstFailedAt ??= now
        job.lastAttemptAt = now
        job.lastError = redact(lastResult.error instanceof Error ? lastResult.error.message : String(lastResult.error))
        job.nextRetryAt = now + INITIAL_SCHEDULED_RETRY_MS
        outbox.persist(job)
        this.notifyAdmins(`Failed to send ${file.audioFileName} after ${MAX_ATTEMPTS} attempts; will retry automatically`)
        return lastResult
      } catch (error) {
        this.logger.error(`Unexpected error delivering ${file.audioFileName}:`, error)
        return { ok: false, error }
      } finally {
        outbox.release(id)
      }
    }

    // Fallback when running without Outbox (unit tests that don't configure app.outbox)
    const sent = new Set<string>()
    for (let attempt = 1; ; attempt++) {
      try {
        await this.sendRecordInMemory(file, sent)
        break
      } catch (error) {
        this.logger.error(`Error sending ${file.audioFileName} (attempt ${attempt}/${MAX_ATTEMPTS}):`, error)
        if (attempt === MAX_ATTEMPTS) {
          this.notifyAdmins(`Failed to send ${file.audioFileName} after ${MAX_ATTEMPTS} attempts; will retry automatically`)
          return { ok: false, error }
        }
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS))
      }
    }
    for (const filePath of [file.audioFilePath, ...file.perUserFiles.map((userFile) => userFile.audioFilePath)]) {
      this.logger.debug(`Removing record file ${filePath}`)
      if (existsSync(filePath)) unlinkSync(filePath)
    }
    return { ok: true }
  }

  // One delivery pass over a durable OutboxJob; persists job.sent atomically right after each uploaded file
  public async sendOnceForJob(job: OutboxJob, tempDir = 'temp', outboxOverride?: Outbox): Promise<DeliverResult> {
    const outbox = outboxOverride ?? this.meta?.outbox ?? getApp().outbox
    const channelId = this.channelConfig.id
    const sent = new Set(job.sent)
    const isRetry = job.attempts > 0 || job.recovered || job.firstFailedAt !== undefined
    let fluxerError: unknown
    let fluxerDestKey: string | undefined

    for (const dest of this.channelConfig.fileDest) {
      const sink = sinkFor(dest)
      if (!sink) continue
      const dk = destKey(dest)
      const files = [
        ...(dest.sendAll && job.audioFileName
          ? [{ name: job.audioFileName, path: `${tempDir}/${job.storageKey}/${job.audioFileName}`, caption: recordCaption(channelId, job) }]
          : []),
        ...(dest.sendPerUser
          ? job.perUserFiles.map((userFile) => ({
              name: userFile.audioFileName,
              path: `${tempDir}/${job.storageKey}/${userFile.audioFileName}`,
              caption: recordCaption(channelId, job, userFile)
            }))
          : [])
      ]
      try {
        for (const { caption, ...upload } of files) {
          const key = `${dk}|${upload.name}`
          if (sent.has(key)) continue
          if (isRetry) this.logger.info(`Resending ${key}: no prior delivery record found`)
          this.logger.info(`Sending ${upload.name} of ${channelId} to ${describe(dest)}`)
          await sink.sendFile(dest.id, caption, upload)
          sent.add(key)
          job.sent.push(key)
          if (job.permanentFailCounts?.[dk]) job.permanentFailCounts[dk] = 0
          outbox?.persist(job)
        }
      } catch (error) {
        if (dest.type !== 'fluxer') return { ok: false, error, failedDestKey: dk }
        this.logger.error(`Sending ${job.audioFileName} to ${describe(dest)} failed: ${redact(error instanceof Error ? error.message : String(error))}`)
        if (fluxerError === undefined) {
          fluxerError = error
          fluxerDestKey = dk
        }
      }
    }

    if (fluxerError !== undefined) return { ok: false, error: fluxerError, failedDestKey: fluxerDestKey }
    return { ok: true }
  }

  // One attempt at every upload not in sent yet (in-memory fallback when Outbox is absent).
  private async sendRecordInMemory(file: IRecordFile, sent: Set<string>) {
    const channelId = this.channelConfig.id
    let fluxerError: unknown
    for (const dest of this.channelConfig.fileDest) {
      const sink = sinkFor(dest)
      if (!sink) continue
      const dk = destKey(dest)
      const files = [
        ...(dest.sendAll ? [{ name: file.audioFileName, path: file.audioFilePath, caption: recordCaption(channelId, file) }] : []),
        ...(dest.sendPerUser
          ? file.perUserFiles.map((userFile) => ({ name: userFile.audioFileName, path: userFile.audioFilePath, caption: recordCaption(channelId, file, userFile) }))
          : [])
      ]
      try {
        for (const { caption, ...upload } of files) {
          const key = `${dk}|${upload.name}`
          if (sent.has(key)) continue
          this.logger.info(`Sending ${upload.name} of ${channelId} to ${describe(dest)}`)
          await sink.sendFile(dest.id, caption, upload)
          sent.add(key)
        }
      } catch (error) {
        if (dest.type !== 'fluxer') throw error
        this.logger.error(`Sending ${file.audioFileName} to ${describe(dest)} failed: ${redact(error instanceof Error ? error.message : String(error))}`)
        fluxerError ??= error
      }
    }
    if (fluxerError) throw fluxerError
  }
}
