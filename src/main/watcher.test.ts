import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Exchange } from './proxy'
import { parseWatchOptions, watchPackageOf, watchRequestOf } from './watcher'

const exchange = (patch: Partial<Exchange> = {}): Exchange => ({
  id: '1',
  startedAt: 1,
  method: 'POST',
  url: 'https://api.example.com/v1/prices?x=1',
  host: 'api.example.com',
  path: '/v1/prices?x=1',
  httpVersion: '1.1',
  requestHeaders: { authorization: 'Bearer t', host: 'api.example.com', 'content-length': '7', 'X-Sideglass-App': 'com.x', cookie: ['a=1', 'b=2'], ':path': '/v1' },
  requestBody: '{"n":1}',
  requestBodySize: 7,
  state: 'done',
  ...patch,
})

test('watch request keeps auth headers and body, drops transport headers', () => {
  const request = watchRequestOf(exchange())
  assert.deepEqual(request, {
    method: 'POST',
    url: 'https://api.example.com/v1/prices?x=1',
    headers: { authorization: 'Bearer t', cookie: 'a=1; b=2' },
    body: '{"n":1}',
  })
  assert.equal(watchRequestOf(exchange({ method: 'GET' })).body, undefined)
})

test('binary and non-http requests cannot be watched', () => {
  assert.throws(() => watchRequestOf(exchange({ requestBytes: Buffer.from([1, 2]) })), /binary/)
  assert.throws(() => watchRequestOf(exchange({ url: 'ws://x/y' })), /http/)
  assert.throws(() => watchRequestOf(exchange({ requestBody: '<binary, 48213 bytes>' })), /binary/)
  assert.throws(() => watchRequestOf(exchange({ requestBody: '<3000000 bytes, too large to show>' })), /binary/)
  assert.throws(() => watchRequestOf(exchange({ requestHeaders: { 'content-type': 'application/x-protobuf' }, requestBody: '1: 2' })), /binary/)
  // A GET carries no body, so a placeholder there does not matter.
  assert.equal(watchRequestOf(exchange({ method: 'GET', requestBody: '<binary, 5 bytes>' })).body, undefined)
})

test('watch options are checked like the cloud checks them', () => {
  // An old caller's `target: 'self'` is ignored: every watch runs in Sideglass Cloud.
  assert.deepEqual(parseWatchOptions({ name: ' Prices ', every: { value: 5, unit: 'min' }, ignoreKeys: [' ts ', '', 3], target: 'self' }), {
    name: 'Prices',
    every: { value: 5, unit: 'min' },
    ignoreKeys: ['ts'],
  })
  assert.throws(() => parseWatchOptions({ name: 'x', every: { value: 5, unit: 'sec' } }), /10 seconds/)
  assert.throws(() => parseWatchOptions({ name: 'x', every: { value: 31, unit: 'day' } }), /30 days/)
  assert.throws(() => parseWatchOptions({ name: 'x', every: { value: 1.5, unit: 'min' } }), /how often/)
  assert.throws(() => parseWatchOptions({ name: '', every: { value: 1, unit: 'min' } }), /name/)
})

test('the watch names the app that made the call, when the phone said, so the cloud can link it (KWIK-1292)', () => {
  assert.equal(watchPackageOf(exchange({ app: 'com.example.shop' })), 'com.example.shop')
  assert.equal(watchPackageOf(exchange()), undefined)
  assert.equal(watchPackageOf(exchange({ app: 'uid 10123' })), undefined)
})
