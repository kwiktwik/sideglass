import assert from 'node:assert/strict'
import { test } from 'node:test'
import { importPhoneKey, newPhoneKey, signPhoneToken, type PhoneClaims } from '../shared-phone-token'
import { CloudGate, keySource } from './cloud'

const HOST = 'https://lab1.test'

async function setup(options: { reply?: () => Response } = {}) {
  const flags = { recycleFails: false }
  const key = await newPhoneKey()
  const signer = await importPhoneKey(key.privateKey)
  const clock = { t: 1_000_000 }
  const events: string[] = []
  const beats: { auth: string | null; body: Record<string, unknown> }[] = []
  const gate = new CloudGate({
    publicKeys: async () => [key.publicX],
    slots: [1, 2],
    hostId: HOST,
    api: 'https://worker.test',
    now: () => clock.t,
    stopPhone: async (n) => void events.push(`stop ${n}`),
    recycle: async (n) => {
      if (flags.recycleFails) throw new Error('docker is down')
      events.push(`recycle ${n}`)
    },
    fetch: (async (url: string, init: RequestInit) => {
      assert.equal(url, 'https://worker.test/cloud/heartbeat')
      beats.push({ auth: (init.headers as Record<string, string>).authorization, body: JSON.parse(init.body as string) })
      return options.reply?.() ?? Response.json({ ok: true })
    }) as typeof fetch,
  })
  // Every slot is rebuilt once at start-up, before any token can bind it.
  await gate.start()
  events.length = 0
  const token = (over: Partial<PhoneClaims> = {}) =>
    signPhoneToken(signer.sign, { ws: 'ws_a', phone: 1, host: HOST, scope: 'ui', exp: clock.t + 15 * 60_000, jti: 'ph_1', ...over })
  return { gate, clock, events, beats, token, key, flags }
}

test('a phone token opens only its own phone, host and scope (P4-02)', async () => {
  const { gate, token, clock } = await setup()
  assert.equal((await gate.authorize(await token(), 1, 'ui')).ok, true)
  assert.deepEqual(await gate.authorize(null, 1, 'ui'), { ok: false, status: 401, reason: 'no phone token' })
  assert.deepEqual(await gate.authorize('sgp1.x.y', 1, 'ui'), { ok: false, status: 401, reason: 'malformed' })
  assert.equal((await gate.authorize(await token(), 2, 'ui')).ok, false)
  assert.equal((await gate.authorize(await token({ host: 'https://lab2.test' }), 1, 'ui').then((r) => (r.ok ? 0 : r.status))), 403)
  assert.equal((await gate.authorize(await token(), 1, 'mcp').then((r) => (r.ok ? 0 : r.status))), 403)
  assert.equal((await gate.authorize(await token({ exp: clock.t - 1 }), 1, 'ui').then((r) => (r.ok ? 0 : r.status))), 401)
})

test('a token signed by another key is refused', async () => {
  const { gate } = await setup()
  const other = await importPhoneKey((await newPhoneKey()).privateKey)
  const forged = await signPhoneToken(other.sign, { ws: 'ws_a', phone: 1, host: HOST, scope: 'ui', exp: Date.now() + 60_000, jti: 'ph_x' })
  assert.deepEqual(await gate.authorize(forged, 1, 'ui'), { ok: false, status: 401, reason: 'bad signature' })
})

test('a phone belongs to one session until it is rebuilt (P4-05)', async () => {
  const { gate, token } = await setup()
  assert.equal((await gate.authorize(await token(), 1, 'ui')).ok, true)
  const second = await gate.authorize(await token({ ws: 'ws_b', jti: 'ph_2' }), 1, 'ui')
  assert.deepEqual(second, { ok: false, status: 409, reason: 'phone is in use' })
  // The same session may use its ui and mcp tokens and a refreshed token.
  assert.equal((await gate.authorize(await token({ scope: 'mcp' }), 1, 'mcp')).ok, true)
  assert.equal((await gate.authorize(await token({ exp: Date.now() + 99 * 60_000 }), 1, 'ui')).ok, true)
})

test('an idle phone is stopped, rebuilt, and only then free for the next session (P4-05, P4-06)', async () => {
  const { gate, token, clock, events } = await setup()
  await gate.authorize(await token(), 1, 'ui')
  clock.t += 4 * 60_000
  gate.touch(1)
  clock.t += 4 * 60_000
  await gate.tick()
  assert.deepEqual(events, [])
  clock.t += 2 * 60_000
  await gate.tick()
  assert.deepEqual(events, ['stop 1', 'recycle 1'])
  assert.equal(gate.isBound(1), false)
  assert.equal((await gate.authorize(await token({ ws: 'ws_b', jti: 'ph_2' }), 1, 'ui')).ok, true)
})

test('an expired token stops the phone even when the worker cannot be reached (P4-03)', async () => {
  const { gate, token, clock, events } = await setup({ reply: () => Response.error() })
  await gate.authorize(await token(), 1, 'ui')
  clock.t += 3 * 60_000
  gate.touch(1)
  await gate.tick()
  assert.deepEqual(events, [])
  clock.t += 13 * 60_000
  gate.touch(1)
  await gate.tick()
  assert.deepEqual(events, ['stop 1', 'recycle 1'])
})

test('a heartbeat goes out once a minute with the session token, and a stop reply ends the phone (P4-03, P4-04)', async () => {
  let reply = Response.json({ ok: true, minutesLeft: 5 })
  const { gate, token, clock, events, beats } = await setup({ reply: () => reply })
  const t = await token()
  await gate.authorize(t, 1, 'ui')
  await gate.tick()
  assert.equal(beats.length, 1)
  assert.deepEqual(beats[0], { auth: `Bearer ${t}`, body: { phone: 1, host: HOST, state: 'running' } })
  clock.t += 30_000
  gate.touch(1)
  await gate.tick()
  assert.equal(beats.length, 1)
  clock.t += 31_000
  gate.touch(1)
  reply = Response.json({ ok: false, stop: 'out of minutes' })
  await gate.tick()
  assert.equal(beats.length, 3)
  assert.deepEqual(events, ['stop 1', 'recycle 1'])
  // The lab tells the worker the phone ended.
  assert.equal(beats[2]?.body.state, 'ended')
})

test('a revoked session is refused at once (P4-04)', async () => {
  const { gate, token, events } = await setup({ reply: () => Response.json({ ok: true, revoke: ['ph_1'] }) })
  await gate.authorize(await token(), 1, 'ui')
  await gate.tick()
  assert.deepEqual(events, ['stop 1', 'recycle 1'])
  assert.deepEqual(await gate.authorize(await token(), 1, 'ui'), { ok: false, status: 401, reason: 'revoked' })
})

test('a phone that cannot be rebuilt stays out of service and is retried, never handed on (P4-05)', async () => {
  const { gate, token, clock, flags, events } = await setup()
  await gate.authorize(await token(), 1, 'ui')
  flags.recycleFails = true
  clock.t += 6 * 60_000
  await gate.tick()
  assert.deepEqual(gate.outOfService(), [1])
  const next = await gate.authorize(await token({ ws: 'ws_b', jti: 'ph_2' }), 1, 'ui')
  assert.deepEqual(next, { ok: false, status: 503, reason: 'phone is being reset' })
  // A retry that fails keeps it out; one that works frees it.
  clock.t += 61_000
  await gate.tick()
  assert.deepEqual(gate.outOfService(), [1])
  flags.recycleFails = false
  clock.t += 61_000
  events.length = 0
  await gate.tick()
  assert.deepEqual(gate.outOfService(), [])
  assert.equal((await gate.authorize(await token({ ws: 'ws_b', jti: 'ph_2', exp: clock.t + 60_000 }), 1, 'ui')).ok, true)
})

test('an end whose rebuild failed is still reported to the worker once a retry works (P4-03)', async () => {
  const { gate, token, clock, flags, beats } = await setup()
  await gate.authorize(await token(), 1, 'ui')
  flags.recycleFails = true
  clock.t += 6 * 60_000
  await gate.tick()
  assert.equal(beats.filter((b) => b.body.state === 'ended').length, 0)
  flags.recycleFails = false
  clock.t += 61_000
  await gate.tick()
  const ended = beats.filter((b) => b.body.state === 'ended')
  assert.equal(ended.length, 1)
  assert.equal(ended[0].body.phone, 1)
})

test('after a restart a slot is refused until its rebuild has worked, even with a valid token (P4-05)', async () => {
  const key = await newPhoneKey()
  const signer = await importPhoneKey(key.privateKey)
  const ok = { fail: true }
  const gate = new CloudGate({
    publicKeys: async () => [key.publicX],
    slots: [1],
    hostId: HOST,
    stopPhone: async () => undefined,
    recycle: async () => {
      if (ok.fail) throw new Error('docker is down')
    },
  })
  await gate.start()
  const t = await signPhoneToken(signer.sign, { ws: 'ws_a', phone: 1, host: HOST, scope: 'ui', exp: Date.now() + 60_000, jti: 'ph_1' })
  assert.deepEqual(await gate.authorize(t, 1, 'ui'), { ok: false, status: 503, reason: 'phone is being reset' })
  ok.fail = false
  await gate.start()
  assert.equal((await gate.authorize(t, 1, 'ui')).ok, true)
})

test('a stopped session cannot come back on the rebuilt phone with the same token or cookie (P4-04)', async () => {
  const { gate, token, clock } = await setup()
  const t = await token()
  await gate.authorize(t, 1, 'ui')
  clock.t += 6 * 60_000
  await gate.tick()
  assert.deepEqual(await gate.authorize(t, 1, 'ui'), { ok: false, status: 401, reason: 'revoked' })
  assert.deepEqual(await gate.authorize(await token({ scope: 'mcp' }), 1, 'mcp'), { ok: false, status: 401, reason: 'revoked' })
  // A stop from the worker does the same.
  const stopped = await setup({ reply: () => Response.json({ ok: false, stop: 'closed by you' }) })
  const t2 = await stopped.token({ jti: 'ph_9' })
  await stopped.gate.authorize(t2, 1, 'ui')
  await stopped.gate.tick()
  assert.deepEqual(await stopped.gate.authorize(t2, 1, 'ui'), { ok: false, status: 401, reason: 'revoked' })
})

test('the lab reports the end after the rebuild, even when the token has expired (P4-03)', async () => {
  const { gate, token, clock, beats, events } = await setup({ reply: () => Response.error() })
  await gate.authorize(await token(), 1, 'ui')
  clock.t += 20 * 60_000
  await gate.tick()
  assert.deepEqual(events, ['stop 1', 'recycle 1'])
  const last = beats.at(-1)
  assert.equal(last?.body.state, 'ended')
})

test('the key list comes from a fixed list or the worker, cached ten minutes', async () => {
  assert.equal(keySource({}), null)
  assert.deepEqual(await keySource({ pubkeys: 'a, b' })!(), ['a', 'b'])
  let calls = 0
  const clock = { t: 0 }
  const fetchKeys = (async () => (calls++, Response.json({ keys: [{ kty: 'OKP', crv: 'Ed25519', x: 'k1' }] }))) as typeof fetch
  const keys = keySource({ jwksUrl: 'https://worker.test/.well-known/sideglass-phone-keys.json' }, fetchKeys, () => clock.t)!
  assert.deepEqual(await keys(), ['k1'])
  clock.t += 599_000
  await keys()
  assert.equal(calls, 1)
  clock.t += 2_000
  await keys()
  assert.equal(calls, 2)
})

test('as a phone ends, its capture and recordings go to the worker with the session token, and a failure never keeps the phone (P4-10)', async () => {
  const key = await newPhoneKey()
  const signer = await importPhoneKey(key.privateKey)
  const clock = { t: 1_000_000 }
  const events: string[] = []
  const uploads: { url: URL; auth: string | null; bytes: number }[] = []
  let status = 201
  const gate = new CloudGate({
    publicKeys: async () => [key.publicX],
    slots: [1],
    hostId: HOST,
    api: 'https://worker.test',
    now: () => clock.t,
    stopPhone: async (n) => void events.push(`stop ${n}`),
    recycle: async (n) => void events.push(`recycle ${n}`),
    collect: async (n) => {
      events.push(`collect ${n}`)
      return [
        { kind: 'capture', name: 'capture.har', bytes: new Uint8Array(5) },
        { kind: 'video', name: 'run.webm', bytes: new Uint8Array(7) },
      ]
    },
    fetch: (async (url: string, init: RequestInit) => {
      const parsed = new URL(url)
      if (parsed.pathname === '/cloud/run-file') {
        uploads.push({ url: parsed, auth: (init.headers as Record<string, string>).authorization, bytes: (init.body as Uint8Array).length })
        return new Response('{}', { status })
      }
      return Response.json({ ok: true })
    }) as typeof fetch,
  })
  await gate.start()
  events.length = 0
  const token = await signPhoneToken(signer.sign, { ws: 'ws_a', phone: 1, host: HOST, scope: 'mcp', exp: clock.t + 15 * 60_000, jti: 'ph_run' })
  assert.equal((await gate.authorize(token, 1, 'any')).ok, true)
  // Idle: the files are collected and handed in before the phone is stopped and rebuilt.
  clock.t += 6 * 60_000
  await gate.tick()
  assert.deepEqual(events.slice(0, 3), ['collect 1', 'stop 1', 'recycle 1'])
  assert.deepEqual(uploads.map((u) => [u.url.searchParams.get('kind'), u.url.searchParams.get('name'), u.url.searchParams.get('phone'), u.url.searchParams.get('host'), u.bytes]), [
    ['capture', 'capture.har', '1', HOST, 5],
    ['video', 'run.webm', '1', HOST, 7],
  ])
  assert.ok(uploads.every((u) => u.auth === `Bearer ${token}`))
  // A worker that refuses, or a phone with nothing to hand in, still ends and rebuilds the phone.
  const again = await signPhoneToken(signer.sign, { ws: 'ws_a', phone: 1, host: HOST, scope: 'mcp', exp: clock.t + 15 * 60_000, jti: 'ph_run2' })
  assert.equal((await gate.authorize(again, 1, 'any')).ok, true)
  status = 500
  events.length = 0
  clock.t += 6 * 60_000
  await gate.tick()
  assert.deepEqual(events, ['collect 1', 'stop 1', 'recycle 1'])
  assert.deepEqual(gate.outOfService(), [])
})

test('a token of either scope may use a phone for an upload (P4-09)', async () => {
  const { gate, token } = await setup()
  assert.equal((await gate.authorize(await token({ scope: 'mcp' }), 1, 'any')).ok, true)
  assert.equal((await gate.authorize(await token({ scope: 'ui' }), 1, 'any')).ok, true)
})
