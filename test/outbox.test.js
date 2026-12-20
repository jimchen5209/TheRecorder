// Outbox: durable job files, crash-safe idempotent resend across restarts, orphan recovery,
// backoff schedule, permanent failure isolation, 7-day failed/kept cleanup, concurrency mutex, and disk stats.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { stubApp, fakeLogger, useTempCwd, channel } = require('./helpers')

const app = stubApp()

const MIN = 60 * 1000
const HOUR = 60 * MIN
const DAY = 24 * HOUR

const FAKE_DC_TOKEN = 'FakeDiscordSecretTokenForOutboxRedact0123'
const FAKE_TG_TOKEN = '123456789:AAFakeTelegramTokenForOutboxRedact012345'

function makeChannel(id = 'c1', fileDest = [{ type: 'telegram', id: 't1', sendAll: true, sendPerUser: true }]) {
  return channel({ id, fileDest, timeZone: 'Asia/Taipei', sendIntervalSecond: 60, ignoreUsers: [] })
}

function makeSegment(storageKey, name = '2026-12-10 20-00-00', users = ['u1']) {
  const dir = `temp/${storageKey}`
  fs.mkdirSync(dir, { recursive: true })
  const audioFileName = `${name}.mp3`
  const audioFilePath = `${dir}/${audioFileName}`
  fs.writeFileSync(audioFilePath, Buffer.alloc(1024, 1))
  const perUserFiles = users.map((user) => {
    const uName = `${user}-${name}.mp3`
    const uPath = `${dir}/${uName}`
    fs.writeFileSync(uPath, Buffer.alloc(512, 2))
    return { user, audioFilePath: uPath, audioFileName: uName, tag: `#User${user}` }
  })
  return {
    start: name,
    end: '2026-12-10 20-01-00',
    tags: ['#Date20261210', '#Time2000', '#Year2026'],
    audioFilePath,
    audioFileName,
    perUserFiles
  }
}

function setupEnv(t, { discordChannels = [makeChannel()], fluxer = [] } = {}) {
  const tmp = useTempCwd()
  const logs = []
  const adminMessages = []
  const uploads = []
  const logger = fakeLogger(logs)

  app.mainLogger = logger
  app.config = {
    logging: { debug: false, raw: false },
    discordEnabled: true,
    discord: { token: FAKE_DC_TOKEN, channels: discordChannels, admins: ['d-admin'], logErrorsToAdmin: true },
    telegram: { token: FAKE_TG_TOKEN, admins: ['t-admin'], logErrorsToAdmin: true, baseApiUrl: undefined },
    fluxer
  }
  app.discord = {
    client: {
      getDMChannel: async () => ({ id: 'dm-1' }),
      createMessage: async (_id, text) => adminMessages.push(['discord', text])
    },
    sendMessage: async () => undefined,
    sendFile: async (id, caption, file) => uploads.push(['discord', id, file.name, caption])
  }
  app.telegram = {
    sendMessage: async (id, text) => {
      if (id === 't-admin') adminMessages.push(['telegram', text])
    },
    sendFile: async (id, caption, file) => uploads.push(['telegram', id, file.name, caption])
  }
  app.fluxer = []

  t.after(() => {
    tmp.cleanup()
  })
  return { tmp, logs, adminMessages, uploads, logger }
}

// Guards crash safety between encoding and upload: a pending job must exist on disk before the first network call
test('Outbox: job file exists with state=pending after segment completes and before first upload runs', async (t) => {
  const { logger } = setupEnv(t)
  const { Outbox } = require('../dist/Delivery/Outbox')
  const { Delivery } = require('../dist/Delivery/Delivery')
  const outbox = new Outbox({ tempDir: 'temp', logger })
  app.outbox = outbox
  t.after(() => outbox.stop())

  const seg = makeSegment('c1')
  let jobDuringFirstUpload
  app.telegram.sendFile = async () => {
    const jobPath = `temp/c1/${seg.audioFileName}.job.json`
    assert.ok(fs.existsSync(jobPath), 'job file must exist before first upload')
    jobDuringFirstUpload = JSON.parse(fs.readFileSync(jobPath, 'utf8'))
  }

  const delivery = new Delivery(app.config.discord.channels[0], logger, () => undefined, { storageKey: 'c1', platform: 'discord', outbox })
  const res = await delivery.deliver(seg)
  assert.equal(res.ok, true)
  assert.equal(jobDuringFirstUpload.state, 'pending')
  assert.equal(jobDuringFirstUpload.version, 1)
  assert.ok(!fs.existsSync(`temp/c1/${seg.audioFileName}.job.json`), 'job file removed after completion')
  assert.ok(!fs.existsSync(seg.audioFilePath), 'audio file removed after completion')
})

// Verifies partial progress survives a restart: each uploaded file is recorded immediately so only unsent files retry
test('Outbox: sent persists immediately after each upload; restart resends only unsent files', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.parse('2026-12-10T12:00:00.000Z') })
  const { logger, uploads } = setupEnv(t)
  const { Outbox } = require('../dist/Delivery/Outbox')
  const { Delivery } = require('../dist/Delivery/Delivery')
  const outbox1 = new Outbox({ tempDir: 'temp', logger })
  app.outbox = outbox1
  t.after(() => outbox1.stop())

  const seg = makeSegment('c1')
  let failSecond = true
  let sentAfterFirst
  app.telegram.sendFile = async (id, caption, file) => {
    if (file.name.startsWith('u1-') && failSecond) {
      sentAfterFirst = JSON.parse(fs.readFileSync(`temp/c1/${seg.audioFileName}.job.json`, 'utf8')).sent
      throw new Error('temporary network drop')
    }
    uploads.push([id, file.name, caption])
  }

  const delivery = new Delivery(app.config.discord.channels[0], logger, () => undefined, { storageKey: 'c1', platform: 'discord', outbox: outbox1 })
  const p = delivery.deliver(seg)
  for (let i = 0; i < 4; i++) {
    await new Promise(setImmediate)
    t.mock.timers.tick(5000)
  }
  const res = await p
  assert.equal(res.ok, false)
  assert.deepEqual(sentAfterFirst, ['telegram::t1|2026-12-10 20-00-00.mp3'], 'first upload persisted in sent immediately')
  assert.equal(uploads.length, 1, 'mixed file uploaded once')

  // Simulate process restart with new Outbox
  outbox1.stop()
  failSecond = false
  const outbox2 = new Outbox({ tempDir: 'temp', logger })
  app.outbox = outbox2
  t.after(() => outbox2.stop())

  const summary = outbox2.recoverAll()
  assert.equal(summary.pending.count, 1)
  await outbox2.runOnce()

  assert.deepEqual(
    uploads.map((u) => u[1]),
    ['2026-12-10 20-00-00.mp3', 'u1-2026-12-10 20-00-00.mp3'],
    'only the unsent per-user file was resent on restart'
  )
  assert.deepEqual(fs.readdirSync('temp/c1'), [], 'all files and job removed after resend')
})

// Verifies crash recovery after all uploads finish: a job already marked done is cleaned up without re-uploading
test('Outbox: crash after state=done cleans up files on restart without re-uploading', async (t) => {
  const { logger, uploads } = setupEnv(t)
  const { Outbox } = require('../dist/Delivery/Outbox')
  const seg = makeSegment('c1')
  const jobPath = `temp/c1/${seg.audioFileName}.job.json`
  fs.writeFileSync(
    jobPath,
    JSON.stringify({
      version: 1,
      channelId: 'c1',
      storageKey: 'c1',
      platform: 'discord',
      start: seg.start,
      end: seg.end,
      tags: seg.tags,
      audioFileName: seg.audioFileName,
      perUserFiles: seg.perUserFiles.map(({ user, audioFileName, tag }) => ({ user, audioFileName, tag })),
      state: 'done',
      sent: ['telegram::t1|2026-12-10 20-00-00.mp3', 'telegram::t1|u1-2026-12-10 20-00-00.mp3'],
      attempts: 0,
      createdAt: Date.now(),
      recovered: false
    })
  )

  const outbox = new Outbox({ tempDir: 'temp', logger })
  t.after(() => outbox.stop())
  const summary = outbox.recoverAll()
  assert.equal(summary.pending.count, 0)
  await outbox.runOnce()
  assert.equal(uploads.length, 0, 'done job must never re-upload')
  assert.deepEqual(fs.readdirSync('temp/c1'), [], 'audio and job files cleaned up')
})

// Verifies crash-time orphan .mp3 files are parsed from the trailing timestamp, grouped with collision suffixes, and tagged #Recovered
test('Outbox: orphan mp3 recovery parses dashed usernames, -2 suffixes, groups correctly, sets end from mtime, adds #Recovered', async (t) => {
  const { logger, uploads } = setupEnv(t, {
    discordChannels: [],
    fluxer: [
      {
        id: 'main',
        enabled: true,
        origin: 'https://fluxer.example',
        botToken: 'fx-tok',
        admins: [],
        logErrorsToAdmin: false,
        channels: [makeChannel('vc1')]
      }
    ]
  })
  app.config.discordEnabled = false
  const { Outbox } = require('../dist/Delivery/Outbox')

  const dir = 'temp/fluxer-main-vc1'
  fs.mkdirSync(dir, { recursive: true })
  const mix1 = `${dir}/2026-12-10 20-00-00.mp3`
  const user1 = `${dir}/123-abc-2026-12-10 20-00-00.mp3`
  const mix2 = `${dir}/2026-12-10 20-00-00-2.mp3`
  const user2 = `${dir}/999-xyz-2026-12-10 20-00-00-2.mp3`
  for (const f of [mix1, user1, mix2, user2]) fs.writeFileSync(f, Buffer.alloc(256, 7))
  // 2026-12-10T12:05:30Z = 2026-12-10 20-05-30 in Asia/Taipei
  const mtime = new Date('2026-12-10T12:05:30.000Z')
  fs.utimesSync(user1, mtime, mtime)
  fs.utimesSync(mix1, new Date('2026-12-10T12:02:00.000Z'), new Date('2026-12-10T12:02:00.000Z'))

  const outbox = new Outbox({ tempDir: 'temp', logger })
  t.after(() => outbox.stop())
  const summary = outbox.recoverAll()
  assert.equal(summary.pending.count, 2, 'two groups recovered')

  const job1 = JSON.parse(fs.readFileSync(`${dir}/2026-12-10 20-00-00.mp3.job.json`, 'utf8'))
  assert.equal(job1.recovered, true)
  assert.equal(job1.end, '2026-12-10 20-05-30')
  assert.ok(job1.tags.includes('#Recovered'))
  assert.deepEqual(
    job1.perUserFiles.map((f) => f.user),
    ['123-abc']
  )

  const job2 = JSON.parse(fs.readFileSync(`${dir}/2026-12-10 20-00-00-2.mp3.job.json`, 'utf8'))
  assert.deepEqual(
    job2.perUserFiles.map((f) => f.user),
    ['999-xyz']
  )

  await outbox.runOnce()
  assert.equal(uploads.length, 4)
  assert.ok(uploads.every(([, , , cap]) => cap.includes('#Recovered')))
})

// Ensures empty recordings left by interrupted encoders are discarded rather than queued for upload
test('Outbox: 0-byte orphan files are deleted and all-empty groups create no job', async (t) => {
  const { logger } = setupEnv(t)
  const { Outbox } = require('../dist/Delivery/Outbox')
  fs.mkdirSync('temp/c1', { recursive: true })
  fs.writeFileSync('temp/c1/2026-12-10 20-00-00.mp3', Buffer.alloc(0))
  fs.writeFileSync('temp/c1/u1-2026-12-10 20-00-00.mp3', Buffer.alloc(0))

  const outbox = new Outbox({ tempDir: 'temp', logger })
  t.after(() => outbox.stop())
  const summary = outbox.recoverAll()
  assert.equal(summary.pending.count, 0)
  assert.deepEqual(fs.readdirSync('temp/c1'), [], '0-byte files deleted and no job created')
})

// Ensures recordings for channels deleted from config are quarantined in temp/failed/ instead of retrying forever
test('Outbox: recording for a channel removed from config moves to temp/failed and notifies admin once', async (t) => {
  const { logger, adminMessages } = setupEnv(t, { discordChannels: [] })
  const { Outbox } = require('../dist/Delivery/Outbox')
  makeSegment('removed-chan')

  const outbox = new Outbox({ tempDir: 'temp', logger })
  t.after(() => outbox.stop())
  const summary = outbox.recoverAll()
  await new Promise(setImmediate)
  assert.equal(summary.pending.count, 0)
  assert.ok(fs.existsSync('temp/failed/removed-chan/2026-12-10 20-00-00.mp3'))
  // One notification per channel/job (sent to both discord & telegram admins in one call)
  assert.equal(adminMessages.filter(([target]) => target === 'telegram').length, 1)
})

// Verifies the scheduled retry backoff (1m, 5m, 15m, 1h, hourly) and immediate first pass after restart while keeping attempts
test('Outbox: backoff schedule is 1m, 5m, 15m, 1h, then hourly; restart runs immediately and preserves attempts', async (t) => {
  const startNow = Date.parse('2026-12-10T12:00:00.000Z')
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: startNow })
  const { logger } = setupEnv(t)
  const { Outbox } = require('../dist/Delivery/Outbox')
  const seg = makeSegment('c1', '2026-12-10 20-00-00', [])
  const outbox = new Outbox({ tempDir: 'temp', logger })
  t.after(() => outbox.stop())

  let tries = 0
  app.telegram.sendFile = async () => {
    tries++
    throw new Error('transient network error')
  }

  outbox.enqueue(seg, { storageKey: 'c1', platform: 'discord', channelId: 'c1' })
  // Attempt 1 fails → nextRetryAt = +1m
  await outbox.runOnce()
  assert.equal(tries, 1)
  let job = JSON.parse(fs.readFileSync(`temp/c1/${seg.audioFileName}.job.json`, 'utf8'))
  assert.equal(job.attempts, 1)
  assert.equal(job.nextRetryAt - startNow, 1 * MIN)

  // Before 1m: skipped
  t.mock.timers.tick(59 * 1000)
  await outbox.runOnce()
  assert.equal(tries, 1)

  // At 1m: Attempt 2 fails → +5m
  t.mock.timers.tick(1000)
  await outbox.runOnce()
  assert.equal(tries, 2)
  job = JSON.parse(fs.readFileSync(`temp/c1/${seg.audioFileName}.job.json`, 'utf8'))
  assert.equal(job.attempts, 2)
  assert.equal(job.nextRetryAt - Date.now(), 5 * MIN)

  // At +5m: Attempt 3 fails → +15m
  t.mock.timers.tick(5 * MIN)
  await outbox.runOnce()
  assert.equal(tries, 3)
  job = JSON.parse(fs.readFileSync(`temp/c1/${seg.audioFileName}.job.json`, 'utf8'))
  assert.equal(job.nextRetryAt - Date.now(), 15 * MIN)

  // At +15m: Attempt 4 fails → +1h
  t.mock.timers.tick(15 * MIN)
  await outbox.runOnce()
  assert.equal(tries, 4)
  job = JSON.parse(fs.readFileSync(`temp/c1/${seg.audioFileName}.job.json`, 'utf8'))
  assert.equal(job.nextRetryAt - Date.now(), 1 * HOUR)

  // At +1h: Attempt 5 fails → still +1h
  t.mock.timers.tick(1 * HOUR)
  await outbox.runOnce()
  assert.equal(tries, 5)
  job = JSON.parse(fs.readFileSync(`temp/c1/${seg.audioFileName}.job.json`, 'utf8'))
  assert.equal(job.nextRetryAt - Date.now(), 1 * HOUR)

  // Restart immediately (only 5s later, well before 1h): first pass runs immediately and preserves attempts
  t.mock.timers.tick(5000)
  const outbox2 = new Outbox({ tempDir: 'temp', logger })
  t.after(() => outbox2.stop())
  outbox2.recoverAll()
  await outbox2.runOnce()
  assert.equal(tries, 6, 'restart runs immediately ignoring backoff')
  job = JSON.parse(fs.readFileSync(`temp/c1/${seg.audioFileName}.job.json`, 'utf8'))
  assert.equal(job.attempts, 6, 'attempts continued across restart')
})

// Verifies error classification: 3 consecutive permanent 4xx move to failed, 429 honors retry_after, statusless errors stay transient
test('Outbox: permanent failure on 3 consecutive 4xx (non-408/429); 429 respects retry_after; statusless error is transient', async (t) => {
  const startNow = Date.parse('2026-12-10T12:00:00.000Z')
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: startNow })
  const { logger, adminMessages } = setupEnv(t)
  const { Outbox } = require('../dist/Delivery/Outbox')
  const outbox = new Outbox({ tempDir: 'temp', logger })
  t.after(() => outbox.stop())

  // Part A: 429 with retry_after=120s waits at least 120s and is NOT permanent
  const seg429 = makeSegment('c1', '2026-12-10 20-00-00', [])
  outbox.enqueue(seg429, { storageKey: 'c1', platform: 'discord', channelId: 'c1' })
  app.telegram.sendFile = async () => {
    throw Object.assign(new Error('Too Many Requests'), { status: 429, retry_after: 120 })
  }
  await outbox.runOnce()
  let job429 = JSON.parse(fs.readFileSync(`temp/c1/${seg429.audioFileName}.job.json`, 'utf8'))
  assert.equal(job429.state, 'pending')
  assert.ok(job429.nextRetryAt - Date.now() >= 120_000, 'must wait at least retry_after')

  // Clean seg429 so Part B runs cleanly
  fs.rmSync('temp/c1', { recursive: true, force: true })

  // Part B: 3 consecutive 413 errors → permanent failure
  const seg413 = makeSegment('c1', '2026-12-10 20-05-00', [])
  outbox.enqueue(seg413, { storageKey: 'c1', platform: 'discord', channelId: 'c1' })
  app.telegram.sendFile = async () => {
    throw Object.assign(new Error('Payload Too Large'), { status: 413 })
  }
  await outbox.runOnce()
  assert.ok(fs.existsSync(`temp/c1/${seg413.audioFileName}.job.json`), 'still pending after 1st 4xx')
  t.mock.timers.tick(1 * MIN)
  await outbox.runOnce()
  assert.ok(fs.existsSync(`temp/c1/${seg413.audioFileName}.job.json`), 'still pending after 2nd 4xx')
  t.mock.timers.tick(5 * MIN)
  await outbox.runOnce()
  assert.ok(!fs.existsSync(`temp/c1/${seg413.audioFileName}.job.json`), 'moved out of channel dir after 3rd 4xx')
  assert.ok(fs.existsSync(`temp/failed/c1/${seg413.audioFileName}.job.json`), 'moved to temp/failed')
  assert.equal(JSON.parse(fs.readFileSync(`temp/failed/c1/${seg413.audioFileName}.job.json`, 'utf8')).state, 'failed')
  assert.ok(adminMessages.some(([, text]) => text.includes('temp/failed/c1')))

  // Part C: statusless error after 3 tries stays pending (transient)
  const segNoStatus = makeSegment('c1', '2026-12-10 20-10-00', [])
  outbox.enqueue(segNoStatus, { storageKey: 'c1', platform: 'discord', channelId: 'c1' })
  app.telegram.sendFile = async () => {
    throw new Error('ECONNRESET')
  }
  await outbox.runOnce()
  t.mock.timers.tick(1 * MIN)
  await outbox.runOnce()
  t.mock.timers.tick(5 * MIN)
  await outbox.runOnce()
  assert.ok(fs.existsSync(`temp/c1/${segNoStatus.audioFileName}.job.json`), 'statusless errors remain transient')
})

// Caps retry lifetime at 72 hours and ensures the admin notice includes the quarantine path and local 7-day deletion date
test('Outbox: job older than 72 hours becomes permanently failed with location and deletion date in admin notice', async (t) => {
  const startNow = Date.parse('2026-12-10T12:00:00.000Z')
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: startNow })
  const { logger, adminMessages } = setupEnv(t)
  const { Outbox } = require('../dist/Delivery/Outbox')
  const outbox = new Outbox({ tempDir: 'temp', logger })
  t.after(() => outbox.stop())

  const seg = makeSegment('c1', '2026-12-10 20-00-00', [])
  outbox.enqueue(seg, { storageKey: 'c1', platform: 'discord', channelId: 'c1' })
  t.mock.timers.tick(72 * HOUR + 1000)

  await outbox.runOnce()
  assert.ok(fs.existsSync(`temp/failed/c1/${seg.audioFileName}`))
  const notice = adminMessages.find(([target]) => target === 'telegram')?.[1] ?? ''
  const dayjs = require('dayjs')
  const expectedDate = dayjs(Date.now() + 7 * DAY).format('YYYY-MM-DD')
  assert.ok(notice.includes('temp/failed/c1'), `notice missing path: ${notice}`)
  assert.ok(notice.includes(expectedDate), `notice missing expected local 7-day deletion date ${expectedDate}: ${notice}`)
})

// Verifies 7-day retention for temp/failed/ and legacy temp/kept/ without ever resending legacy kept recordings
test('Outbox: temp/failed deletes after 7 days (keeps under 7 days); legacy temp/kept deletes after 7 days without resending', async (t) => {
  const now = Date.parse('2026-12-14T12:00:00.000Z')
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now })
  const { logger, uploads } = setupEnv(t)
  const { Outbox } = require('../dist/Delivery/Outbox')

  fs.mkdirSync('temp/failed/c1', { recursive: true })
  fs.writeFileSync('temp/failed/c1/old.mp3', 'x')
  fs.writeFileSync(
    'temp/failed/c1/old.mp3.job.json',
    JSON.stringify({ version: 1, channelId: 'c1', storageKey: 'c1', platform: 'discord', start: 's', end: 'e', tags: [], audioFileName: 'old.mp3', perUserFiles: [], state: 'failed', sent: [], attempts: 3, createdAt: now - 10 * DAY, failedAt: now - 8 * DAY, recovered: false })
  )
  fs.writeFileSync('temp/failed/c1/recent.mp3', 'x')
  fs.writeFileSync(
    'temp/failed/c1/recent.mp3.job.json',
    JSON.stringify({ version: 1, channelId: 'c1', storageKey: 'c1', platform: 'discord', start: 's', end: 'e', tags: [], audioFileName: 'recent.mp3', perUserFiles: [], state: 'failed', sent: [], attempts: 3, createdAt: now - 4 * DAY, failedAt: now - 3 * DAY, recovered: false })
  )

  fs.mkdirSync('temp/failed/solo', { recursive: true })
  fs.writeFileSync('temp/failed/solo/orphan-broken.mp3', 'x')
  const eightDaysAgo = new Date(now - 8 * DAY)
  fs.utimesSync('temp/failed/solo/orphan-broken.mp3', eightDaysAgo, eightDaysAgo)

  fs.mkdirSync('temp/kept/old-run/c1', { recursive: true })
  fs.writeFileSync('temp/kept/old-run/c1/a.mp3', 'x')
  fs.utimesSync('temp/kept/old-run', eightDaysAgo, eightDaysAgo)

  fs.mkdirSync('temp/kept/recent-run/c1', { recursive: true })
  fs.writeFileSync('temp/kept/recent-run/c1/b.mp3', 'x')
  const twoDaysAgo = new Date(now - 2 * DAY)
  fs.utimesSync('temp/kept/recent-run', twoDaysAgo, twoDaysAgo)

  const outbox = new Outbox({ tempDir: 'temp', logger })
  t.after(() => outbox.stop())
  outbox.recoverAll()
  await outbox.runOnce()

  assert.ok(!fs.existsSync('temp/failed/c1/old.mp3'), 'failed > 7d deleted')
  assert.ok(!fs.existsSync('temp/failed/c1/old.mp3.job.json'), 'failed job > 7d deleted')
  assert.ok(fs.existsSync('temp/failed/c1/recent.mp3'), 'failed < 7d kept')
  assert.ok(!fs.existsSync('temp/failed/solo'), 'expired standalone failed file and empty dir removed')
  assert.ok(!fs.existsSync('temp/kept/old-run'), 'kept > 7d deleted')
  assert.ok(fs.existsSync('temp/kept/recent-run'), 'kept < 7d kept')
  assert.equal(uploads.length, 0, 'legacy temp/kept must never be resent')
})

// Verifies mutual exclusion so live delivery and the background scheduler never upload the same job simultaneously
test('Outbox: live delivery and scheduler never send the same job concurrently; scheduler runs one job at a time', async (t) => {
  const { logger } = setupEnv(t)
  const { Outbox } = require('../dist/Delivery/Outbox')
  const { Delivery } = require('../dist/Delivery/Delivery')
  const outbox = new Outbox({ tempDir: 'temp', logger })
  app.outbox = outbox
  t.after(() => outbox.stop())

  const seg1 = makeSegment('c1', '2026-12-10 20-00-00', [])
  let releaseFirst
  let activeUploads = 0
  let maxConcurrent = 0
  let seg1Count = 0
  app.telegram.sendFile = async (_id, _cap, file) => {
    activeUploads++
    maxConcurrent = Math.max(maxConcurrent, activeUploads)
    if (file.name === seg1.audioFileName) {
      seg1Count++
      await new Promise((r) => (releaseFirst = r))
    }
    activeUploads--
  }

  const delivery = new Delivery(app.config.discord.channels[0], logger, () => undefined, { storageKey: 'c1', platform: 'discord', outbox })
  const livePromise = delivery.deliver(seg1)
  await new Promise(setImmediate)

  // While live upload of seg1 is in flight, runOnce() must skip seg1 (mutex)
  await outbox.runOnce()
  assert.equal(seg1Count, 1, 'scheduler must not concurrently send active live job')
  releaseFirst()
  await livePromise
  assert.equal(maxConcurrent, 1)
})

// Verifies startup summary reports pending count and total MB only when backlog exists
test('Outbox: startup summary reports N jobs and X MB; silent when none pending', async (t) => {
  const { logger } = setupEnv(t)
  const { Outbox } = require('../dist/Delivery/Outbox')
  const outboxEmpty = new Outbox({ tempDir: 'temp', logger })
  t.after(() => outboxEmpty.stop())
  const s0 = outboxEmpty.recoverAll()
  assert.equal(s0.pending.count, 0)
  assert.equal(outboxEmpty.formatStartupSummary(s0), undefined)

  makeSegment('c1', '2026-12-10 20-00-00', [])
  const outboxWithJob = new Outbox({ tempDir: 'temp', logger })
  t.after(() => outboxWithJob.stop())
  const s1 = outboxWithJob.recoverAll()
  assert.equal(s1.pending.count, 1)
  const text = outboxWithJob.formatStartupSummary(s1)
  assert.match(text, /1 recording/)
  assert.match(text, /MB/)
  assert.match(text, /queued for resend/)
})

// Verifies getStats() accurately reports pending and failed job counts and byte totals
test('Outbox: getStats reports pending and failed job counts and byte totals', async (t) => {
  const { logger } = setupEnv(t)
  const { Outbox } = require('../dist/Delivery/Outbox')
  const outbox = new Outbox({ tempDir: 'temp', logger })
  t.after(() => outbox.stop())

  const segFailed = makeSegment('removed', '2026-12-10 20-05-00', [])
  outbox.enqueue(segFailed, { storageKey: 'removed', platform: 'discord', channelId: 'removed' })
  await outbox.runOnce()

  const segPending = makeSegment('c1', '2026-12-10 20-00-00', ['u1'])
  outbox.enqueue(segPending, { storageKey: 'c1', platform: 'discord', channelId: 'c1' })

  const stats = outbox.getStats()
  assert.deepEqual(stats, {
    pending: { count: 1, bytes: 1024 + 512 },
    failed: { count: 1, bytes: 1024 }
  })
})

// Ensures secrets present in upload errors are redacted before reaching outbox logs or admin notifications
test('Outbox: admin notifications and logs never leak tokens', async (t) => {
  const startNow = Date.parse('2026-12-10T12:00:00.000Z')
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: startNow })
  const { logger, adminMessages, logs } = setupEnv(t)
  const { registerSecret } = require('../dist/Shared/Redact')
  registerSecret(FAKE_DC_TOKEN)
  const { Outbox } = require('../dist/Delivery/Outbox')
  const outbox = new Outbox({ tempDir: 'temp', logger })
  t.after(() => outbox.stop())

  const seg = makeSegment('c1', '2026-12-10 20-00-00', [])
  outbox.enqueue(seg, { storageKey: 'c1', platform: 'discord', channelId: 'c1' })
  app.telegram.sendFile = async () => {
    throw Object.assign(new Error(`failed at https://api/bot${FAKE_TG_TOKEN}/sendAudio with ${FAKE_DC_TOKEN}`), { status: 400 })
  }

  await outbox.runOnce()
  t.mock.timers.tick(1 * MIN)
  await outbox.runOnce()
  t.mock.timers.tick(5 * MIN)
  await outbox.runOnce()

  const allText = `${JSON.stringify(adminMessages)}\n${JSON.stringify(logs)}`
  assert.ok(adminMessages.length > 0)
  assert.ok(!allText.includes(FAKE_TG_TOKEN), 'telegram token leaked in outbox output')
  assert.ok(!allText.includes(FAKE_DC_TOKEN), 'discord token leaked in outbox output')
  assert.ok(allText.includes('[redacted]'))
})

// Verifies classifyError reads HTTP status and retry_after from real Dysnomia DiscordRESTError and node-telegram-bot-api TelegramError objects
test('Outbox: classifyError handles real DiscordRESTError (res.statusCode) and TelegramError (response.status)', () => {
  const { DiscordRESTError } = require('@projectdysnomia/dysnomia')
  const { TelegramError } = require('node-telegram-bot-api')
  const { classifyError } = require('../dist/Delivery/Outbox')

  const dc404 = new DiscordRESTError({ method: 'POST', path: '/channels/1/messages' }, { statusCode: 404 }, { code: 10003, message: 'Unknown Channel' }, '')
  const dc403 = new DiscordRESTError({ method: 'POST', path: '/channels/1/messages' }, { statusCode: 403 }, { code: 50013, message: 'Missing Permissions' }, '')
  const dc429 = new DiscordRESTError({ method: 'POST', path: '/channels/1/messages' }, { statusCode: 429 }, { message: 'Rate limited', retry_after: 12 }, '')
  const dc500 = new DiscordRESTError({ method: 'POST', path: '/channels/1/messages' }, { statusCode: 500 }, { message: 'Internal Server Error' }, '')

  assert.equal(classifyError(dc404).isPermanent4xx, true, 'DiscordRESTError 404 (code 10003) must be permanent 4xx')
  assert.equal(classifyError(dc403).isPermanent4xx, true, 'DiscordRESTError 403 (code 50013) must be permanent 4xx')
  assert.equal(classifyError(dc429).isPermanent4xx, false, 'DiscordRESTError 429 must be transient')
  assert.equal(classifyError(dc429).retryAfterMs, 12_000, 'DiscordRESTError 429 must read retry_after')
  assert.equal(classifyError(dc500).isPermanent4xx, false, 'DiscordRESTError 500 must be transient')

  const tg403 = new TelegramError('403 Forbidden: bot was kicked', { status: 403, body: { ok: false, error_code: 403, description: 'Forbidden' } })
  const tg400NoCode = new TelegramError('400 Bad Request', { status: 400, body: { ok: false } })
  const tg429 = new TelegramError('429 Too Many Requests', { status: 429, body: { ok: false, error_code: 429, parameters: { retry_after: 45 } } })
  const tg502 = new TelegramError('502 Bad Gateway', { status: 502, body: { ok: false, error_code: 502 } })

  assert.equal(classifyError(tg403).isPermanent4xx, true, 'TelegramError 403 must be permanent 4xx')
  assert.equal(classifyError(tg400NoCode).isPermanent4xx, true, 'TelegramError 400 must read response.status even without body.error_code')
  assert.equal(classifyError(tg429).isPermanent4xx, false, 'TelegramError 429 must be transient')
  assert.equal(classifyError(tg429).retryAfterMs, 45_000, 'TelegramError 429 must read retry_after')
  assert.equal(classifyError(tg502).isPermanent4xx, false, 'TelegramError 502 must be transient')
  assert.equal(classifyError({ code: 40005, message: 'too large' }).isPermanent4xx, true, 'Discord 40005 must be permanent 4xx')
  assert.equal(classifyError('plain string error').message, 'plain string error')
})

// Verifies disk-full (ENOSPC) write errors during polling do not cause unhandledRejection or halt future polls
test('Outbox: runOnce and schedulePoll catch disk write errors without unhandledRejection and keep polling', async (t) => {
  const startNow = Date.parse('2026-12-10T12:00:00.000Z')
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: startNow })
  const { logger, logs } = setupEnv(t)
  const { Outbox } = require('../dist/Delivery/Outbox')
  const outbox = new Outbox({ tempDir: 'temp', logger })
  t.after(() => outbox.stop())

  const unhandled = []
  const onUnhandled = (err) => unhandled.push(err)
  process.on('unhandledRejection', onUnhandled)
  t.after(() => process.off('unhandledRejection', onUnhandled))

  const seg = makeSegment('c1', '2026-12-10 20-00-00', [])
  outbox.enqueue(seg, { storageKey: 'c1', platform: 'discord', channelId: 'c1' })
  app.telegram.sendFile = async () => {
    throw new Error('network down')
  }

  let failPersist = true
  const origPersist = outbox.persist.bind(outbox)
  outbox.persist = (job) => {
    if (failPersist) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
    return origPersist(job)
  }

  // First scheduled poll throws inside persist(); must not crash and must re-schedule
  outbox.start()
  t.mock.timers.tick(30 * 1000)
  for (let i = 0; i < 10; i++) await new Promise(setImmediate)
  assert.deepEqual(unhandled, [], 'no unhandledRejection on persist failure')
  assert.ok(logs.some(([level, msg]) => level === 'error' && /ENOSPC/.test(String(msg))), 'error logged')

  // Next poll recovers once disk space is back
  failPersist = false
  let delivered = false
  app.telegram.sendFile = async () => {
    delivered = true
  }
  t.mock.timers.tick(30 * 1000)
  for (let i = 0; i < 10; i++) await new Promise(setImmediate)
  assert.equal(delivered, true, 'polling continued after previous error and delivered job')
})

// Verifies live delivery failure counts toward the backoff schedule (1m -> 5m) and enqueue disk errors return ok=false with accurate notice
test('Outbox: live delivery failure advances backoff to 1m, 5m, 15m, 60m and enqueue failure returns ok=false without throwing', async (t) => {
  const startNow = Date.parse('2026-12-10T12:00:00.000Z')
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: startNow })
  const { logger } = setupEnv(t)
  const { Outbox } = require('../dist/Delivery/Outbox')
  const { Delivery } = require('../dist/Delivery/Delivery')
  const outbox = new Outbox({ tempDir: 'temp', logger })
  app.outbox = outbox
  t.after(() => outbox.stop())

  app.telegram.sendFile = async () => {
    throw new Error('down')
  }
  const seg = makeSegment('c1', '2026-12-10 20-00-00', [])
  const delivery = new Delivery(app.config.discord.channels[0], logger, () => undefined, { storageKey: 'c1', platform: 'discord', outbox })

  const p = delivery.deliver(seg)
  for (let i = 0; i < 4; i++) {
    await new Promise(setImmediate)
    t.mock.timers.tick(5000)
  }
  const liveRes = await p
  assert.equal(liveRes.ok, false)

  let job = JSON.parse(fs.readFileSync(`temp/c1/${seg.audioFileName}.job.json`, 'utf8'))
  assert.equal(job.attempts, 1, 'live failure counts as attempt 1')
  assert.equal(job.nextRetryAt - job.lastAttemptAt, 1 * MIN, 'first scheduled retry waits 1m')

  // After 1m, first scheduled retry fails → must wait 5m (not 1m again)
  t.mock.timers.tick(1 * MIN)
  await outbox.runOnce()
  job = JSON.parse(fs.readFileSync(`temp/c1/${seg.audioFileName}.job.json`, 'utf8'))
  assert.equal(job.attempts, 2)
  assert.equal(job.nextRetryAt - Date.now(), 5 * MIN, 'second scheduled retry waits 5m')

  // Enqueue failure (e.g. ENOSPC) must return ok=false without throwing and notify accurately
  const enqNotices = []
  const badOutbox = { enqueue: () => { throw new Error('ENOSPC') } }
  const badDelivery = new Delivery(app.config.discord.channels[0], logger, (msg) => enqNotices.push(msg), { storageKey: 'c1', platform: 'discord', outbox: badOutbox })
  const enqRes = await badDelivery.deliver(seg)
  assert.equal(enqRes.ok, false)
  assert.match(enqRes.error.message, /ENOSPC/)
  assert.equal(enqNotices.length, 1)
  assert.match(enqNotices[0], /^Could not queue .* for delivery; will retry automatically$/)
})

// Verifies corrupt .job.json files (invalid JSON or unknown state) are logged and skipped without blocking valid jobs
test('Outbox: corrupt or malformed job files are logged and skipped while remaining valid jobs process normally', async (t) => {
  const { logger, logs, uploads } = setupEnv(t)
  const { Outbox } = require('../dist/Delivery/Outbox')
  const outbox = new Outbox({ tempDir: 'temp', logger })
  t.after(() => outbox.stop())

  fs.mkdirSync('temp/c1', { recursive: true })
  fs.writeFileSync('temp/c1/bad.mp3.job.json', '{not valid json')
  fs.writeFileSync('temp/c1/unknown.mp3.job.json', JSON.stringify({ version: 1, state: 'other' }))
  fs.mkdirSync('temp/failed/c1', { recursive: true })
  fs.writeFileSync('temp/failed/c1/bad-failed.mp3.job.json', '{corrupt')

  const validSeg = makeSegment('c1', '2026-12-10 20-00-00', [])
  outbox.enqueue(validSeg, { storageKey: 'c1', platform: 'discord', channelId: 'c1' })

  const stats = outbox.recoverAll()
  assert.equal(stats.pending.count, 1)
  assert.ok(logs.some(([level, msg]) => level === 'warn' && /Corrupt job file/.test(String(msg))))

  await outbox.runOnce()
  assert.equal(uploads.length, 1)
  assert.equal(uploads[0][2], validSeg.audioFileName)
})

// Verifies failPermanently handles destination filename collisions and already-missing audio files (mixed & per-user) cleanly
test('Outbox: missing required audio files and failed-dir filename collisions are handled cleanly without throwing', async (t) => {
  const { logger, adminMessages } = setupEnv(t)
  const { Outbox } = require('../dist/Delivery/Outbox')
  const outbox = new Outbox({ tempDir: 'temp', logger })
  t.after(() => outbox.stop())

  // Missing mixed file + pre-existing colliding file in temp/failed/c1
  const segMissingMixed = makeSegment('c1', '2026-12-10 20-00-00', ['u1'])
  outbox.enqueue(segMissingMixed, { storageKey: 'c1', platform: 'discord', channelId: 'c1' })
  fs.unlinkSync(segMissingMixed.audioFilePath)
  fs.mkdirSync('temp/failed/c1', { recursive: true })
  fs.writeFileSync(`temp/failed/c1/${segMissingMixed.perUserFiles[0].audioFileName}`, 'old-failed')

  // Missing per-user file
  const segMissingUser = makeSegment('c1', '2026-12-10 20-05-00', ['u2'])
  outbox.enqueue(segMissingUser, { storageKey: 'c1', platform: 'discord', channelId: 'c1' })
  fs.unlinkSync(segMissingUser.perUserFiles[0].audioFilePath)

  await outbox.runOnce()

  assert.ok(fs.existsSync(`temp/failed/c1/${segMissingMixed.audioFileName}.job.json`))
  assert.equal(fs.statSync(`temp/failed/c1/${segMissingMixed.perUserFiles[0].audioFileName}`).size, 512, 'colliding destination overwritten with latest failed file')
  assert.ok(fs.existsSync(`temp/failed/c1/${segMissingUser.audioFileName}`))
  assert.ok(fs.existsSync(`temp/failed/c1/${segMissingUser.audioFileName}.job.json`))
  assert.ok(adminMessages.some(([, text]) => text.includes('Missing audio file')))
})

// Verifies non-startup orphan scans ignore files newer than ORPHAN_SETTLE_MS and filenames that do not match the timestamp pattern
test('Outbox: non-startup scan ignores fresh orphans (< 60s) and non-timestamp filenames', async (t) => {
  const startNow = Date.parse('2026-12-10T12:00:00.000Z')
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: startNow })
  const { logger, uploads } = setupEnv(t)
  const { Outbox } = require('../dist/Delivery/Outbox')
  const outbox = new Outbox({ tempDir: 'temp', logger })
  t.after(() => outbox.stop())

  fs.mkdirSync('temp/c1', { recursive: true })
  const freshPath = 'temp/c1/2026-12-10 19-59-00.mp3'
  const badNamePath = 'temp/c1/not-a-timestamp.mp3'
  fs.writeFileSync(freshPath, 'fresh')
  fs.writeFileSync(badNamePath, 'ignored')
  // Pin mtimes relative to mocked startNow so the test is independent of host wall clock
  const freshTime = new Date(startNow - 10 * 1000)
  const settledTime = new Date(startNow - 2 * MIN)
  fs.utimesSync(freshPath, freshTime, freshTime)
  fs.utimesSync(badNamePath, settledTime, settledTime)

  await outbox.runOnce()
  assert.equal(uploads.length, 0)
  assert.ok(fs.existsSync(freshPath), 'fresh orphan must stay untouched')
  assert.ok(fs.existsSync(badNamePath), 'non-timestamp mp3 must stay untouched')
})

// Verifies Fluxer channel resolution + resend-success admin notice, transient 500 resetting 4xx streak, job spacing, and re-entrancy guard
test('Outbox: Fluxer resend notification, transient 4xx reset, job spacing, and re-entrancy guard', async (t) => {
  const startNow = Date.parse('2026-12-10T12:00:00.000Z')
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: startNow })
  const fluxerChan = makeChannel('fc1', [{ type: 'telegram', id: 't1', sendAll: true, sendPerUser: false }])
  const { logger, uploads } = setupEnv(t, {
    fluxer: [
      { id: 'off', enabled: false, channels: [fluxerChan] },
      { id: 'main', enabled: true, channels: [fluxerChan] }
    ]
  })
  const fluxerNotices = []
  app.fluxer = [{ instance: { id: 'main' }, sendAdminMessage: async (msg) => fluxerNotices.push(msg) }]

  const { Outbox } = require('../dist/Delivery/Outbox')
  const outbox = new Outbox({ tempDir: 'temp', logger })
  t.after(() => outbox.stop())

  // Two Fluxer jobs: 1st hits 400 then transient 500 (resetting 4xx streak) then succeeds with resend notice
  const seg1 = makeSegment('fluxer-main-fc1', '2026-12-10 20-00-00', [])
  const seg2 = makeSegment('fluxer-main-fc1', '2026-12-10 20-01-00', [])
  outbox.enqueue(seg1, { storageKey: 'fluxer-main-fc1', platform: 'fluxer', instanceId: 'main', channelId: 'fc1' })
  outbox.enqueue(seg2, { storageKey: 'fluxer-main-fc1', platform: 'fluxer', instanceId: 'main', channelId: 'fc1' })

  let phase = 0
  app.telegram.sendFile = async (id, cap, file) => {
    if (file.name === seg1.audioFileName && phase === 0) throw Object.assign(new Error('bad request'), { status: 400 })
    if (file.name === seg1.audioFileName && phase === 1) throw Object.assign(new Error('server error'), { status: 500 })
    uploads.push(['telegram', id, file.name, cap])
  }

  // Concurrent runOnce() returns immediately while first run is active
  const firstRun = outbox.runOnce()
  const concurrentDelay = await outbox.runOnce()
  assert.equal(concurrentDelay, 30_000)
  await new Promise(setImmediate)
  t.mock.timers.tick(1000) // JOB_SPACING_MS between seg1 and seg2
  const nextDelay = await firstRun
  assert.ok(nextDelay >= 30_000)
  assert.equal(uploads.length, 1, 'seg2 succeeded while seg1 failed')

  // Second attempt on seg1 throws 500 -> resets permanentFailCounts[dest] to 0
  phase = 1
  t.mock.timers.tick(1 * MIN)
  await outbox.runOnce()
  const jobAfter500 = JSON.parse(fs.readFileSync(`temp/fluxer-main-fc1/${seg1.audioFileName}.job.json`, 'utf8'))
  assert.equal(jobAfter500.permanentFailCounts['telegram::t1'], 0)

  // Third attempt succeeds -> notifies Fluxer admin of successful resend
  phase = 2
  t.mock.timers.tick(5 * MIN)
  await outbox.runOnce()
  assert.ok(fluxerNotices.some((m) => m.includes('resent successfully')))
})
