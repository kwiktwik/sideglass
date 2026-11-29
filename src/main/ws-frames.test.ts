import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import WebSocket, { WebSocketServer } from 'ws'
import { loadOrCreateCa } from './certificate'
import { CaptureProxy } from './proxy'
import { makeFrame, presentFrames, pushFrame, type WsFrame } from './ws-frames'

// field 1 "hi", field 2 varint 150
const PROTO = Buffer.from([0x0a, 0x02, 0x68, 0x69, 0x10, 0x96, 0x01])

test('decodes JSON text, protobuf and opaque binary frames', () => {
  assert.equal(makeFrame(1, 'in', 0, Buffer.from('{"a":1}'), false).body, '{\n  "a": 1\n}')
  assert.equal(makeFrame(2, 'in', 0, Buffer.from('plain'), false).body, 'plain')
  const proto = makeFrame(3, 'out', 0, PROTO, true)
  assert.equal(proto.body, '1: "hi"\n2: 150')
  assert.equal(proto.size, 7)
  assert.ok(proto.bytes)
  const opaque = makeFrame(4, 'out', 0, Buffer.from([0xff, 0xfe, 0xfd, 0x00]), true)
  assert.match(opaque.body, /^<binary, 4 bytes> fffefd00$/)
})

test('keeps only the newest frames per connection', () => {
  const frames: WsFrame[] = []
  let dropped = 0
  for (let n = 1; n <= 7; n++) dropped += pushFrame(frames, makeFrame(n, 'in', 0, Buffer.from(String(n)), false), 5)
  assert.equal(dropped, 2)
  assert.deepEqual(frames.map((f) => f.n), [3, 4, 5, 6, 7])
  assert.equal('bytes' in presentFrames(frames)[0], false)
  assert.deepEqual(presentFrames(frames, { limit: 2 }).map((f) => f.n), [6, 7])
})

test('records both directions of a WebSocket through the proxy, compressed and masked', async () => {
  const echo = new WebSocketServer({ port: 0, host: '127.0.0.1', perMessageDeflate: true })
  echo.on('connection', (socket) => {
    socket.on('message', (data, isBinary) => {
      if (!isBinary) socket.send(JSON.stringify({ echo: JSON.parse(data.toString()) }))
      else socket.send(PROTO, { binary: true })
    })
  })
  await new Promise((r) => echo.once('listening', r))
  const echoPort = (echo.address() as AddressInfo).port
  const ca = await loadOrCreateCa(join(mkdtempSync(join(tmpdir(), 'sideglass-ws-')), 'ca'))
  const proxy = new CaptureProxy()
  try {
    const port = await proxy.start(ca)
    const client = new WebSocket(`ws://127.0.0.1:${port}/chat?room=1`, { headers: { host: `127.0.0.1:${echoPort}` }, perMessageDeflate: true })
    await new Promise<void>((resolve, reject) => {
      let got = 0
      client.once('error', reject)
      client.once('open', () => {
        client.send(JSON.stringify({ hello: 'x'.repeat(500) }))
        client.send(Buffer.from([0x0a, 0x01, 0x41]), { binary: true })
      })
      client.on('message', () => {
        if (++got === 2) resolve()
      })
    })
    client.close(1000, 'bye')
    await new Promise((r) => client.once('close', r))
    await new Promise((r) => setTimeout(r, 200))

    const [exchange] = [...proxy.exchanges.values()]
    assert.ok(exchange?.websocket)
    assert.equal(exchange.path, '/chat?room=1')
    assert.equal(exchange.status, 101)
    assert.equal(exchange.frameCount, 4)
    assert.equal(exchange.closeCode, 1000)
    const frames = presentFrames(proxy.frames.get(exchange.id) ?? [])
    const summary = frames.map((f) => `${f.direction}${f.binary ? ' bin' : ''}`).sort()
    assert.deepEqual(summary, ['in', 'in bin', 'out', 'out bin'])
    const out = frames.find((f) => f.direction === 'out' && !f.binary)
    assert.deepEqual(JSON.parse(out!.body), { hello: 'x'.repeat(500) })
    assert.equal(frames.find((f) => f.direction === 'in' && f.binary)?.body, '1: "hi"\n2: 150')
    assert.equal(frames.find((f) => f.direction === 'out' && f.binary)?.body, '1: "A"')
  } finally {
    await proxy.stop()
    echo.close()
  }
})
