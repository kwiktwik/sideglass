import assert from 'node:assert/strict'
import { test } from 'node:test'
import { decodeMessage, encodeMessage } from './shared-wire'

test('plain messages stay JSON text', () => {
  const encoded = encodeMessage({ t: 'result', id: 1, ok: true, value: { a: [1, 'x'] } })
  assert.equal(typeof encoded, 'string')
  assert.deepEqual(decodeMessage(encoded), { t: 'result', id: 1, ok: true, value: { a: [1, 'x'] } })
})

test('byte arrays travel as raw bytes and come back in place', () => {
  const data = new Uint8Array([0, 1, 2, 250, 255])
  const png = Buffer.from('png-bytes')
  const encoded = encodeMessage({ t: 'event', ch: 'video', args: ['capture', { type: 'data', data, keyframe: true, pts: 7 }, png] })
  assert.ok(encoded instanceof Uint8Array)
  const decoded = decodeMessage(encoded) as { args: [string, { data: Uint8Array; keyframe: boolean; pts: number }, Uint8Array] }
  assert.equal(decoded.args[0], 'capture')
  assert.deepEqual([...decoded.args[1].data], [...data])
  assert.equal(decoded.args[1].keyframe, true)
  assert.equal(decoded.args[1].pts, 7)
  assert.equal(Buffer.from(decoded.args[2]).toString(), 'png-bytes')
})

test('a decoded frame at an offset inside a larger buffer still parses', () => {
  const encoded = encodeMessage({ args: [new Uint8Array([9, 8])] }) as Uint8Array
  const padded = new Uint8Array(encoded.byteLength + 3)
  padded.set(encoded, 3)
  const decoded = decodeMessage(padded.subarray(3)) as { args: Uint8Array[] }
  assert.deepEqual([...decoded.args[0]], [9, 8])
})
