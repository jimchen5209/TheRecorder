import { createDecipheriv, pbkdf2 } from 'node:crypto'
import { promisify } from 'node:util'

// LiveKit end-to-end encryption as Fluxer clients use it: ExternalE2EEKeyProvider.setKey(<the grant's e2ee_key string>),
// so the frame key is PBKDF2-SHA256 of the string with LiveKit's salt, AES-128-GCM, no ratcheting (livekit-client e2ee/utils.ts).
const SALT = 'LKFrameEncryptionKey'
const ITERATIONS = 100000
const KEY_BYTES = 16
// An audio frame keeps its first byte (the Opus TOC) in the clear; it is also the GCM additional data
const HEADER_BYTES = 1
const TAG_BYTES = 16
const IV_BYTES = 12
// The trailer: IV length, key index
const TRAILER_BYTES = 2

export function deriveFrameKey(sharedKey: string): Promise<Buffer> {
  return promisify(pbkdf2)(sharedKey, SALT, ITERATIONS, KEY_BYTES, 'sha256')
}

export interface DecryptedFrame {
  payload: Buffer
  keyIndex: number
}

// header | ciphertext | tag | IV | IV length | key index  ->  { payload: header | plaintext, keyIndex }.
// Throws when the frame does not authenticate. Non-zero key indices are still tried with the current key (GCM rejects wrong keys).
export function decryptFrameWithKeyIndex(key: Buffer | undefined, frame: Buffer): DecryptedFrame {
  // Empty frames (DTX) are not encrypted
  if (frame.length === 0) return { payload: frame, keyIndex: 0 }
  if (!key) throw new Error('the frame key is not ready')
  const ivStart = frame.length - TRAILER_BYTES - IV_BYTES
  if (ivStart - TAG_BYTES < HEADER_BYTES || frame[frame.length - TRAILER_BYTES] !== IV_BYTES) throw new Error('not an encrypted frame')
  const keyIndex = frame[frame.length - 1]
  const header = frame.subarray(0, HEADER_BYTES)
  const decipher = createDecipheriv('aes-128-gcm', key, frame.subarray(ivStart, ivStart + IV_BYTES))
  decipher.setAAD(header)
  decipher.setAuthTag(frame.subarray(ivStart - TAG_BYTES, ivStart))
  const payload = Buffer.concat([header, decipher.update(frame.subarray(HEADER_BYTES, ivStart - TAG_BYTES)), decipher.final()])
  return { payload, keyIndex }
}

export function decryptFrame(key: Buffer | undefined, frame: Buffer): Buffer {
  return decryptFrameWithKeyIndex(key, frame).payload
}
