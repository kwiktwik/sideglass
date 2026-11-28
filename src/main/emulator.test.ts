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

test('phone DNS keeps the host resolvers first and adds public fallbacks', async () => {
  const { phoneDnsServers } = await import('./emulator')
  assert.equal(phoneDnsServers(['100.64.0.2']), '100.64.0.2,8.8.8.8,1.1.1.1')
  assert.equal(phoneDnsServers(['127.0.0.1', '::1', '8.8.8.8']), '8.8.8.8,1.1.1.1')
  assert.equal(phoneDnsServers(['10.0.0.1', '10.0.0.2', '10.0.0.3', '10.0.0.4']), '10.0.0.1,10.0.0.2,10.0.0.3,10.0.0.4')
})
