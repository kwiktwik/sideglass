import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkRun, COMMENT_MARKER, renderComment } from './ci-check'
import type { UiSnapshot, UiSnapshotCall } from './ui-snapshot'

const snap = (calls: UiSnapshotCall[], complete = true): UiSnapshot =>
  ({
    format: 1,
    packageName: 'com.demo',
    versionName: '1',
    versionCode: 1,
    flow: { name: 'login', sha256: 'a'.repeat(64), steps: 1 },
    device: { model: 'x', sdk: 33, width: 1, height: 1, density: 1, locale: 'en' },
    capturedAt: 1,
    durationMs: 1,
    complete,
    steps: [],
    screens: [{ id: 's', activity: 'a', label: 'l', hash: 'h', structure: [], elements: [], volatile: [], shotSha256: null, step: 0, calls }],
    edges: [],
    notifications: [],
  }) as UiSnapshot

const login: UiSnapshotCall = { method: 'POST', host: 'api.demo.com', template: '/v1/login', shape: '{token:string}' }
const feed: UiSnapshotCall = { method: 'GET', host: 'api.demo.com', template: '/v1/feed', shape: '{items:array}' }

test('the same calls and shapes pass', () => {
  const result = checkRun(snap([login, feed]), snap([feed, login]))
  assert.equal(result.ok, true)
  assert.deepEqual([result.missing, result.shapeChanged, result.added], [[], [], []])
})

test('a baseline call the run did not make fails and is named', () => {
  const result = checkRun(snap([login, feed]), snap([login]))
  assert.equal(result.ok, false)
  assert.deepEqual(result.missing, ['GET api.demo.com /v1/feed'])
})

test('a changed response shape fails; a side without shapes does not', () => {
  const changed = checkRun(snap([login]), snap([{ ...login, shape: '{jwt:string}' }]))
  assert.equal(changed.ok, false)
  assert.deepEqual(changed.shapeChanged, [{ call: 'POST api.demo.com /v1/login', was: '{token:string}', now: '{jwt:string}' }])
  assert.equal(checkRun(snap([login]), snap([{ method: 'POST', host: 'api.demo.com', template: '/v1/login' }])).ok, true)
})

test('a new call is reported but passes; method and host case do not matter', () => {
  const result = checkRun(snap([login]), snap([{ ...login, method: 'post', host: 'API.demo.com' }, feed]))
  assert.equal(result.ok, true)
  assert.deepEqual(result.added, ['GET api.demo.com /v1/feed'])
})

test('a run that stopped early fails even when every call was made', () => {
  assert.equal(checkRun(snap([login]), snap([login], false)).ok, false)
})

test('the comment names the differences, the run link and the marker', () => {
  const check = checkRun(snap([login, feed]), snap([{ ...login, shape: '{jwt:string}' }]))
  const text = renderComment({ check, packageName: 'com.demo', flow: 'login', versionName: '2', baselineVersion: '1', runUrl: 'https://x/run', baselineUpdated: false })
  assert.ok(text.startsWith(COMMENT_MARKER))
  for (const part of ['failed', '`GET api.demo.com /v1/feed`', '`{token:string}` → `{jwt:string}`', '[Open the run](https://x/run)']) assert.ok(text.includes(part), part)
})
