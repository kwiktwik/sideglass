import assert from 'node:assert/strict'
import { test } from 'node:test'
import { renderCalls } from './export-calls'
import { toOpenApi, validateOpenApi } from './openapi'
import type { Exchange } from './proxy'
import { templatePath } from './url-template'

const call = (patch: Partial<Exchange>): Exchange => ({
  id: '1',
  startedAt: 1,
  method: 'GET',
  url: 'https://api.example.com/users/123',
  host: 'api.example.com',
  path: '/users/123',
  httpVersion: '1.1',
  requestHeaders: {},
  requestBodySize: 0,
  status: 200,
  responseBody: '{"id":123,"name":"Ada"}',
  state: 'done',
  ...patch,
})

test('paths are templated and two ids share one OpenAPI path', () => {
  assert.equal(templatePath('/users/123/posts/9'), '/users/{userId}/posts/{postId}')
  assert.equal(templatePath('/users/550e8400-e29b-41d4-a716-446655440000'), '/users/{userId}')
  const doc = toOpenApi([
    call({}),
    call({ id: '2', url: 'https://api.example.com/users/456', path: '/users/456', responseBody: '{"id":456,"name":"Bea"}' }),
    call({ id: '3', method: 'POST', url: 'https://api.example.com/users/7/orders', path: '/users/7/orders', requestBody: '{"sku":"a"}', responseBody: '{"ok":true}', status: 201 }),
  ])
  assert.deepEqual(validateOpenApi(doc), [])
  const paths = JSON.parse(JSON.stringify(doc.paths))
  assert.equal(paths['/users/{userId}'].get.responses['200'].content['application/json'].schema.properties.name.type, 'string')
  assert.ok(paths['/users/{userId}/orders'])
  const saved = renderCalls([call({})], 'openapi')
  assert.equal(validateOpenApi(JSON.parse(saved)).length, 0)
  assert.ok(validateOpenApi({ openapi: '3.1.0', info: { title: 'x', version: '1' }, paths: { '/users/{id}': { get: { responses: {} } } } }).some((error) => /path parameter/.test(error)))
})
