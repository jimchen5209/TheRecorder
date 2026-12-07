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

// header | ciphertext | tag | IV | IV length | key index  ->  header | plaintext. Throws when the frame does not authenticate.
// shortcut: one key at key index 0, which is all Fluxer sets; read the key index if Fluxer starts rotating keys.
export function decryptFrame(key: Buffer | undefined, frame: Buffer): Buffer {
  // Empty frames (DTX) are not encrypted
  if (frame.length === 0) return frame
  if (!key) throw new Error('the frame key is not ready')
  const ivStart = frame.length - TRAILER_BYTES - IV_BYTES
  if (ivStart - TAG_BYTES < HEADER_BYTES || frame[frame.length - TRAILER_BYTES] !== IV_BYTES) throw new Error('not an encrypted frame')
  const header = frame.subarray(0, HEADER_BYTES)
  const decipher = createDecipheriv('aes-128-gcm', key, frame.subarray(ivStart, ivStart + IV_BYTES))
  decipher.setAAD(header)
  decipher.setAuthTag(frame.subarray(ivStart - TAG_BYTES, ivStart))
  return Buffer.concat([header, decipher.update(frame.subarray(HEADER_BYTES, ivStart - TAG_BYTES)), decipher.final()])
}
