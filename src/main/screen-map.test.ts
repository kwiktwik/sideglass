import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { activityLabel, describeMap, parseResumedActivity, ScreenMap } from './screen-map'
import type { PhoneInput } from './timeline'
import { structureHash } from './ui-dump'

const PKG = 'com.example.app'
const node = (cls: string, id: string, text: string, children = '') =>
  `<node index="0" text="${text}" resource-id="${id}" class="${cls}" package="${PKG}" content-desc="" clickable="true" bounds="[0,0][100,100]">${children}</node>`
const dump = (...children: string[]) =>
  `<?xml version='1.0'?><hierarchy rotation="0">${node('android.widget.FrameLayout', '', '', children.join(''))}</hierarchy>`

const welcome = (title = 'Welcome') => dump(node('android.widget.TextView', 'id/title', title), node('android.widget.Button', 'id/next', 'Next'))
const plans = dump(node('android.widget.TextView', 'id/price', '₹99'), node('android.widget.Button', 'id/buy', 'Buy'))

const tap = (id: string, at: number): PhoneInput => ({ id, at, device: 'capture', kind: 'tap', label: `Tap ${id}` })

test('the same screen with different text is one node', () => {
  assert.equal(structureHash(welcome('Welcome')), structureHash(welcome('Bienvenue')))
  assert.notEqual(structureHash(welcome()), structureHash(plans))
})

test('a list with more rows has the same structure', () => {
  const row = node('android.widget.TextView', 'id/row', 'x')
  assert.equal(structureHash(dump(row, row)), structureHash(dump(row, row, row, row)))
})

test('the status bar and keyboard do not change the structure', () => {
  const bar = `<node text="12:00" resource-id="com.android.systemui:id/clock" class="android.widget.TextView" package="com.android.systemui" bounds="[0,0][1,1]" />`
  assert.equal(structureHash(welcome()), structureHash(welcome().replace('<hierarchy rotation="0">', `<hierarchy rotation="0">${bar}`)))
})

test('walking onboarding to the paywall gives each screen once and the taps in order', () => {
  const map = new ScreenMap()
  const inputs = [tap('t1', 1500), tap('t2', 3500), tap('t3', 5500)]
  const at = (ms: number, activity: string, xml: string) => map.observe({ at: ms, activity, xml }, inputs)

  assert.equal(at(1000, 'com.example.app/.Splash', dump(node('android.widget.ImageView', 'id/logo', '')))?.changed, true)
  assert.equal(at(2800, 'com.example.app/.Onboarding', welcome())?.changed, true)
  assert.equal(at(3000, 'com.example.app/.Onboarding', welcome('Hi again'))?.changed, false)
  assert.equal(at(4800, 'com.example.app/.Paywall', plans)?.changed, true)
  // back to onboarding, then forward to the paywall again
  assert.equal(at(6800, 'com.example.app/.Onboarding', welcome())?.changed, true)

  const data = map.data()
  assert.deepEqual(data.nodes.map((n) => n.label), ['Splash', 'Onboarding', 'Paywall'])
  assert.deepEqual(data.edges.map((e) => [e.from.split('-')[0], e.to.split('-')[0], e.inputId]), [
    ['Splash', 'Onboarding', 't1'],
    ['Onboarding', 'Paywall', 't2'],
    ['Paywall', 'Onboarding', 't3'],
  ])
  assert.deepEqual(data.edges.map((e) => e.seq), [0, 1, 2])
})

test('a move with no input is still an edge, marked as by itself', () => {
  const map = new ScreenMap()
  map.observe({ at: 1000, activity: 'a/.A', xml: welcome() })
  map.observe({ at: 2000, activity: 'a/.B', xml: plans })
  assert.equal(map.edges.length, 1)
  assert.equal(map.edges[0].inputId, undefined)
  assert.match(map.edges[0].label, /by itself/)
})

test('a screen owns the calls made while the phone was on it', () => {
  const map = new ScreenMap()
  const inputs = [tap('t1', 2000)]
  map.observe({ at: 1000, activity: 'a/.A', xml: welcome() }, inputs)
  map.observe({ at: 3000, activity: 'a/.B', xml: plans }, inputs)
  const calls = [
    { id: 'launch', startedAt: 500 },
    { id: 'after-tap', startedAt: 2100 },
    { id: 'later', startedAt: 9000 },
  ]
  const [a, b] = [...map.nodes.values()]
  assert.deepEqual(map.callsOf(a, calls, 10_000), ['launch'])
  assert.deepEqual(map.callsOf(b, calls, 10_000), ['after-tap', 'later'])
})

test('screenshots, tree and moves survive a save and load', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-map-'))
  try {
    const map = new ScreenMap()
    map.observe({ at: 1, activity: 'a/.A', xml: welcome(), png: Buffer.from('png-a') })
    map.observe({ at: 2, activity: 'a/.B', xml: plans, png: Buffer.from('png-b') })
    map.save(dir)
    const loaded = ScreenMap.load(dir)
    assert.deepEqual(loaded.data(), JSON.parse(JSON.stringify(map.data())))
    assert.equal(loaded.shots.get([...map.nodes.keys()][1])?.toString(), 'png-b')
    assert.ok(loaded.nodes.get([...map.nodes.keys()][0])!.ui.some((n) => n.text === 'Next'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a damaged saved map loads as empty', () => {
  assert.equal(ScreenMap.load(join(tmpdir(), 'sg-no-such-map')).nodes.size, 0)
})

test('a dump that is not a hierarchy is ignored', () => {
  assert.equal(new ScreenMap().observe({ at: 1, activity: 'a/.A', xml: 'ERROR: null root node' }), null)
})

test('reads the foreground activity', () => {
  assert.equal(parseResumedActivity('  ResumedActivity: ActivityRecord{1a2b u0 com.example.app/.ui.MainActivity t12}'), 'com.example.app/.ui.MainActivity')
  assert.equal(parseResumedActivity('nothing'), '')
  assert.equal(activityLabel('com.example.app/.ui.MainActivity'), 'MainActivity')
})

test('describeMap lists screens then moves', () => {
  const map = new ScreenMap()
  map.observe({ at: 1, activity: 'a/.A', xml: welcome() })
  map.observe({ at: 2, activity: 'a/.B', xml: plans })
  const out = describeMap(map.data(), () => 3)
  assert.match(out, /2 screens, 1 move/)
  assert.match(out, /1\. A → B/)
})

test('same class name in different packages stays two screens', () => {
  const map = new ScreenMap()
  map.observe({ at: 1, activity: 'com.a/.ui.MainActivity', xml: welcome() })
  const second = map.observe({ at: 2, activity: 'com.b/.feature.MainActivity', xml: welcome() })
  assert.equal(second?.changed, true)
  assert.equal(map.nodes.size, 2)
  assert.equal(map.edges.length, 1)
})

test('the tap that opened a screen is not the cause of leaving it', () => {
  const map = new ScreenMap()
  const inputs = [tap('open', 2000)]
  map.observe({ at: 1000, activity: 'a/.A', xml: welcome() }, inputs)
  map.observe({ at: 2500, activity: 'a/.B', xml: plans }, inputs)
  map.observe({ at: 9000, activity: 'a/.C', xml: dump(node('android.widget.TextView', 'id/c', '')) }, inputs)
  assert.equal(map.edges[0].inputId, 'open')
  assert.equal(map.edges[1].inputId, undefined)
  assert.match(map.edges[1].label, /by itself/)
})

test('a saved map keeps calls from every screen, including the one still open', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-map-'))
  try {
    const map = new ScreenMap()
    const inputs = [tap('t1', 2000)]
    map.observe({ at: 1000, activity: 'a/.A', xml: welcome() }, inputs)
    map.observe({ at: 3000, activity: 'a/.B', xml: plans }, inputs)
    map.refreshCalls([{ id: 'splash', startedAt: 500 }, { id: 'sitting', startedAt: 8000 }], 10_000)
    map.save(dir)
    const [a, b] = [...ScreenMap.load(dir).nodes.values()]
    assert.deepEqual(a.requestIds, ['splash'])
    assert.deepEqual(b.requestIds, ['sitting'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
