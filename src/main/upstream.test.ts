import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseProxyUrl, parseSshTarget, sshReason, upstreamProblem } from './upstream'

test('ssh targets: user@host, aliases and ports', () => {
  assert.deepEqual(parseSshTarget('pi@203.0.113.7'), { target: 'pi@203.0.113.7', port: undefined })
  assert.deepEqual(parseSshTarget(' ssh://rajat@pi.example.com:2222 '), { target: 'rajat@pi.example.com', port: 2222 })
  assert.deepEqual(parseSshTarget('pi'), { target: 'pi', port: undefined })
})

test('ssh targets that could become ssh options are refused', () => {
  assert.equal(parseSshTarget('-oProxyCommand=sh'), null)
  assert.equal(parseSshTarget('pi@host -D 1'), null)
  assert.equal(parseSshTarget('pi@host:99999'), null)
  assert.equal(parseSshTarget(''), null)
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
  assert.match(upstreamProblem({ kind: 'ssh', target: '-x' }) ?? '', /user@host/)
  assert.match(upstreamProblem({ kind: 'proxy', url: 'nope' }) ?? '', /proxy URL/)
})

test('ssh errors become actionable sentences', () => {
  assert.match(sshReason('rajat@pi: Permission denied (publickey).') ?? '', /key-based/)
  assert.match(sshReason('ssh: Could not resolve hostname pi: nodename nor servname') ?? '', /not found/)
  assert.match(sshReason('dial tcp: lookup x: no such host\nConnection closed by UNKNOWN port 65535') ?? '', /Connection closed/)
  assert.equal(sshReason(''), null)
})
