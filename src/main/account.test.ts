import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { HmacBilling } from '../../cloud/src/billing'
import { handle } from '../../cloud/src/http'
import { LEGAL } from '../../cloud/src/legal'
import { CloudService, type Mail } from '../../cloud/src/service'
import { beginDeviceSignIn, chooseActive, clearAccount, dismissPrompt, loadAccount, pollDeviceSignIn, readAccount, readCapacity, saveAccount, signOutAccount, visiblePrompts } from './account'
import { promptToShow } from './prompts'
import type { TokenCipher as Cipher } from './watcher'

const cipher: Cipher = {
  available: () => true,
  encrypt: (value) => Buffer.from(value).toString('base64'),
  decrypt: (value) => Buffer.from(value, 'base64').toString(),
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
    mailer,
    billing: new HmacBilling('secret'),
    masterKey: 'test-master',
    origin: 'https://cloud.test',
  })
  await cloud.requestMagicLink({ email: 'desk@example.com', legal: { ...LEGAL } })
  const magic = /token=([0-9a-f]+)/.exec(mailer.sent[0].text)?.[1] ?? ''
  const owner = await cloud.consumeMagicLink(magic)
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
    const loaded = loadAccount(file, cipher)
    assert.match(loaded?.token ?? '', /^sg_sess_/)
    const offline = await readAccount(file, cipher, (async () => { throw new Error('offline') }) as typeof fetch)
    assert.equal(offline.offline, true)
    assert.equal(offline.email, 'desk@example.com')
    assert.ok(offline.fetchedAt)
    const signedOut = await signOutAccount(file, cipher, fetcher)
    assert.equal(signedOut.revoked, true)
    assert.equal(loadAccount(file, cipher), null)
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

test('after a downgrade the account panel lists paused watches and keeps the ones the user picks', async () => {
  const clock = { t: Date.parse('2026-06-01T12:00:00Z'), now() { return this.t } }
  const billing = new HmacBilling('secret')
  const mailer = new Inbox()
  const cloud = new CloudService({ mailer, billing, clock, masterKey: 'test-master', origin: 'https://cloud.test', enforcePlans: true, resolve: async () => ['93.184.216.34'] })
  await cloud.requestMagicLink({ email: 'down@example.com', legal: { ...LEGAL } })
  const session = await cloud.consumeMagicLink(/token=([0-9a-f]+)/.exec(mailer.sent[0].text)?.[1] ?? '')
  const who = await cloud.principalFromToken(session.token)
  const notice = async (body: Record<string, unknown>) => {
    const text = JSON.stringify({ workspaceId: who.workspace.id, customerId: 'cus', ...body })
    await cloud.ingestWebhook(text, await billing.sign(text))
  }
  await notice({ id: 'evt_pro', occurredAt: clock.t, type: 'checkout.completed', plan: 'pro', periodEnd: clock.t + 86_400_000 })
  for (let i = 0; i < 4; i++) {
    await cloud.createWatch(who, { name: `w${i}`, request: { method: 'GET', url: `https://api.example.com/${i}`, headers: {} }, every: { value: 1, unit: 'hr' }, ignoreKeys: [] })
  }
  const end = clock.t + 86_400_000
  await notice({ id: 'evt_cancel', occurredAt: clock.t + 1, type: 'subscription.canceled', periodEnd: end })
  clock.t = end

  const fetcher: typeof fetch = async (url, init) => handle(new Request(String(url), init), cloud)
  const dir = mkdtempSync(join(tmpdir(), 'sg-capacity-'))
  const file = join(dir, 'account.json')
  try {
    saveAccount(file, cipher, { origin: 'https://cloud.test', email: 'down@example.com', token: session.token })
    const account = await readAccount(file, cipher, fetcher)
    assert.equal(account.plan, 'free')
    assert.equal(account.usage.watches, 4)
    const limit = account.limits.watches
    assert.ok(limit > 0 && limit < 4)
    assert.equal(account.pausedWatches.length, 4 - limit)

    const capacity = await readCapacity(file, cipher, fetcher)
    assert.equal(capacity.watches.length, 4)
    assert.equal(capacity.limits.watches, limit)
    const keep = capacity.watches.filter((watch) => watch.paused).map((watch) => watch.id).slice(0, limit)
    const chosen = await chooseActive(file, cipher, { watchIds: keep, appIds: [] }, fetcher)
    assert.deepEqual(chosen.watches.filter((watch) => !watch.paused).map((watch) => watch.id).sort(), [...keep].sort())
    assert.equal(chosen.watches.length, 4)
    await assert.rejects(() => chooseActive(file, cipher, { watchIds: capacity.watches.map((watch) => watch.id), appIds: [] }, fetcher), new RegExp(`keeps ${limit} watches`))
    const after = await readAccount(file, cipher, fetcher)
    assert.deepEqual(after.pausedWatches.map((watch) => watch.id).sort(), capacity.watches.map((watch) => watch.id).filter((id) => !keep.includes(id)).sort())
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
