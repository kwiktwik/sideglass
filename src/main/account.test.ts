import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Account, CLIENT_ID, cloudOrigin, DEVICE_GRANT, loadAccount, parseEntitlements, PATHS, saveAccount, type AccountState, type Entitlements } from './account'
import type { TokenCipher } from './watcher'

const ORIGIN = 'https://cloud.example.com'
const plain: TokenCipher = { available: () => false, encrypt: (t) => t, decrypt: (t) => t }
const rot: TokenCipher = {
  available: () => true,
  encrypt: (t) => Buffer.from(t).toString('base64'),
  decrypt: (t) => Buffer.from(t, 'base64').toString(),
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const codeBody = (patch: Record<string, unknown> = {}) => ({
  device_code: 'dev-1',
  user_code: 'WDJB-MJHT',
  verification_uri: `${ORIGIN}/device`,
  verification_uri_complete: `${ORIGIN}/device?user_code=WDJB-MJHT`,
  expires_in: 600,
  interval: 5,
  ...patch,
})
const tokenBody = { access_token: 'sgt_secret', token_type: 'Bearer', user: { email: 'a@example.com', name: 'A' }, workspace: { id: 'ws_1', name: 'Personal' } }

interface Call {
  path: string
  form: URLSearchParams
  init: RequestInit
}

/** A fake cloud: `answer` decides each response; every call is recorded. */
function cloud(answer: (path: string, form: URLSearchParams, n: number) => Response | Promise<Response>) {
  const calls: Call[] = []
  const fetcher = (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname
    const form = new URLSearchParams(String(init.body))
    calls.push({ path, form, init })
    return answer(path, form, calls.filter((c) => c.path === path).length)
  }) as typeof fetch
  return { calls, fetcher }
}

function setup(fetcher: typeof fetch, cipher: TokenCipher = rot) {
  const dir = mkdtempSync(join(tmpdir(), 'account-'))
  const file = join(dir, 'account.json')
  let now = 0
  const opened: string[] = []
  const events: AccountState[] = []
  let ended: () => void = () => undefined
  const make = () =>
    new Account({
      origin: ORIGIN,
      file,
      cipher,
      openExternal: (url) => void opened.push(url),
      deviceName: 'Sideglass on test',
      send: (channel, state) => {
        if (channel !== 'account-state') return
        events.push(state as AccountState)
        const s = state as AccountState
        if (s.available && s.status !== 'waiting') ended()
      },
      log: () => undefined,
      fetch: fetcher,
      now: () => now,
      sleep: async (ms) => {
        now += ms
      },
    })
  const account = make()
  /** Resolves when the background poll ends (signed in or failed). */
  const settled = () => new Promise<void>((resolve) => (ended = resolve))
  return { dir, file, account, make, opened, events, settled, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

test('cloud origin is https, or http on this computer; anything else means no sign-in', () => {
  assert.equal(cloudOrigin('https://cloud.example.com/'), 'https://cloud.example.com')
  assert.equal(cloudOrigin('http://localhost:8787'), 'http://localhost:8787')
  assert.equal(cloudOrigin('http://cloud.example.com'), null)
  assert.equal(cloudOrigin(''), null)
  assert.equal(cloudOrigin(undefined), null)
  assert.equal(cloudOrigin('nope'), null)
})

test('a build with no cloud has no sign-in and touches nothing', async () => {
  const { fetcher, calls } = cloud(() => json(500, {}))
  const dir = mkdtempSync(join(tmpdir(), 'account-'))
  try {
    const account = new Account({ origin: null, file: join(dir, 'account.json'), cipher: rot, openExternal: () => assert.fail(), deviceName: 'x', send: () => undefined, log: () => undefined, fetch: fetcher })
    assert.deepEqual(account.state(), { available: false })
    await account.start()
    await assert.rejects(account.signIn(), /no cloud sign-in/)
    assert.equal(calls.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sign-in: opens the approval page, waits through pending and slow_down, then stores the token encrypted', async () => {
  const { fetcher, calls } = cloud((path, _form, n) => {
    if (path === PATHS.code) return json(200, codeBody())
    if (n === 1) return json(400, { error: 'authorization_pending' })
    if (n === 2) return json(400, { error: 'slow_down' })
    return json(200, tokenBody)
  })
  const t = setup(fetcher)
  try {
    const done = t.settled()
    const waiting = await t.account.signIn()
    assert.ok(waiting.available && waiting.status === 'waiting')
    assert.equal(waiting.userCode, 'WDJB-MJHT')
    assert.deepEqual(t.opened, [`${ORIGIN}/device?user_code=WDJB-MJHT`])
    await done
    const state = t.account.state()
    assert.ok(state.available && state.status === 'signed-in')
    assert.deepEqual(state.user, { email: 'a@example.com', name: 'A' })
    assert.deepEqual(state.workspace, { id: 'ws_1', name: 'Personal' })
    assert.equal(t.account.token, 'sgt_secret')
    // Nothing the window gets carries the token or the device code.
    assert.ok(!JSON.stringify(t.events).includes('sgt_secret'))
    assert.ok(!JSON.stringify(t.events).includes('dev-1'))

    const code = calls[0]!
    assert.equal(code.form.get('client_id'), CLIENT_ID)
    assert.equal(code.form.get('device_name'), 'Sideglass on test')
    assert.equal(code.init.redirect, 'error')
    const polls = calls.filter((c) => c.path === PATHS.token)
    assert.equal(polls.length, 3)
    assert.equal(polls[0]!.form.get('grant_type'), DEVICE_GRANT)
    assert.equal(polls[0]!.form.get('device_code'), 'dev-1')

    // On disk: encrypted, owner-only, and it loads back after a restart.
    assert.ok(!readFileSync(t.file, 'utf8').includes('sgt_secret'))
    if (process.platform !== 'win32') assert.equal(statSync(t.file).mode & 0o777, 0o600)
    assert.equal(t.make().token, 'sgt_secret')
  } finally {
    t.cleanup()
  }
})

test('slow_down adds 5 s to the wait (RFC 8628 §3.5)', async () => {
  const waits: number[] = []
  const { fetcher } = cloud((path, _form, n) => {
    if (path === PATHS.code) return json(200, codeBody({ interval: 2 }))
    return n === 1 ? json(400, { error: 'slow_down' }) : json(200, tokenBody)
  })
  const dir = mkdtempSync(join(tmpdir(), 'account-'))
  try {
    let resolveDone: () => void = () => undefined
    const done = new Promise<void>((r) => (resolveDone = r))
    const account = new Account({
      origin: ORIGIN,
      file: join(dir, 'account.json'),
      cipher: plain,
      openExternal: () => undefined,
      deviceName: 'x',
      send: (_c, s) => {
        if ((s as AccountState).available && (s as { status: string }).status === 'signed-in') resolveDone()
      },
      log: () => undefined,
      fetch: fetcher,
      now: () => 0,
      sleep: async (ms) => void waits.push(ms),
    })
    await account.signIn()
    await done
    assert.deepEqual(waits, [2000, 7000])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('declined, expired and broken answers end the wait with a message; a dropped connection does not', async () => {
  for (const [answer, message] of [
    [json(400, { error: 'access_denied' }), /declined/],
    [json(400, { error: 'expired_token' }), /expired/],
    [json(200, { access_token: 'x', token_type: 'mac', user: { email: 'a@b' } }), /cannot use/],
  ] as const) {
    const { fetcher } = cloud((path) => (path === PATHS.code ? json(200, codeBody()) : answer.clone()))
    const t = setup(fetcher)
    try {
      const done = t.settled()
      await t.account.signIn()
      await done
      const state = t.account.state()
      assert.ok(state.available && state.status === 'signed-out')
      assert.match(state.error ?? '', message)
      assert.equal(existsSync(t.file), false)
    } finally {
      t.cleanup()
    }
  }

  const flaky = cloud((path, _f, n) => {
    if (path === PATHS.code) return json(200, codeBody())
    if (n === 1) throw new Error('ECONNRESET')
    return json(200, tokenBody)
  })
  const t = setup(flaky.fetcher)
  try {
    const done = t.settled()
    await t.account.signIn()
    await done
    assert.equal(t.account.token, 'sgt_secret')
  } finally {
    t.cleanup()
  }
})

test('the code expires on the clock even if the server keeps saying pending', async () => {
  const { fetcher, calls } = cloud((path) => (path === PATHS.code ? json(200, codeBody({ expires_in: 12, interval: 5 })) : json(400, { error: 'authorization_pending' })))
  const t = setup(fetcher)
  try {
    const done = t.settled()
    await t.account.signIn()
    await done
    const state = t.account.state()
    assert.ok(state.available && state.status === 'signed-out')
    assert.match(state.error ?? '', /expired/)
    assert.equal(calls.filter((c) => c.path === PATHS.token).length, 2)
  } finally {
    t.cleanup()
  }
})

test('an approval page on another origin is refused before the browser opens', async () => {
  const { fetcher } = cloud(() => json(200, codeBody({ verification_uri: 'https://evil.example/device', verification_uri_complete: undefined })))
  const t = setup(fetcher)
  try {
    const state = await t.account.signIn()
    assert.ok(state.available && state.status === 'signed-out')
    assert.match(state.error ?? '', /cannot use/)
    assert.deepEqual(t.opened, [])
  } finally {
    t.cleanup()
  }
})

test('cancel stops the wait; a token that still arrives is revoked, not kept', async () => {
  let release: () => void = () => undefined
  const { fetcher, calls } = cloud(async (path) => {
    if (path === PATHS.code) return json(200, codeBody())
    if (path === PATHS.token) {
      await new Promise<void>((r) => (release = r))
      return json(200, tokenBody)
    }
    return json(200, {})
  })
  const t = setup(fetcher)
  try {
    await t.account.signIn()
    await new Promise((r) => setTimeout(r, 5))
    const state = t.account.cancel()
    assert.ok(state.available && state.status === 'signed-out')
    release()
    await new Promise((r) => setTimeout(r, 5))
    assert.equal(t.account.token, null)
    assert.equal(existsSync(t.file), false)
    const revoked = calls.find((c) => c.path === PATHS.revoke)
    assert.equal(revoked?.form.get('token'), 'sgt_secret')
  } finally {
    t.cleanup()
  }
})

test('sign-out deletes the token and revokes it on the server', async () => {
  const { fetcher, calls } = cloud((path) => (path === PATHS.revoke ? json(200, {}) : assert.fail(path)))
  const t = setup(fetcher)
  try {
    saveAccount(t.file, rot, { token: 'sgt_secret', user: { email: 'a@example.com' } })
    const account = t.make()
    assert.equal(account.token, 'sgt_secret')
    const state = await account.signOut()
    assert.ok(state.available && state.status === 'signed-out' && !state.error)
    assert.equal(account.token, null)
    assert.equal(existsSync(t.file), false)
    assert.equal(calls.length, 1)
    assert.equal(calls[0]!.form.get('token'), 'sgt_secret')
    assert.equal(calls[0]!.form.get('token_type_hint'), 'access_token')
  } finally {
    t.cleanup()
  }
})

test('sign-out offline still signs out here, and revokes on the next launch', async () => {
  let online = false
  const { fetcher, calls } = cloud(() => {
    if (!online) throw new Error('offline')
    return json(200, {})
  })
  const t = setup(fetcher)
  try {
    saveAccount(t.file, rot, { token: 'sgt_secret', user: { email: 'a@example.com' } })
    const account = t.make()
    const state = await account.signOut()
    assert.ok(state.available && state.status === 'signed-out')
    assert.match(state.error ?? '', /try again/)
    assert.equal(account.token, null)
    // Kept only to revoke, encrypted; a restart does not sign back in.
    assert.ok(!readFileSync(t.file, 'utf8').includes('sgt_secret'))
    const next = t.make()
    assert.equal(next.token, null)
    online = true
    await next.start()
    assert.equal(calls.at(-1)?.form.get('token'), 'sgt_secret')
    assert.equal(existsSync(t.file), false)
  } finally {
    t.cleanup()
  }
})

test('storage: plain text when the keychain is unavailable, and junk loads as signed out', () => {
  const dir = mkdtempSync(join(tmpdir(), 'account-'))
  try {
    const file = join(dir, 'account.json')
    saveAccount(file, plain, { token: 't', user: { email: 'a@b' }, workspace: { id: 'w', name: 'W' } })
    assert.deepEqual(loadAccount(file, plain), { session: { token: 't', user: { email: 'a@b' }, workspace: { id: 'w', name: 'W' } }, revoke: [] })
    // Not JSON: signed out. Cannot decrypt (yet): throws, so the caller does not take it for signed out.
    writeFileSync(file, 'not json')
    assert.deepEqual(loadAccount(file, rot), { session: null, revoke: [] })
    const broken: TokenCipher = { ...rot, decrypt: () => assert.fail('not ready') }
    saveAccount(file, rot, { token: 't', user: { email: 'a@b' } })
    assert.throws(() => loadAccount(file, broken), /not ready/)
    saveAccount(file, rot, null)
    assert.equal(existsSync(file), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------------------------
// Plan, limits and usage (P2-08)

const planBody = (patch: Record<string, unknown> = {}) => ({
  workspace: { id: 'ws_1', name: 'Personal' },
  plan: { id: 'pro', name: 'Pro', status: 'active', renews_at: '2026-12-29T00:00:00Z' },
  limits: [
    { key: 'watches_max', label: 'Watches', used: 3, limit: 50 },
    { key: 'seats_max', label: 'Seats', used: 1, limit: null },
  ],
  manage_url: `${ORIGIN}/billing/ws_1`,
  ...patch,
})
const proPlan: Entitlements = {
  plan: { id: 'pro', name: 'Pro', status: 'active', renewsAt: '2026-12-29T00:00:00Z' },
  usage: [
    { key: 'watches_max', label: 'Watches', used: 3, limit: 50 },
    { key: 'seats_max', label: 'Seats', used: 1, limit: null },
  ],
  manageUrl: `${ORIGIN}/billing/ws_1`,
}
const signedIn = { token: 'sgt_secret', user: { email: 'a@example.com' }, workspace: { id: 'ws_1', name: 'Personal' } }

test('entitlements: reads plan and limits, skips rows it cannot read, keeps Manage plan on the cloud origin', () => {
  assert.deepEqual(parseEntitlements(planBody(), ORIGIN), { entitlements: proPlan, workspace: { id: 'ws_1', name: 'Personal' } })
  const odd = parseEntitlements(
    {
      plan: { id: 'free', status: 'weird', renews_at: 'not a date' },
      limits: [{ key: 'a', used: -1, limit: 2 }, { key: 'b', used: 1, limit: 'x' }, { used: 1 }, null, { key: 'c', used: 0, limit: 0 }],
      manage_url: 'https://evil.example/pay',
    },
    ORIGIN,
  )
  assert.deepEqual(odd.entitlements, { plan: { id: 'free', name: 'free' }, usage: [{ key: 'c', label: 'c', used: 0, limit: 0 }], manageUrl: `${ORIGIN}/billing` })
  assert.throws(() => parseEntitlements({ limits: [] }, ORIGIN), /cannot read/)
})

test('signing in reads the plan with the token, and the plan is saved for offline', async () => {
  const { fetcher, calls } = cloud((path) => {
    if (path === PATHS.code) return json(200, codeBody())
    if (path === PATHS.token) return json(200, tokenBody)
    return json(200, planBody())
  })
  const t = setup(fetcher)
  try {
    const planned = new Promise<void>((resolve) => {
      const send = t.events.push.bind(t.events)
      t.events.push = (...states: AccountState[]) => {
        for (const s of states) if (s.available && s.entitlements) resolve()
        return send(...states)
      }
    })
    await t.account.signIn()
    await planned
    const state = t.account.state()
    assert.ok(state.available && state.status === 'signed-in')
    assert.deepEqual(state.entitlements, proPlan)
    assert.equal(typeof state.checkedAt, 'number')
    assert.equal(state.refreshing, undefined)
    const read = calls.find((c) => c.path === PATHS.entitlements)!
    assert.equal(new Headers(read.init.headers).get('authorization'), 'Bearer sgt_secret')
    assert.equal(read.init.method, undefined)
    assert.equal(read.init.redirect, 'error')
    assert.ok(!JSON.stringify(t.events).includes('sgt_secret'))
    // A restart has the plan before any network call.
    const next = t.make().state()
    assert.ok(next.available && next.status === 'signed-in')
    assert.deepEqual(next.entitlements, proPlan)
    assert.equal(next.checkedAt, state.checkedAt)
  } finally {
    t.cleanup()
  }
})

test('offline: the last plan stays with the time it was read, and the user stays signed in', async () => {
  const { fetcher } = cloud(() => {
    throw new Error('offline')
  })
  const t = setup(fetcher)
  try {
    saveAccount(t.file, rot, { ...signedIn, entitlements: proPlan, checkedAt: 1_700_000_000_000 })
    const account = t.make()
    const state = await account.refresh(true)
    assert.ok(state.available && state.status === 'signed-in')
    assert.deepEqual(state.entitlements, proPlan)
    assert.equal(state.checkedAt, 1_700_000_000_000)
    assert.match(state.entitlementsError ?? '', /Could not reach/)
    assert.equal(account.token, 'sgt_secret')

    // Never read and offline: signed in, no plan, and a reason.
    saveAccount(t.file, rot, signedIn)
    const fresh = await t.make().refresh()
    assert.ok(fresh.available && fresh.status === 'signed-in' && !fresh.entitlements)
    assert.match(fresh.entitlementsError ?? '', /Could not reach/)
  } finally {
    t.cleanup()
  }
})

test('a 401 on the plan means the cloud ended the sign-in: signed out here, nothing kept', async () => {
  const { fetcher, calls } = cloud(() => json(401, { error: 'invalid_token' }))
  const t = setup(fetcher)
  try {
    saveAccount(t.file, rot, { ...signedIn, entitlements: proPlan, checkedAt: 1 })
    const account = t.make()
    const state = await account.refresh(true)
    assert.ok(state.available && state.status === 'signed-out')
    assert.match(state.error ?? '', /Sign in again/)
    assert.equal(state.entitlements, undefined)
    assert.equal(account.token, null)
    assert.equal(existsSync(t.file), false)
    assert.equal(calls.length, 1)
  } finally {
    t.cleanup()
  }
})

test('refresh: a plan under 30 s old is reused unless forced, and calls at once share one request', async () => {
  let release: () => void = () => undefined
  const { fetcher, calls } = cloud(async () => {
    await new Promise<void>((r) => (release = r))
    return json(200, planBody())
  })
  const t = setup(fetcher)
  try {
    saveAccount(t.file, rot, signedIn)
    const account = t.make()
    const a = account.refresh()
    const b = account.refresh(true)
    const during = account.state()
    assert.ok(during.available && during.refreshing)
    await new Promise((r) => setTimeout(r, 5))
    release()
    assert.deepEqual(await a, await b)
    assert.equal(calls.length, 1)
    await account.refresh()
    assert.equal(calls.length, 1)
    const forced = account.refresh(true)
    await new Promise((r) => setTimeout(r, 5))
    release()
    await forced
    assert.equal(calls.length, 2)
  } finally {
    t.cleanup()
  }
})

test('Manage plan opens the page the cloud named, or its billing page before any plan is read', async () => {
  const { fetcher } = cloud(() => json(500, {}))
  const t = setup(fetcher)
  try {
    saveAccount(t.file, rot, signedIn)
    await t.make().manage()
    saveAccount(t.file, rot, { ...signedIn, entitlements: proPlan, checkedAt: 1 })
    await t.make().manage()
    assert.deepEqual(t.opened, [`${ORIGIN}/billing`, `${ORIGIN}/billing/ws_1`])
  } finally {
    t.cleanup()
  }
})

/** Like safeStorage: decrypt throws until the app is ready. */
function notReadyUntil(): { cipher: TokenCipher; ready(): void } {
  let ready = false
  return {
    cipher: {
      available: () => ready,
      encrypt: (t) => rot.encrypt(t),
      decrypt: (t) => {
        if (!ready) throw new Error('safeStorage cannot be used before app is ready')
        return rot.decrypt(t)
      },
    },
    ready: () => void (ready = true),
  }
}

test('a restart reads the saved sign-in after the app is ready, and still revokes the old tokens', async () => {
  const { fetcher, calls } = cloud(() => json(200, {}))
  const keychain = notReadyUntil()
  const t = setup(fetcher, keychain.cipher)
  try {
    keychain.ready()
    saveAccount(t.file, keychain.cipher, { token: 'sgt_live', user: { email: 'a@example.com' } }, ['sgt_old'])
    const before = readFileSync(t.file, 'utf8')
    // Next launch: the account is made at import time, before ready.
    const keychain2 = notReadyUntil()
    const restarted = new Account({ origin: ORIGIN, file: t.file, cipher: keychain2.cipher, openExternal: () => undefined, deviceName: 'x', send: () => undefined, log: () => undefined, fetch: fetcher })
    // Read before ready: looks signed out, but nothing is written and nothing is lost.
    assert.equal(restarted.token, null)
    assert.equal(readFileSync(t.file, 'utf8'), before)
    keychain2.ready()
    await restarted.start()
    assert.equal(restarted.token, 'sgt_live')
    const state = restarted.state()
    assert.ok(state.available && state.status === 'signed-in')
    assert.deepEqual(calls.filter((c) => c.path === PATHS.revoke).map((c) => c.form.get('token')), ['sgt_old'])
    assert.deepEqual(loadAccount(t.file, keychain2.cipher), { session: { token: 'sgt_live', user: { email: 'a@example.com' } }, revoke: [] })
  } finally {
    t.cleanup()
  }
})

test('cancel while the browser is opening ends the sign-in without an error or a poll', async () => {
  const { fetcher, calls } = cloud((path) => (path === PATHS.code ? json(200, codeBody()) : json(200, tokenBody)))
  let opened: () => void = () => undefined
  const dir = mkdtempSync(join(tmpdir(), 'account-'))
  const logs: string[] = []
  try {
    const account = new Account({
      origin: ORIGIN,
      file: join(dir, 'account.json'),
      cipher: rot,
      openExternal: () => new Promise<void>((r) => (opened = r)),
      deviceName: 'x',
      send: () => undefined,
      log: (line) => void logs.push(line),
      fetch: fetcher,
      now: () => 0,
      sleep: async () => undefined,
    })
    const signingIn = account.signIn()
    await new Promise((r) => setTimeout(r, 5))
    account.cancel()
    opened()
    await signingIn
    await new Promise((r) => setTimeout(r, 5))
    assert.equal(calls.filter((c) => c.path === PATHS.token).length, 0)
    assert.equal(account.token, null)
    assert.deepEqual(logs, [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a token that arrives after cancel and cannot be revoked is kept to revoke on the next launch', async () => {
  let release: () => void = () => undefined
  let revokeOk = false
  const { fetcher, calls } = cloud(async (path) => {
    if (path === PATHS.code) return json(200, codeBody())
    if (path === PATHS.token) {
      await new Promise<void>((r) => (release = r))
      return json(200, tokenBody)
    }
    return revokeOk ? json(200, {}) : json(503, {})
  })
  const t = setup(fetcher)
  try {
    await t.account.signIn()
    await new Promise((r) => setTimeout(r, 5))
    t.account.cancel()
    release()
    await new Promise((r) => setTimeout(r, 5))
    assert.equal(t.account.token, null)
    assert.ok(!readFileSync(t.file, 'utf8').includes('sgt_secret'))
    assert.deepEqual(loadAccount(t.file, rot), { session: null, revoke: ['sgt_secret'] })
    revokeOk = true
    const next = t.make()
    await next.start()
    assert.equal(calls.filter((c) => c.path === PATHS.revoke).length, 2)
    assert.equal(existsSync(t.file), false)
  } finally {
    t.cleanup()
  }
})

test('a revoke answered with anything but 2xx keeps the token to try again', async () => {
  const { fetcher } = cloud(() => json(404, {}))
  const t = setup(fetcher)
  try {
    saveAccount(t.file, rot, { token: 'sgt_secret', user: { email: 'a@example.com' } })
    const state = await t.make().signOut()
    assert.ok(state.available && state.status === 'signed-out')
    assert.match(state.error ?? '', /try again/)
    assert.deepEqual(loadAccount(t.file, rot), { session: null, revoke: ['sgt_secret'] })
  } finally {
    t.cleanup()
  }
})

test('a server refusal that happens to read "Could not reach" still ends the wait', async () => {
  const { fetcher, calls } = cloud((path) =>
    path === PATHS.code ? json(200, codeBody()) : json(400, { error: 'invalid_grant', error_description: 'Could not reach a decision' }),
  )
  const t = setup(fetcher)
  try {
    const done = t.settled()
    await t.account.signIn()
    await done
    const state = t.account.state()
    assert.ok(state.available && state.status === 'signed-out')
    assert.equal(state.error, 'Could not reach a decision')
    assert.equal(calls.filter((c) => c.path === PATHS.token).length, 1)
  } finally {
    t.cleanup()
  }
})
