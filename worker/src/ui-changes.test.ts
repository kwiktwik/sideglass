import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { UiSnapshotDiff } from '../../src/main/ui-snapshot'
import { alertLines, changeUrl } from './alert'
import { appSeverity, APP_TYPES } from './severity'
import { imageType, uiChanges, uiComparePath, uiSummary, UI_TYPES, watchMatchesCall } from './ui-changes'

function diff(patch: Partial<UiSnapshotDiff>): UiSnapshotDiff {
  return {
    changed: true,
    incomplete: { before: false, after: false },
    comparedUpToStep: null,
    failedSteps: {},
    screens: { added: [], removed: [], changed: [], unchanged: 0 },
    edges: { added: [], removed: [] },
    notifications: { added: [], removed: [] },
    summary: [],
    ...patch,
  }
}

const screen = { id: 's', activity: 'a/.Pay', label: 'Pay later', step: 2 }

test('a UI diff records one change per kind, with its own summary lines', () => {
  const found = uiChanges(
    { complete: true },
    { complete: false },
    diff({
      failedSteps: { after: { index: 3, do: 'tap Done', ok: false } },
      screens: { added: [screen], removed: [], changed: [], unchanged: 1 },
      edges: { added: ['Cart -> Pay later (tap)'], removed: [] },
      notifications: { added: ['offers: Pay later'], removed: [] },
      summary: [
        'The flow broke in the new version at step 3 (tap Done).',
        'Compared only the screens reached up to step 2, because a run stopped early.',
        '1 screen added: Pay later.',
        'Cart changed layout: 1 structure lines added, 0 removed.',
        'Home: title text changed from "Welcome" to "Hello".',
        'Cart now calls GET api.example.com /v2/cart.',
        'Navigation changed: 1 move added, 0 moves removed.',
        'New notifications: offers: Pay later.',
      ],
    }),
  )
  assert.deepEqual(found, [
    { type: 'ui-flow-broken', lines: ['The flow broke in the new version at step 3 (tap Done).'] },
    { type: 'ui-screens', lines: ['1 screen added: Pay later.'] },
    { type: 'ui-layout', lines: ['Cart changed layout: 1 structure lines added, 0 removed.', 'Cart now calls GET api.example.com /v2/cart.'] },
    { type: 'ui-navigation', lines: ['Navigation changed: 1 move added, 0 moves removed.', 'Move added: Cart -> Pay later (tap)'] },
    { type: 'ui-notifications', lines: ['New notifications: offers: Pay later.'] },
    { type: 'ui-text', lines: ['Home: title text changed from "Welcome" to "Hello".'] },
  ])
})

test('a flow is broken only when the previous run was complete and this one is not', () => {
  const broke = diff({ failedSteps: { before: { index: 1, do: 'x', ok: false }, after: { index: 1, do: 'x', ok: false } }, summary: ['The flow broke in both versions, at step 1 in the old and step 1 in the new.'] })
  assert.deepEqual(uiChanges({ complete: false }, { complete: false }, broke), [])
  assert.deepEqual(uiChanges({ complete: true }, { complete: true }, diff({ changed: false })), [])
})

test('UI change types are app types with the PRD severities, and their alerts carry the lines and link to the compare', () => {
  for (const type of UI_TYPES) assert.ok((APP_TYPES as readonly string[]).includes(type))
  assert.equal(appSeverity('ui-flow-broken'), 'high')
  assert.equal(appSeverity('ui-text'), 'low')
  for (const type of ['ui-screens', 'ui-layout', 'ui-navigation', 'ui-notifications']) assert.equal(appSeverity(type), 'normal')
  const ref = { from: 'uis_1', to: 'uis_2', flow: 'checkout', fromVersion: '1', toVersion: '2' }
  assert.deepEqual(alertLines({ type: 'ui-screens', before: ref, after: ['1 screen added: Pay later.'] }), [{ path: 'ui-screens', old: null, new: '1 screen added: Pay later.' }])
  assert.equal(changeUrl('https://cloud.test', { id: 'c', subject: 'app', subjectId: 'app_1', type: 'ui-screens', before: ref }), 'https://cloud.test/dashboard/apps/app_1?tab=ui&flow=checkout&from=uis_1&to=uis_2')
  assert.equal(changeUrl('https://cloud.test', { id: 'c', subject: 'app', subjectId: 'app_1', type: 'version', before: '1' }), 'https://cloud.test/dashboard/changes?subject=app&id=app_1&open=c')
  assert.equal(uiComparePath('app_1', null), null)
  assert.equal(uiSummary('com.demo', '2.0', ['a', 'b', 'c']), 'com.demo 2.0: a (and 2 more)')
})

test('a screen call matches a watch by method, host and path template', () => {
  const watch = { method: 'GET', host: 'api.example.com', url: 'https://api.example.com/v1/cart/8812?x=1' }
  assert.ok(watchMatchesCall(watch, { method: 'get', host: 'API.example.com', template: '/v1/cart/{cartId}' }))
  assert.ok(!watchMatchesCall(watch, { method: 'POST', host: 'api.example.com', template: '/v1/cart/{cartId}' }))
  assert.ok(!watchMatchesCall(watch, { method: 'GET', host: 'cdn.example.com', template: '/v1/cart/{cartId}' }))
  assert.ok(!watchMatchesCall(watch, { method: 'GET', host: 'api.example.com', template: '/v1/carts' }))
})

test('a screenshot is PNG, JPEG or WebP by its bytes', () => {
  assert.equal(imageType(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1])), 'image/png')
  assert.equal(imageType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg')
  assert.equal(imageType(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50])), 'image/webp')
  assert.equal(imageType(new TextEncoder().encode('<svg/>')), null)
})
