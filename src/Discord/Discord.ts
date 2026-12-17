import { readFile } from 'node:fs/promises'
import { Client } from '@projectdysnomia/dysnomia'
import type { ILogObj, Logger } from 'tslog'
import type { DiscordConfig } from '../Shared/Config'
import { DiscordVoice } from './VoiceConnection'

const ERR_MISSING_TOKEN = Error('Discord token missing')

export class Discord {
  public readonly client: Client
  private logger: Logger<ILogObj>
  public audios: { [key: string]: DiscordVoice } = {}

  // Made in createApp(), before getApp() works
  constructor(config: DiscordConfig, mainLogger: Logger<ILogObj>) {
    this.logger = mainLogger.getSubLogger({ name: 'Discord' })

    if (config.token === '') throw ERR_MISSING_TOKEN

    this.client = new Client(config.token, {
      restMode: true,
      gateway: { intents: ['guilds', 'guildIntegrations', 'guildMessages', 'guildVoiceStates', 'guildMembers'] }
    })

    this.client.on('voiceChannelJoin', (member, channel) => {
      if (member.id === this.client.user.id) return
      this.handleUserConnect(channel.id)
    })

    this.client.on('voiceChannelLeave', (member, channel) => {
      if (member.id === this.client.user.id) return
      this.handleUserDisconnect(channel.id, member.id)
    })

    this.client.on('voiceChannelSwitch', (member, newChannel, oldChannel) => {
      if (member.id === this.client.user.id) return
      this.handleUserDisconnect(oldChannel.id, member.id)
      this.handleUserConnect(newChannel.id)
    })

    this.client.on('warn', (message, id) => {
      this.logger.warn(`Warn on shard ${id}: ${message}`)
    })

    this.client.on('error', (error, id) => {
      this.logger.error(`Error on shard ${id}: ${error.message}`, error)
    })

    // Again after every reconnect: the presence is set anew; the channels are made the first time only
    this.client.on('ready', async () => {
      this.logger.info(`Logged in as ${this.client.user.username} (${this.client.user.id})`)

      this.updateStatus()

      if (Object.keys(this.audios).length > 0) return
      config.channels.forEach((channel) => {
        this.audios[channel.id] = new DiscordVoice(this.client, channel, this.logger)
        this.audios[channel.id].on('status', () => this.updateStatus())
      })
    })
  }

  private updateStatus() {
    const recordingCount = Object.values(this.audios).filter((audio) => audio.active).length
    this.logger.debug(`Recording ${recordingCount} channel${recordingCount > 1 ? 's' : ''}`)

    if (recordingCount > 0) {
      return this.client.editStatus('dnd', {
        name: 'Recorder',
        state: `Recording ${recordingCount} channel${recordingCount > 1 ? 's' : ''}`,
        type: 4
      })
    }
    this.client.editStatus('idle', {
      name: 'Recorder',
      state: 'Idle',
      type: 4
    })
  }

  // Leave or Switch out of the channel
  private handleUserDisconnect(channelID: string, userID: string) {
    if (!this.audios[channelID]) return

    this.audios[channelID].handleUserDisconnect(userID)
  }

  // Join or Switch into the channel
  private handleUserConnect(channelID: string) {
    if (!this.audios[channelID]) return

    this.audios[channelID].handleUserConnect()
  }

  public start() {
    this.client.connect()
  }

  // A discord destination (Sink in Delivery/Delivery)
  public async sendMessage(channelID: string, text: string) {
    await this.client.createMessage(channelID, text)
  }

  public async sendFile(channelID: string, caption: string, file: { name: string; path: string }) {
    await this.client.createMessage(channelID, { content: caption, attachments: [{ filename: file.name, file: await readFile(file.path) }] })
  }

  // Drops the gateway connection and connects again; the handlers and recorded channels stay
  public reconnect() {
    this.logger.warn('Reconnecting...')
    this.client.disconnect({ reconnect: true })
  }

  // Every channel, recording or paused, ends and sends what it still has; a discord destination still needs the client
  public async disconnect() {
    this.logger.info('Shutting down...')

    await Promise.all(Object.values(this.audios).map((audio) => audio.stop()))
    this.audios = {}

    this.client.removeAllListeners()

    this.client.disconnect({ reconnect: false })
  }
}
