import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Account, CLIENT_ID, cloudOrigin, DEVICE_GRANT, loadAccount, PATHS, saveAccount, type AccountState } from './account'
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
    const broken: TokenCipher = { ...rot, decrypt: () => assert.fail('other computer') }
    saveAccount(file, rot, { token: 't', user: { email: 'a@b' } })
    assert.deepEqual(loadAccount(file, broken), { session: null, revoke: [] })
    saveAccount(file, rot, null)
    assert.equal(existsSync(file), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
