import type { ILogObj, Logger } from 'tslog'
import { Recorder } from './Recorder'
import type { IRecordFile } from './RecordSaver'
import type { RecordingChannel } from './Types'

export interface RecordingSessionOptions {
  // The main logger, for the Recorder and RecordSaver
  mainLogger: Logger<ILogObj>
  // The channel's logger
  logger: Logger<ILogObj>
  // config.logging.debug
  debug: boolean
  // Sends a finished segment (may return { ok: false } or reject when delivery failed)
  deliver: (file: IRecordFile) => Promise<unknown>
  // A message to the channel's destinations
  announce: (message: string) => Promise<unknown>
  // Told when a per-user recording fails to encode
  notifyAdmins?: (message: string) => unknown
}

// The recording lifecycle of one channel, shared by Discord and Fluxer: a segment every sendIntervalSecond, the rest
// when the session ends, and the work shutdown waits for. Outbox owns persistence and retention.
export class RecordingSession {
  public readonly recorder: Recorder
  private channel: RecordingChannel
  private options: RecordingSessionOptions
  private sendInterval: NodeJS.Timeout | undefined
  // Segments being finished or sent, and messages on their way
  private pending = new Set<Promise<unknown>>()
  private running = false

  constructor(channel: RecordingChannel, options: RecordingSessionOptions) {
    this.channel = channel
    this.options = options
    this.recorder = new Recorder(channel, options.mainLogger, options.debug, options.notifyAdmins)
  }

  // Once until stop(): starting again would replace the mixers and leave the old ones recording on their own
  public start() {
    if (this.running) return
    this.running = true
    this.recorder.startStream()
    this.sendInterval = setInterval(() => {
      this.track(this.recorder.saver.getFilePeriod().then((file) => file && this.options.deliver(file)))
    }, this.channel.sendIntervalSecond * 1000)
    this.track(this.options.announce('Record session started'))
  }

  // Sends the rest; a second stop sends no segment
  public stop() {
    this.running = false
    clearInterval(this.sendInterval)
    this.options.logger.info('Sending rest of recording...')
    this.track(
      this.recorder
        .stop()
        .then((file) => (file ? this.options.deliver(file) : undefined))
        .then((result) => {
          if (typeof result === 'object' && result !== null && 'ok' in result && (result as { ok?: unknown }).ok === false) return
          return this.options.announce('The record session has ended.')
        })
    )
  }

  // Shutdown waits for it. Failures are logged where they happen; caught so they do not crash the bot.
  public track(work: Promise<unknown>) {
    const tracked: Promise<unknown> = work.catch(() => undefined).finally(() => this.pending.delete(tracked))
    this.pending.add(tracked)
  }

  // For shutdown: resolves once every segment and message in flight is done. The caller sets the deadline.
  public async close() {
    await Promise.all(this.pending)
  }
}
