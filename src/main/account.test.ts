import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { HmacBilling } from '../../worker/src/billing'
import { handle } from '../../worker/src/app'
import { LEGAL } from '../../worker/src/legal'
import { CloudService, type Mail } from '../../worker/src/service'
import { testStore } from '../../worker/test/d1-sqlite'
import { FakeAuth } from '../../worker/test/fake-auth'
import { accountOrigin, beginDeviceSignIn, chooseActive, clearAccount, cloudDashboardUrl, cloudOrigin, dismissPrompt, loadAccount, openWatchesUrl, pollDeviceSignIn, readAccount, readCapacity, saveAccount, signOutAccount, visiblePrompts } from './account'
import { promptToShow } from './prompts'
import type { TokenCipher as Cipher } from './watcher'

const cipher: Cipher = {
  available: async () => true,
  encrypt: async (value) => Buffer.from(value).toString('base64'),
  decrypt: async (value) => ({ text: Buffer.from(value, 'base64').toString(), reEncrypt: false }),
}

class Inbox {
  sent: Mail[] = []
  async send(mail: Mail): Promise<void> {
    this.sent.push(mail)
  }
}

test('device sign-in stores the token in the keychain file, and sign-out deletes and revokes it', async () => {
  const mailer = new Inbox()
  const cloud = new CloudService({
    store: testStore().store,
    mailer,
    billing: new HmacBilling('secret'),
    masterKey: 'test-master',
    origin: 'https://cloud.test',
    auth: new FakeAuth(),
  })
  await cloud.requestMagicLink({ email: 'desk@example.com', legal: { ...LEGAL } })
  const magic = /token=([0-9a-f]+)/.exec(mailer.sent[0].text)?.[1] ?? ''
  const owner = await cloud.signIn({ provider: 'email', token: magic }, { ...LEGAL })
  const fetcher: typeof fetch = async (url, init) => handle(new Request(String(url), init), cloud)
  const dir = mkdtempSync(join(tmpdir(), 'sg-account-'))
  const file = join(dir, 'account.json')
  try {
    const started = await beginDeviceSignIn('https://cloud.test', fetcher)
    assert.equal((await pollDeviceSignIn(file, cipher, 'https://cloud.test', started.deviceCode, fetcher) as { pending?: true }).pending, true)
    await cloud.approveDevice(owner.token, started.userCode)
    const account = await pollDeviceSignIn(file, cipher, 'https://cloud.test', started.deviceCode, fetcher)
    assert.equal('email' in account && account.email, 'desk@example.com')
    assert.equal(readFileSync(file, 'utf8').includes('sg_sess_'), false)
    const loaded = (await loadAccount(file, cipher))
    assert.match(loaded?.token ?? '', /^sg_sess_/)
    const offline = await readAccount(file, cipher, (async () => { throw new Error('offline') }) as typeof fetch)
    assert.equal(offline.offline, true)
    assert.equal(offline.email, 'desk@example.com')
    assert.ok(offline.fetchedAt)
    const signedOut = await signOutAccount(file, cipher, fetcher)
    assert.equal(signedOut.revoked, true)
    assert.equal((await loadAccount(file, cipher)), null)
    await assert.rejects(() => cloud.me(loaded?.token ?? ''), /Sign in again/)
    clearAccount(file)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an upgrade prompt can be dismissed for good, and it stays hidden when the plan already includes it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-prompts-'))
  const file = join(dir, 'prompts.json')
  try {
    assert.equal(promptToShow('phone', [], null), promptToShow('phone', [], { minIntervalSeconds: 3600, phones: 0, shareLinks: false }))
    assert.equal(promptToShow('phone', [], { minIntervalSeconds: 10, phones: 5, shareLinks: true }), null)
    dismissPrompt(file, 'share')
    assert.equal(visiblePrompts(file, null, true).some((prompt) => prompt.id === 'share'), false)
    assert.equal(visiblePrompts(file, null, true).some((prompt) => prompt.id === 'watch'), true)
    assert.equal(visiblePrompts(file, null, false).length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('after a downgrade the account panel lists paused watches and apps and keeps the ones the user picks', async () => {
  const clock = { t: Date.parse('2026-06-01T12:00:00Z'), now() { return this.t } }
  const billing = new HmacBilling('secret')
  const mailer = new Inbox()
  const cloud = new CloudService({
    store: testStore().store,
    mailer,
    billing,
    clock,
    masterKey: 'test-master',
    origin: 'https://cloud.test',
    auth: new FakeAuth(clock),
    enforcePlans: true,
    resolve: async () => ['93.184.216.34'],
    fetch: async () => new Response(JSON.stringify({ version: '1.0.0', updatedAt: '2026-05-01', changelog: '', description: 'An app', rating: 4, screenshots: [], price: 'USD 0', iapMin: null, iapMax: null })),
  })
  await cloud.requestMagicLink({ email: 'down@example.com', legal: { ...LEGAL } })
  const session = await cloud.signIn({ provider: 'email', token: /token=([0-9a-f]+)/.exec(mailer.sent[0].text)?.[1] ?? '' }, { ...LEGAL })
  const who = await cloud.principalFromToken(session.token)
  const notice = async (body: Record<string, unknown>) => {
    const text = JSON.stringify({ workspaceId: who.workspace.id, customerId: 'cus', ...body })
    await cloud.ingestWebhook(text, await billing.sign(text))
  }
  await notice({ id: 'evt_pro', occurredAt: clock.t, type: 'checkout.completed', plan: 'pro', periodEnd: clock.t + 86_400_000 })
  for (let i = 0; i < 4; i++) {
    await cloud.createWatch(who, { name: `w${i}`, request: { method: 'GET', url: `https://api.example.com/${i}`, headers: {} }, every: { value: 1, unit: 'hr' }, ignoreKeys: [] })
  }
  for (const pkg of ['com.one.app', 'com.two.app', 'com.three.app']) await cloud.addApp(who, pkg)
  const end = clock.t + 86_400_000
  await notice({ id: 'evt_cancel', occurredAt: clock.t + 1, type: 'subscription.canceled', periodEnd: end })
  clock.t = end

  const fetcher: typeof fetch = async (url, init) => handle(new Request(String(url), init), cloud)
  const dir = mkdtempSync(join(tmpdir(), 'sg-capacity-'))
  const file = join(dir, 'account.json')
  try {
    await saveAccount(file, cipher, { origin: 'https://cloud.test', email: 'down@example.com', token: session.token })
    const account = await readAccount(file, cipher, fetcher)
    assert.equal(account.plan, 'free')
    assert.equal(account.usage.watches, 4)
    const limit = account.limits.watches
    assert.ok(limit > 0 && limit < 4)
    assert.equal(account.pausedWatches.length, 4 - limit)

    const capacity = await readCapacity(file, cipher, fetcher)
    assert.equal(capacity.watches.length, 4)
    assert.equal(capacity.limits.watches, limit)
    const appLimit = capacity.limits.trackedApps
    assert.equal(capacity.apps.length, 3)
    assert.ok(appLimit > 0 && appLimit < 3)
    assert.equal(account.pausedApps.length, 3 - appLimit)
    const keep = capacity.watches.filter((watch) => watch.paused).map((watch) => watch.id).slice(0, limit)
    const keepApps = [...capacity.apps.filter((app) => app.paused), ...capacity.apps.filter((app) => !app.paused)].map((app) => app.id).slice(0, appLimit)
    const chosen = await chooseActive(file, cipher, { watchIds: keep, appIds: keepApps }, fetcher)
    assert.deepEqual(chosen.apps.filter((app) => !app.paused).map((app) => app.id).sort(), [...keepApps].sort())
    await assert.rejects(() => chooseActive(file, cipher, { watchIds: keep, appIds: capacity.apps.map((app) => app.id) }, fetcher), new RegExp(`keeps ${appLimit} tracked apps`))
    assert.deepEqual(chosen.watches.filter((watch) => !watch.paused).map((watch) => watch.id).sort(), [...keep].sort())
    assert.equal(chosen.watches.length, 4)
    await assert.rejects(() => chooseActive(file, cipher, { watchIds: capacity.watches.map((watch) => watch.id), appIds: [] }, fetcher), new RegExp(`keeps ${limit} watches`))
    const after = await readAccount(file, cipher, fetcher)
    assert.deepEqual(after.pausedWatches.map((watch) => watch.id).sort(), capacity.watches.map((watch) => watch.id).filter((id) => !keep.includes(id)).sort())
    assert.deepEqual(after.pausedApps.map((app) => app.id).sort(), capacity.apps.map((app) => app.id).filter((id) => !keepApps.includes(id)).sort())
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the Watchers page is on the signed-in cloud, or the default cloud when signed out', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-dashboard-'))
  const file = join(dir, 'account.json')
  try {
    assert.equal(await cloudDashboardUrl(file, cipher), `${cloudOrigin()}/dashboard/watches`)
    await saveAccount(file, cipher, { origin: 'http://127.0.0.1:8787', email: 'a@example.com', token: 'sgt_x' })
    assert.equal(await cloudDashboardUrl(file, cipher), 'http://127.0.0.1:8787/dashboard/watches')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Watchers opens a signed-in link minted from the account token, and falls back to the plain page', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-watches-'))
  const file = join(dir, 'account.json')
  try {
    let fetched = 0
    const never: typeof fetch = async () => {
      fetched++
      return new Response('{}')
    }
    assert.equal(await openWatchesUrl(file, cipher, never), `${cloudOrigin()}/dashboard/watches`)
    assert.equal(fetched, 0, 'signed out does not call the cloud')

    await saveAccount(file, cipher, { origin: 'https://cloud.test', email: 'a@example.com', token: 'sg_sess_x' })
    const seen: { url: string; auth: string | null; body: string }[] = []
    const ok: typeof fetch = async (input, init) => {
      seen.push({ url: String(input), auth: new Headers(init?.headers).get('authorization'), body: String(init?.body) })
      return new Response(JSON.stringify({ url: 'https://cloud.test/auth/magic?token=abc' }))
    }
    assert.equal(await openWatchesUrl(file, cipher, ok), 'https://cloud.test/auth/magic?token=abc')
    assert.equal(seen[0].url, 'https://cloud.test/v1/auth/web-link')
    assert.equal(seen[0].auth, 'Bearer sg_sess_x')
    assert.deepEqual(JSON.parse(seen[0].body), { next: '/dashboard/watches' })

    const elsewhere: typeof fetch = async () => new Response(JSON.stringify({ url: 'https://evil.test/auth/magic?token=abc' }))
    assert.equal(await openWatchesUrl(file, cipher, elsewhere), 'https://cloud.test/dashboard/watches')
    const down: typeof fetch = async () => {
      throw new Error('offline')
    }
    assert.equal(await openWatchesUrl(file, cipher, down), 'https://cloud.test/dashboard/watches')
    const old: typeof fetch = async () => new Response(JSON.stringify({ error: 'No such page.' }), { status: 404 })
    assert.equal(await openWatchesUrl(file, cipher, old), 'https://cloud.test/dashboard/watches')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an account saved on the workers.dev address loads on the custom domain', async () => {
  assert.equal(accountOrigin('https://sideglass-worker.kwiktwik-ai.workers.dev/'), 'https://sideglass.kwiktwik.com')
  assert.equal(accountOrigin('http://127.0.0.1:8787'), 'http://127.0.0.1:8787')
  assert.equal(accountOrigin(undefined), undefined)
  const dir = mkdtempSync(join(tmpdir(), 'sg-origin-'))
  const file = join(dir, 'account.json')
  try {
    await saveAccount(file, cipher, { origin: 'https://sideglass-worker.kwiktwik-ai.workers.dev', email: 'a@example.com', token: 'sgt_x' })
    assert.equal((await loadAccount(file, cipher))?.stored.origin, 'https://sideglass.kwiktwik.com')
    assert.equal(await cloudDashboardUrl(file, cipher), 'https://sideglass.kwiktwik.com/dashboard/watches')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
