import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compareSessionCalls, type ComparableCall } from './compare-sessions'

const call = (patch: Partial<ComparableCall>): ComparableCall => ({
  method: 'GET',
  url: 'https://api.example.com/users/1',
  host: 'api.example.com',
  path: '/users/1',
  status: 200,
  responseBody: '{"id":1,"name":"Ada"}',
  ...patch,
})

test('compare reports added, removed, and a shape change, and ignores a different id', () => {
  const before = [call({}), call({ method: 'POST', url: 'https://api.example.com/orders', path: '/orders', responseBody: '{"ok":true}' })]
  const after = [
    call({ url: 'https://api.example.com/users/99', path: '/users/99', responseBody: '{"id":99,"name":"Bea"}' }),
    call({ method: 'GET', url: 'https://api.example.com/health', path: '/health', responseBody: '{"ok":true}' }),
  ]
  const diff = compareSessionCalls(before, after)
  assert.deepEqual(diff.added.map((item) => item.template), ['/health'])
  assert.deepEqual(diff.removed.map((item) => item.template), ['/orders'])
  assert.equal(diff.changed.length, 0)
  const changed = compareSessionCalls([call({})], [call({ status: 404, responseBody: '{"error":"missing"}' })])
  assert.equal(changed.added.length, 0)
  assert.equal(changed.removed.length, 0)
  assert.deepEqual(changed.changed[0]?.changes.sort(), ['response fields', 'status 200 → 404'].sort())
})
