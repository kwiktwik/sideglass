import assert from 'node:assert/strict'
import { test } from 'node:test'
import { endpointParts, RELEASE_WINDOW_MS, releaseNote, releaseVersion, suggestApps, watchCallsEndpoint } from './releases'

test('releases: the window is one constant, and the alert says how long ago the release was', () => {
  assert.equal(RELEASE_WINDOW_MS, 72 * 3600_000)
  const at = Date.parse('2026-12-06T12:00:00Z')
  assert.equal(releaseNote('com.shop.app', '4.13.1', at - 6 * 3600_000 - 59_000, at), 'after com.shop.app 4.13.1, released 6 h ago')
  assert.equal(releaseNote('com.shop.app', '4.13.1', at - 20 * 60_000, at), 'after com.shop.app 4.13.1, released under 1 h ago')
  assert.equal(releaseVersion(' 4.13.1 '), '4.13.1')
  assert.equal(releaseVersion(null), 'a new version')
})

test('releases: a watch calls a removed endpoint when host and path template match', () => {
  const watch = { host: 'API.shop.example', url: 'https://api.shop.example/v1/users/12345/orders?page=2' }
  assert.deepEqual(endpointParts('api.shop.example/v1/users/{userId}/orders'), { host: 'api.shop.example', path: '/v1/users/{userId}/orders' })
  assert.equal(endpointParts('/no-host'), null)
  assert.equal(watchCallsEndpoint(watch, 'api.shop.example/v1/users/{userId}/orders'), true)
  assert.equal(watchCallsEndpoint(watch, 'api.shop.example/v1/users/98765/orders'), true)
  assert.equal(watchCallsEndpoint(watch, 'api.shop.example/v1/users/{userId}'), false)
  assert.equal(watchCallsEndpoint(watch, 'cdn.shop.example/v1/users/{userId}/orders'), false)
  assert.equal(watchCallsEndpoint({ host: 'x', url: 'not a url' }, 'x/a'), false)
})

test('releases: an app is suggested by its analysis hosts, and never for a watch that already has one', () => {
  const apps = [{ app: { id: 'a1' }, hosts: ['api.shop.example'] }, { app: { id: 'a2' }, hosts: ['cdn.other.example'] }]
  assert.deepEqual(suggestApps({ host: 'API.shop.example', appId: null }, apps), [{ id: 'a1' }])
  assert.deepEqual(suggestApps({ host: 'api.shop.example', appId: 'a2' }, apps), [])
  assert.deepEqual(suggestApps({ host: 'nowhere.example', appId: null }, apps), [])
})
