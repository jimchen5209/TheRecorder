// Fluxer pure logic: presence tracking, trusted endpoints, identity parsing, TrackReceiver decoding.
// No network: TrackReceiver gets a fake track fed with Opus packets encoded here from a synthetic tone.
const crypto = require('node:crypto')
const test = require('node:test')
const assert = require('node:assert/strict')
const { fakeLogger, tone, stubApp } = require('./helpers')
const app = stubApp()

const { VoicePresenceTracker } = require('../dist/Fluxer/Presence')
const { isTrustedEndpoint } = require('../dist/Fluxer/Discovery')
const { parseIdentity } = require('../dist/Fluxer/Voice/LiveKitSession')

const g = 'g1'
const state = (userId, connectionId, channelId, version) => ({ guildId: g, userId, connectionId, channelId, version })

test('presence: unknown guild is undefined, a user with two connections counts once', () => {
  const tracker = new VoicePresenceTracker()
  assert.equal(tracker.usersIn(g, 'c1'), undefined)
  tracker.rebaseline(g, [state('u1', 'a', 'c1'), state('u1', 'b', 'c1'), state('u2', 'c', 'c2'), state('u3', 'd', null)])
  assert.deepEqual(tracker.usersIn(g, 'c1'), ['u1'])
  assert.deepEqual(tracker.connectionsOf(g, 'u1', 'c1').sort(), ['a', 'b'])
})

test('presence: join, switch and leave are reported per connection; duplicates are not', () => {
  const tracker = new VoicePresenceTracker()
  tracker.rebaseline(g, [])
  assert.deepEqual(tracker.apply(state('u1', 'a', 'c1', 1)), { guildId: g, userId: 'u1', connectionId: 'a', left: undefined, entered: 'c1' })
  assert.equal(tracker.apply(state('u1', 'a', 'c1', 2)), undefined, 'same channel (mute etc.)')
  assert.deepEqual(tracker.apply(state('u1', 'a', 'c2', 3)), { guildId: g, userId: 'u1', connectionId: 'a', left: 'c1', entered: 'c2' })
  assert.deepEqual(tracker.apply(state('u1', 'a', null, 3)), { guildId: g, userId: 'u1', connectionId: 'a', left: 'c2', entered: undefined })
  assert.deepEqual(tracker.usersIn(g, 'c2'), [])
})

test('presence: older versions are ignored, an ended connection cannot come back until the TTL', () => {
  const tracker = new VoicePresenceTracker()
  tracker.rebaseline(g, [])
  tracker.apply(state('u1', 'a', 'c1', 5), 0)
  assert.equal(tracker.apply(state('u1', 'a', 'c2', 4), 0), undefined)
  tracker.apply(state('u1', 'a', null, 5), 0)
  assert.equal(tracker.apply(state('u1', 'a', 'c1', 5), 1000), undefined, 'late update of the ended connection')
  assert.ok(tracker.apply(state('u1', 'a', 'c1', 5), 11 * 60 * 1000), 'after the ended TTL')
})

test('presence: forget makes the guild unknown again', () => {
  const tracker = new VoicePresenceTracker()
  tracker.rebaseline(g, [state('u1', 'a', 'c1')])
  tracker.forget(g)
  assert.equal(tracker.usersIn(g, 'c1'), undefined)
})

test('trusted endpoint: the origin host or a subdomain, with the right scheme', () => {
  const origin = 'https://chat.example.org'
  assert.ok(isTrustedEndpoint('wss://gateway.chat.example.org/?v=1', origin, 'wss:'))
  assert.ok(isTrustedEndpoint('https://chat.example.org/api', origin, 'https:'))
  assert.ok(!isTrustedEndpoint('ws://gateway.chat.example.org', origin, 'wss:'))
  assert.ok(!isTrustedEndpoint('wss://evilchat.example.org', origin, 'wss:'))
  assert.ok(!isTrustedEndpoint('wss://chat.example.org.evil.com', origin, 'wss:'))
  assert.ok(!isTrustedEndpoint('not a url', origin, 'wss:'))
})

test('identity: user_<id>_<connection>, else metadata, else nothing', () => {
  assert.deepEqual(parseIdentity('user_123_abc_def', ''), { userId: '123', connectionId: 'abc_def' })
  assert.deepEqual(parseIdentity('bot', JSON.stringify({ user_id: '9', connection_id: 'x' })), { userId: '9', connectionId: 'x' })
  assert.deepEqual(parseIdentity('bot', '{bad'), { userId: undefined, connectionId: undefined })
})

// An optional dependency; Fluxer support needs it
let OpusEncoder
try {
  ;({ OpusEncoder } = require('@discordjs/opus'))
} catch {
  // skipped below
}
const skipOpus = !OpusEncoder && '@discordjs/opus not installed'

test('TrackReceiver: 20 ms and 10 ms Opus frames and the 3-byte silence frame decode to 48 kHz stereo s16le', { skip: skipOpus }, () => {
  const { TrackReceiver } = require('../dist/Fluxer/Voice/TrackReceiver')
  const encoder = new OpusEncoder(48000, 2)
  let onRtp
  const track = { ssrc: 1, onReceiveRtp: { subscribe: (fn) => (onRtp = fn) } }
  const stored = []
  const recorder = { storeBuffer: (pcm, user, sourceId) => stored.push({ bytes: pcm.length, user, sourceId }) }
  let active = true
  new TrackReceiver(track, { trackSid: 'TR_1', connectionId: 'conn', userId: 'u1-conn', participantSid: 'PA', identity: 'user_1_conn', source: 'MICROPHONE', muted: false }, recorder, () => active, fakeLogger(), () => undefined)
  const packet = (payload, timestamp) => ({ header: { timestamp }, payload })

  onRtp(packet(encoder.encode(tone(20)), 0))
  onRtp(packet(encoder.encode(tone(10)), 960))
  onRtp(packet(Buffer.from([0xf8, 0xff, 0xfe]), 1440))
  active = false
  onRtp(packet(encoder.encode(tone(20)), 2400))

  assert.deepEqual(stored, [
    { bytes: 3840, user: 'u1-conn', sourceId: 'conn:TR_1' },
    { bytes: 1920, user: 'u1-conn', sourceId: 'conn:TR_1' },
    { bytes: 3840, user: 'u1-conn', sourceId: 'conn:TR_1' }
  ])
})

test('TrackReceiver: an undecodable packet is dropped and logged, not thrown', { skip: skipOpus }, () => {
  const { TrackReceiver } = require('../dist/Fluxer/Voice/TrackReceiver')
  let onRtp
  const records = []
  const stored = []
  new TrackReceiver(
    { ssrc: 1, onReceiveRtp: { subscribe: (fn) => (onRtp = fn) } },
    { trackSid: 'T', connectionId: 'c', userId: 'u', participantSid: 'P', identity: 'x', source: 'MICROPHONE', muted: false },
    { storeBuffer: () => stored.push(1) },
    () => true,
    fakeLogger(records),
    () => undefined
  )
  // Code-3 packet with a frame count of 0: corrupt. (An empty payload is not: Opus conceals it as a lost packet.)
  onRtp({ header: { timestamp: 0 }, payload: Buffer.from([0x03, 0x00]) })
  assert.equal(stored.length, 0)
  assert.equal(records.filter(([level]) => level === 'warn').length, 1)
})

test('TrackReceiver: a real gap between packets is logged at debug', { skip: skipOpus }, () => {
  const { TrackReceiver } = require('../dist/Fluxer/Voice/TrackReceiver')
  const encoder = new OpusEncoder(48000, 2)
  let onRtp
  const records = []
  new TrackReceiver(
    { ssrc: 1, onReceiveRtp: { subscribe: (fn) => (onRtp = fn) } },
    { trackSid: 'T', connectionId: 'c', userId: 'u', participantSid: 'P', identity: 'x', source: 'MICROPHONE', muted: false },
    { storeBuffer: () => undefined },
    () => true,
    fakeLogger(records),
    () => undefined
  )
  onRtp({ header: { timestamp: 0 }, payload: encoder.encode(tone(20)) })
  onRtp({ header: { timestamp: 48 * 500 }, payload: encoder.encode(tone(20)) })
  assert.deepEqual(
    records.filter(([level, message]) => level === 'debug' && message.includes('gap')).map(([, message]) => message),
    ['Track c:T of u: RTP gap of 500 ms']
  )
})

// A frame as livekit-client's FrameCryptor encrypts audio: the first byte in the clear (also the AAD), then AES-GCM ciphertext and tag, IV, [IV length, key index]
function encryptFrame(key, frame, iv = crypto.randomBytes(12), keyIndex = 0) {
  const cipher = crypto.createCipheriv('aes-128-gcm', key, iv)
  cipher.setAAD(frame.subarray(0, 1))
  const body = Buffer.concat([cipher.update(frame.subarray(1)), cipher.final(), cipher.getAuthTag()])
  return Buffer.concat([frame.subarray(0, 1), body, iv, Buffer.from([12, keyIndex])])
}

test('deriveFrameKey: the same AES key WebCrypto derives as livekit-client does from a string key', async () => {
  const { deriveFrameKey } = require('../dist/Fluxer/Voice/FrameDecryptor')
  const material = await crypto.subtle.importKey('raw', new TextEncoder().encode('room-key'), { name: 'PBKDF2' }, false, ['deriveKey'])
  const webKey = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: new TextEncoder().encode('LKFrameEncryptionKey'), hash: 'SHA-256', iterations: 100000 },
    material,
    { name: 'AES-GCM', length: 128 },
    true,
    ['decrypt']
  )
  assert.deepEqual(await deriveFrameKey('room-key'), Buffer.from(await crypto.subtle.exportKey('raw', webKey)))
})

test('decryptFrame: gives the frame back; a wrong key, a changed byte or a frame that is not encrypted throws', () => {
  const { decryptFrame } = require('../dist/Fluxer/Voice/FrameDecryptor')
  const key = crypto.randomBytes(16)
  const frame = Buffer.from([0xf8, 0xff, 0xfe])
  const encrypted = encryptFrame(key, frame)
  assert.equal(encrypted.length, 33)
  assert.deepEqual(decryptFrame(key, encrypted), frame)
  assert.throws(() => decryptFrame(crypto.randomBytes(16), encrypted))
  const changed = Buffer.from(encrypted)
  changed[0] ^= 1
  assert.throws(() => decryptFrame(key, changed))
  assert.throws(() => decryptFrame(key, frame))
  assert.throws(() => decryptFrame(undefined, encrypted))
  assert.deepEqual(decryptFrame(undefined, Buffer.alloc(0)), Buffer.alloc(0))
})

test('TrackReceiver: an encrypted track is decrypted with the frame key; a plain track is not touched', { skip: skipOpus }, () => {
  const { TrackReceiver } = require('../dist/Fluxer/Voice/TrackReceiver')
  const encoder = new OpusEncoder(48000, 2)
  const key = crypto.randomBytes(16)
  const stored = []
  const records = []
  const receive = (encrypted, frameKey) => {
    let onRtp
    new TrackReceiver(
      { ssrc: 1, onReceiveRtp: { subscribe: (fn) => (onRtp = fn) } },
      { trackSid: 'T', connectionId: 'c', userId: encrypted ? 'enc' : 'plain', participantSid: 'P', identity: 'x', source: 'MICROPHONE', muted: false, encrypted },
      { storeBuffer: (pcm, user) => stored.push({ user, pcm }) },
      () => true,
      fakeLogger(records),
      frameKey
    )
    return onRtp
  }
  const frame = encoder.encode(tone(20))
  const expected = new OpusEncoder(48000, 2).decode(frame)

  receive(true, () => key)({ header: { timestamp: 0 }, payload: encryptFrame(key, frame) })
  receive(false, () => key)({ header: { timestamp: 0 }, payload: frame })
  // No key yet: dropped and logged, not decoded as noise
  receive(true, () => undefined)({ header: { timestamp: 0 }, payload: encryptFrame(key, frame) })

  assert.deepEqual(stored.map(({ user }) => user), ['enc', 'plain'])
  assert.deepEqual(stored[0].pcm, expected)
  assert.equal(records.filter(([level]) => level === 'warn').length, 1)
})

// Verifies non-zero frame key index still decrypts with the current key, warns once per track, and drops frames with a wrong key
test('FrameDecryptor & TrackReceiver: non-zero key index decrypts with current key, warns once per track, and rejects wrong key', { skip: skipOpus }, () => {
  const { decryptFrameWithKeyIndex } = require('../dist/Fluxer/Voice/FrameDecryptor')
  const { TrackReceiver } = require('../dist/Fluxer/Voice/TrackReceiver')
  const encoder = new OpusEncoder(48000, 2)
  const key = crypto.randomBytes(16)
  const otherKey = crypto.randomBytes(16)
  const frame = encoder.encode(tone(20))

  // Direct FrameDecryptor check: returns keyIndex alongside plaintext for index 0 and 1
  const res0 = decryptFrameWithKeyIndex(key, encryptFrame(key, frame, crypto.randomBytes(12), 0))
  assert.equal(res0.keyIndex, 0)
  assert.deepEqual(res0.payload, frame)
  const res1 = decryptFrameWithKeyIndex(key, encryptFrame(key, frame, crypto.randomBytes(12), 1))
  assert.equal(res1.keyIndex, 1)
  assert.deepEqual(res1.payload, frame)

  // TrackReceiver check: key index 1 decrypts and warns once; repeated index 1 does not repeat warn; wrong key drops
  let onRtp
  const stored = []
  const records = []
  new TrackReceiver(
    { ssrc: 1, onReceiveRtp: { subscribe: (fn) => (onRtp = fn) } },
    { trackSid: 'TR_KID', connectionId: 'c', userId: 'u', participantSid: 'P', identity: 'x', source: 'MICROPHONE', muted: false, encrypted: true },
    { storeBuffer: (pcm) => stored.push(pcm) },
    () => true,
    fakeLogger(records),
    () => key
  )

  onRtp({ header: { timestamp: 0 }, payload: encryptFrame(key, frame, crypto.randomBytes(12), 0) })
  assert.equal(stored.length, 1)
  assert.equal(records.filter(([level]) => level === 'warn').length, 0, 'key index 0 emits no warn')

  onRtp({ header: { timestamp: 960 }, payload: encryptFrame(key, frame, crypto.randomBytes(12), 1) })
  onRtp({ header: { timestamp: 1920 }, payload: encryptFrame(key, frame, crypto.randomBytes(12), 1) })
  assert.equal(stored.length, 3, 'both key index 1 frames with matching key decrypt')
  const kidWarns = records.filter(([level, msg]) => level === 'warn' && /key index 1/.test(String(msg)))
  assert.equal(kidWarns.length, 1, 'non-zero key index warns only once per track')

  // Wrong key with key index 1: GCM authentication fails, frame dropped, decode-error warn emitted
  onRtp({ header: { timestamp: 2880 }, payload: encryptFrame(otherKey, frame, crypto.randomBytes(12), 1) })
  assert.equal(stored.length, 3, 'frame encrypted with wrong key must be dropped')
  assert.ok(records.some(([level, msg]) => level === 'warn' && /failed to decode/.test(String(msg))))
})

// Verifies key rotation grace window: tries current key first, falls back to previous key within grace period (including while current is deriving), rejects after expiry
test('FrameDecryptor: key ring decrypts with previous key during 10s grace window and while new key derives, then rejects after expiry', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const { decryptFrame, PREVIOUS_KEY_GRACE_MS } = require('../dist/Fluxer/Voice/FrameDecryptor')
  assert.equal(PREVIOUS_KEY_GRACE_MS, 10_000)

  const oldKey = crypto.randomBytes(16)
  const newKey = crypto.randomBytes(16)
  const frame = Buffer.from([0xf8, 0xff, 0xfe])
  const encOld = encryptFrame(oldKey, frame)
  const encNew = encryptFrame(newKey, frame)

  // While new key is still deriving (current === undefined), previous key still decrypts
  const derivingRing = { current: undefined, previous: oldKey, previousUntil: Date.now() + PREVIOUS_KEY_GRACE_MS }
  assert.deepEqual(decryptFrame(derivingRing, encOld), frame, 'previous key works while new key is deriving')

  // Once new key is ready, both new and old frames decrypt within the 10s grace period
  const activeRing = { current: newKey, previous: oldKey, previousUntil: Date.now() + PREVIOUS_KEY_GRACE_MS }
  assert.deepEqual(decryptFrame(activeRing, encNew), frame, 'current key decrypts')
  assert.deepEqual(decryptFrame(activeRing, encOld), frame, 'previous key decrypts within 10s')

  // After 10s expiry, old key is no longer accepted while new key still works
  t.mock.timers.tick(PREVIOUS_KEY_GRACE_MS)
  assert.deepEqual(decryptFrame(activeRing, encNew), frame, 'current key still decrypts after grace expiry')
  assert.throws(() => decryptFrame(activeRing, encOld), 'previous key rejected after 10s grace window')
})

// Golden vectors produced by livekit-client@2.26.3 (FrameCryptor.encodeFunction, ExternalE2EEKeyProvider defaults: sharedKey true, ratchetWindowSize 0)
// to lock wire-format compatibility without adding livekit-client to devDependencies
test('FrameDecryptor: deriveFrameKey and decryptFrameWithKeyIndex match livekit-client@2.26.3 golden wire-format vectors', async () => {
  const { deriveFrameKey, decryptFrameWithKeyIndex } = require('../dist/Fluxer/Voice/FrameDecryptor')
  const expectedPayload = Buffer.from('780102030405060708090a0b0c0d0e0f', 'hex')
  const vectors = [
    { keyIndex: 0, frame: '78dd5b6232a6c0bdb34e1e996ce6b33400d4eb54720c178bbb3696d759e9f75f11223344000003c0ffff047a0c00' },
    { keyIndex: 1, frame: '78dd48cdd11f3997eb2e4fc8283f995ef2612748d86a48465037fe766b130dbb1122334400000780ffff7e4f0c01' }
  ]

  const key = await deriveFrameKey('fluxer-e2ee-golden-vector-key-v1')
  assert.equal(key.toString('hex'), 'efb05dde3a3d404d975bf2120ea77616')

  for (const { keyIndex, frame } of vectors) {
    const decrypted = decryptFrameWithKeyIndex(key, Buffer.from(frame, 'hex'))
    assert.deepEqual(decrypted.payload, expectedPayload, `payload of the key index ${keyIndex} vector`)
    assert.equal(decrypted.keyIndex, keyIndex)
    assert.throws(() => decryptFrameWithKeyIndex(crypto.randomBytes(16), Buffer.from(frame, 'hex')), `wrong key rejected for the key index ${keyIndex} vector`)
  }
})

// Verifies first-five RTP debug logs keep header metadata and size without leaking any raw audio payload bytes
test('TrackReceiver: the first five packets of a track are logged at debug with header metadata and size, without payload bytes', { skip: skipOpus }, () => {
  const { TrackReceiver } = require('../dist/Fluxer/Voice/TrackReceiver')
  let onRtp
  const records = []
  new TrackReceiver(
    { ssrc: 1, codec: { mimeType: 'audio/opus', payloadType: 111 }, onReceiveRtp: { subscribe: (fn) => (onRtp = fn) } },
    { trackSid: 'T', connectionId: 'c', userId: 'u', participantSid: 'P', identity: 'x', source: 'MICROPHONE', muted: false },
    { storeBuffer: () => undefined },
    () => true,
    fakeLogger(records),
    () => undefined
  )
  const markerPayload = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0xca, 0xfe, 0xba, 0xbe])
  for (let i = 0; i < 7; i++) onRtp({ header: { timestamp: i * 960, payloadType: 111, padding: false, extension: true }, payload: markerPayload })
  const logged = records.filter(([level, message]) => level === 'debug' && message.includes('RTP #')).map(([, message]) => message)
  assert.equal(logged.length, 5)
  assert.equal(logged[0], 'Track c:T of u: RTP #1 pt=111 codec=audio/opus/111 padding=false extension=true size=8')
  assert.ok(!logged.join('\n').includes('head='), 'debug log must not include head= field')
  assert.ok(!logged.join('\n').includes('deadbeefcafebabe'), 'debug log must not leak payload hex')
})

test('TrackReceiver: out-of-order timestamp is not logged as a huge gap, and 32-bit rollover advances cleanly', { skip: skipOpus }, () => {
  const { TrackReceiver } = require('../dist/Fluxer/Voice/TrackReceiver')
  const encoder = new OpusEncoder(48000, 2)
  let onRtp
  const records = []
  new TrackReceiver(
    { ssrc: 1, onReceiveRtp: { subscribe: (fn) => (onRtp = fn) } },
    { trackSid: 'T', connectionId: 'c', userId: 'u', participantSid: 'P', identity: 'x', source: 'MICROPHONE', muted: false },
    { storeBuffer: () => undefined },
    () => true,
    fakeLogger(records),
    () => undefined
  )
  const frame = encoder.encode(tone(20))
  onRtp({ header: { timestamp: 9600 }, payload: frame })
  onRtp({ header: { timestamp: 8640 }, payload: frame })
  // 190 ms ahead of 9600 (below 200 ms threshold); would be 210 ms and log a false gap if lastTs moved backward to 8640
  onRtp({ header: { timestamp: 9600 + 48 * 190 }, payload: frame })
  assert.deepEqual(
    records.filter(([level, message]) => level === 'debug' && message.includes('gap')),
    []
  )

  // Legitimate 32-bit unsigned rollover: 0xFFFFFE00 -> 0x00000200 is a forward delta of 1024 samples (~21 ms), not a gap
  let onRolloverRtp
  const rolloverRecords = []
  new TrackReceiver(
    { ssrc: 2, onReceiveRtp: { subscribe: (fn) => (onRolloverRtp = fn) } },
    { trackSid: 'T2', connectionId: 'c', userId: 'u', participantSid: 'P', identity: 'x', source: 'MICROPHONE', muted: false },
    { storeBuffer: () => undefined },
    () => true,
    fakeLogger(rolloverRecords),
    () => undefined
  )
  onRolloverRtp({ header: { timestamp: 0xfffffe00 }, payload: frame })
  onRolloverRtp({ header: { timestamp: 0x00000200 }, payload: frame })
  assert.deepEqual(
    rolloverRecords.filter(([level, message]) => level === 'debug' && message.includes('gap')),
    []
  )
  // Advancing past 0x00000200 by 300 ms logs the expected 300 ms gap (proving lastTs advanced across rollover)
  onRolloverRtp({ header: { timestamp: 0x00000200 + 48 * 300 }, payload: frame })
  assert.deepEqual(
    rolloverRecords.filter(([level, message]) => level === 'debug' && message.includes('gap')),
    [['debug', 'Track c:T2 of u: RTP gap of 300 ms']]
  )
})

// Ensures Fluxer uploads read from disk asynchronously without blocking the event loop and propagate ENOENT
test('Fluxer.send: reads upload file asynchronously without calling readFileSync and rejects on ENOENT', async (t) => {
  const fs = require('node:fs')
  const { useTempCwd } = require('./helpers')
  const tmp = useTempCwd()
  t.after(() => tmp.cleanup())
  const { Fluxer } = require('../dist/Fluxer/Fluxer')
  const fluxer = new Fluxer({ id: 'main', enabled: true, origin: 'https://fluxer.example', botToken: 'fake-token', admins: [], logErrorsToAdmin: false, channels: [] })
  const sent = []
  fluxer.client = {
    isReady: () => true,
    channels: { send: async (channelId, body) => sent.push({ channelId, body }) }
  }
  const payload = Buffer.from([0x49, 0x44, 0x33, 0x05, 0x06])
  fs.writeFileSync('temp/clip.mp3', payload)
  const syncCalls = []
  const orig = fs.readFileSync
  t.mock.method(fs, 'readFileSync', (...args) => {
    syncCalls.push(args[0])
    return orig.apply(fs, args)
  })
  await fluxer.send('ch-1', 'caption', { name: 'clip.mp3', path: 'temp/clip.mp3' })
  assert.equal(syncCalls.includes('temp/clip.mp3'), false, 'Fluxer.send must not call readFileSync')
  assert.deepEqual(sent[0].body.files[0].data, payload)
  await assert.rejects(() => fluxer.send('ch-1', 'caption', { name: 'missing.mp3', path: 'temp/missing.mp3' }), { code: 'ENOENT' })
})

// Ensures tokens in error details are redacted before sending Fluxer admin DMs
test('Fluxer.sendAdminMessage: redacts tokens', async () => {
  const { registerSecret } = require('../dist/Shared/Redact')
  const fxToken = 'FakeFluxerTokenForAdminMessageRedactTest123'
  const tgToken = '123456789:AAFakeTelegramTokenForFluxerAdminTest0123'
  registerSecret(fxToken)
  const { Fluxer } = require('../dist/Fluxer/Fluxer')
  const fluxer = new Fluxer({ id: 'main', enabled: true, origin: 'https://fluxer.example', botToken: fxToken, admins: ['f-admin'], logErrorsToAdmin: true, channels: [] })
  const sent = []
  fluxer.client = {
    isReady: () => true,
    users: { fetch: async () => ({ createDM: async () => ({ send: async (text) => sent.push(text) }) }) }
  }
  await fluxer.sendAdminMessage(`err ${fxToken} bot${tgToken}`)
  assert.equal(sent.length, 1)
  assert.ok(!sent[0].includes(fxToken))
  assert.ok(!sent[0].includes(tgToken))
  assert.ok(sent[0].includes('[redacted]'))
})

const fluxerUndici = (() => {
  try {
    const core = require.resolve('@fluxerjs/core')
    const rest = require.resolve('@fluxerjs/rest', { paths: [core] })
    return { fetch: require(require.resolve('undici', { paths: [rest] })).fetch, resolved: true }
  } catch (error) {
    return { fetch: globalThis.fetch, resolved: false, reason: error instanceof Error ? error.message : String(error) }
  }
})()

// Pins @fluxerjs/rest's undici dependency behavior so cross-origin redirects never forward the Authorization header
test(
  fluxerUndici.resolved
    ? '@fluxerjs/rest undici: strips Authorization header on cross-origin 302 redirect'
    : 'fallback Node built-in fetch (could not resolve @fluxerjs/rest undici)',
  async (t) => {
    if (!fluxerUndici.resolved) {
      t.skip(`Could not resolve undici from @fluxerjs/rest: ${fluxerUndici.reason}`)
      return
    }
    const http = require('node:http')
    const listen = (s) => new Promise((resolve) => s.listen(0, '127.0.0.1', () => resolve(s.address().port)))
    const close = (s) => new Promise((resolve) => s.close(resolve))
    let receivedAuth = 'not-called'
    const serverB = http.createServer((req, res) => {
      receivedAuth = req.headers.authorization
      res.writeHead(200)
      res.end('ok')
    })
    const portB = await listen(serverB)
    t.after(() => close(serverB))
    const serverA = http.createServer((_req, res) => {
      res.writeHead(302, { location: `http://127.0.0.1:${portB}/target` })
      res.end()
    })
    const portA = await listen(serverA)
    t.after(() => close(serverA))
    const res = await fluxerUndici.fetch(`http://127.0.0.1:${portA}/start`, { headers: { authorization: 'Bot FakeFluxerSecretForRedirectTest' } })
    assert.equal(res.status, 200)
    assert.equal(receivedAuth, undefined)
  }
)

function setupFluxerRetry(t) {
  const { registerSecret } = require('../dist/Shared/Redact')
  const fxToken = 'FakeFluxerStartupSecretToken1234567890'
  const tgToken = '123456789:AAFakeTelegramTokenForFluxerStartTest0123'
  registerSecret(fxToken)
  const adminMessages = []
  const fakeDiscord = {
    getDMChannel: async () => ({ id: 'dm-1' }),
    createMessage: async (_id, text) => adminMessages.push(text)
  }
  const prevDiscord = app.discord
  const prevConfig = app.config
  app.config = {
    logging: { debug: false, raw: false },
    discord: { token: 'dc-token', channels: [], admins: ['admin-1'], logErrorsToAdmin: true },
    telegram: { token: tgToken, admins: [], logErrorsToAdmin: false, baseApiUrl: undefined },
    fluxer: []
  }
  app.discord = { client: fakeDiscord }
  const { Fluxer } = require('../dist/Fluxer/Fluxer')
  const fluxer = new Fluxer({ id: 'main', enabled: true, origin: 'https://fluxer.example', botToken: fxToken, admins: ['f-admin'], logErrorsToAdmin: true, channels: [] })
  t.after(async () => {
    await fluxer.disconnect()
    app.discord = prevDiscord
    app.config = prevConfig
  })
  return { fluxer, adminMessages, fxToken, tgToken }
}

async function flushMicrotasks(n = 10) {
  for (let i = 0; i < n; i++) await Promise.resolve()
}

// Verifies exponential startup retry (5s, 10s), single failure/recovery admin notifications, and token redaction
test('Fluxer.startWithRetry: backs off 5s then 10s, succeeds on 3rd attempt, notifies once on failure and recovery without tokens', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.mock.method(Math, 'random', () => 0.5)
  const { fluxer, adminMessages, fxToken, tgToken } = setupFluxerRetry(t)
  let calls = 0
  fluxer.start = async () => {
    calls++
    if (calls < 3) throw new Error(`connect failed with ${fxToken} and bot${tgToken}`)
  }
  const done = fluxer.startWithRetry()
  await flushMicrotasks()
  assert.equal(calls, 1)
  assert.equal(adminMessages.length, 1)
  assert.ok(!adminMessages[0].includes(fxToken))
  assert.ok(!adminMessages[0].includes(tgToken))
  t.mock.timers.tick(4999)
  await flushMicrotasks()
  assert.equal(calls, 1)
  t.mock.timers.tick(1)
  await flushMicrotasks()
  assert.equal(calls, 2)
  assert.equal(adminMessages.length, 1)
  t.mock.timers.tick(9999)
  await flushMicrotasks()
  assert.equal(calls, 2)
  t.mock.timers.tick(1)
  await done
  assert.equal(calls, 3)
  assert.equal(adminMessages.length, 2)
  assert.match(adminMessages[1], /Fluxer instance main connected/)
})

// Ensures disconnect() during startup backoff cancels the retry timer and stops further attempts
test('Fluxer.disconnect: aborts startWithRetry backoff with no leftover timers', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.mock.method(Math, 'random', () => 0.5)
  const { fluxer } = setupFluxerRetry(t)
  let calls = 0
  fluxer.start = async () => {
    calls++
    throw new Error('offline')
  }
  const done = fluxer.startWithRetry()
  await flushMicrotasks()
  assert.equal(calls, 1)
  await fluxer.disconnect()
  await done
  t.mock.timers.tick(10 * 60 * 1000)
  await flushMicrotasks()
  assert.equal(calls, 1)
})

// Prevents admin DM spam during prolonged outages by throttling repeat failure notices to once per 60 minutes
test('Fluxer.startWithRetry: re-notifies admin at most once per 60 minutes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.mock.method(Math, 'random', () => 0.5)
  const { fluxer, adminMessages } = setupFluxerRetry(t)
  fluxer.start = async () => {
    throw new Error('still down')
  }
  const done = fluxer.startWithRetry()
  await flushMicrotasks()
  assert.equal(adminMessages.length, 1)
  for (let i = 0; i < 12; i++) {
    t.mock.timers.tick(5 * 60 * 1000 - 10_000)
    await flushMicrotasks()
  }
  assert.equal(adminMessages.length, 1)
  t.mock.timers.tick(10 * 60 * 1000)
  await flushMicrotasks()
  assert.equal(adminMessages.length, 2)
  await fluxer.disconnect()
  await done
})
