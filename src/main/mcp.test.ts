import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, sep } from 'node:path'
import { test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { Controller } from './controller'
import { History } from './history'
import { createMcpServer, existingFiles, upstreamFromTool, type ArtifactStore, type ToolCallListener } from './mcp'
import { featuresForMcpTool } from './analytics'
import { keepBytes, type Exchange } from './proxy'
import { ProtoSchema } from './schema'
import { configView, decodeConfigFetches, decodeEvents } from './sdk-events'
import type { Upstream, UpstreamState } from '../shared'
import { Slot } from '../server/slot'

/** A connected MCP client on a server whose controller and session are the given fakes. */
async function connect(controller: Record<string, unknown>, artifacts?: Partial<ArtifactStore>, onToolCall?: ToolCallListener) {
  const store: ArtifactStore = {
    save: async (name, write) => {
      const path = join(mkdtempSync(join(tmpdir(), 'sg-art-')), name)
      await write(path)
      return { path }
    },
    localFiles: (given) => given,
    ...artifacts,
  }
  const server = createMcpServer(controller as unknown as Controller, store, onToolCall)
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

test('watch_request passes the interval in the form the cloud checks', async () => {
  const calls: unknown[][] = []
  const controller = withSession({}, { invoke: async (channel: string, args: unknown[]) => (calls.push([channel, ...args]), { id: 'w1', name: 'feed' }) })
  const { call } = await connect(controller)
  await call('watch_request', { id: 'r1', name: 'feed', every: 5, unit: 'min', ignore_keys: ['ts'] })
  assert.deepEqual(calls[0], ['watcher:watch', 'r1', { name: 'feed', every: { value: 5, unit: 'min' }, ignoreKeys: ['ts'] }])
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

  // Forward slashes: a .proto string treats \\ as an escape, so a Windows path must be written as C:/...
  const absolute = join(outside, 'secret.txt').split(sep).join('/')
  for (const target of [absolute, `../${basename(outside)}/secret.txt`]) {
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

test('clone_app creates the clone through the same session pipeline', async () => {
  let options: unknown
  const controller = withSession({
    cloneApp: async (given: unknown) => {
      options = given
      return {
        pkg: 'com.example.clone',
        label: 'Example (clone)',
        install: 'Success',
        warning: 'The clone closed by itself right after starting.',
      }
    },
  })
  const { call } = await connect(controller)
  const result = await call('clone_app', { package: 'com.example', new_package: 'com.example.clone' })
  assert.equal(result.isError, false)
  assert.deepEqual(options, {
    pkg: 'com.example',
    newPkg: 'com.example.clone',
    label: undefined,
    open: false,
  })
  assert.match(result.text, /com\.example\.clone/)
  assert.match(result.text, /warning/)
})

test('every tool call is reported to the listener, and a throwing listener changes nothing', async () => {
  const calls: [string, unknown][] = []
  const controller = withSession({ setHooksEnabled: (on: boolean) => `hooks ${on}` })
  const { call } = await connect(controller, undefined, (tool, args) => {
    calls.push([tool, args])
    throw new Error('listener broke')
  })
  const result = await call('set_hooks', { enabled: true })
  assert.equal(result.isError, false)
  assert.match(result.text, /hooks true/)
  assert.deepEqual(calls, [['set_hooks', { enabled: true }]])
})

test('MCP tools count as mcp plus their matching feature', () => {
  assert.deepEqual(featuresForMcpTool('status', {}), ['mcp'])
  assert.deepEqual(featuresForMcpTool('export_har', undefined), ['mcp', 'har_export'])
  assert.deepEqual(featuresForMcpTool('tap', { x: 1, y: 2 }), ['mcp', 'agent_control'])
  assert.deepEqual(featuresForMcpTool('set_hooks', { enabled: false }), ['mcp'])
  assert.deepEqual(featuresForMcpTool('set_hooks', { enabled: true }), ['mcp', 'hooks'])
  assert.deepEqual(featuresForMcpTool('set_network_exit', { kind: 'off' }), ['mcp'])
  assert.deepEqual(featuresForMcpTool('set_network_exit', { kind: 'ssh', target: 'me@box' }), ['mcp', 'network_exit'])
  assert.deepEqual(featuresForMcpTool('launch_app', { package: 'com.example', unpin: true }), ['mcp', 'unpin'])
  assert.deepEqual(featuresForMcpTool('install_app', { source: 'play', target: 'x' }), ['mcp', 'play_install'])
  assert.deepEqual(featuresForMcpTool('uninstall_app', { package: 'com.example.app', serial: 'R5CT' }), ['mcp'])
})

test('uninstall_app uses the capture phone, and without one asks for a serial or refuses another lab phone', async () => {
  let got: unknown[] = []
  const running = await connect(
    withSession({
      uninstallApp: async (pkg: string, serial?: string) => {
        got = [pkg, serial]
        return `${pkg} uninstalled from ${serial ?? 'capture'}`
      },
    }),
  )
  const ok = await running.call('uninstall_app', { package: 'com.example.app' })
  assert.equal(ok.isError, false)
  assert.equal(ok.text, 'com.example.app uninstalled from capture')
  assert.equal((await running.call('uninstall_app', { package: 'com.example.app', serial: 'R5CT' })).text, 'com.example.app uninstalled from R5CT')
  assert.deepEqual(got, ['com.example.app', 'R5CT'])

  const idle = await connect({
    session: null,
    requireSession: () => {
      throw new Error('Session not started')
    },
    settings: () => ({}),
    note: () => null,
    upstream: { state: { state: 'off' } },
    pinSerial: '127.0.0.1:5555',
  })
  const missing = await idle.call('uninstall_app', { package: 'com.example.app' })
  assert.equal(missing.isError, true)
  assert.match(missing.text, /start_phone/)
  const other = await idle.call('uninstall_app', { package: 'com.example.app', serial: '127.0.0.1:5556' })
  assert.equal(other.isError, true)
  assert.match(other.text, /only use its own device/)
  assert.match((await idle.call('uninstall_app', { package: 'not a package' })).text, /Invalid package name/)
})

test('analytics_events and remote_config decode the session calls', async () => {
  const calls = [
    exchange('ev', {
      method: 'POST',
      host: 'api2.amplitude.com',
      path: '/2/httpapi',
      url: 'https://api2.amplitude.com/2/httpapi',
      requestBody: JSON.stringify({ events: [{ event_type: 'Opened', time: 1_700_000_000_000, event_properties: { from: 'push' } }] }),
    }),
    exchange('rc', {
      method: 'POST',
      host: 'firebaseremoteconfig.googleapis.com',
      path: '/v1/projects/1/namespaces/firebase:fetch',
      url: 'https://firebaseremoteconfig.googleapis.com/v1/projects/1/namespaces/firebase:fetch',
      responseBody: JSON.stringify({ entries: { paywall: 'b' }, state: 'UPDATE', experimentDescriptions: [{ experimentId: '_exp_1', variantId: '2' }] }),
    }),
  ]
  const session = {
    sdkEvents: (o: { sdk?: string; app?: string }) => decodeEvents(calls, o),
    remoteConfig: (o: { app?: string }) => configView(decodeConfigFetches(calls, o)),
  }
  const { call } = await connect(withSession(session))
  const events = JSON.parse((await call('analytics_events', {})).text)
  assert.equal(events.total, 1)
  assert.equal(events.events[0].name, 'Opened')
  assert.equal(events.events[0].at, '2023-11-14T22:13:20.000Z')
  assert.match((await call('analytics_events', { sdk: 'firebase' })).text, /^No analytics events/)
  const config = JSON.parse((await call('remote_config', {})).text)
  assert.deepEqual(config.values.map((v: { key: string; value: string }) => [v.key, v.value]), [['paywall', 'b']])
  assert.deepEqual(config.experiments.map((x: { id: string; variant: string }) => [x.id, x.variant]), [['_exp_1', '2']])
  assert.equal(config.fetches[0].keys, 1)
  assert.deepEqual(featuresForMcpTool('remote_config', {}), ['mcp', 'remote_config'])
})
