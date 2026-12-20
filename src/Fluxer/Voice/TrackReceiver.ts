import { OpusEncoder } from '@discordjs/opus'
import type { ILogObj, Logger } from 'tslog'
import type { MediaStreamTrack } from 'werift'
import type { Recorder } from '../../Recording/Recorder'
import { decryptFrameWithKeyIndex, type FrameKeyInput } from './FrameDecryptor'
import type { RemoteTrackInfo } from './LiveKitSession'

// Logged at debug when the RTP timestamps of a track jump by more than this, for lining tracks up later
const GAP_LOG_MS = 200
// Packets per track logged at debug with their RTP header metadata and payload size
const LOG_FIRST_PACKETS = 5

// One subscribed microphone track: Opus RTP decoded to 48 kHz stereo s16le, the PCM Discord's receiver gives, into the Recorder.
// @discordjs/opus, not opusscript: opusscript failed on most packets with several decoders (P0).
export class TrackReceiver {
  public readonly sourceId: string
  private decoder = new OpusEncoder(48000, 2)
  private lastTs: number | undefined
  private decodeErrors = 0
  private loggedPackets = 0
  private warnedNonZeroKeyIndex = false

  constructor(
    track: MediaStreamTrack,
    public readonly info: RemoteTrackInfo & { userId: string },
    recorder: Recorder,
    isActive: () => boolean,
    logger: Logger<ILogObj>,
    // The channel's frame key(s), for a track whose publisher encrypts its frames
    frameKey: () => FrameKeyInput
  ) {
    this.sourceId = `${info.connectionId}:${info.trackSid}`
    track.onReceiveRtp.subscribe((packet) => {
      if (!isActive()) return
      // The first few packets of a track, to see RTP header metadata without logging audio payload bytes
      if (this.loggedPackets < LOG_FIRST_PACKETS) {
        this.loggedPackets++
        const { payloadType, padding, extension } = packet.header
        logger.debug(
          `Track ${this.sourceId} of ${info.userId}: RTP #${this.loggedPackets} pt=${payloadType} codec=${track.codec?.mimeType}/${track.codec?.payloadType} padding=${padding} extension=${extension} size=${packet.payload.length}`
        )
      }
      const ts = packet.header.timestamp
      if (this.lastTs === undefined) {
        this.lastTs = ts
      } else {
        const delta = (ts - this.lastTs) | 0
        if (delta > 0) {
          const gapMs = delta / 48
          if (gapMs > GAP_LOG_MS) logger.debug(`Track ${this.sourceId} of ${info.userId}: RTP gap of ${Math.round(gapMs)} ms`)
          this.lastTs = ts
        }
      }
      let pcm: Buffer
      try {
        let payload = packet.payload
        if (info.encrypted) {
          const decrypted = decryptFrameWithKeyIndex(frameKey(), packet.payload)
          if (decrypted.keyIndex !== 0 && !this.warnedNonZeroKeyIndex) {
            this.warnedNonZeroKeyIndex = true
            logger.warn(`Track ${info.trackSid} uses frame key index ${decrypted.keyIndex}; decrypting with the current key`)
          }
          payload = decrypted.payload
        }
        pcm = this.decoder.decode(payload)
      } catch (error) {
        // A frame that does not decrypt (no key yet, a wrong key) or a broken packet; logged once per hundred so a bad track does not flood the log
        if (this.decodeErrors++ % 100 === 0) logger.warn(`Track ${this.sourceId} of ${info.userId}: ${this.decodeErrors} packet(s) failed to decode: ${error}`)
        return
      }
      recorder.storeBuffer(pcm, info.userId, this.sourceId)
    })
  }
}
