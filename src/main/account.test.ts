import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { HmacBilling } from '../../worker/src/billing'
import { handle } from '../../worker/src/http'
import { LEGAL } from '../../worker/src/legal'
import { CloudService, type Mail } from '../../worker/src/service'
import { beginDeviceSignIn, clearAccount, cloudDashboardUrl, cloudOrigin, dismissPrompt, loadAccount, saveAccount, pollDeviceSignIn, readAccount, signOutAccount, visiblePrompts } from './account'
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

test('the Watchers dashboard is on the signed-in cloud, or the default cloud when signed out', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-dashboard-'))
  const file = join(dir, 'account.json')
  try {
    assert.equal(cloudDashboardUrl(file, cipher), `${cloudOrigin()}/dashboard`)
    saveAccount(file, cipher, { origin: 'http://127.0.0.1:8787', email: 'a@example.com', token: 'sgt_x' })
    assert.equal(cloudDashboardUrl(file, cipher), 'http://127.0.0.1:8787/dashboard')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
