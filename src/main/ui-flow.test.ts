import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { parseUiDump } from './ui-dump'
import {
  blankPasswords,
  capElements,
  centerOf,
  deepScrub,
  findElements,
  foregroundActivity,
  inputTextArg,
  inputTextChunks,
  layoutSignature,
  parseDevice,
  parseFlow,
  parseVersion,
  resolveElement,
  scrubSecrets,
  stepLabel,
  swipePoints,
  volatileIndexes,
} from './ui-flow'
import { UI_SNAPSHOT_LIMITS } from './ui-snapshot'

const home = parseUiDump(readFileSync(join(import.meta.dirname, 'fixtures', 'ui', 'fossify-notes-home.xml'), 'utf8'))
const flow = (steps: unknown[]) => JSON.stringify({ name: 'f', package: 'org.example.app', steps })

test('parseFlow accepts every step kind', () => {
  const parsed = parseFlow(
    flow([
      { do: 'launch' },
      { do: 'waitFor', by: { text: 'Continue' }, timeoutMs: 10000 },
      { do: 'tap', by: { id: 'org.example:id/go', index: 1 } },
      { do: 'text', value: 'hello' },
      { do: 'text', env: 'FLOW_PASSWORD' },
      { do: 'key', value: 'back' },
      { do: 'swipe', dir: 'up' },
      { do: 'wait', ms: 1500 },
      { do: 'capture' },
    ]),
  )
  assert.equal(parsed.steps.length, 9)
  assert.deepEqual(parsed.steps[5], { do: 'key', value: 'BACK' })
})

test('parseFlow names the bad step', () => {
  assert.throws(() => parseFlow('{'), /not valid JSON/)
  assert.throws(() => parseFlow(flow([{ do: 'launch' }, { do: 'dance' }])), /Step 2: unknown step "dance"/)
  assert.throws(() => parseFlow(flow([{ do: 'tap' }])), /Step 1: "by" must be an object/)
  assert.throws(() => parseFlow(flow([{ do: 'tap', by: {} }])), /Step 1: "by" needs one of/)
  assert.throws(() => parseFlow(flow([{ do: 'tap', by: { textMatches: '(' } }])), /valid regular expression/)
  assert.throws(() => parseFlow(flow([{ do: 'tap', by: { text: 'x', colour: 'red' } }])), /unknown "by" key "colour"/)
  assert.throws(() => parseFlow(flow([{ do: 'text', value: 'a', env: 'B' }])), /one of "value", "env" or "secret"/)
  assert.throws(() => parseFlow(flow([{ do: 'key', value: 'POWER' }])), /one of BACK/)
  assert.throws(() => parseFlow(flow([{ do: 'swipe', dir: 'sideways' }])), /dir must be/)
  assert.throws(() => parseFlow(flow([])), /non-empty/)
  assert.throws(() => parseFlow(JSON.stringify({ name: 'f', package: 'nope', steps: [{ do: 'launch' }] })), /"package"/)
})

test('the step list never carries a typed value', () => {
  assert.equal(stepLabel({ do: 'text', value: 'hunter2' }), 'text')
  assert.equal(stepLabel({ do: 'text', env: 'FLOW_PASSWORD' }), 'text $FLOW_PASSWORD')
  assert.equal(stepLabel({ do: 'tap', by: { text: 'OK', index: 1 } }), 'tap text="OK" index=1')
})

test('findElements matches by id (full or short), desc, text and regex, in reading order', () => {
  assert.equal(resolveElement(home, { desc: 'Create a new note' })?.id, 'org.fossify.notes:id/new_note')
  assert.equal(resolveElement(home, { id: 'org.fossify.notes:id/open_search' })?.desc, 'Search')
  assert.equal(resolveElement(home, { id: 'open_search' })?.desc, 'Search')
  assert.equal(resolveElement(home, { textMatches: '^Insert .* here$' })?.text, 'Insert text here')
  assert.equal(resolveElement(home, { text: 'Nowhere' }), null)
  const all = findElements(home, { id: 'org.fossify.notes:id/main_toolbar' })
  assert.ok(all.length >= 1)
  assert.equal(resolveElement(home, { id: 'org.fossify.notes:id/main_toolbar', index: 5 }), null)
  const rows = [
    { text: 'b', desc: '', id: '', cls: 'TextView', clickable: false, bounds: [0, 200, 10, 210] },
    { text: 'a', desc: '', id: '', cls: 'TextView', clickable: false, bounds: [50, 100, 60, 110] },
    { text: 'c', desc: '', id: '', cls: 'TextView', clickable: false, bounds: [0, 100, 10, 110] },
  ] as Parameters<typeof findElements>[0]
  assert.deepEqual(findElements(rows, { textMatches: '.' }).map((n) => n.text), ['c', 'a', 'b'])
})

test('a tap goes to the centre of the bounds', () => {
  const el = resolveElement(home, { desc: 'Search' })!
  const { x, y } = centerOf(el)
  assert.ok(x > el.bounds[0] && x < el.bounds[2] && y > el.bounds[1] && y < el.bounds[3])
  assert.deepEqual(centerOf({ ...el, bounds: [100, 200, 300, 400] }), { x: 200, y: 300 })
})

test('swipe up moves the finger up', () => {
  const [x1, y1, x2, y2] = swipePoints('up', 1000, 2000)
  assert.equal(x1, x2)
  assert.ok(y1 > y2)
})

test('typed text is escaped for the shell', () => {
  assert.equal(inputTextArg('hello world'), 'hello%sworld')
  assert.equal(inputTextArg('a;b&c'), 'a\\;b\\&c')
  assert.equal(inputTextArg('100%'), '100\\%')
  // `input text` would read %s as a space, so it is typed in two pieces.
  assert.deepEqual(inputTextChunks('100%s a'), ['100%', 's a'])
  assert.deepEqual(inputTextChunks('50% off'), ['50% off'])
})

test('password fields lose their text', () => {
  const xml = '<hierarchy><node text="secret" resource-id="p" class="android.widget.EditText" password="true" bounds="[0,0][1,1]" /><node text="visible" password="false" bounds="[0,0][1,1]" /></hierarchy>'
  const blanked = blankPasswords(xml)
  assert.ok(!blanked.includes('secret'))
  assert.ok(blanked.includes('visible'))
})

test('a typed secret is scrubbed from every string', () => {
  assert.equal(scrubSecrets('login hunter2 ok hunter2', ['hunter2']), 'login *** ok ***')
  assert.equal(scrubSecrets('nothing', ['']), 'nothing')
  const out = deepScrub({ a: ['x hunter2'], b: { c: 'hunter2', n: 3 } }, ['hunter2'])
  assert.deepEqual(out, { a: ['x ***'], b: { c: '***', n: 3 } })
  // A short secret must not corrupt a hash.
  assert.deepEqual(deepScrub({ shotSha256: 'ab12ab12', text: 'ab12' }, ['ab12']), { shotSha256: 'ab12ab12', text: '***' })
})

test('volatile elements are the ones whose text changed between two looks', () => {
  const second = home.map((n) => (n.text === 'Insert text here' ? { ...n, text: 'changed' } : n))
  const idx = volatileIndexes(home, second)
  assert.deepEqual(idx.map((i) => home[i].text), ['Insert text here'])
  assert.deepEqual(volatileIndexes(home, home), [])
  // Different lengths: what has no twin is volatile.
  assert.deepEqual(volatileIndexes(home, home.slice(1)).length, 1)
})

test('layoutSignature ignores text but sees a clickable flip', () => {
  const retyped = home.map((n) => ({ ...n, text: n.text && 'other' }))
  assert.equal(layoutSignature(home), layoutSignature(retyped))
  const flipped = home.map((n, i) => (i === 0 ? { ...n, clickable: !n.clickable } : n))
  assert.notEqual(layoutSignature(home), layoutSignature(flipped))
})

test('elements are capped to the snapshot limit, with their volatile indexes', () => {
  const many = Array.from({ length: UI_SNAPSHOT_LIMITS.elements + 10 }, (_, i) => ({ ...home[0], text: 'x'.repeat(500), id: `i${i}` }))
  const capped = capElements(many, [1, UI_SNAPSHOT_LIMITS.elements + 5])
  assert.equal(capped.elements.length, UI_SNAPSHOT_LIMITS.elements)
  assert.deepEqual(capped.volatile, [1])
  assert.equal(capped.elements[0].text.length, UI_SNAPSHOT_LIMITS.stringLength)
})

test('reads the foreground activity, version and device from adb output', () => {
  assert.equal(
    foregroundActivity('  topResumedActivity=ActivityRecord{f76b2bb u0 org.fossify.notes/.activities.MainActivity t350}\n  ResumedActivity: x'),
    'org.fossify.notes/org.fossify.notes.activities.MainActivity',
  )
  assert.equal(foregroundActivity('nothing here'), '')
  assert.deepEqual(parseVersion('    versionCode=13 minSdk=26 targetSdk=35\n    versionName=1.7.0\n'), { versionName: '1.7.0', versionCode: 13 })
  const device = parseDevice('[ro.product.model]: [Pixel 7]\n[ro.build.version.sdk]: [33]\n[persist.sys.locale]: [en-US]\n', { width: 720, height: 1280 }, 'Physical density: 320\nOverride density: 280')
  assert.deepEqual(device, { model: 'Pixel 7', sdk: 33, width: 720, height: 1280, density: 280, locale: 'en-US' })
})

test('a flow may type a stored secret and tap a point', () => {
  const flow = parseFlow(JSON.stringify({ name: 'n', package: 'org.example.app', steps: [{ do: 'text', secret: 'password' }, { do: 'tap', at: { x: 10.4, y: 20 } }] }))
  assert.deepEqual(flow.steps, [{ do: 'text', secret: 'password' }, { do: 'tap', at: { x: 10, y: 20 } }])
  assert.equal(stepLabel(flow.steps[0]), 'text secret:password')
  assert.equal(stepLabel(flow.steps[1]), 'tap at 10,20')
  assert.throws(() => parseFlow(JSON.stringify({ name: 'n', package: 'org.example.app', steps: [{ do: 'text', secret: 'a b' }] })), /"secret" must be a name/)
  assert.throws(() => parseFlow(JSON.stringify({ name: 'n', package: 'org.example.app', steps: [{ do: 'tap', at: { x: -1, y: 0 } }] })), /"at" must be/)
})
