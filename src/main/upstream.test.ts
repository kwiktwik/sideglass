import { chmodSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { Readable } from 'node:stream'
import { createServer } from 'node:net'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import type { UpstreamExit } from '../shared'
import { UpstreamRoute, readLimited } from './upstream'
import { parseProxyUrl, parseSshTarget, settingsWithUpstream, sshReason, upstreamProblem } from './upstream-parse'

const exit: UpstreamExit = { ip: '203.0.113.8', country: 'IN', city: 'Mumbai', org: 'Test' }

/** The fake ssh is a `#!/usr/bin/env node` script on PATH, which Windows cannot start. */
const fakeSshSkip = process.platform === 'win32' ? 'the fake ssh needs a POSIX shebang' : false

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function fakeSsh(mode: 'listen' | 'die'): { dir: string; env: NodeJS.ProcessEnv; log: () => string; pids: () => string[] } {
  const dir = mkdtempSync(join(tmpdir(), 'sideglass-ssh-'))
  const pidDir = join(dir, 'pids')
  mkdirSync(pidDir)
  const log = join(dir, 'log')
  writeFileSync(log, '')
  writeFileSync(
    join(dir, 'ssh'),
    `#!/usr/bin/env node
const fs = require('fs')
const net = require('net')
const path = require('path')
const args = process.argv.slice(2)
fs.appendFileSync(process.env.FAKE_SSH_LOG, process.pid + ' ' + args.join(' ') + '\\n')
const pidFile = path.join(process.env.FAKE_SSH_PIDS, String(process.pid))
fs.writeFileSync(pidFile, '')
const stop = (code) => {
  try { fs.unlinkSync(pidFile) } catch (e) {}
  process.exit(code || 0)
}
process.on('SIGTERM', () => stop(0))
process.on('SIGINT', () => stop(0))
if (process.env.FAKE_SSH_MODE === 'die') {
  console.error('No route to host')
  stop(1)
}
let port = 0
for (let i = 0; i < args.length; i++) {
  if (args[i] === '-D') port = Number(String(args[i + 1]).split(':').pop())
}
const server = net.createServer((socket) => socket.end())
server.listen(port, '127.0.0.1', () => {
  process.stdin.on('end', () => {
    server.close()
    stop(0)
  })
  process.stdin.resume()
})
`,
  )
  chmodSync(join(dir, 'ssh'), 0o755)
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${dir}${delimiter}${process.env.PATH ?? ''}`,
    FAKE_SSH_LOG: log,
    FAKE_SSH_PIDS: pidDir,
    FAKE_SSH_MODE: mode,
  }
  return {
    dir,
    env,
    log: () => readFileSync(log, 'utf8'),
    pids: () => readdirSync(pidDir),
  }
}

test('ssh targets: user@host, aliases and ports', () => {
  assert.deepEqual(parseSshTarget('pi@203.0.113.7'), { target: 'pi@203.0.113.7', port: undefined })
  assert.deepEqual(parseSshTarget(' ssh://rajat@pi.example.com:2222 '), { target: 'rajat@pi.example.com', port: 2222 })
  assert.deepEqual(parseSshTarget('SSH://rajat@pi.example.com:2222'), { target: 'rajat@pi.example.com', port: 2222 })
  assert.deepEqual(parseSshTarget('ssh://user@host:22/'), { target: 'user@host', port: 22 })
  assert.deepEqual(parseSshTarget('pi'), { target: 'pi', port: undefined })
  assert.deepEqual(parseSshTarget('my_pi'), { target: 'my_pi', port: undefined })
  assert.deepEqual(parseSshTarget('user@my_pi'), { target: 'user@my_pi', port: undefined })
  assert.deepEqual(parseSshTarget('user@[2001:db8::1]'), { target: 'user@[2001:db8::1]', port: undefined })
  assert.deepEqual(parseSshTarget('ssh://user@[2001:db8::1]:2222/'), { target: 'user@[2001:db8::1]', port: 2222 })
})

test('ssh targets that could become ssh options are refused', () => {
  assert.equal(parseSshTarget('-oProxyCommand=sh'), null)
  assert.equal(parseSshTarget('pi@host -D 1'), null)
  assert.equal(parseSshTarget('pi@host:99999'), null)
  assert.equal(parseSshTarget(''), null)
  assert.equal(parseSshTarget('user@[2001:db8::1]:99999'), null)
})

test('proxy URLs need a supported scheme, host and port', () => {
  assert.equal(parseProxyUrl('socks5h://127.0.0.1:1080'), 'socks5h://127.0.0.1:1080')
  assert.equal(parseProxyUrl('http://proxy.local:3128/'), 'http://proxy.local:3128')
  assert.equal(parseProxyUrl('socks5h://127.0.0.1'), null)
  assert.equal(parseProxyUrl('ftp://x:21'), null)
  assert.equal(parseProxyUrl('not a url'), null)
})

test('upstreamProblem explains unusable settings only', () => {
  assert.equal(upstreamProblem(undefined), null)
  assert.equal(upstreamProblem({ kind: 'direct' }), null)
  assert.equal(upstreamProblem({ kind: 'ssh', target: 'pi' }), null)
  assert.equal(upstreamProblem({ kind: 'ssh', target: 'my_pi' }), null)
  assert.match(upstreamProblem({ kind: 'ssh', target: '-x' }) ?? '', /user@host/)
  assert.match(upstreamProblem({ kind: 'ssh', target: '' }) ?? '', /user@host/)
  assert.match(upstreamProblem({ kind: 'proxy', url: 'nope' }) ?? '', /host and port/)
  assert.match(upstreamProblem({ kind: 'proxy', url: 'socks5h://127.0.0.1' }) ?? '', /host and port/)
})

test('an unusable exit is not stored over a working one', () => {
  const saved = { phone: 'virtual' as const, upstream: { kind: 'ssh' as const, target: 'good@host' } }
  const rejected = settingsWithUpstream(saved, { kind: 'ssh', target: '' })
  assert.equal('error' in rejected, true)
  assert.equal(saved.upstream?.kind === 'ssh' && saved.upstream.target, 'good@host')
  const cleared = settingsWithUpstream(saved, { kind: 'direct' })
  assert.equal('error' in cleared, false)
  if ('error' in cleared) return
  assert.equal(cleared.settings.upstream, undefined)
  assert.equal(cleared.settings.phone, 'virtual')
})

test('ssh errors become actionable sentences', () => {
  assert.match(sshReason('rajat@pi: Permission denied (publickey).') ?? '', /key-based/)
  assert.match(sshReason('ssh: Could not resolve hostname pi: nodename nor servname') ?? '', /not found/)
  assert.match(sshReason('dial tcp: lookup x: no such host\nConnection closed by UNKNOWN port 65535') ?? '', /Connection closed/)
  assert.match(sshReason('ENOENT') ?? '', /OpenSSH/)
  assert.match(sshReason('spawn ssh ENOENT') ?? '', /OpenSSH/)
  assert.match(sshReason('No route to host\nWarning: permanently added the host') ?? '', /No route to host/)
  assert.equal(sshReason('channel 0: open failed\nWarning: identity file not accessible'), 'channel 0: open failed.')
  assert.equal(sshReason(''), null)
})

test('an exit lookup body is capped', async () => {
  await assert.rejects(readLimited(Readable.from([Buffer.alloc(70 * 1024, 97)]), 64 * 1024), /too large/)
  assert.equal(await readLimited(Readable.from(['{"ip":"1"}']), 100), '{"ip":"1"}')
})

test('a missing ssh binary reports the error and retries instead of staying on Connecting', async () => {
  const route = new UpstreamRoute({ probe: async () => exit, env: { ...process.env, PATH: '/nonexistent' } })
  const logs: string[] = []
  route.on('log', (line) => logs.push(line))
  try {
    await route.apply({ kind: 'ssh', target: 'pi@example.com' })
    assert.equal(route.state.state, 'error')
    assert.match(route.state.message ?? '', /OpenSSH/)
    assert.match(route.state.message ?? '', /Retrying/)
    await delay(3200)
    assert.equal(route.state.state, 'error')
    assert.equal(logs.length >= 2, true)
    assert.match(logs[1] ?? '', /OpenSSH/)
  } finally {
    route.stop()
  }
})

test('an unusable ssh target fails closed on the discard port', async () => {
  const route = new UpstreamRoute()
  await route.apply({ kind: 'ssh', target: '' })
  assert.equal(route.state.state, 'error')
  assert.equal(route.proxyUrl(), 'socks5h://127.0.0.1:9')
  route.stop()
})

test('a tunnel that is up stays up when the exit lookup fails, and the lookup is retried', { skip: fakeSshSkip }, async () => {
  const fake = fakeSsh('listen')
  let calls = 0
  const route = new UpstreamRoute({
    env: fake.env,
    lookupRetryMs: 40,
    probe: async () => {
      calls++
      throw new Error('ipinfo blocked')
    },
  })
  try {
    await route.apply({ kind: 'ssh', target: 'pi@example.com' })
    assert.equal(route.state.state, 'up')
    assert.equal(route.state.exit, undefined)
    assert.match(route.state.message ?? '', /ipinfo blocked/)
    assert.equal(fake.pids().length, 1)
    await delay(120)
    assert.equal(calls >= 2, true)
    assert.equal(route.state.state, 'up')
    assert.equal(fake.pids().length, 1)
  } finally {
    route.stop()
    await delay(200)
    assert.deepEqual(fake.pids(), [])
    rmSync(fake.dir, { recursive: true, force: true })
  }
})

test('a successful lookup records the exit, and stop closes the tunnel', { skip: fakeSshSkip }, async () => {
  const fake = fakeSsh('listen')
  const route = new UpstreamRoute({ env: fake.env, probe: async () => exit })
  try {
    await route.apply({ kind: 'ssh', target: 'pi@example.com' })
    assert.equal(route.state.state, 'up')
    assert.equal(route.state.exit?.country, 'IN')
    assert.match(route.proxyUrl() ?? '', /^socks5h:\/\/127\.0\.0\.1:\d+$/)
    assert.notEqual(route.proxyUrl(), 'socks5h://127.0.0.1:9')
  } finally {
    route.stop()
    await delay(200)
    assert.deepEqual(fake.pids(), [])
    rmSync(fake.dir, { recursive: true, force: true })
  }
})

test('ssh that exits is retried, and Check again does not replace that error while the tunnel is down', { skip: fakeSshSkip }, async () => {
  const fake = fakeSsh('die')
  const route = new UpstreamRoute({ env: fake.env, probe: async () => exit })
  try {
    await route.apply({ kind: 'ssh', target: 'pi@example.com' })
    assert.match(route.state.message ?? '', /No route to host/)
    await route.check()
    assert.match(route.state.message ?? '', /No route to host/)
    assert.doesNotMatch(route.state.message ?? '', /ECONNREFUSED|looked up/)
    await delay(3200)
    assert.equal(fake.log().trim().split('\n').length >= 2, true)
  } finally {
    route.stop()
    rmSync(fake.dir, { recursive: true, force: true })
  }
})

test('overlapping apply calls leave one ssh process, on the latest target', { skip: fakeSshSkip }, async () => {
  const fake = fakeSsh('listen')
  const route = new UpstreamRoute({ env: fake.env, probe: async () => exit })
  try {
    const first = route.apply({ kind: 'ssh', target: 'a@one.example' })
    const second = route.apply({ kind: 'ssh', target: 'b@two.example' })
    await Promise.all([first, second])
    await delay(200)
    assert.equal(fake.pids().length, 1)
    assert.match(fake.log(), /b@two\.example/)
    assert.doesNotMatch(fake.log(), /a@one\.example/)
    route.stop()
    await delay(200)
    assert.deepEqual(fake.pids(), [])
  } finally {
    route.stop()
    await delay(200)
    rmSync(fake.dir, { recursive: true, force: true })
  }
})

test('stop during apply does not leave an ssh process', { skip: fakeSshSkip }, async () => {
  const fake = fakeSsh('listen')
  const route = new UpstreamRoute({ env: fake.env, probe: async () => exit })
  try {
    const pending = route.apply({ kind: 'ssh', target: 'pi@example.com' })
    route.stop()
    await pending
    await delay(300)
    assert.deepEqual(fake.pids(), [])
  } finally {
    route.stop()
    rmSync(fake.dir, { recursive: true, force: true })
  }
})

test('a proxy that is not listening is an error, and a listening proxy stays up when the lookup fails', async () => {
  const down = new UpstreamRoute({ probe: async () => exit })
  await down.apply({ kind: 'proxy', url: 'http://127.0.0.1:9' })
  assert.equal(down.state.state, 'error')
  assert.match(down.state.message ?? '', /connect/i)
  down.stop()

  const server = createServer((socket) => socket.end())
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as AddressInfo).port
  const up = new UpstreamRoute({
    probe: async () => {
      throw new Error('ipinfo blocked')
    },
  })
  try {
    await up.apply({ kind: 'proxy', url: `http://127.0.0.1:${port}` })
    assert.equal(up.state.state, 'up')
    assert.match(up.state.message ?? '', /ipinfo blocked/)
    assert.equal(up.proxyUrl(), `http://127.0.0.1:${port}`)
  } finally {
    up.stop()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('a country exit routes through its proxy, records the country, and refuses a country with no exit', async () => {
  const listener = createServer((socket) => socket.destroy())
  await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', () => resolve()))
  const port = (listener.address() as AddressInfo).port
  const route = new UpstreamRoute({ probe: async () => ({ ip: '198.51.100.7', country: 'DE', city: 'Frankfurt', org: 'Test' }), geoExits: { DE: `socks5h://127.0.0.1:${port}` } })
  try {
    assert.equal(route.exitUsed(), undefined)
    await route.apply({ kind: 'geo', country: 'de' })
    assert.equal(route.state.state, 'up')
    assert.equal(route.proxyUrl(), `socks5h://127.0.0.1:${port}`)
    assert.deepEqual(route.exitUsed(), { country: 'DE', ip: '198.51.100.7' })

    // No exit in Japan: it fails closed on port 9 instead of leaving directly.
    await route.apply({ kind: 'geo', country: 'JP' })
    assert.equal(route.state.state, 'error')
    assert.match(route.state.message ?? '', /no exit in Japan/i)
    assert.equal(route.proxyUrl(), 'socks5h://127.0.0.1:9')

    await route.apply({ kind: 'direct' })
    assert.equal(route.exitUsed(), undefined)
  } finally {
    route.stop()
    await new Promise<void>((resolve) => listener.close(() => resolve()))
  }
})

test('geo settings: only a listed country is accepted, and an unknown one is not stored', () => {
  assert.equal(upstreamProblem({ kind: 'geo', country: 'DE' }), null)
  assert.match(upstreamProblem({ kind: 'geo', country: 'XX' }) ?? '', /Pick a country/)
  assert.match(upstreamProblem({ kind: 'geo', country: 'JP' }, { DE: 'socks5h://h:1' }) ?? '', /no exit in Japan/i)
  const saved = { upstream: { kind: 'geo' as const, country: 'DE' } }
  assert.equal('error' in settingsWithUpstream(saved, { kind: 'geo', country: 'ZZ' }), true)
  const ok = settingsWithUpstream(saved, { kind: 'geo', country: 'JP' }, { JP: 'socks5h://h:1' })
  assert.equal('error' in ok, false)
})
