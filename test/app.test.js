// App/App: importing it (and so every module that uses getApp) reads no config and starts nothing; createApp() does that.
// stopApp() waits for the platforms up to a deadline, then stops Telegram.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { useTempCwd } = require('./helpers')

const { getApp, stopApp, watchDiskSpace } = require('../dist/App/App')
const { fakeLogger } = require('./helpers')

test('importing App reads no config, and getApp() before createApp() throws', (t) => {
  const tmp = useTempCwd()
  t.after(() => tmp.cleanup())
  require('../dist/App/App')
  assert.deepEqual(fs.readdirSync('.'), ['temp'], 'no config.json written')
  assert.throws(() => getApp(), /before createApp/)
})

// disconnects: how long each platform takes to stop, in ms
function fakeApp(...disconnects) {
  const app = { telegramStopped: false, telegram: { disconnect: () => (app.telegramStopped = true) }, fluxer: [] }
  const platforms = disconnects.map((ms) => ({ disconnect: () => new Promise((resolve) => setTimeout(resolve, ms)) }))
  app.discord = platforms[0]
  app.fluxer = platforms.slice(1)
  return app
}

test('stopApp: true once every platform has stopped, and Telegram stops after them', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const app = fakeApp(1000, 2000)
  const result = stopApp(app, 60 * 1000)
  t.mock.timers.tick(1000)
  await new Promise(setImmediate)
  assert.equal(app.telegramStopped, false, 'Telegram waits for the platforms')
  t.mock.timers.tick(1000)
  assert.equal(await result, true)
  assert.equal(app.telegramStopped, true)
})

test('stopApp: false when a platform is still stopping at the deadline, and Telegram stops anyway', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const app = fakeApp(90 * 1000)
  const result = stopApp(app, 60 * 1000)
  t.mock.timers.tick(60 * 1000)
  assert.equal(await result, false)
  assert.equal(app.telegramStopped, true)
})

// The real free space of the test machine's disk; minFreeBytes decides whether it counts as low
test('watchDiskSpace: tells once while the disk stays low, again after it came back', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const notified = []
  const watch = { path: '.', minFreeBytes: Number.POSITIVE_INFINITY, everyMs: 1000 }
  const timer = watchDiskSpace(fakeLogger(), (message) => notified.push(message), watch)
  t.after(() => clearInterval(timer))
  assert.equal(notified.length, 0, 'the first check is after everyMs')
  t.mock.timers.tick(1000)
  t.mock.timers.tick(1000)
  assert.equal(notified.length, 1)
  assert.match(notified[0], /GiB of disk space left for recordings in \./)
  watch.minFreeBytes = 0
  t.mock.timers.tick(1000)
  watch.minFreeBytes = Number.POSITIVE_INFINITY
  t.mock.timers.tick(1000)
  assert.equal(notified.length, 2)
})

test('watchDiskSpace: includes pending and failed outbox stats in the low-disk alert when provided', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const notified = []
  const timer = watchDiskSpace(
    fakeLogger(),
    (message) => notified.push(message),
    { path: '.', minFreeBytes: Number.POSITIVE_INFINITY, everyMs: 1000 },
    () => ({ pending: { count: 3, bytes: 2 * 1024 * 1024 }, failed: { count: 1, bytes: 512 * 1024 } })
  )
  t.after(() => clearInterval(timer))
  t.mock.timers.tick(1000)
  assert.equal(notified.length, 1)
  assert.match(notified[0], /\(pending: 3 \/ 2\.00 MB, failed: 1 \/ 0\.50 MB\)/)
})

test('watchDiskSpace: enough space tells nobody; a path it cannot check is logged', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const notified = []
  const records = []
  const enough = watchDiskSpace(fakeLogger(), (message) => notified.push(message), { path: '.', minFreeBytes: 0, everyMs: 1000 })
  const missing = watchDiskSpace(fakeLogger(records), (message) => notified.push(message), { path: '/no/such/dir', minFreeBytes: 0, everyMs: 1000 })
  t.after(() => {
    clearInterval(enough)
    clearInterval(missing)
  })
  t.mock.timers.tick(1000)
  assert.deepEqual(notified, [])
  assert.equal(records.filter(([level]) => level === 'warn').length, 1)
})

// createApp() can run once per process: no other test in this file calls it
test('createApp: makes the logger, config, Telegram and Discord once; getApp returns it; a second call throws', (t) => {
  const tmp = useTempCwd()
  t.after(() => tmp.cleanup())
  const channel = { id: 'c1', fileDest: [], timeZone: 'UTC', sendIntervalSecond: 60, ignoreUsers: [] }
  fs.writeFileSync(
    'config.json',
    JSON.stringify({ configVersion: 2.3, discord: { token: 'd', channels: [channel] }, fluxer: [], telegram: { token: 't' }, logging: { debug: false } })
  )
  const { createApp } = require('../dist/App/App')
  const app = createApp()
  assert.equal(getApp(), app)
  assert.equal(app.config.discord.token, 'd')
  assert.ok(app.telegram && app.discord)
  assert.deepEqual(app.fluxer, [])
  assert.ok(app.outbox)
  assert.throws(() => createApp(), /called twice/)
})
