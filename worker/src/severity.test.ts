import assert from 'node:assert/strict'
import { test } from 'node:test'
import { APP_TYPES, appSeverity, atLeast, storedSeverity, watchSeverity } from './severity'

test('severity: app changes by type, with the listing and build type names the code records', () => {
  for (const type of ['version', 'price', 'iap', 'permissions', 'secrets']) assert.equal(appSeverity(type), 'high', type)
  for (const type of ['endpoints', 'sdks', 'ui-screens', 'ui-layout', 'ui-navigation', 'ui-notifications']) assert.equal(appSeverity(type), 'normal', type)
  for (const type of ['rating', 'description', 'screenshots', 'strings', 'changelog', 'updatedAt', 'ui-text']) assert.equal(appSeverity(type), 'low', type)
  assert.equal(appSeverity('ui-flow-broken'), 'high')
  // Every type the app diffs and UI snapshots record has a deliberate severity.
  assert.equal(APP_TYPES.length, 19)
})

test('severity: a linked watch whose endpoint a new build dropped is high (KWIK-1292)', () => {
  assert.equal(watchSeverity({ type: 'watch-endpoint-removed' }), 'high')
})

test('severity: watch responses', () => {
  const change = (path: string, old: unknown, next: unknown) => ({ path, old, new: next })
  assert.equal(watchSeverity({ type: 'response', changes: [change('title', 'a', 'b')] }), 'normal')
  // Status moved between 2xx and 4xx/5xx.
  assert.equal(watchSeverity({ type: 'response', statusBefore: 200, statusAfter: 404, changes: [change('title', 'a', 'b')] }), 'high')
  assert.equal(watchSeverity({ type: 'response', statusBefore: 404, statusAfter: 200 }), 'high')
  assert.equal(watchSeverity({ type: 'response', statusBefore: 200, statusAfter: 201, changes: [change('title', 'a', 'b')] }), 'normal')
  // A removed field (diffJson writes it as new: null).
  assert.equal(watchSeverity({ type: 'response', changes: [change('plans[1]', { id: 'x' }, null)] }), 'high')
  // A price-like path, the same test the country compare uses.
  assert.equal(watchSeverity({ type: 'response', changes: [change('plans[0].price', 199, 249)] }), 'high')
  assert.equal(watchSeverity({ type: 'response', changes: [change('order.totalAmount', 1, 2)] }), 'high')
  // Every changed path is already suggested as an ignore key.
  assert.equal(watchSeverity({ type: 'response', changes: [change('meta.serverTime', 1, 2)], suggestIgnoreKeys: ['meta.serverTime'] }), 'low')
  assert.equal(watchSeverity({ type: 'response', changes: [change('meta.serverTime', 1, 2), change('title', 'a', 'b')], suggestIgnoreKeys: ['meta.serverTime'] }), 'normal')
  assert.equal(watchSeverity({ type: 'response', changes: null }), 'normal')
})

test('severity: watch health and the stored default', () => {
  assert.equal(watchSeverity({ type: 'watch-failing' }), 'high')
  assert.equal(watchSeverity({ type: 'watch-paused' }), 'high')
  assert.equal(watchSeverity({ type: 'watch-recovered' }), 'normal')
  assert.equal(watchSeverity({ type: 'ignore-suggestion' }), 'low')
  assert.equal(storedSeverity(null), 'normal')
  assert.equal(storedSeverity('high'), 'high')
  assert.equal(storedSeverity('urgent'), 'normal')
  assert.ok(atLeast('high', 'low') && atLeast('normal', 'normal') && !atLeast('low', 'normal') && !atLeast('normal', 'high'))
})
