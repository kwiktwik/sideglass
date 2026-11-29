import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chunkIdsByFile, CrashReports, parseStack, scrubFile } from './crash-reports'
import { classifyError } from './analytics-schema'
import { CrashWireEvent } from './crash-schema'
import { saveSettings } from './settings'

const CONFIG = { host: 'https://analytics.example', key: 'phc_test' }
const MAC_ROOT = '/Users/jay/Applications/Sideglass.app/Contents/Resources/app.asar'
const WIN_ROOT = 'C:\\Users\\jay\\AppData\\Local\\Programs\\Sideglass\\resources\\app.asar'
const CHUNK = '0192f3a4-5b6c-7d8e-9f00-112233445566'

function fakeFetch() {
  const calls: { url: string; body: string }[] = []
  const fn = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), body: String(init?.body ?? '') })
    return new Response('{}', { status: 200 })
  }) as typeof fetch
  return { calls, fn }
}

function setup(options: { consent?: 'on' | 'off'; config?: typeof CONFIG | null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sideglass-crash-'))
  if (options.consent) saveSettings(join(dir, 'settings.json'), { crashReports: options.consent })
  const net = fakeFetch()
  const crashes = new CrashReports({
    config: options.config === undefined ? CONFIG : options.config,
    dataDir: dir,
    appRoots: [MAC_ROOT, `${MAC_ROOT}.unpacked`, WIN_ROOT],
    appVersion: '0.1.0',
    platform: 'darwin',
    arch: 'arm64',
    fetch: net.fn,
  })
  const sent = () => net.calls.flatMap((c) => (JSON.parse(c.body) as { batch: unknown[] }).batch)
  return { dir, net, crashes, sent, done: () => rmSync(dir, { recursive: true, force: true }) }
}

/** A main-process error whose message and stack are full of things that must never leave. */
function nastyError(): Error {
  const error = new TypeError(
    'fetch failed for https://api.bank.example/v1/accounts?token=s3cr3t (Authorization: Bearer abc) in com.bank.app at /Users/jay/Downloads/bank.apk',
  )
  error.stack = [
    `TypeError: ${error.message}`,
    // A message line that looks like a frame must not become one with a real path.
    `    at handler (${MAC_ROOT}/out/main/index.js:120:15)`,
    `    at Controller.replay [as https://api.bank.example/v1] (${MAC_ROOT}/out/main/index.js:4410:9)`,
    `    at Frida.attach (${MAC_ROOT}.unpacked/node_modules/frida/dist/index.js:77:3)`,
    '    at process.processTicksAndRejections (node:internal/process/task_queues:105:5)',
    '    at /Users/jay/.sideglass/hooks/com.bank.app.js:3:1',
    '    at https://api.bank.example/v1/accounts:1:1',
  ].join('\n')
  return error
}

const LEAKS = ['api.bank.example', 'token', 's3cr3t', 'Bearer', 'com.bank.app', '/Users/jay', 'bank.apk', 'Downloads', 'jay', 'replay', 'fetch failed']

// ---- Off, not asked, no endpoint: zero network calls. ----

test('with crash reports off, a crash makes zero fetch calls and keeps nothing', async () => {
  const t = setup({ consent: 'off' })
  const realFetch = globalThis.fetch
  const global = fakeFetch()
  globalThis.fetch = global.fn
  try {
    assert.equal(t.crashes.reportMain(nastyError(), 'uncaught_exception'), false)
    assert.equal(t.crashes.reportRenderer({ kind: 'error', name: 'Error', message: 'x', stack: 'Error: x\n    at a (file:///x.js:1:1)' }), false)
    assert.equal(t.crashes.reportGone('renderer', 'crashed'), false)
    await t.crashes.flush()
    assert.equal(t.net.calls.length, 0)
    assert.equal(global.calls.length, 0)
  } finally {
    globalThis.fetch = realFetch
    t.done()
  }
})

test('a build with no endpoint never reports, whatever settings.json says', async () => {
  const t = setup({ consent: 'on', config: null })
  try {
    assert.equal(t.crashes.available, false)
    assert.equal(t.crashes.consent(), 'off')
    assert.equal(t.crashes.reportMain(new Error('x'), 'uncaught_exception'), false)
    assert.equal(t.crashes.checkLastRun(t.dir), false)
    await t.crashes.flush()
    assert.equal(t.net.calls.length, 0)
  } finally {
    t.done()
  }
})

test('not asked yet: crashes wait in memory, sent only after a yes', async () => {
  const t = setup()
  try {
    assert.equal(t.crashes.consent(), 'undecided')
    assert.equal(t.crashes.reportMain(new Error('first'), 'uncaught_exception'), true)
    await t.crashes.flush()
    assert.equal(t.net.calls.length, 0, 'nothing is sent before the answer')
    t.crashes.setConsent('on')
    await t.crashes.flush()
    assert.equal(t.sent().length, 1)
  } finally {
    t.done()
  }
})

test('not asked yet, then no: the waiting crashes are dropped', async () => {
  const t = setup()
  try {
    t.crashes.reportMain(new Error('first'), 'uncaught_exception')
    t.crashes.setConsent('off')
    await t.crashes.flush()
    assert.equal(t.net.calls.length, 0)
  } finally {
    t.done()
  }
})

// ---- Scrubbing. ----

test('a main crash is sent with no message, no function names and app-relative files only', async () => {
  const t = setup({ consent: 'on' })
  try {
    assert.equal(t.crashes.reportMain(nastyError(), 'uncaught_exception'), true)
    await t.crashes.flush()
    assert.equal(t.net.calls.length, 1)
    assert.equal(t.net.calls[0].url, 'https://analytics.example/batch/')
    const body = t.net.calls[0].body
    for (const leak of LEAKS) assert.ok(!body.includes(leak), `${leak} leaked: ${body}`)
    const [event] = t.sent()
    assert.ok(CrashWireEvent.safeParse(event).success)
    const parsed = CrashWireEvent.parse(event)
    const exception = parsed.properties.$exception_list[0]
    assert.equal(parsed.event, '$exception')
    assert.equal(parsed.properties.process, 'main')
    assert.equal(exception.type, 'TypeError')
    // Its class, worked out here from the message ("Downloads" in the path reads as a download failure).
    assert.equal(exception.value, classifyError(nastyError()))
    assert.equal(exception.value, 'download_failed')
    assert.deepEqual(exception.mechanism, { type: 'uncaught_exception', handled: false, synthetic: false })
    // Innermost frame last, as PostHog expects.
    assert.deepEqual(
      exception.stacktrace?.frames.map((f) => [f.filename, f.lineno, f.in_app, f.function]),
      [
        ['<external>', 1, false, '?'],
        ['<external>', 3, false, '?'],
        ['node:internal/process/task_queues', 105, false, '?'],
        ['app:///node_modules/frida/dist/index.js', 77, false, '?'],
        ['app:///out/main/index.js', 4410, true, '?'],
        ['app:///out/main/index.js', 120, true, '?'],
      ],
    )
  } finally {
    t.done()
  }
})

test('a window crash from a Windows file URL becomes app-relative, with its chunk id', async () => {
  const t = setup({ consent: 'on' })
  try {
    const file = 'file:///C:/Users/jay/AppData/Local/Programs/Sideglass/resources/app.asar/out/renderer/assets/index-Bx1.js'
    assert.equal(
      t.crashes.reportRenderer({
        kind: 'rejection',
        name: 'ForcedCrashError',
        message: 'GET https://api.bank.example/v1',
        stack: `ForcedCrashError: GET https://api.bank.example/v1\n    at onClick (${file}:1:2345)\n    at https://evil.example/x.js:1:1`,
        chunkIds: { [`Error\n    at ${file}:1:10\n    at more (${file}:1:20)`]: CHUNK, 'Error\n    at https://evil.example/x.js:1:1': 'not a chunk id!' },
      }),
      true,
    )
    await t.crashes.flush()
    const body = t.net.calls[0].body
    assert.ok(!body.includes('jay') && !body.includes('bank') && !body.includes('evil'))
    const exception = CrashWireEvent.parse(t.sent()[0]).properties.$exception_list[0]
    assert.equal(exception.type, 'ForcedCrashError')
    assert.equal(exception.mechanism.type, 'window_rejection')
    assert.deepEqual(exception.stacktrace?.frames.at(-1), {
      platform: 'web:javascript',
      filename: 'app:///out/renderer/assets/index-Bx1.js',
      function: '?',
      lineno: 1,
      colno: 2345,
      in_app: true,
      chunk_id: CHUNK,
    })
    assert.equal(exception.stacktrace?.frames[0].chunk_id, undefined)
  } finally {
    t.done()
  }
})

test('the window cannot smuggle text in: odd shapes are ignored or replaced', async () => {
  const t = setup({ consent: 'on' })
  try {
    t.crashes.reportRenderer({ kind: 'error', name: 'https://api.bank.example', message: { body: 'secret' }, stack: 42, extra: 'com.bank.app' })
    t.crashes.reportRenderer('just a string')
    await t.crashes.flush()
    assert.equal(t.sent().length, 1)
    const body = t.net.calls[0].body
    assert.ok(!body.includes('bank') && !body.includes('secret'))
    const exception = CrashWireEvent.parse(t.sent()[0]).properties.$exception_list[0]
    assert.equal(exception.type, 'Error')
    assert.equal(exception.value, 'unknown')
    assert.equal(exception.mechanism.synthetic, true)
    assert.equal(exception.stacktrace, undefined)
  } finally {
    t.done()
  }
})

test('scrubFile keeps only app-relative files, Node built-ins and placeholders', () => {
  const roots = [MAC_ROOT, `${MAC_ROOT}.unpacked`, WIN_ROOT]
  assert.equal(scrubFile(`${MAC_ROOT}/out/main/index.js`, roots), 'app:///out/main/index.js')
  assert.equal(scrubFile(`file://${MAC_ROOT}/out/renderer/assets/a%20b.js`, roots), '<external>', 'spaces do not fit the file pattern')
  assert.equal(scrubFile(`${WIN_ROOT}\\out\\main\\index.js`, roots), 'app:///out/main/index.js')
  assert.equal(scrubFile(`${MAC_ROOT}/out/../../../secret.js`, roots), '<external>')
  assert.equal(scrubFile('/Users/jay/other/out/main/index.js', roots), '<external>')
  assert.equal(scrubFile('node:internal/timers', roots), 'node:internal/timers')
  assert.equal(scrubFile('node:internal/../../etc', roots), '<external>')
  assert.equal(scrubFile('<anonymous>', roots), '<anonymous>')
  assert.equal(scrubFile('index 0', roots), '<external>')
})

test('parseStack skips the message head even when it looks like a frame', () => {
  const frames = parseStack('Error: boom\n    at /Users/jay/x.js:1:1\n    at real (/app/out/main/index.js:5:6)', 'Error: boom\n    at /Users/jay/x.js:1:1')
  assert.deepEqual(frames, [{ file: '/app/out/main/index.js', line: 5, col: 6 }])
})

test('chunkIdsByFile reads posthog-cli\'s map by each stack\'s first frame', () => {
  const map = chunkIdsByFile({ [`Error\n    at ${MAC_ROOT}/out/main/index.js:1:99\n    at Module._compile (node:internal/modules/cjs/loader:1:1)`]: CHUNK })
  assert.equal(map.get(`${MAC_ROOT}/out/main/index.js`), CHUNK)
  assert.equal(chunkIdsByFile(null).size, 0)
  assert.equal(chunkIdsByFile({ 'Error\n    at x.js:1:1': 'has spaces and text' }).size, 0)
})

// ---- Native crashes. ----

test('a process that crashed or ran out of memory is reported; a clean exit or kill is not', async () => {
  const t = setup({ consent: 'on' })
  try {
    assert.equal(t.crashes.reportGone('renderer', 'clean-exit'), false)
    assert.equal(t.crashes.reportGone('renderer', 'killed'), false)
    assert.equal(t.crashes.reportGone('renderer', 'abnormal-exit'), false)
    assert.equal(t.crashes.reportGone('gpu', 'crashed'), true)
    assert.equal(t.crashes.reportGone('renderer', 'oom'), true)
    await t.crashes.flush()
    const exceptions = t.sent().map((e) => CrashWireEvent.parse(e))
    assert.deepEqual(
      exceptions.map((e) => [e.properties.process, e.properties.$exception_list[0].type, e.properties.$exception_list[0].value, e.properties.$exception_level]),
      [
        ['gpu', 'NativeCrash', 'crashed', 'fatal'],
        ['renderer', 'NativeCrash', 'oom', 'fatal'],
      ],
    )
  } finally {
    t.done()
  }
})

test('a run that did not end cleanly and left a new minidump is reported once on the next start', async () => {
  const t = setup({ consent: 'on' })
  const dumps = join(t.dir, 'Crashpad')
  try {
    assert.equal(t.crashes.checkLastRun(dumps), false, 'first run: nothing to report')
    assert.ok(existsSync(join(t.dir, 'crash-marker.json')))
    // The app dies natively: Crashpad writes a dump, nobody removes the marker.
    mkdirSync(join(dumps, 'completed'), { recursive: true })
    writeFileSync(join(dumps, 'completed', 'abc.dmp'), 'MDMP')
    // File times are coarse; the crash comes later than the start in real life.
    const later = new Date(Date.now() + 5_000)
    utimesSync(join(dumps, 'completed', 'abc.dmp'), later, later)
    assert.equal(t.crashes.checkLastRun(dumps), true)
    await t.crashes.flush()
    const event = CrashWireEvent.parse(t.sent()[0])
    assert.equal(event.properties.process, 'main')
    assert.equal(event.properties.$exception_list[0].mechanism.type, 'minidump')
    assert.ok(!t.net.calls[0].body.includes('MDMP'), 'the dump itself never leaves')
    // Clean quit, then the old dump does not count again.
    t.crashes.endedCleanly()
    assert.equal(existsSync(join(t.dir, 'crash-marker.json')), false)
    assert.equal(t.crashes.checkLastRun(dumps), false)
  } finally {
    t.done()
  }
})

test('an unclean exit with only an older minidump is not a crash', () => {
  const t = setup({ consent: 'on' })
  const dumps = join(t.dir, 'Crashpad')
  try {
    mkdirSync(dumps, { recursive: true })
    writeFileSync(join(dumps, 'old.dmp'), 'MDMP')
    const old = new Date(Date.now() - 60_000)
    utimesSync(join(dumps, 'old.dmp'), old, old)
    t.crashes.checkLastRun(dumps)
    assert.equal(t.crashes.checkLastRun(dumps), false)
  } finally {
    t.done()
  }
})

// ---- Limits. ----

test('the same crash is sent once per run, and a crash loop stops at 20', async () => {
  const t = setup({ consent: 'on' })
  try {
    const error = nastyError()
    assert.equal(t.crashes.reportMain(error, 'uncaught_exception'), true)
    assert.equal(t.crashes.reportMain(error, 'uncaught_exception'), false)
    for (let i = 0; i < 40; i++) {
      const e = new Error('loop')
      e.stack = `Error: loop\n    at f (${MAC_ROOT}/out/main/index.js:${i + 1}:1)`
      t.crashes.reportMain(e, 'unhandled_rejection')
    }
    await t.crashes.flush()
    assert.equal(t.sent().length, 20)
  } finally {
    t.done()
  }
})
