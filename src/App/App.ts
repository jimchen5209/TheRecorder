import { statfsSync } from 'node:fs'
import { type ILogObj, Logger } from 'tslog'
import { Outbox, type OutboxStats } from '../Delivery/Outbox'
import { Discord } from '../Discord/Discord'
import type { Fluxer } from '../Fluxer/Fluxer'
import { Config, loggerOptions } from '../Shared/Config'
import { Telegram } from '../Telegram/Telegram'

// What the whole app shares. index.ts makes it once with createApp(); importing this module does nothing.
export interface App {
  mainLogger: Logger<ILogObj>
  config: Config
  telegram: Telegram
  // Undefined when Discord is off (no token and a Fluxer instance enabled)
  discord: Discord | undefined
  // Added by index.ts as each instance starts
  fluxer: Fluxer[]
  outbox?: Outbox
}

let app: App | undefined

export function createApp(): App {
  if (app) throw new Error('createApp() called twice')

  const mainLogger = new Logger(loggerOptions)
  const config = new Config(mainLogger)
  const telegram = new Telegram(config.telegram, mainLogger)
  const discord = config.discordEnabled ? new Discord(config.discord, mainLogger) : undefined
  const outbox = new Outbox({ logger: mainLogger })

  app = { mainLogger, config, telegram, discord, fluxer: [], outbox }
  return app
}

export function getApp(): App {
  if (!app) throw new Error('getApp() called before createApp()')
  return app
}

export interface DiskWatch {
  path: string
  minFreeBytes: number
  everyMs: number
}

// Checks the disk with temp/ every 10 minutes. Below 1 GiB free it warns and calls notify once, and again only after
// the space came back. Recording goes on: nothing unsent is deleted to make room. Returns the timer, for shutdown.
export function watchDiskSpace(
  logger: Logger<ILogObj>,
  notify: (message: string) => unknown,
  watch: DiskWatch = { path: 'temp', minFreeBytes: 1024 ** 3, everyMs: 10 * 60 * 1000 },
  stats?: () => OutboxStats
) {
  let low = false
  return setInterval(() => {
    let free: number
    try {
      const fsStats = statfsSync(watch.path)
      free = fsStats.bavail * fsStats.bsize
    } catch (error) {
      logger.warn(`Could not check the free disk space for ${watch.path}: ${error instanceof Error ? error.message : error}`)
      return
    }
    if (free >= watch.minFreeBytes) {
      low = false
      return
    }
    if (low) return
    low = true
    let message = `Only ${(free / 1024 ** 3).toFixed(2)} GiB of disk space left for recordings in ${watch.path}`
    if (stats) {
      const s = stats()
      const pendingMb = (s.pending.bytes / (1024 * 1024)).toFixed(2)
      const failedMb = (s.failed.bytes / (1024 * 1024)).toFixed(2)
      message += ` (pending: ${s.pending.count} / ${pendingMb} MB, failed: ${s.failed.count} / ${failedMb} MB)`
    }
    logger.warn(message)
    notify(message)
  }, watch.everyMs)
}

// Stops every platform and waits for their recordings to be sent, then Telegram. False when that took longer than
// deadlineMs; what is not sent by then stays in temp/ as pending outbox jobs.
export async function stopApp(app: App, deadlineMs: number) {
  let timer: NodeJS.Timeout | undefined
  const timedOut = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), deadlineMs)
  })
  const platforms = Promise.allSettled([app.discord?.disconnect(), ...app.fluxer.map((fluxer) => fluxer.disconnect())]).then(() => true)
  const drained = await Promise.race([platforms, timedOut])
  clearTimeout(timer)
  app.telegram.disconnect()
  return drained
}
