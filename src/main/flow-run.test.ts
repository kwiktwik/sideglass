import assert from 'node:assert/strict'
import { test } from 'node:test'
import { callsFrom, responseShape, showsSecret, type CallSeen } from './flow-run'

test('a response shape keeps field names and types, never values (P4-14)', () => {
  assert.equal(responseShape('{"name":"Asha","id":7,"items":[{"sku":"x1","price":2.5}],"next":null,"ok":true}'), '{id:number,items:[{price:number,sku:string}],name:string,next:null,ok:boolean}')
  assert.equal(responseShape('[]'), '[]')
  assert.equal(responseShape('{"a-b":1}'), '{"a-b":number}')
  assert.equal(responseShape('<html>', 'text/html'), undefined)
  assert.equal(responseShape('not json'), undefined)
  assert.equal(responseShape(undefined), undefined)
  assert.equal(responseShape('{"token":"secret-value-123"}')!.includes('secret-value'), false)
  const deep = JSON.stringify({ a: { b: { c: { d: { e: { f: { g: 1 } } } } } } })
  assert.equal(responseShape(deep), '{a:{b:{c:{d:{e:{f:{…}}}}}}}')
})

test('a step gets the calls its app started in its window, once each, with a shape from a successful reply (P4-14)', () => {
  const seen: CallSeen[] = [
    { startedAt: 100, method: 'GET', host: 'api.shop.test', path: '/v1/cart/123?x=1', status: 200, contentType: 'application/json', responseBody: '{"id":1}', app: 'com.shop' },
    { startedAt: 150, method: 'GET', host: 'api.shop.test', path: '/v1/cart/456', status: 200, contentType: 'application/json', responseBody: '{"id":2}' },
    { startedAt: 120, method: 'POST', host: 'api.shop.test', path: '/v1/login', status: 401, responseBody: '{"error":"no"}', app: 'com.shop' },
    { startedAt: 130, method: 'GET', host: 'ads.other.test', path: '/x', status: 200, app: 'com.other' },
    { startedAt: 300, method: 'GET', host: 'api.shop.test', path: '/later', status: 200, app: 'com.shop' },
  ]
  assert.deepEqual(callsFrom(seen, 'com.shop', 100, 300), [
    { method: 'GET', host: 'api.shop.test', template: '/v1/cart/{cartId}', shape: '{id:number}' },
    { method: 'POST', host: 'api.shop.test', template: '/v1/login' },
  ])
})

test('a screen that may still show a typed secret is not photographed: its text, escaped or not, or a password field', () => {
  assert.equal(showsSecret('<node text="hunter2" />', ['hunter2']), true)
  assert.equal(showsSecret('<node text="a&amp;b&lt;c" />', ['a&b<c']), true)
  // The dump blanks password text, but the field's pixels can still show it.
  assert.equal(showsSecret('<node text="" password="true" />', ['hunter2']), true)
  assert.equal(showsSecret('<node text="Welcome" password="false" />', ['hunter2']), false)
  // Before any secret is typed, a login screen is photographed as usual.
  assert.equal(showsSecret('<node text="" password="true" />', []), false)
  assert.equal(showsSecret('<node text="anything" />', ['']), false)
})
