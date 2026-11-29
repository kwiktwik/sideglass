import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { z } from 'zod'
import { Analytics, buildConfig, featureForChannel, SessionAnalytics } from './analytics'
import { ALLOWED_STRINGS, classifyError, CommonProperties, FEATURES, TrackInput, WireEvent } from './analytics-schema'
import { CRASH_ALLOWED_STRINGS, CrashWireEvent } from './crash-schema'
import { loadSettings, saveSettings } from './settings'

const CONFIG = { host: 'https://analytics.example', key: 'phc_test' }

function fakeFetch() {
  const calls: { url: string; body: string }[] = []
  const fn = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), body: String(init?.body ?? '') })
    return new Response('{}', { status: 200 })
  }) as typeof fetch
  return { calls, fn }
}

function setup(options: { consent?: 'on' | 'off'; config?: typeof CONFIG | null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sideglass-analytics-'))
  if (options.consent) saveSettings(join(dir, 'settings.json'), { analytics: options.consent })
  const net = fakeFetch()
  const analytics = new Analytics({
    config: options.config === undefined ? CONFIG : options.config,
    dataDir: dir,
    appVersion: '0.1.0',
    platform: 'darwin',
    arch: 'arm64',
    fetch: net.fn,
    flushDelayMs: 60_000,
  })
  return { dir, net, analytics, done: () => rmSync(dir, { recursive: true, force: true }) }
}

// ---- (1) X-11: the schema has no free-text field. ----

type Node = { _zod: { def: Record<string, unknown> & { type: string } } }

/** Every leaf schema reachable from `schema`, with the path to it. */
function leaves(schema: Node, path: string, out: { path: string; node: Node }[] = []): { path: string; node: Node }[] {
  const def = schema._zod.def
  switch (def.type) {
    case 'object': {
      const shape = (schema as unknown as { shape: Record<string, Node> }).shape
      // Strict objects reject unknown keys (catchall is `never`), so no key can sneak extra text in.
      const catchall = def.catchall as Node | undefined
      assert.equal(catchall?._zod.def.type, 'never', `${path || 'root'} must be a strict object`)
      for (const [key, child] of Object.entries(shape)) leaves(child, `${path}.${key}`, out)
      break
    }
    case 'union':
      for (const [i, option] of (def.options as Node[]).entries()) leaves(option, `${path}|${i}`, out)
      break
    case 'optional':
    case 'nullable':
      leaves(def.innerType as Node, path, out)
      break
    case 'array':
      leaves(def.element as Node, `${path}[]`, out)
      break
    default:
      out.push({ path, node: schema })
  }
  return out
}

for (const [name, schema, allowed] of [
  ['TrackInput', TrackInput, ALLOWED_STRINGS],
  ['WireEvent', WireEvent, ALLOWED_STRINGS],
  ['CommonProperties', CommonProperties, ALLOWED_STRINGS],
  // P1-07: crash reports follow the same rule, with a few more constrained strings (crash-schema.ts).
  ['CrashWireEvent', CrashWireEvent, [...ALLOWED_STRINGS, ...CRASH_ALLOWED_STRINGS]],
] as const) {
  test(`${name} has only enums, booleans, bounded numbers and the allowed strings`, () => {
    const found = leaves(schema as unknown as Node, '')
    assert.ok(found.length > 0)
    for (const { path, node } of found) {
      const type = node._zod.def.type
      if (type === 'enum' || type === 'literal' || type === 'boolean') continue
      if (type === 'number') {
        const n = node as unknown as z.ZodNumber
        assert.ok(Number.isFinite(n.minValue) && Number.isFinite(n.maxValue), `${path}: numbers must be bounded`)
        continue
      }
      if (type === 'string') {
        assert.ok(allowed.includes(node as unknown as z.ZodType), `${path}: free-text string field`)
        continue
      }
      assert.fail(`${path}: unexpected schema type ${type}`)
    }
  })
}

test('the allowed strings are a uuid, a version and a timestamp, none of which can hold a URL or path', () => {
  const [id, version, timestamp] = ALLOWED_STRINGS
  assert.equal(id.safeParse('8b0c4f8e-3f7e-4d4a-9a49-2f8a1c1d2e3f').success, true)
  assert.equal(version.safeParse('1.2.3-beta.1').success, true)
  assert.equal(timestamp.safeParse(new Date().toISOString()).success, true)
  for (const bad of ['https://api.example.com/v1/users', 'api.example.com', '/Users/me/app.apk', 'com.example.app', 'Authorization: Bearer x']) {
    for (const schema of ALLOWED_STRINGS) assert.equal(schema.safeParse(bad).success, false, `${bad} must not fit`)
  }
})

test('the crash report strings (error type, app-relative file, chunk id) cannot hold a URL, host, path or package name', () => {
  const [type, appFile, nodeFile, chunk] = CRASH_ALLOWED_STRINGS
  assert.equal(type.safeParse('TypeError').success, true)
  assert.equal(appFile.safeParse('app:///out/main/index.js').success, true)
  assert.equal(nodeFile.safeParse('node:internal/process/task_queues').success, true)
  assert.equal(chunk.safeParse('0192f3a4-5b6c-7d8e-9f00-112233445566').success, true)
  const bad = [
    'https://api.example.com/v1/users',
    'api.example.com',
    '/Users/me/app.apk',
    'C:\\Users\\me\\Sideglass\\out\\main\\index.js',
    'file:///Users/me/Sideglass.app/Contents/Resources/app.asar/out/main/index.js',
    'app:///out/../../Users/me/secret.js',
    'app://api.example.com/out/x.js',
    'com.example.app',
    'Authorization: Bearer x',
    'GET /v1/users?token=abc',
  ]
  for (const value of bad) {
    for (const schema of CRASH_ALLOWED_STRINGS) assert.equal(schema.safeParse(value).success, false, `${value} must not fit`)
  }
})

// ---- (2) Off or not asked: zero network calls. ----

test('with consent off, track() makes zero fetch calls and keeps nothing', async () => {
  const t = setup({ consent: 'off' })
  // Also catch a stray call to the global fetch.
  const realFetch = globalThis.fetch
  const global = fakeFetch()
  globalThis.fetch = global.fn
  try {
    assert.equal(t.analytics.track({ event: 'app_opened' }), false)
    t.analytics.featureUsed('tab_code')
    new SessionAnalytics(t.analytics, 'virtual').progress({ step: 'sdk', state: 'running', message: 'x' })
    new SessionAnalytics(t.analytics, 'virtual').exchange()
    await t.analytics.flush()
    assert.equal(t.net.calls.length, 0)
    assert.equal(global.calls.length, 0)
    assert.equal(existsSync(join(t.dir, 'analytics.json')), false, 'no install id is made while off')
  } finally {
    globalThis.fetch = realFetch
    t.done()
  }
})

test('while undecided, nothing is sent; saying no drops what was held', async () => {
  const t = setup()
  try {
    assert.equal(t.analytics.consent(), 'undecided')
    assert.equal(t.analytics.track({ event: 'app_opened' }), true)
    await t.analytics.flush()
    assert.equal(t.net.calls.length, 0)
    t.analytics.setConsent('off')
    await t.analytics.flush()
    t.analytics.setConsent('on')
    await t.analytics.flush()
    assert.equal(t.net.calls.length, 0, 'events from before "off" are gone')
  } finally {
    t.done()
  }
})

test('a build without host or key never sends, whatever the settings say', async () => {
  const t = setup({ consent: 'on', config: null })
  try {
    assert.equal(t.analytics.available, false)
    assert.equal(t.analytics.track({ event: 'app_opened' }), false)
    await t.analytics.flush()
    assert.equal(t.net.calls.length, 0)
    assert.equal(buildConfig('', 'k'), null)
    assert.equal(buildConfig('https://h', ''), null)
    assert.equal(buildConfig('http://insecure', 'k'), null)
    assert.deepEqual(buildConfig('https://h/', 'k'), { host: 'https://h', key: 'k' })
  } finally {
    t.done()
  }
})

test('saying yes sends held events with the install id, to /batch/', async () => {
  const t = setup()
  try {
    t.analytics.track({ event: 'app_opened' })
    t.analytics.setConsent('on')
    await t.analytics.flush()
    assert.equal(t.net.calls.length, 1)
    assert.equal(t.net.calls[0].url, 'https://analytics.example/batch/')
    const body = JSON.parse(t.net.calls[0].body)
    const id = JSON.parse(readFileSync(join(t.dir, 'analytics.json'), 'utf8')).installId
    assert.equal(body.api_key, 'phc_test')
    assert.equal(body.batch[0].event, 'app_opened')
    assert.equal(body.batch[0].distinct_id, id)
    assert.equal(body.batch[0].properties.$process_person_profile, false)
    // Turning off forgets the id.
    t.analytics.setConsent('off')
    assert.equal(existsSync(join(t.dir, 'analytics.json')), false)
    assert.equal(loadSettings(join(t.dir, 'settings.json')).analytics, 'off')
  } finally {
    t.done()
  }
})

// ---- (3) No URL, host or path, even when a caller passes extras. ----

test('extra keys are rejected, so a URL, host, path or package name never reaches the payload', async () => {
  const t = setup({ consent: 'on' })
  try {
    const sneaky = [
      { event: 'app_opened', properties: { url: 'https://api.example.com/v1/login' } },
      { event: 'app_opened', url: 'https://api.example.com/v1/login' },
      { event: 'setup_step_failed', properties: { step: 'boot', phone_mode: 'virtual', error_class: 'unknown', message: 'ENOENT /Users/me/x' } },
      { event: 'feature_first_used', properties: { feature: 'tab_code', package: 'com.example.app' } },
      { event: 'feature_first_used', properties: { feature: 'api.example.com' } },
      { event: 'error', properties: { area: 'setup', error_class: 'Could not reach host api.example.com' } },
      { event: 'custom_event_with_host_api.example.com' },
    ]
    for (const input of sneaky) assert.equal(t.analytics.track(input), false, JSON.stringify(input))
    // A real event goes through, and its body has no URL, host or path in it.
    assert.equal(t.analytics.track({ event: 'feature_first_used', properties: { feature: 'replay' } }), true)
    const session = new SessionAnalytics(t.analytics, 'usb')
    session.progress({ step: 'device', state: 'running', message: 'Finding your phone' })
    session.progress({ step: 'device', state: 'failed', message: 'Finding your phone: emulator-5554 at /dev/bus/usb is unauthorized' })
    session.exchange()
    await t.analytics.flush()
    assert.equal(t.net.calls.length, 1)
    const { batch } = JSON.parse(t.net.calls[0].body)
    assert.equal(batch.length, 4)
    const text = JSON.stringify(batch)
    for (const forbidden of ['://', 'example', '/', '\\\\', 'emulator-5554', 'unauthorized ', 'com.']) {
      assert.equal(text.includes(forbidden), false, `payload contains ${forbidden}: ${text}`)
    }
    for (const event of batch) assert.equal(WireEvent.safeParse(event).success, true)
    assert.equal(batch[2].properties.error_class, 'device_unauthorized')
    assert.equal(batch[3].properties.first_ever, true)
  } finally {
    t.done()
  }
})

test('feature_first_used is sent once per feature per install', async () => {
  const t = setup({ consent: 'on' })
  try {
    t.analytics.featureUsed('tab_logs')
    t.analytics.featureUsed('tab_logs')
    t.analytics.featureUsed('clone')
    await t.analytics.flush()
    const { batch } = JSON.parse(t.net.calls[0].body)
    assert.deepEqual(
      batch.map((e: { properties: { feature: string } }) => e.properties.feature),
      ['tab_logs', 'clone'],
    )
  } finally {
    t.done()
  }
})

test('setup steps are reported once each, with Magisk as root and ready on done', async () => {
  const t = setup({ consent: 'on' })
  try {
    const s = new SessionAnalytics(t.analytics, 'virtual')
    for (const step of ['sdk', 'ca', 'proxy', 'avd', 'boot', 'magisk', 'trust']) {
      s.progress({ step, state: 'running', message: step })
      s.progress({ step, state: 'done', message: step })
    }
    s.progress({ step: 'trust', state: 'running', message: 'again' })
    s.progress({ step: 'ready', state: 'done', message: 'Ready' })
    await t.analytics.flush()
    const { batch } = JSON.parse(t.net.calls[0].body)
    assert.deepEqual(
      batch.map((e: { properties: { step: string } }) => e.properties.step),
      ['sdk', 'ca', 'proxy', 'avd', 'boot', 'root', 'trust', 'ready'],
    )
  } finally {
    t.done()
  }
})

test('errors are classified without their message', () => {
  assert.equal(classifyError(new Error('Java not found. Install Android Studio, or set JAVA_HOME.')), 'java_missing')
  assert.equal(classifyError(new Error('emulator-5554 did not finish booting in 300s')), 'boot_timeout')
  assert.equal(classifyError(new Error('Magisk download failed: HTTP 503')), 'root_failed')
  assert.equal(classifyError(new Error('ENOSPC: no space left on device')), 'disk_full')
  assert.equal(classifyError(new Error('something odd')), 'unknown')
  assert.equal(classifyError(new Error('Rooting the phone failed')), 'root_failed')
  assert.equal(classifyError(new Error('rootfs download failed: HTTP 503')), 'download_failed')
})

test('IPC channels map only to the fixed feature list', () => {
  assert.equal(featureForChannel('request:replay', []), 'replay')
  assert.equal(featureForChannel('app:launch', ['com.example', { unpin: true }]), 'unpin')
  assert.equal(featureForChannel('app:launch', ['com.example']), null)
  assert.equal(featureForChannel('upstream:set', [{ kind: 'direct' }]), null)
  assert.equal(featureForChannel('screen:tap', []), null)
  for (const channel of ['request:replay', 'rule:add', 'har:export', 'code:search', 'sms:send']) {
    assert.ok((FEATURES as readonly string[]).includes(featureForChannel(channel, [true, {}]) ?? ''))
  }
})
