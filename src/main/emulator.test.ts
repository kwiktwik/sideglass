import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseLockPid } from './emulator'

test('parseLockPid reads the NUL-terminated pid qemu writes', () => {
  assert.equal(parseLockPid('65385\0'), 65385)
  assert.equal(parseLockPid('65385 \n'), 65385)
})

test('parseLockPid treats an empty lock as no pid and junk as invalid', () => {
  assert.equal(parseLockPid(''), 0)
  assert.equal(parseLockPid('\0\0'), 0)
  assert.ok(Number.isNaN(parseLockPid('abc')))
})

test('phone DNS keeps reachable host resolvers first and always adds a public fallback', async () => {
  const { phoneDnsServers } = await import('./emulator')
  assert.equal(phoneDnsServers(['100.64.0.2']), '8.8.8.8,1.1.1.1')
  assert.equal(phoneDnsServers(['127.0.0.1', '::1', '8.8.8.8']), '8.8.8.8,1.1.1.1')
  assert.equal(
    phoneDnsServers(['100.100.100.100', 'fd7a:115c:a1e0::53', '192.168.1.1']),
    '192.168.1.1,8.8.8.8,1.1.1.1',
  )
  assert.equal(phoneDnsServers(['10.0.0.1', '10.0.0.2', '10.0.0.3', '10.0.0.4']), '10.0.0.1,10.0.0.2,10.0.0.3,8.8.8.8')
  // 100.63.x and 100.128.x are outside 100.64.0.0/10 and stay.
  assert.equal(phoneDnsServers(['100.63.0.1', '100.128.0.1']), '100.63.0.1,100.128.0.1,8.8.8.8,1.1.1.1')
  // Emulators before 36.6.4 ask only the first address: it must never be a VPN/CGNAT or loopback one.
  for (const host of [['100.64.0.2'], ['100.100.100.100', '192.168.1.1'], ['100.127.255.254'], ['127.0.0.53']]) {
    const first = phoneDnsServers(host).split(',')[0]
    assert.ok(!/^(127\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(first), `${host} -> ${first}`)
    assert.ok(phoneDnsServers(host).includes('8.8.8.8'))
  }
})
