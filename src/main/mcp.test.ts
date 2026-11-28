import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { Controller } from './controller'
import { History } from './history'
import { CHANGES_PHONE, createMcpServer, handleMcpRequest, existingFiles, otherDrivers, upstreamFromTool, type ArtifactStore } from './mcp'
import { PhoneLease } from './lease'
import { endpointSummary, pathTemplate } from './endpoints'
import { keepBytes, type Exchange } from './proxy'
import { ProtoSchema } from './schema'
import type { Upstream, UpstreamState } from '../shared'
import { Slot } from '../server/slot'

/** A connected MCP client on a server whose controller and session are the given fakes. */
async function connect(controller: Record<string, unknown>, artifacts?: Partial<ArtifactStore>) {
  const store: ArtifactStore = {
    save: async (name, write) => {
      const path = join(mkdtempSync(join(tmpdir(), 'sg-art-')), name)
      await write(path)
      return { path }
    },
    localFiles: (given) => given,
    ...artifacts,
  }
  const server = createMcpServer(controller as unknown as Controller, store)
  const [a, b] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'test', version: '1' })
  await Promise.all([server.connect(a), client.connect(b)])
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = (await client.callTool({ name, arguments: args })) as { content: { type: string; text?: string }[]; isError?: boolean }
    return { text: result.content.map((c) => c.text ?? '').join('\n'), isError: Boolean(result.isError) }
  }
  return { client, call }
}

/** A controller whose session is `session`. */
function withSession(session: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return {
    session,
    requireSession: () => session,
    settings: () => ({}),
    note: () => null,
    upstream: { state: { state: 'off' } },
    lease: new PhoneLease(),
    ...extra,
  }
}

test('network exit kinds map to the saved form', () => {
  assert.deepEqual(upstreamFromTool('off'), { kind: 'direct' })
  assert.deepEqual(upstreamFromTool('ssh', ' pi@in.example.com:2222 '), { kind: 'ssh', target: 'pi@in.example.com:2222' })
  assert.deepEqual(upstreamFromTool('socks', '127.0.0.1:1080'), { kind: 'proxy', url: 'socks5h://127.0.0.1:1080' })
  assert.deepEqual(upstreamFromTool('http', 'proxy.local:3128'), { kind: 'proxy', url: 'http://proxy.local:3128' })
  assert.deepEqual(upstreamFromTool('socks', 'socks4://10.0.0.1:1080'), { kind: 'proxy', url: 'socks4://10.0.0.1:1080' })
  assert.equal(typeof upstreamFromTool('ssh', ''), 'string')
})

test('set_network_exit saves through the controller and reports the exit IP and country', async () => {
  let saved: Upstream | undefined
  const upstream = { state: { state: 'off' } as UpstreamState }
  const controller = withSession(
    {},
    {
      upstream,
      settings: () => ({ upstream: saved }),
      invoke: async (channel: string, args: unknown[]) => {
        if (channel === 'upstream:set') {
          saved = args[0] as Upstream
          upstream.state = { state: 'connecting' }
          setTimeout(() => (upstream.state = { state: 'up', exit: { ip: '103.1.2.3', country: 'IN', city: 'Mumbai', org: 'AS1' } }), 50)
          return { saved: true, state: upstream.state }
        }
        if (channel === 'upstream:check') return upstream.state
        throw new Error(channel)
      },
    },
  )
  const { call } = await connect(controller)
  const set = await call('set_network_exit', { kind: 'ssh', target: 'pi@in-box' })
  assert.equal(set.isError, false)
  assert.deepEqual(saved, { kind: 'ssh', target: 'pi@in-box' })
  const report = JSON.parse(set.text)
  assert.equal(report.state, 'up')
  assert.equal(report.exitIp, '103.1.2.3')
  assert.equal(report.country, 'IN')
  assert.equal(JSON.parse((await call('check_network_exit')).text).country, 'IN')
  assert.equal(JSON.parse((await call('network_exit')).text).configured.target, 'pi@in-box')
})

test('a rejected network exit is an error and nothing changes', async () => {
  const controller = withSession(
    {},
    { invoke: async () => ({ saved: false, state: { state: 'error', message: 'Enter the computer as user@host or user@host:port.' } }) },
  )
  const { call } = await connect(controller)
  const result = await call('set_network_exit', { kind: 'ssh', target: '-oProxyCommand=x' })
  assert.equal(result.isError, true)
  assert.match(result.text, /user@host/)
})

test('install_apk installs every split together through the host file check', async () => {
  let installed: string[] = []
  const controller = withSession({ installApk: async (paths: string[]) => ((installed = paths), 'Success') })
  const { call } = await connect(controller, { localFiles: (given) => given.map((g) => `/checked/${g}`) })
  const result = await call('install_apk', { paths: ['base.apk', 'split_config.arm64_v8a.apk'] })
  assert.equal(result.text, 'Success')
  assert.deepEqual(installed, ['/checked/base.apk', '/checked/split_config.arm64_v8a.apk'])
  const refused = await connect(controller, {
    localFiles: () => {
      throw new Error('The lab only opens uploaded files.')
    },
  })
  assert.equal((await refused.call('install_apk', { paths: ['/etc/passwd'] })).isError, true)
})

test('the desktop takes absolute paths to files only', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-files-'))
  writeFileSync(join(dir, 'a.apk'), 'x')
  assert.deepEqual(existingFiles([join(dir, 'a.apk')]), [join(dir, 'a.apk')])
  assert.throws(() => existingFiles(['a.apk']), /absolute/)
  assert.throws(() => existingFiles([dir]), /No such file/)
})

test('the lab opens upload ids and files under its own folders, not other paths or links out of them', () => {
  const home = mkdtempSync(join(tmpdir(), 'sg-lab-'))
  const extra = mkdtempSync(join(tmpdir(), 'sg-artifacts-'))
  writeFileSync(join(extra, 'app.apk'), 'x')
  const slot = new Slot(1, home, '/d/1/', () => undefined, [extra])
  const id = 'c'.repeat(32)
  mkdirSync(join(slot.uploadsDir, id))
  writeFileSync(join(slot.uploadsDir, id, 'base.apk'), 'x')
  assert.deepEqual(slot.artifacts.localFiles([id]), [join(slot.uploadsDir, id, 'base.apk')])
  assert.ok(slot.artifacts.localFiles([join(slot.uploadsDir, id, 'base.apk')])[0].endsWith('base.apk'))
  assert.ok(slot.artifacts.localFiles([join(extra, 'app.apk')])[0].endsWith('app.apk'))
  assert.throws(() => slot.artifacts.localFiles(['/etc/hostname']), /only opens uploaded files|No such file/)
  symlinkSync('/etc/hostname', join(slot.uploadsDir, id, 'link.apk'))
  assert.throws(() => slot.artifacts.localFiles([join(slot.uploadsDir, id, 'link.apk')]), /only opens uploaded files|No such file/)
})

function exchange(id: string, over: Partial<Exchange> = {}): Exchange {
  return {
    id,
    startedAt: 1_000,
    method: 'GET',
    url: `https://api.example.com/v1/items/${id}`,
    host: 'api.example.com',
    path: `/v1/items/${id}`,
    requestHeaders: {},
    state: 'done',
    status: 200,
    ...over,
  } as Exchange
}

test('history search narrows by app, host and time', async () => {
  const history = new History(join(mkdtempSync(join(tmpdir(), 'sg-hist-')), 'history.sqlite'))
  history.open()
  history.save(exchange('a', { app: 'com.kora', startedAt: 1_000 }))
  history.save(exchange('b', { app: 'com.other', startedAt: 2_000 }))
  history.save(exchange('c', { app: 'com.kora', startedAt: 3_000, host: 'cdn.example.net', url: 'https://cdn.example.net/x', path: '/x' }))
  assert.deepEqual(history.search('', { app: 'com.kora' }).map((r) => r.id).sort(), ['a', 'c'])
  assert.deepEqual(history.search('', { host: 'cdn.' }).map((r) => r.id), ['c'])
  assert.deepEqual(history.search('items', { since: 1_500 }).map((r) => r.id), ['b'])
  assert.deepEqual(history.search('100%_', {}).length, 0)

  const session = {
    sessions: () => history.list(),
    searchSessions: (q: string, f: object) => history.search(q, f),
    loadSession: (id: string) => history.load(id),
  }
  const { call } = await connect(withSession(session))
  assert.match((await call('list_sessions')).text, /3 calls/)
  const found = await call('search_history', { query: '', app: 'com.kora', since: 2_000 })
  assert.match(found.text, /^1 matching/)
  assert.match(found.text, /cdn\.example\.net\/x {2}\[com\.kora\]/)
  assert.equal((await call('load_session', { id: history.sessionId })).text.split('\n').length, 3)
  history.close()
})

test('binary bodies are kept for decoding, small ones only', () => {
  const bytes = Buffer.from([0x0a, 0x02, 0x68, 0x69])
  assert.equal(keepBytes(bytes, 'application/x-protobuf'), bytes)
  assert.equal(keepBytes(bytes, 'application/octet-stream'), undefined)
  assert.equal(keepBytes(bytes, 'application/octet-stream', true), bytes)
  assert.equal(keepBytes(Buffer.alloc(300 * 1024, 1), 'application/octet-stream', true), undefined)
})

test('get_request decodes protobuf bodies by type after load_proto, or by field number without one', async () => {
  const schema = new ProtoSchema()
  // GetItem { name: "hi" }
  const body = Buffer.from([0x0a, 0x02, 0x68, 0x69])
  const found = exchange('p', { contentType: 'application/octet-stream', responseBody: '<binary, 4 bytes>', responseBytes: body })
  const session = { schema, getExchange: (id: string) => (id === 'p' ? found : null) }
  const { call } = await connect(withSession(session))
  const loaded = await call('load_proto', { source: 'syntax = "proto3"; package shop; message GetItem { string name = 1; }' })
  assert.deepEqual(JSON.parse(loaded.text), ['shop.GetItem'])
  const plain = JSON.parse((await call('get_request', { id: 'p' })).text)
  assert.equal(plain.responseBody, '<binary, 4 bytes>')
  const fields = JSON.parse((await call('get_request', { id: 'p', decode: 'proto' })).text)
  assert.equal(fields.responseBody, '1: "hi"')
  const typed = JSON.parse((await call('get_request', { id: 'p', decode: 'proto', message_type: 'shop.GetItem' })).text)
  assert.deepEqual(JSON.parse(typed.responseBody), { name: 'hi' })
  assert.match(typed.requestBody, /not kept as bytes/)
})

test('watch_request passes the interval in the form the watcher checks', async () => {
  const calls: unknown[][] = []
  const controller = withSession({}, { invoke: async (channel: string, args: unknown[]) => (calls.push([channel, ...args]), { id: 'w1', name: 'feed' }) })
  const { call } = await connect(controller)
  await call('watch_request', { id: 'r1', name: 'feed', every: 5, unit: 'min', ignore_keys: ['ts'] })
  assert.deepEqual(calls[0], ['watcher:watch', 'r1', { name: 'feed', every: { value: 5, unit: 'min' }, ignoreKeys: ['ts'] }])
})

test('a phone lease blocks other owners, renews on use and expires', () => {
  let now = 0
  const lease = new PhoneLease(() => now)
  lease.check(undefined)
  lease.claim('agent-a', 60)
  assert.throws(() => lease.check('agent-b'), /claimed by "agent-a"/)
  assert.throws(() => lease.check(undefined), /claimed by "agent-a"/)
  assert.throws(() => lease.claim('agent-b', 60), /claimed by "agent-a"/)
  now = 50_000
  lease.check('agent-a')
  now = 100_000
  assert.equal(lease.current()?.heldBy, 'agent-a')
  now = 111_000
  assert.equal(lease.current(), null)
  lease.claim('agent-b', 60)
  assert.throws(() => lease.release('agent-a'), /Only they can release/)
  assert.equal(lease.current()?.heldBy, 'agent-b', 'a non-holder cannot clear a live claim')
  assert.equal(lease.release('agent-b'), true)
  assert.equal(lease.release('agent-b'), false)
  lease.claim('agent-c', 1)
  now += 9_000
  assert.equal(lease.current()?.heldBy, 'agent-c', 'a ttl under 10 s is raised to 10 s')
  now += 2_000
  assert.equal(lease.current(), null)
  assert.throws(() => lease.claim('  ', 60), /Give owner/)
})

/** A phone that records the adb shell commands it was sent. */
function fakePhone(shellOut: (cmd: string) => string = () => '') {
  const commands: string[] = []
  const device = {
    screenSize: async () => ({ width: 1000, height: 2000 }),
    shell: async (cmd: string) => (commands.push(cmd), shellOut(cmd)),
  }
  return { commands, session: { device, proxy: { exchanges: new Map(), tlsFailures: [] }, hooksState: () => null, hookProblem: async () => null, recordingState: () => null } }
}

test('while claimed, input from others fails naming the holder, reads still work', async () => {
  const phone = fakePhone()
  const lease = new PhoneLease()
  const controller = withSession(phone.session, { lease, slot: 1, starting: false, progress: null, setupLog: [] })
  const { client, call } = await connect(controller)

  assert.equal((await call('tap', { x: 10, y: 10 })).isError, false, 'an unclaimed phone works as before')
  assert.equal(JSON.parse((await call('claim_phone', { owner: 'kora-run', ttl_s: 600 })).text).heldBy, 'kora-run')

  const blocked = await call('tap', { x: 10, y: 10, owner: 'other' })
  assert.equal(blocked.isError, true)
  assert.match(blocked.text, /claimed by "kora-run"/)
  assert.equal((await call('stop_phone')).isError, true)
  assert.equal((await call('tap', { x: 10, y: 10, owner: 'kora-run' })).isError, false)
  assert.equal(phone.commands.filter((c) => c.startsWith('input tap')).length, 2)
  assert.equal((await call('list_requests', { hide_google: false })).isError, false)

  const status = JSON.parse((await call('status')).text)
  assert.equal(status.heldBy, 'kora-run')
  assert.ok(status.expiresAt)

  assert.equal((await call('release_phone', { owner: 'other' })).isError, true)
  assert.equal((await call('release_phone', { owner: 'kora-run' })).text, 'Released.')
  assert.equal((await call('tap', { x: 10, y: 10, owner: 'other' })).isError, false)

  const tools = (await client.listTools()).tools
  for (const name of CHANGES_PHONE) {
    const tool = tools.find((t) => t.name === name)
    assert.ok(tool, `${name} is a tool`)
    assert.ok((tool.inputSchema.properties as Record<string, unknown>).owner, `${name} takes owner`)
  }
  assert.equal((tools.find((t) => t.name === 'get_request')!.inputSchema.properties as Record<string, unknown>).owner, undefined)
})

test('status lists test drivers someone else runs on the phone', () => {
  const ps = [
    'ARGS',
    'app_process / com.genymobile.scrcpy.Server 3.1',
    'uiautomator dump /sdcard/sg-ui.xml',
    'app_process /system/bin com.android.commands.monkey.Monkey -p com.x 500',
    'am instrument -w io.appium.uiautomator2.server.test/androidx.test.runner.AndroidJUnitRunner',
    'grep uiautomator',
  ].join('\n')
  const found = otherDrivers(ps)
  assert.equal(found.length, 2)
  assert.match(found[0], /monkey/)
  assert.match(found[1], /appium/)
})

test('over HTTP, the X-Sideglass-Owner header stands in for the owner argument', async () => {
  const phone = fakePhone()
  const controller = withSession(phone.session)
  const store = { save: async () => ({ path: '' }), localFiles: (g: string[]) => g }
  const http = createServer((req, res) => void handleMcpRequest(req, res, controller as unknown as Controller, store))
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/`
  const callOver = async (owner: string | null, name: string, args: Record<string, unknown>) => {
    const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
    if (owner) headers['x-sideglass-owner'] = owner
    const body = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }
    const reply = (await (await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) })).json()) as { result: { isError?: boolean; content: { text: string }[] } }
    return reply.result
  }
  try {
    await callOver('agent-a', 'claim_phone', { owner: 'agent-a' })
    assert.equal((await callOver('agent-b', 'tap', { x: 1, y: 1 })).isError, true)
    assert.equal((await callOver('agent-a', 'tap', { x: 1, y: 1 })).isError ?? false, false)
    assert.equal((await callOver('agent-a', 'release_phone', {})).content[0].text, 'Released.')
  } finally {
    http.close()
  }
})

test('path templates collapse ids, numbers, uuids and tokens but keep route names', () => {
  assert.equal(pathTemplate('/v1/users/48213/orders?page=2'), '/v1/users/{id}/orders')
  assert.equal(pathTemplate('/v1/orders/3f2b9c1e-8a41-4c2b-9d1e-2b3c4d5e6f70'), '/v1/orders/{id}')
  assert.equal(pathTemplate('/feed/5f0c7a1b2c3d4e5f6a7b8c9d/items'), '/feed/{id}/items')
  assert.equal(pathTemplate('/s/aZ3kP9xQ2mL7vN4bR8tY1w'), '/s/{id}')
  assert.equal(pathTemplate('/api/getUserProfileV2'), '/api/getUserProfileV2')
  assert.equal(pathTemplate('/shop/order-48213'), '/shop/{id}')
  assert.equal(pathTemplate('/'), '/')
})

test('endpoints groups calls with counts, statuses, first and last seen and an example', () => {
  const row = (id: string, path: string, startedAt: number, status: number, over: Record<string, unknown> = {}) =>
    ({ id, method: 'GET', host: 'api.kora.app', path, url: `https://api.kora.app${path}`, startedAt, status, state: 'done', app: 'com.kora', ...over }) as never
  const rows = [
    row('1', '/v1/products/11', 100, 200),
    row('2', '/v1/products/12', 200, 404),
    row('3', '/v1/products/13', 300, 200),
    row('4', '/v1/cart', 150, 200, { method: 'POST' }),
    row('5', '/v1/x', 50, 200, { host: 'www.googleapis.com' }),
    row('6', '/v1/products/14', 400, 200, { app: 'com.other' }),
  ]
  const groups = endpointSummary(rows, { app: 'com.kora' })
  assert.equal(groups.length, 2)
  assert.deepEqual(
    { ...groups[0], apps: undefined },
    { method: 'GET', host: 'api.kora.app', path: '/v1/products/{id}', count: 3, statuses: { 200: 2, 404: 1 }, apps: undefined, firstSeen: 100, lastSeen: 300, exampleId: '3' },
  )
  assert.equal(groups[1].method, 'POST')
  assert.equal(endpointSummary(rows, { hideGoogle: false }).length, 3)
  assert.equal(endpointSummary(rows, { since: 250 }).reduce((n, g) => n + g.count, 0), 2)
})

const DUMP = `<?xml version="1.0"?><hierarchy rotation="0">
<node text="Add to cart" resource-id="com.kora:id/add" class="android.widget.Button" clickable="true" bounds="[100,200][300,260]" />
</hierarchy>`

test('wait_for returns when the element appears or the request arrives, and times out otherwise', async () => {
  let screen = '<hierarchy></hierarchy>'
  const phone = fakePhone((cmd) => (cmd.startsWith('uiautomator dump') ? screen : ''))
  const exchanges = phone.session.proxy.exchanges as Map<string, unknown>
  const { call } = await connect(withSession(phone.session))
  setTimeout(() => (screen = DUMP), 300)
  const appeared = await call('wait_for', { element: 'add to cart', timeout_ms: 5_000 })
  assert.equal(appeared.isError, false)
  assert.match(JSON.parse(appeared.text).element, /Add to cart/)
  const dumps = phone.commands.filter((c) => c.startsWith('uiautomator dump')).map((c) => c.split(' ')[2])
  assert.equal(new Set(dumps).size, dumps.length, 'every dump uses its own file')

  setTimeout(() => (screen = '<hierarchy></hierarchy>'), 300)
  assert.match(JSON.parse((await call('wait_for', { element: 'Add to cart', gone: true, timeout_ms: 5_000 })).text).element, /gone/)

  setTimeout(() => exchanges.set('r9', exchange('r9', { startedAt: Date.now(), url: 'https://api.kora.app/v1/checkout' })), 300)
  assert.match(JSON.parse((await call('wait_for', { request_contains: '/checkout', timeout_ms: 5_000 })).text).request, /^r9 /)

  const late = await call('wait_for', { request_contains: '/never', timeout_ms: 600 })
  assert.equal(late.isError, true)
  assert.match(late.text, /Timed out .* "\/never"/)
})

test('long_press, open_url, app_control and push_file send the right adb commands', async () => {
  const phone = fakePhone((cmd) => (cmd.startsWith('uiautomator dump') ? DUMP : cmd.startsWith('pm clear') ? 'Success' : ''))
  const pushed: string[][] = []
  const session = { ...phone.session, device: { ...phone.session.device, exec: async (args: string[]) => (pushed.push(args), '') } }
  const { call } = await connect(withSession(session), { localFiles: (g) => g.map((p) => `/uploads/${p}`) })

  assert.equal((await call('long_press', { element: 'Add to cart' })).isError, false)
  assert.ok(phone.commands.includes('input swipe 200 230 200 230 800'))

  await call('open_url', { url: "kora://product/12?ref=a'b", package: 'com.kora' })
  assert.ok(phone.commands.some((c) => c === `am start -W -a android.intent.action.VIEW -d 'kora://product/12?ref=a'\\''b' com.kora`))
  assert.equal((await call('open_url', { url: 'no scheme' })).isError, true)

  assert.match((await call('app_control', { package: 'com.kora', action: 'clear_data' })).text, /Wiped/)
  await call('app_control', { package: 'com.kora', action: 'grant', permission: 'android.permission.CAMERA' })
  assert.ok(phone.commands.includes('pm grant com.kora android.permission.CAMERA 2>&1'))
  assert.equal((await call('app_control', { package: 'com.kora; reboot', action: 'force_stop' })).isError, true)
  assert.equal((await call('app_control', { package: 'com.kora', action: 'grant', permission: 'x; reboot' })).isError, true)

  assert.equal((await call('push_file', { path: 'items.csv' })).text, 'Pushed to /sdcard/Download/items.csv.')
  assert.deepEqual(pushed[0], ['push', '/uploads/items.csv', '/sdcard/Download/items.csv'])
})

test('status shows hooks.problem, and set_hooks off runs the repair and says what it did', async () => {
  const phone = fakePhone()
  let released = false
  const session = {
    ...phone.session,
    hooksState: () => ({ enabled: true, ready: true, starting: false, message: '' }),
    hookProblem: async () => (released ? null : 'Frozen: zygote64 (pid 612, tracing stop, traced by .sgsys).'),
    releaseHooks: async () => ((released = true), { problem: 'Frozen: zygote64', did: ['Killed frida-server (.sgsys)'], after: null }),
    setHooksEnabled: (on: boolean) => ({ enabled: on }),
  }
  const { call } = await connect(withSession(session, { slot: 1, starting: false, progress: null, setupLog: [] }))
  assert.match(JSON.parse((await call('status')).text).hooks.problem, /zygote64/)
  const off = JSON.parse((await call('set_hooks', { enabled: false })).text)
  assert.deepEqual(off.did, ['Killed frida-server (.sgsys)'])
  assert.equal(off.after, null)
  assert.equal(JSON.parse((await call('status')).text).hooks.problem, null)
  assert.deepEqual(JSON.parse((await call('set_hooks', { enabled: true })).text), { enabled: true })
})

test('decoding the protobuf response keeps a JSON request body as captured', async () => {
  const found = exchange('j', {
    method: 'POST',
    requestBody: '{"sku":"12"}',
    contentType: 'application/x-protobuf',
    responseBytes: Buffer.from([0x0a, 0x02, 0x68, 0x69]),
  })
  const { call } = await connect(withSession({ schema: new ProtoSchema(), getExchange: () => found }))
  const decoded = JSON.parse((await call('get_request', { id: 'j', decode: 'proto' })).text)
  assert.equal(decoded.requestBody, '{"sku":"12"}')
  assert.equal(decoded.responseBody, '1: "hi"')
})

test('a .proto may import files next to it, nothing else, and the error shows no file contents', () => {
  const outside = mkdtempSync(join(tmpdir(), 'sg-secret-'))
  writeFileSync(join(outside, 'secret.txt'), 'TOPSECRETVALUE\n')
  const dir = mkdtempSync(join(tmpdir(), 'sg-proto-'))
  writeFileSync(join(dir, 'common.proto'), 'syntax = "proto3"; package shop; message Money { int64 paise = 1; }')
  writeFileSync(join(dir, 'api.proto'), 'syntax = "proto3"; package shop; import "common.proto"; message Item { Money price = 1; }')
  assert.deepEqual(new ProtoSchema().loadFile(join(dir, 'api.proto')).sort(), ['shop.Item', 'shop.Money'])

  for (const target of [join(outside, 'secret.txt'), `../${outside.split('/').pop()}/secret.txt`]) {
    writeFileSync(join(dir, 'evil.proto'), `syntax = "proto3"; import "${target}"; message A {}`)
    assert.throws(
      () => new ProtoSchema().loadFile(join(dir, 'evil.proto')),
      (error: Error) => /same folder/.test(error.message) && !error.message.includes('TOPSECRET'),
    )
  }
  symlinkSync(join(outside, 'secret.txt'), join(dir, 'link.proto'))
  writeFileSync(join(dir, 'evil.proto'), 'syntax = "proto3"; import "link.proto"; message A {}')
  assert.throws(
    () => new ProtoSchema().loadFile(join(dir, 'evil.proto')),
    (error: Error) => /same folder/.test(error.message) && !error.message.includes('TOPSECRET'),
  )
})

test('set_network_exit is an error when the saved exit does not come up', async () => {
  const upstream = { state: { state: 'off' } as UpstreamState }
  const controller = withSession(
    {},
    {
      upstream,
      invoke: async () => {
        upstream.state = { state: 'error', message: 'Connection refused: is SSH running on it? Retrying in 5 s.' }
        return { saved: true, state: upstream.state }
      },
    },
  )
  const { call } = await connect(controller)
  const result = await call('set_network_exit', { kind: 'ssh', target: 'pi@down-box' })
  assert.equal(result.isError, true)
  assert.match(result.text, /Saved, but the exit is error: Connection refused/)
})

test('open_url fails only on the lines am prints for a failure, not on "error" in the URL', async () => {
  const ok = `Starting: Intent { act=android.intent.action.VIEW dat=https://app.kora/oauth?error=access_denied pkg=com.kora }
Status: ok
LaunchState: COLD
Activity: com.kora/.auth.ErrorActivity
TotalTime: 412
Complete`
  const failed = `Starting: Intent { act=android.intent.action.VIEW dat=kora://nowhere }
Error: Activity not started, unable to resolve Intent { act=android.intent.action.VIEW dat=kora://nowhere flg=0x10000000 }`
  let answer = ok
  const phone = fakePhone((cmd) => (cmd.startsWith('am start') ? answer : ''))
  const { call } = await connect(withSession(phone.session))
  assert.equal((await call('open_url', { url: 'https://app.kora/oauth?error=access_denied' })).isError, false)
  answer = ok.replace('https://app.kora/oauth?error=access_denied', 'kora://checkout/error')
  assert.equal((await call('open_url', { url: 'kora://checkout/error' })).isError, false)
  answer = failed
  const result = await call('open_url', { url: 'kora://nowhere' })
  assert.equal(result.isError, true)
  assert.match(result.text, /unable to resolve/)
  answer = 'Starting: Intent { dat=kora://x }\nError type 3\nError: Activity class {com.kora/.Missing} does not exist.'
  assert.equal((await call('open_url', { url: 'kora://x' })).isError, true)
})

test('the endpoints header counts only the calls it grouped', async () => {
  const exchanges = new Map([
    ['a', exchange('a', { app: 'com.kora' })],
    ['b', exchange('b', { app: 'com.other' })],
    ['c', exchange('c', { host: 'www.googleapis.com', url: 'https://www.googleapis.com/x', path: '/x' })],
  ])
  const { call } = await connect(withSession({ proxy: { exchanges } }))
  assert.match((await call('endpoints', { app: 'com.kora' })).text, /^1 endpoints from 1 of 3 captured calls/)
})
