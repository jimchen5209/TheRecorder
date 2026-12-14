import { EventEmitter } from 'node:events'
import { readdirSync, statSync, unlinkSync } from 'node:fs'
import { type Client, DiscordRESTError, type VoiceChannel, type VoiceConnection } from '@projectdysnomia/dysnomia'
import { TimeoutError, waitUntil } from 'async-wait-until'
import { debounce } from 'lodash'
import type { ILogObj, Logger } from 'tslog'
import type { DiscordChannel } from '../../../Utils/Config'
import { FailSafe } from '../../../Utils/FailSafe'
import { instances } from '../../../Utils/Instances'
import { MessageQueue } from '../../../Utils/MessageQueue'
import * as Destinations from '../../Output/Destinations'
import { Recorder } from '../Recorder/Recorder'
import type { IRecordFile } from '../Recorder/RecordSaver'
import { Silence } from './Silence'

export class DiscordVoice extends EventEmitter {
  private client: Client
  private channelConfig: DiscordChannel
  private logger: Logger<ILogObj>
  private recorder: Recorder
  private sendInterval: NodeJS.Timeout | undefined
  private cleanupInterval: NodeJS.Timeout | undefined

  private _active = false
  private readyToDelete = false

  private warningQueue = new MessageQueue(1000)
  private errorQueue = new MessageQueue(1000)
  private errorFailSafe = new FailSafe()
  private reconnectFailSafe = new FailSafe()

  constructor(client: Client, channelConfig: DiscordChannel, logger: Logger<ILogObj>) {
    super()

    this.client = client
    this.channelConfig = channelConfig
    this.logger = logger.getSubLogger({ name: 'Voice', prefix: [`[${channelConfig.id}]`] })
    this.recorder = new Recorder({ ...channelConfig, storageKey: channelConfig.id })

    this.warningQueue.on('process', (messages, queueTime) => {
      const combinedMessage = `${messages.length} warning${messages.length > 1 ? 's' : ''} from ${this.channelConfig.id} in ${queueTime / 1000} seconds:\n\`\`\`\n${messages.slice(-10).join('\n')}\n\`\`\``

      this.sendAdminMessage(combinedMessage)
    })

    this.errorQueue.on('process', (messages, queueTime) => {
      const combinedMessage = `${messages.length} error${messages.length > 1 ? 's' : ''} from ${this.channelConfig.id} in ${queueTime / 1000} seconds:\n\`\`\`\n${messages.slice(-10).join('\n')}\n\`\`\``
      this.sendAdminMessage(combinedMessage)
    })

    this.autoLeaveOrJoinChannel()
    this.startStaleCleanup()
  }

  private startStaleCleanup() {
    const maxAge = 24 * 60 * 60 * 1000 // 24 hours
    this.cleanupInterval = setInterval(
      () => {
        try {
          const dir = `temp/${this.channelConfig.id}`
          for (const f of readdirSync(dir)) {
            if (!f.endsWith('.mp3')) continue
            const p = `${dir}/${f}`
            if (Date.now() - statSync(p).mtimeMs > maxAge) {
              unlinkSync(p)
              this.logger.warn(`Cleaned up stale recording: ${f}`)
            }
          }
        } catch {
          // temp dir may not exist yet
        }
      },
      60 * 60 * 1000
    )
  }

  private async startAudioSession(channelID: string) {
    for (let retryCount = 1; retryCount <= 5; ++retryCount) {
      const connection = await this.joinVoiceChannel(channelID)
      if (connection !== undefined) {
        this.logger.info('Connected, start recording...')
        connection.play(new Silence(), { format: 'opusPackets' })
        this.startRecording(connection)
        return
      }
      this.logger.error(`Connecting to voice channel failed. Retrying (${retryCount} / 5)...`)
    }
    this._active = false
    this.logger.fatal('Connecting to voice channel failed after retrying 5 times. Channel recording aborted.')

    await this.sendMessage('Connecting to voice channel failed after retrying 5 times. Channel recording aborted.')
  }

  private startRecording(connection: VoiceConnection) {
    this._active = true
    connection.on('userDisconnect', (user) => {
      this.handleUserDisconnect(user)
    })
    this.recorder.startStream()
    connection.receive('pcm').on('data', (data, user) => {
      if (!this._active) return
      this.recorder.storeBuffer(data, user)
    })
    this.startSendRecord()

    this.sendMessage('Record session started')
    this.updateStatus()
  }

  private updateStatus() {
    const guild = (this.client.getChannel(this.channelConfig.id) as VoiceChannel).guild

    guild.editMember('@me', { nick: this._active ? `🔴 ${this.client.user.username}` : '' }).catch((error) => {
      if (error instanceof DiscordRESTError) {
        this.logger.warn(`Failed to update nickname: ${error.message}`)
      } else if (error instanceof Error) {
        this.logger.error(`Failed to update status: ${error.message}`, error)
      }
    })
    this.emit('status')
  }

  private sendMessage(message: string) {
    return Destinations.sendMessage(this.channelConfig.fileDest, this.client, `[${this.channelConfig.id}] ${message}`, this.logger)
  }

  private sendAdminMessage(message: string) {
    return Destinations.sendAdminMessage(this.client, this.logger, message)
  }

  private async sendRecord(file: IRecordFile) {
    const maxRetries = 3
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        await Destinations.sendRecord(this.channelConfig.fileDest, this.client, this.logger, this.channelConfig.id, file)
        return // success
      } catch (error) {
        this.logger.error(`Error sending ${file.audioFileName} (attempt ${attempt}/${maxRetries}):`, error)
        if (attempt === maxRetries) {
          if (this._active) this.sendAdminMessage(`Failed to send ${file.audioFileName} after ${maxRetries} attempts`)
          throw error
        }
        await new Promise((resolve) => setTimeout(resolve, 5000))
      }
    }
  }

  private startSendRecord() {
    this.sendInterval = setInterval(() => {
      const file = this.recorder.saver.getFilePeriod()
      this.sendRecord(file).then(() => {
        this.recorder.saver.removeRecordFile(file.start)
      })
    }, this.channelConfig.sendIntervalSecond * 1000)
  }

  private stopSession(channelID: string, connection: VoiceConnection) {
    connection.stopPlaying()

    clearInterval(this.sendInterval)
    clearInterval(this.cleanupInterval)

    this.logger.info('Sending rest of recording...')
    const file = this.recorder.stop()
    this.sendRecord(file).then(async () => {
      await this.sendMessage('The record session has ended.')
      if (!this._active) this.readyToDelete = true
    })

    this.client.leaveVoiceChannel(channelID)
  }

  public async stop(connection: VoiceConnection) {
    this._active = false
    this.updateStatus()

    this.logger.info('Shutting down...')
    this.sendMessage('Recorder shutting down.')
    this.sendAdminMessage(`Recorder ${this.channelConfig.id} shutting down.`)

    this.stopSession(this.channelConfig.id, connection)

    try {
      await waitUntil(() => this.readyToDelete, { timeout: 30 * 1000 })
    } catch (error) {
      if (error instanceof TimeoutError) {
        this.logger.error('Timed out waiting for 30 seconds.', error)
      } else {
        throw error
      }
    }
  }

  private tryReconnect = debounce((channelID: string, connection: VoiceConnection) => {
    this.stopSession(channelID, connection)
    if (this.reconnectFailSafe.checkHitExceed()) {
      this.logger.error(`Reconnect count exceeded ${this.reconnectFailSafe.maxTimes}. Trying to reconnect bot...`)
      if (this._active) this.sendAdminMessage(`Reconnect count exceeded ${this.reconnectFailSafe.maxTimes}. Trying to reconnect bot...`)
      instances.discord?.disconnect(true)
    }
    setTimeout(() => {
      this.startAudioSession(channelID)
    }, 5 * 1000)
  }, 500)

  private async joinVoiceChannel(channelID: string): Promise<VoiceConnection | undefined> {
    this.logger.info('Connecting...')
    try {
      const connection = await this.client.joinVoiceChannel(channelID)
      connection.on('warn', (message: string) => {
        this.logger.warn(message)
        if (this._active) this.warningQueue.addMessage(message)
      })
      connection.on('error', (err) => {
        this.logger.error(err.message, err)
        if (this._active) this.errorQueue.addMessage(err.message)
        if (this.errorFailSafe.checkHitExceed()) {
          this.logger.error(`Error count exceeded ${this.errorFailSafe.maxTimes}. Reconnecting...`)
          if (this._active) this.sendAdminMessage(`Error count exceeded ${this.errorFailSafe.maxTimes}. Reconnecting...`)
          this._active = false
          this.tryReconnect(channelID, connection)
        }
      })
      if (instances.config.logging.debug) {
        connection.on('debug', (message) => this.logger.debug(message))
      }
      connection.on('ready', () => {
        this.logger.warn('Voice connection reconnected.')
        this.errorFailSafe.resetError()
        this.reconnectFailSafe.resetError()
      })
      connection.once('disconnect', (err) => {
        this.logger.error(`Error from voice connection: ${err?.message}`, err)
        if (this._active) {
          this.sendAdminMessage(`Error from voice connection ${channelID}: ${err?.message}`)
          this.sendMessage('There is an error with the voice connection.')
          this.tryReconnect(channelID, connection)
        }
      })
      return connection
    } catch (e) {
      if (e instanceof Error) {
        this.logger.error(`${e.name} ${e.message}`, e)
        this.sendAdminMessage(`Error from ${channelID}: ${e.name} ${e.message}`)
      }
    }
    return undefined
  }

  public handleUserConnect() {
    this.autoLeaveOrJoinChannel()
  }

  public handleUserDisconnect(userID: string) {
    this.recorder.endStream(userID)
    this.autoLeaveOrJoinChannel()
  }

  private autoLeaveOrJoinChannel = debounce(() => {
    const voiceChannel = this.client.getChannel(this.channelConfig.id) as VoiceChannel
    let noUser = true

    this.logger.debug(`Members in channel : ${voiceChannel.voiceMembers?.map((user) => user.id).join(', ')}`)
    voiceChannel.voiceMembers?.forEach((user) => {
      if (!this.channelConfig.ignoreUsers.includes(user.id) && user.id !== this.client.user.id) {
        this.logger.debug(`User in channel : ${user.id}`)
        noUser = false
      }
    })
    this.logger.debug(`No user in channel : ${noUser}`)

    const connection = this.client.voiceConnections.find((connection) => connection.channelID === this.channelConfig.id)
    this.logger.debug(`Connection in channel exist : ${connection !== undefined}`)
    if (noUser) {
      if (connection) {
        this._active = false
        this.updateStatus()

        this.logger.info('Pausing...')
        this.sendMessage('No user in the channel, pausing...')
        this.sendAdminMessage(`No user in ${this.channelConfig.id}, recorder pausing...`)

        this.stopSession(this.channelConfig.id, connection)
      }
    } else {
      if (!connection) {
        this.startAudioSession(this.channelConfig.id)
      }
    }
  }, 500)

  public get active() {
    return this._active
  }
}
