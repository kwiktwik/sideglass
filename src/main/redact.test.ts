import assert from 'node:assert/strict'
import { test } from 'node:test'
import { toHar } from './har'
import { mocksFromExchanges } from './mocks'
import type { Exchange } from './proxy'
import { redactText, redactUrl } from './redact'

const exchange = (patch: Partial<Exchange> = {}): Exchange => ({
  id: '1',
  startedAt: 1_700_000_000_000,
  method: 'GET',
  url: 'https://api.example.com/v1/feed',
  host: 'api.example.com',
  path: '/v1/feed',
  httpVersion: '1.1',
  requestHeaders: {},
  requestBodySize: 0,
  status: 200,
  statusMessage: 'OK',
  responseHeaders: { 'content-type': 'application/json' },
  responseBody: '{"ok":true}',
  responseBodySize: 11,
  durationMs: 12,
  state: 'done',
  contentType: 'application/json',
  ...patch,
})

test('redactText replaces an email, a phone and a bearer token', () => {
  const text = redactText('hi a@b.co call +919876543210 Bearer abc.def')
  assert.equal(text.includes('a@b.co'), false)
  assert.equal(text.includes('+919876543210'), false)
  assert.match(text, /Bearer \[redacted\]/)
})

test('redactUrl replaces a token query and leaves the rest', () => {
  assert.equal(redactUrl('https://example.com/v1/listen?x=1'), 'https://example.com/v1/listen?x=1')
  assert.match(redactUrl('https://example.com/v1?token=secret'), /token=%5Bredacted%5D|token=\[redacted\]/)
})

test('HAR export replaces an authorization header and an email in the body', () => {
  const har = toHar([
    exchange({
      requestHeaders: { authorization: 'Bearer secret', 'content-type': 'application/json' },
      responseBody: '{"email":"ada@example.com"}',
    }),
  ]) as { log: { entries: { request: { headers: { name: string; value: string }[] }; response: { content: { text: string } } }[] } }
  const headers = har.log.entries[0].request.headers
  assert.equal(headers.find((header) => header.name === 'authorization')?.value, '[redacted]')
  assert.equal(headers.find((header) => header.name === 'content-type')?.value, 'application/json')
  assert.equal(har.log.entries[0].response.content.text.includes('ada@example.com'), false)
})

test('mocks_from_capture plans a read and lists a write', () => {
  const plan = mocksFromExchanges([
    exchange(),
    exchange({ id: '2', method: 'POST', url: 'https://api.example.com/v1/submit', host: 'api.example.com', path: '/v1/submit' }),
  ])
  assert.deepEqual(plan.mocks.map((mock) => mock.pattern), ['api.example.com/v1/feed'])
  assert.equal(plan.mocks[0].body, '{"ok":true}')
  assert.deepEqual(plan.handlers, [{ method: 'POST', pattern: 'api.example.com/v1/submit' }])
})
