import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { ScreenMap } from './screen-map'
import { parseUiDump, structureHash, structureLines } from './ui-dump'
import {
  diffUiSnapshots,
  renderUiDiff,
  UI_SNAPSHOT_LIMITS,
  validateUiSnapshot,
  type UiSnapshot,
  type UiSnapshotScreen,
} from './ui-snapshot'

const fixture = (name: string) => readFileSync(join(import.meta.dirname, 'fixtures', 'ui', `${name}.xml`), 'utf8')

function screen(xml: string, activity: string, step: number, extra: Partial<UiSnapshotScreen> = {}): UiSnapshotScreen {
  const hash = structureHash(xml)
  return {
    id: ScreenMap.nodeId(activity, hash),
    activity,
    label: activity.split('.').pop() as string,
    hash,
    structure: structureLines(xml),
    elements: parseUiDump(xml),
    volatile: [],
    shotSha256: null,
    step,
    calls: [],
    ...extra,
  }
}

function snapshot(screens: UiSnapshotScreen[], extra: Partial<UiSnapshot> = {}): UiSnapshot {
  return {
    format: 1,
    packageName: 'com.android.settings',
    versionName: '13',
    versionCode: 33,
    flow: { name: 'settings', sha256: 'f'.repeat(64), steps: screens.length },
    device: { model: 'redroid', sdk: 33, width: 720, height: 1280, density: 320, locale: 'en-US' },
    capturedAt: 1,
    durationMs: 1000,
    complete: true,
    steps: screens.map((s, i) => ({ index: i, do: 'tap', ok: true, screenId: s.id })),
    screens,
    edges: screens.slice(1).map((s, i) => ({ from: screens[i].id, to: s.id, step: i + 1, label: 'tap' })),
    notifications: [],
    ...extra,
  }
}

const SETTINGS = 'com.android.settings/.Settings'
const DISPLAY = 'com.android.settings/.DisplaySettings'

/** The home dump with the nodes carrying the given resource id and everything inside them cut out: a real layout change. */
function withoutResource(xml: string, resourceId: string): string {
  const start = xml.indexOf(`resource-id="${resourceId}"`)
  assert.ok(start > 0, `fixture has ${resourceId}`)
  const open = xml.lastIndexOf('<node', start)
  let depth = 0
  for (const m of xml.slice(open).matchAll(/<node\b[^>]*?(\/?)>|<\/node>/g)) {
    if (m[0] === '</node>') depth--
    else if (m[1] !== '/') depth++
    if (depth === 0 && (m[0] === '</node>' || m[1] === '/')) return xml.slice(0, open) + xml.slice(open + (m.index ?? 0) + m[0].length)
  }
  throw new Error('unbalanced fixture')
}

const home = fixture('settings-home')
const display = fixture('settings-display')

test('fixtures are real dumps with some structure', () => {
  assert.ok(structureLines(home).length > 10)
  assert.notEqual(structureHash(home), structureHash(display))
})

test('identical snapshots give an empty diff', () => {
  const a = snapshot([screen(home, SETTINGS, 0), screen(display, DISPLAY, 1)])
  const b = snapshot([screen(home, SETTINGS, 0), screen(display, DISPLAY, 1)])
  const diff = diffUiSnapshots(a, b)
  assert.equal(diff.changed, false)
  assert.deepEqual(diff.summary, [])
  assert.equal(diff.screens.unchanged, 2)
  assert.match(renderUiDiff(diff), /No changes/)
})

test('a layout change pairs as one changed screen, not one added and one removed', () => {
  const smaller = withoutResource(home, 'com.android.settings:id/search_bar')
  const a = snapshot([screen(home, SETTINGS, 0)])
  const changedHome = screen(smaller, SETTINGS, 0)
  assert.notEqual(changedHome.id, a.screens[0].id)
  const diff = diffUiSnapshots(a, snapshot([changedHome]))
  assert.equal(diff.changed, true)
  assert.equal(diff.screens.added.length, 0)
  assert.equal(diff.screens.removed.length, 0)
  assert.equal(diff.screens.changed.length, 1)
  const change = diff.screens.changed[0]
  assert.ok(change.structureRemoved.length > 0)
  assert.ok(change.similarity >= 0.5 && change.similarity < 1)
  assert.match(renderUiDiff(diff), /changed layout|Structure removed/)
})

test('a renamed activity pairs at the second threshold', () => {
  const a = snapshot([screen(home, SETTINGS, 0)])
  const b = snapshot([screen(home, 'com.android.settings/.homepage.SettingsHomepageActivity', 0)])
  const diff = diffUiSnapshots(a, b)
  assert.equal(diff.screens.added.length + diff.screens.removed.length, 0)
  assert.equal(diff.screens.unchanged, 1)
  // A different activity with a clearly different structure is not paired.
  const other = diffUiSnapshots(a, snapshot([screen(display, DISPLAY, 0)]))
  assert.equal(other.screens.added.length, 1)
  assert.equal(other.screens.removed.length, 1)
})

test('text changes are reported, volatile text is not', () => {
  const elements = parseUiDump(home)
  const textual = elements.findIndex((e) => e.text && e.id)
  assert.ok(textual >= 0)
  const a = screen(home, SETTINGS, 0)
  const edited = (text: string) => ({ ...screen(home, SETTINGS, 0), elements: elements.map((e, i) => (i === textual ? { ...e, text } : e)) })

  const plain = diffUiSnapshots(snapshot([a]), snapshot([edited('Brand new title')]))
  assert.equal(plain.changed, true)
  assert.equal(plain.screens.changed[0].textChanges.length, 1)
  assert.equal(plain.screens.changed[0].textChanges[0].after, 'Brand new title')

  const quiet = diffUiSnapshots(snapshot([{ ...a, volatile: [textual] }]), snapshot([edited('12:34')]))
  assert.equal(quiet.changed, false)
  assert.equal(quiet.screens.unchanged, 1)

  const listed = diffUiSnapshots(snapshot([a]), snapshot([{ ...edited('12:34'), volatile: [textual] }]))
  assert.equal(listed.changed, false)
})

test('an incomplete side limits the comparison to the steps both finished', () => {
  const full = snapshot([screen(home, SETTINGS, 0), screen(display, DISPLAY, 1)])
  const broken = snapshot([screen(home, SETTINGS, 0)], {
    complete: false,
    steps: [
      { index: 0, do: 'launch', ok: true, screenId: full.screens[0].id },
      { index: 1, do: 'tap', ok: false, error: 'not on screen' },
    ],
  })
  const diff = diffUiSnapshots(full, broken)
  assert.equal(diff.comparedUpToStep, 0)
  assert.equal(diff.screens.removed.length, 0)
  assert.equal(diff.incomplete.after, true)
  assert.match(diff.summary[0], /flow broke in the new version at step 1/)
  assert.ok(diff.summary.some((l) => /Compared only/.test(l)))
  assert.equal(diff.changed, true)
})

test('validation accepts a snapshot and rejects over the limits', () => {
  const ok = snapshot([screen(home, SETTINGS, 0)])
  assert.doesNotThrow(() => validateUiSnapshot(JSON.parse(JSON.stringify(ok))))
  const s = ok.screens[0]

  const tooMany = { ...ok, screens: Array.from({ length: UI_SNAPSHOT_LIMITS.screens + 1 }, () => s) }
  assert.throws(() => validateUiSnapshot(tooMany), /screens has 201 entries/)
  const bigScreen = (extra: Partial<UiSnapshotScreen>) => ({ ...ok, screens: [{ ...s, ...extra }] })
  assert.throws(() => validateUiSnapshot(bigScreen({ elements: Array.from({ length: 401 }, () => s.elements[0]) })), /elements has 401/)
  assert.throws(() => validateUiSnapshot(bigScreen({ structure: Array.from({ length: 1001 }, () => 'x') })), /structure has 1001/)
  assert.throws(() => validateUiSnapshot(bigScreen({ label: 'x'.repeat(201) })), /label is 201 characters/)
  assert.throws(() => validateUiSnapshot({ ...ok, edges: Array.from({ length: 2001 }, () => ({ from: 'a', to: 'b', step: 0, label: 'x' })) }), /edges has 2001/)
  assert.throws(() => validateUiSnapshot({ ...ok, notifications: Array.from({ length: 201 }, () => ({ channel: 'c', title: 't', text: 'x' })) }), /notifications has 201/)
  assert.throws(() => validateUiSnapshot({ ...ok, format: 2 }), /format must be 1/)
  assert.throws(() => validateUiSnapshot(bigScreen({ volatile: [9999] })), /must index into elements/)
  assert.throws(() => validateUiSnapshot(bigScreen({ shotSha256: 'abc' })), /shotSha256/)
  assert.throws(() => validateUiSnapshot(null), /must be an object/)
})

test('edges compare by label, notifications by channel and title', () => {
  const smaller = withoutResource(home, 'com.android.settings:id/search_bar')
  const a = snapshot([screen(home, SETTINGS, 0), screen(display, DISPLAY, 1)], { notifications: [{ channel: 'news', title: 'Hi', text: 'one' }] })
  const b = snapshot([screen(smaller, SETTINGS, 0), screen(display, DISPLAY, 1)], {
    notifications: [{ channel: 'news', title: 'Hi', text: 'two' }, { channel: 'promo', title: 'Sale', text: '' }],
  })
  const diff = diffUiSnapshots(a, b)
  assert.deepEqual(diff.edges, { added: [], removed: [] })
  assert.deepEqual(diff.notifications, { added: ['promo: Sale'], removed: [] })
})
