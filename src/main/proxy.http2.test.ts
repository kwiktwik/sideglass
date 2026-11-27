import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import tls from 'node:tls'
import { loadOrCreateCa } from './certificate'
import { CaptureProxy } from './proxy'

/** CONNECT through the proxy, then a TLS handshake offering these protocols. Returns the one chosen. */
function negotiated(port: number, offered: string[]): Promise<string | false | null> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => socket.write('CONNECT play.googleapis.com:443 HTTP/1.1\r\nHost: play.googleapis.com:443\r\n\r\n'))
    socket.setTimeout(8_000, () => socket.destroy(new Error('timed out')))
    socket.once('error', reject)
    socket.once('data', (head) => {
      if (!/^HTTP\/1\.1 200/.test(head.toString())) return reject(new Error(`CONNECT refused: ${head}`))
      const secure = tls.connect({ socket, servername: 'play.googleapis.com', ALPNProtocols: offered, rejectUnauthorized: false }, () => {
        resolve(secure.alpnProtocol)
        secure.destroy()
      })
      secure.once('error', reject)
    })
  })
}

test('apps that offer HTTP/2 get it, so gRPC (Google Play) works through the proxy', async () => {
  const ca = await loadOrCreateCa(join(mkdtempSync(join(tmpdir(), 'sideglass-proxy-h2-')), 'ca'))
  const proxy = new CaptureProxy()
  try {
    const port = await proxy.start(ca)
    assert.equal(await negotiated(port, ['h2', 'http/1.1']), 'h2')
    assert.equal(await negotiated(port, ['http/1.1']), 'http/1.1')
  } finally {
    await proxy.stop()
  }
})
