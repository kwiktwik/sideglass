import assert from 'node:assert/strict'
import http from 'node:http'
import net, { type AddressInfo } from 'node:net'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { loadOrCreateCa } from './certificate'
import { CaptureProxy } from './proxy'

function proxyGet(port: number, url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method: 'GET', path: url, headers: { host: new URL(url).host }, timeout: 4_000 },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }))
      },
    )
    req.on('error', reject)
    req.on('timeout', () => req.destroy(new Error('proxy request timed out')))
    req.end()
  })
}

test('the capture proxy follows the network exit per connection and fails closed when it is down', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sideglass-exit-'))
  const ca = await loadOrCreateCa(join(dir, 'ca'))
  let originHits = 0
  const origin = http.createServer((_req, res) => {
    originHits++
    res.end('origin')
  })
  await new Promise<void>((resolve) => origin.listen(0, '127.0.0.1', () => resolve()))
  const originPort = (origin.address() as AddressInfo).port

  let exitHits = 0
  const exit = http.createServer()
  // mockttp reaches an upstream proxy with CONNECT, then speaks HTTP inside the tunnel.
  exit.on('connect', (req, clientSocket, head) => {
    exitHits++
    const [host, portText] = (req.url ?? '').split(':')
    const upstream = net.connect(Number(portText), host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) upstream.write(head)
      upstream.pipe(clientSocket)
      clientSocket.pipe(upstream)
    })
    const close = () => {
      upstream.destroy()
      clientSocket.destroy()
    }
    upstream.on('error', close)
    clientSocket.on('error', close)
  })
  await new Promise<void>((resolve) => exit.listen(0, '127.0.0.1', () => resolve()))
  const exitPort = (exit.address() as AddressInfo).port

  const proxy = new CaptureProxy()
  let upstream: string | undefined
  proxy.upstream = () => upstream
  proxy.exitUsed = () => (upstream ? { country: 'DE', ip: '198.51.100.7' } : undefined)
  try {
    const port = await proxy.start(ca)
    upstream = `http://127.0.0.1:${exitPort}`
    const through = await proxyGet(port, `http://127.0.0.1:${originPort}/hello`)
    assert.equal(through.status, 200)
    assert.equal(through.body, 'origin')
    assert.equal(exitHits, 1)
    assert.equal(originHits, 1)

    upstream = 'socks5h://127.0.0.1:9'
    const failed = await proxyGet(port, `http://127.0.0.1:${originPort}/hello`).then(
      (result) => result.status,
      () => 502,
    )
    assert.ok(failed >= 500)
    assert.equal(exitHits, 1)
    assert.equal(originHits, 1)

    upstream = `http://127.0.0.1:${exitPort}`
    const again = await proxyGet(port, `http://127.0.0.1:${originPort}/again`)
    assert.equal(again.status, 200)
    assert.equal(again.body, 'origin')
    assert.equal(exitHits, 2)
    assert.equal(originHits, 2)

    upstream = undefined
    const direct = await proxyGet(port, `http://127.0.0.1:${originPort}/direct`)
    assert.equal(direct.status, 200)
    assert.equal(exitHits, 2)
    assert.equal(originHits, 3)

    // The capture says which exit each call used, and nothing for the direct one.
    const seen = [...proxy.exchanges.values()]
    const via = (path: string) => seen.find((e) => e.path === path)?.exit
    assert.deepEqual(via('/hello'), { country: 'DE', ip: '198.51.100.7' })
    assert.deepEqual(via('/again'), { country: 'DE', ip: '198.51.100.7' })
    assert.equal(via('/direct'), undefined)
  } finally {
    await proxy.stop()
    await new Promise<void>((resolve) => origin.close(() => resolve()))
    await new Promise<void>((resolve) => exit.close(() => resolve()))
  }
})
