import assert from 'node:assert/strict'
import { test } from 'node:test'
import { blockQuic, unblockQuic, withSessionFields } from './quic'

function fake(handler: (cmd: string) => string) {
  const seen: string[] = []
  return { seen, su: async (cmd: string) => (seen.push(cmd), handler(cmd)) }
}

test('adds the reject rule for IPv4 and IPv6', async () => {
  const adb = fake((c) => (c.includes(' -C ') ? 'rc=1' : 'rc=0'))
  assert.deepEqual(await blockQuic(adb), { state: 'blocked', tool: 'iptables+ip6tables' })
  assert.ok(adb.seen.some((c) => c.startsWith('iptables -I OUTPUT -p udp --dport 443')))
})

test('does not add the rule twice', async () => {
  const adb = fake(() => 'rc=0')
  await blockQuic(adb)
  assert.ok(!adb.seen.some((c) => c.includes(' -I ')))
})

test('reports a kernel without the filter table, and an IPv4-only block as partial', async () => {
  const none = fake((c) => (c.includes(' -C ') ? 'rc=1' : "can't initialize iptables table `filter'\nrc=3"))
  const r = await blockQuic(none)
  assert.equal(r.state, 'unavailable')
  const v4 = fake((c) => (c.startsWith('ip6tables') && !c.includes(' -C ') ? 'rc=3' : c.includes(' -C ') ? 'rc=1' : 'rc=0'))
  assert.deepEqual(await blockQuic(v4), { state: 'partial', tool: 'iptables', reason: 'ip6tables failed' })
})

test('removes the rules on stop', async () => {
  const adb = fake(() => '')
  await unblockQuic(adb)
  assert.equal(adb.seen.length, 2)
  assert.ok(adb.seen.every((c) => c.includes(' -D OUTPUT ')))
})

test('a hooks event keeps the session fields the renderer shows', () => {
  const event = withSessionFields({ enabled: true, ready: true, starting: false, message: '' }, true, { state: 'blocked', tool: 'iptables' })
  assert.deepEqual(event.quic, { state: 'blocked', tool: 'iptables' })
  assert.equal(event.rooted, true)
})
