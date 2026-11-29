import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { foldBilling, GRACE_MS, HmacBilling } from './billing'
import { enforcePlanLimits } from './billing-flag'
import { diffListing, diffObfuscated, maskSecret } from './diff'
import { handle } from './http'
import { LEGAL } from './legal'
import { parsePlayListing } from './listing'
import { MemoryStore } from './store'
import { deterministicDigest, CloudService, type Mail } from './service'
import { hmacHex } from './billing'
import { parseStripeWebhook } from './stripe'
import { TICK_MS } from './tick'
import { DEFAULT_FINGERPRINTS } from './sdk'

const legal = { ...LEGAL }
const SECRET = 'billing-test-secret'

class Inbox {
  sent: Mail[] = []
  async send(mail: Mail): Promise<void> {
    this.sent.push(mail)
  }
}

function setup(fetchImpl?: typeof fetch, hostRpm = 100) {
  const mailer = new Inbox()
  const clock = { t: Date.parse('2026-06-01T12:00:00Z'), now() { return this.t } }
  const billing = new HmacBilling(SECRET, 'https://billing.test')
  const identities = new Map<string, { email: string; name: string | null }>([
    ['google-ok', { email: 'ada@example.com', name: 'Ada' }],
    ['github-ok', { email: 'grace@example.com', name: 'Grace' }],
  ])
  const cloud = new CloudService({
    mailer,
    billing,
    clock,
    masterKey: 'test-master-key',
    adminToken: 'admin-secret',
    cronSecret: 'cron-secret',
    origin: 'https://cloud.test',
    fetch: fetchImpl,
    hostRpm,
    enforcePlans: true,
    oauth: {
      google: {
        authorizationUrl: (state) => `https://accounts.google.com/o/oauth2/v2/auth?state=${state}`,
        exchange: async (code) => {
          const found = identities.get(code)
          if (!found) throw new Error('denied')
          return { provider: 'google', subject: code, ...found }
        },
      },
      github: {
        authorizationUrl: (state) => `https://github.com/login/oauth/authorize?state=${state}`,
        exchange: async (code) => {
          const found = identities.get(code)
          if (!found) throw new Error('denied')
          return { provider: 'github', subject: code, ...found }
        },
      },
    },
  })
  return { cloud, mailer, clock, billing }
}

async function signUp(cloud: CloudService, mailer: Inbox, email: string) {
  await cloud.requestMagicLink({ email, legal })
  const token = /token=([0-9a-f]+)/.exec(mailer.sent.at(-1)?.text ?? '')?.[1]
  assert.ok(token)
  return cloud.consumeMagicLink(token)
}

function listing(version: string, patch: Record<string, unknown> = {}) {
  return JSON.stringify({ version, updatedAt: '2026-05-01', changelog: 'Initial', description: 'An app', rating: 4.2, screenshots: ['https://play-lh.googleusercontent.com/a'], price: 'USD 0', iapMin: null, iapMax: null, ...patch })
}

test('a new account reaches a personal workspace immediately, and sign-up stores the accepted policy version', async () => {
  const { cloud, mailer } = setup()
  await assert.rejects(() => cloud.requestMagicLink({ email: 'new@example.com' }), /Accept the terms/)
  await assert.rejects(() => cloud.requestMagicLink({ email: 'new@example.com', legal: { ...legal, terms: '1999-01-01' } }), /out of date/)
  const started = Date.now()
  const session = await signUp(cloud, mailer, 'New@Example.com')
  assert.ok(Date.now() - started < 60_000)
  const me = await cloud.me(session.token)
  assert.equal(me.email, 'new@example.com')
  assert.equal(me.legal.terms, LEGAL.terms)
  assert.equal(me.legal.privacy, LEGAL.privacy)
  assert.equal(me.legal.aup, LEGAL.aup)
  assert.equal(me.entitlements.plan, 'free')
  assert.equal(cloud.store.workspaces.filter((workspace) => workspace.ownerId === cloud.store.users[0].id).length, 1)
  await assert.rejects(() => cloud.consumeMagicLink(/token=([0-9a-f]+)/.exec(mailer.sent[0].text)?.[1] ?? ''), /already used/)
})

test('Google and GitHub sign-in create an account only after the policies are accepted', async () => {
  const { cloud } = setup()
  await assert.rejects(() => cloud.finishOAuth({ provider: 'google', code: 'google-ok', state: 'missing' }), /expired/)
  const started = await cloud.startOAuth({ provider: 'google', legal })
  const state = new URL(started.url).searchParams.get('state')
  const session = await cloud.finishOAuth({ provider: 'google', code: 'google-ok', state })
  assert.equal(session.email, 'ada@example.com')
  assert.equal((await cloud.me(session.token)).legal.aup, LEGAL.aup)
  const again = await cloud.startOAuth({ provider: 'github' })
  const githubState = new URL(again.url).searchParams.get('state')
  // Existing address is not required to accept again. A brand-new GitHub email is.
  await assert.rejects(() => cloud.finishOAuth({ provider: 'github', code: 'github-ok', state: githubState }), /Accept the terms/)
})

test('the desktop device-code flow returns one session token after approval', async () => {
  const { cloud, mailer } = setup()
  const owner = await signUp(cloud, mailer, 'owner@example.com')
  const device = await cloud.startDevice()
  assert.match(device.userCode, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/)
  assert.equal((await cloud.pollDevice(device.deviceCode)).status, 'pending')
  await cloud.approveDevice(owner.token, device.userCode)
  const approved = await cloud.pollDevice(device.deviceCode)
  assert.equal(approved.status, 'approved')
  if (approved.status !== 'approved') return
  assert.equal((await cloud.me(approved.accessToken)).email, 'owner@example.com')
  assert.equal((await cloud.pollDevice(device.deviceCode)).status, 'pending')
})

test('a revoked API token is refused on the next request', async () => {
  const { cloud, mailer } = setup()
  const session = await signUp(cloud, mailer, 'ci@example.com')
  const who = await cloud.principalFromToken(session.token)
  const created = await cloud.createToken(who, 'CI')
  assert.equal((await cloud.me(created.token)).email, 'ci@example.com')
  cloud.revokeToken(who, created.id)
  await assert.rejects(() => cloud.me(created.token), /revoked/)
  assert.ok(!JSON.stringify(cloud.listTokens(who)).includes(created.token))
})

test('checkout applies on the webhook, cancel keeps access until period end, and a failed payment lasts seven days', async () => {
  const { cloud, mailer, clock, billing } = setup()
  const session = await signUp(cloud, mailer, 'pay@example.com')
  const who = await cloud.principalFromToken(session.token)
  const checkout = await cloud.checkout(who, 'pro')
  assert.match(checkout.url, /billing\.test\/checkout/)
  assert.match(checkout.url, /plan=pro/)
  const portal = await cloud.portal(who)
  assert.match(portal.url, /plan=pro|checkout/)
  const periodEnd = clock.t + 30 * 86_400_000
  const paid = { id: 'evt_paid', occurredAt: clock.t, type: 'checkout.completed', workspaceId: who.workspace.id, customerId: 'cus_1', subscriptionId: 'sub_1', plan: 'pro', periodEnd }
  assert.equal((await cloud.ingestWebhook(JSON.stringify(paid), await billing.sign(JSON.stringify(paid)))).applied, 1)
  assert.equal((await cloud.entitlements(who)).plan, 'pro')
  assert.equal((await cloud.ingestWebhook(JSON.stringify(paid), await billing.sign(JSON.stringify(paid)))).ignored, 1)
  assert.equal((await cloud.entitlements(who)).plan, 'pro')
  const failedAt = clock.t + 5000
  const failed = { id: 'evt_fail', occurredAt: failedAt, type: 'payment.failed', workspaceId: who.workspace.id, customerId: 'cus_1' }
  // The plan change happened first, but the webhook arrives after the failure. The fold follows the event time.
  const olderPlan = { id: 'evt_team', occurredAt: clock.t + 1000, type: 'plan.changed', workspaceId: who.workspace.id, plan: 'team', customerId: 'cus_1', periodEnd }
  await cloud.ingestWebhook(JSON.stringify(failed), await billing.sign(JSON.stringify(failed)))
  await cloud.ingestWebhook(JSON.stringify(olderPlan), await billing.sign(JSON.stringify(olderPlan)))
  clock.t = failedAt
  assert.equal((await cloud.entitlements(who)).plan, 'team')
  assert.equal((await cloud.entitlements(who)).status, 'grace')
  clock.t = failedAt + GRACE_MS - 1
  assert.equal((await cloud.entitlements(who)).plan, 'team')
  clock.t = failedAt + GRACE_MS
  assert.equal((await cloud.entitlements(who)).plan, 'free')
  const fresh = setup()
  const other = await signUp(fresh.cloud, fresh.mailer, 'cancel@example.com')
  const payer = await fresh.cloud.principalFromToken(other.token)
  const end = fresh.clock.t + 10 * 86_400_000
  const bought = { id: 'evt_buy', occurredAt: fresh.clock.t, type: 'checkout.completed', workspaceId: payer.workspace.id, plan: 'pro', customerId: 'cus_2', periodEnd: end }
  await fresh.cloud.ingestWebhook(JSON.stringify(bought), await fresh.billing.sign(JSON.stringify(bought)))
  const cancel = { id: 'evt_cancel', occurredAt: fresh.clock.t + 1, type: 'subscription.canceled', workspaceId: payer.workspace.id, customerId: 'cus_2', periodEnd: end }
  await fresh.cloud.ingestWebhook(JSON.stringify(cancel), await fresh.billing.sign(JSON.stringify(cancel)))
  assert.equal((await fresh.cloud.entitlements(payer)).plan, 'pro')
  assert.equal((await fresh.cloud.entitlements(payer)).status, 'canceled')
  fresh.clock.t = end
  assert.equal((await fresh.cloud.entitlements(payer)).plan, 'free')
  const managed = await fresh.cloud.portal(payer)
  assert.match(managed.url, /portal/)
  assert.match(decodeURIComponent(managed.url), /flows=plan,cancel,invoices,payment_method/)
})

test('foldBilling is the same when notices arrive out of order', () => {
  const early = { eventId: 'a', occurredAt: 100, workspaceId: 'ws', customerId: 'cus', subscriptionId: null, type: 'checkout.completed' as const, plan: 'pro' as const, periodEnd: 500 }
  const late = { eventId: 'b', occurredAt: 200, workspaceId: 'ws', customerId: 'cus', subscriptionId: null, type: 'plan.changed' as const, plan: 'team' as const, periodEnd: 500 }
  assert.deepEqual(foldBilling([late, early], 250), foldBilling([early, late], 250))
  assert.equal(foldBilling([late, early], 250).plan, 'team')
})

test('a bad billing signature is refused, and a Stripe signature maps a hosted checkout', async () => {
  const { cloud, mailer, billing } = setup()
  const session = await signUp(cloud, mailer, 'sig@example.com')
  const who = await cloud.principalFromToken(session.token)
  const body = JSON.stringify({ id: 'evt_x', occurredAt: 1, type: 'checkout.completed', workspaceId: who.workspace.id, plan: 'pro' })
  await assert.rejects(() => cloud.ingestWebhook(body, 'deadbeef'), /signature/)
  const stripeBody = JSON.stringify({
    id: 'evt_stripe',
    type: 'checkout.session.completed',
    created: 1_700_000_000,
    data: { object: { customer: 'cus_s', subscription: 'sub_s', client_reference_id: 'ws_1', metadata: { plan: 'pro', workspace_id: 'ws_1' } } },
  })
  const signed = await hmacHex('whsec', `1700000000.${stripeBody}`)
  const [notice] = await parseStripeWebhook(stripeBody, `t=1700000000,v1=${signed}`, 'whsec')
  assert.equal(notice.plan, 'pro')
  assert.equal(notice.workspaceId, 'ws_1')
  await assert.rejects(() => parseStripeWebhook(stripeBody, 't=1700000000,v1=00', 'whsec'), /signature/)
})

test('downgrade keeps data, pauses items over the Free limit, and the user chooses which stay', async () => {
  const { cloud, mailer, clock, billing } = setup(async () => new Response(listing('1.0.0'), { status: 200 }))
  const session = await signUp(cloud, mailer, 'down@example.com')
  const who = await cloud.principalFromToken(session.token)
  const bought = { id: 'evt_pro', occurredAt: clock.t, type: 'checkout.completed', workspaceId: who.workspace.id, plan: 'pro', customerId: 'cus', periodEnd: clock.t + 86_400_000 }
  await cloud.ingestWebhook(JSON.stringify(bought), await billing.sign(JSON.stringify(bought)))
  const packages = ['com.one.app', 'com.two.app', 'com.three.app']
  for (const pkg of packages) await cloud.addApp(who, pkg)
  for (let i = 0; i < 4; i++) {
    await cloud.createWatch(who, { name: `w${i}`, request: { method: 'GET', url: `https://api.example.com/${i}`, headers: {} }, every: { value: 1, unit: 'min' }, ignoreKeys: [] })
  }
  const end = clock.t + 10 * 86_400_000
  const cancel = { id: 'evt_down', occurredAt: clock.t + 1, type: 'subscription.canceled', workspaceId: who.workspace.id, periodEnd: end, customerId: 'cus' }
  await cloud.ingestWebhook(JSON.stringify(cancel), await billing.sign(JSON.stringify(cancel)))
  assert.equal((await cloud.entitlements(who)).plan, 'pro')
  clock.t = end
  const view = await cloud.entitlements(who)
  assert.equal(view.plan, 'free')
  assert.equal(view.usage.trackedApps, 3)
  assert.equal(view.usage.watches, 4)
  assert.equal(view.paused.apps.length + view.usage.activeApps, 3)
  assert.ok(view.paused.watches.length >= 1)
  assert.equal(cloud.store.snapshots.length, 3)
  const keepApps = cloud.listApps(who).slice(0, 2).map((app) => app.id)
  const keepWatches = cloud.listWatches(who).slice(0, 3).map((watch) => watch.id)
  const chosen = cloud.setCapacity(who, { appIds: keepApps, watchIds: keepWatches })
  const activeApps = chosen.apps.filter((app) => !app.paused).map((app) => app.id).sort()
  assert.deepEqual(activeApps, [...keepApps].sort())
  assert.equal(chosen.watches.filter((watch) => !watch.paused).length, 3)
  assert.throws(() => cloud.setCapacity(who, { appIds: cloud.listApps(who).map((app) => app.id), watchIds: [] }), /2 tracked apps/)
})

test('deletion removes captures, watches and reports at the deadline and confirms by email', async () => {
  const { cloud, mailer, clock } = setup(async () => new Response(listing('1'), { status: 200 }))
  const session = await signUp(cloud, mailer, 'gone@example.com')
  const who = await cloud.principalFromToken(session.token)
  await cloud.addApp(who, 'com.keep.app')
  await cloud.createWatch(who, { name: 'w', request: { method: 'GET', url: 'https://api.example.com/x', headers: {} }, every: { value: 1, unit: 'hr' }, ignoreKeys: [] })
  const { dueAt } = await cloud.requestDeletion(who)
  clock.t = dueAt - 1
  assert.equal(await cloud.purge(clock.t), 0)
  assert.equal(cloud.store.watches.length, 1)
  clock.t = dueAt
  assert.equal(await cloud.purge(clock.t), 1)
  assert.equal(cloud.store.watches.length, 0)
  assert.equal(cloud.store.snapshots.length, 0)
  assert.equal(cloud.store.users.length, 0)
  assert.match(mailer.sent.at(-1)?.text ?? '', /captures, watches, and reports have been deleted/)
  assert.equal(mailer.sent.at(-1)?.to, 'gone@example.com')
})

test('suspending a workspace stops its watches and cloud phones immediately', async () => {
  const { cloud, mailer, clock, billing } = setup(async () => new Response('ok', { status: 200 }))
  const session = await signUp(cloud, mailer, 'abuse@example.com')
  const who = await cloud.principalFromToken(session.token)
  const bought = { id: 'evt_team', occurredAt: clock.t, type: 'checkout.completed', workspaceId: who.workspace.id, plan: 'team', customerId: 'cus' }
  await cloud.ingestWebhook(JSON.stringify(bought), await billing.sign(JSON.stringify(bought)))
  await cloud.createWatch(who, { name: 'w', request: { method: 'GET', url: 'https://api.example.com/run', headers: {} }, every: { value: 10, unit: 'sec' }, ignoreKeys: [] })
  assert.equal((await cloud.entitlements(who)).phonesRunning, true)
  let calls = 0
  cloud.fetch = async () => {
    calls++
    return new Response('ok')
  }
  cloud.store.watches[0].nextRunAt = clock.t
  assert.equal(await cloud.runDue(clock.t), 1)
  cloud.suspend('admin-secret', who.workspace.id, 'abuse')
  cloud.store.watches[0].nextRunAt = clock.t
  const before = calls
  assert.equal(await cloud.runDue(clock.t), 0)
  assert.equal(calls, before)
  assert.equal((await cloud.entitlements(who)).phonesRunning, false)
  assert.ok(TICK_MS < 60_000)
  const looked = cloud.adminLookup('admin-secret', 'abuse@example.com')
  assert.equal(looked.workspaceId, who.workspace.id)
  assert.ok(looked.suspendedAt)
})

test('HTML sign-in lands on a dashboard that shows the email', async () => {
  const { cloud, mailer } = setup()
  const call = (path: string, init?: RequestInit) => handle(new Request(`https://cloud.test${path}`, init), cloud)
  const refused = await call('/v1/auth/magic-link', { method: 'POST', body: JSON.stringify({ email: 'page@example.com' }) })
  assert.equal(refused.status, 400)
  const sent = await call('/v1/auth/magic-link', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'page@example.com', legal }) })
  assert.equal(sent.status, 200)
  const token = /token=([0-9a-f]+)/.exec(mailer.sent[0].text)?.[1]
  const consumed = await call(`/auth/magic?token=${token}`)
  assert.equal(consumed.status, 303)
  const cookie = consumed.headers.get('set-cookie') ?? ''
  assert.match(cookie, /sg_session=/)
  const dashboard = await call('/dashboard', { headers: { cookie } })
  const html = await dashboard.text()
  assert.equal(dashboard.status, 200)
  assert.match(html, /page@example.com/)
  assert.match(html, /Manage plan/)
  const terms = await call('/legal/terms')
  assert.match(await terms.text(), new RegExp(LEGAL.terms))
})

test('an invalid or unknown Play package is refused, and a changelog edit is one event', async () => {
  const pages = new Map<string, string>([['com.demo.app', listing('1.0.0', { changelog: 'First' })]])
  const { cloud, mailer } = setup(async (url) => {
    const id = new URL(String(url)).searchParams.get('id') ?? ''
    const body = pages.get(id)
    return body ? new Response(body, { status: 200 }) : new Response('Not Found', { status: 404 })
  })
  const session = await signUp(cloud, mailer, 'pm@example.com')
  const who = await cloud.principalFromToken(session.token)
  await assert.rejects(() => cloud.addApp(who, 'https://example.com/not-play'), /not a Play Store link/)
  await assert.rejects(() => cloud.addApp(who, 'com.missing.app'), /no app with package/)
  const added = await cloud.addApp(who, 'https://play.google.com/store/apps/details?id=com.demo.app&hl=en')
  assert.equal(added.packageName, 'com.demo.app')
  assert.equal(cloud.appTimeline(who, added.id).changes.length, 0)
  pages.set('com.demo.app', listing('1.0.0', { changelog: 'Second' }))
  cloud.store.apps[0].lastFetchedAt = 0
  assert.equal(await cloud.fetchDueListings(), 1)
  const changes = cloud.appTimeline(who, added.id).changes
  assert.equal(changes.length, 1)
  assert.equal(changes[0].type, 'changelog')
  cloud.store.apps[0].lastFetchedAt = 0
  assert.equal(await cloud.fetchDueListings(), 1)
  assert.equal(cloud.appTimeline(who, added.id).changes.length, 1)
  assert.equal(cloud.store.snapshots.length, 3)
  const html = `<script type="application/ld+json">{"@type":"SoftwareApplication","description":"Hello","aggregateRating":{"ratingValue":"4.5"},"offers":{"price":"0","priceCurrency":"USD"}}</script><div itemprop="softwareVersion">9.9.9</div><img src="https://play-lh.googleusercontent.com/shot">`
  const parsed = parsePlayListing(html, 'com.demo.app')
  assert.equal(parsed.version, '9.9.9')
  assert.equal(parsed.screenshots.length, 1)
  assert.deepEqual(diffListing(parsed, { ...parsed, changelog: 'Only this' }).map((event) => event.field), ['changelog'])
  assert.equal(diffListing(parsed, parsed).length, 0)
})

test('version diffs ignore obfuscated renames, mask secrets, and read SDKs from the live fingerprint list', async () => {
  const { cloud, mailer } = setup()
  const session = await signUp(cloud, mailer, 'diff@example.com')
  const who = await cloud.principalFromToken(session.token)
  const raw = `AIza${'B'.repeat(35)}`
  const base = { version: '1', hosts: ['api.example.com'], paths: ['/v1/a/b', '/v1/orders'], permissions: ['android.permission.INTERNET'], exported: [], packageHits: ['com.example.a.b'], flags: [], strings: ['Hello'], secrets: [] as { kind: string; file: string; value: string }[] }
  await cloud.recordAnalysis(who, { packageName: 'com.example.app', fileNames: ['base.apk', 'split_config.arm64_v8a.apk'], confirmedRight: true, facts: base })
  await assert.rejects(() => cloud.recordAnalysis(who, { packageName: 'com.example.app', fileNames: ['base.apk'], confirmedRight: false, facts: base }), /right to analyse/)
  await cloud.recordAnalysis(who, {
    packageName: 'com.example.app',
    fileNames: ['base.apk'],
    confirmedRight: true,
    facts: { ...base, version: '2', paths: ['/v1/c/d', '/v1/orders', '/v2/checkout'], packageHits: ['com.example.x.y', 'com/google/firebase/analytics'], strings: ['Hello', 'Checkout'], secrets: [{ kind: 'google-api', file: 'res/values/strings.xml', value: raw }] },
  })
  const changes = cloud.store.changes
  const endpoints = changes.find((change) => change.type === 'endpoints')
  assert.deepEqual(endpoints?.after, ['api.example.com/v2/checkout'])
  assert.ok(!(endpoints?.before as string[]).some((item) => item.includes('/v1/a/b')))
  const analysis = cloud.listAnalyses(who).at(-1)
  assert.ok(analysis?.sdks.includes('Firebase'))
  assert.equal(JSON.stringify(analysis).includes(raw), false)
  assert.notEqual(analysis?.secrets[0]?.masked, raw)
  cloud.setFingerprints('admin-secret', [{ name: 'Home Grown', packages: ['com.example.'], hosts: [] }])
  assert.ok(cloud.listAnalyses(who)[0]?.sdks.includes('Home Grown'))
  assert.equal(DEFAULT_FINGERPRINTS.some((rule) => rule.name === 'Firebase'), true)
  const mailBefore = mailer.sent.length
  assert.equal(JSON.stringify(mailer.sent.slice(mailBefore)).includes(raw), false)
  assert.deepEqual(diffObfuscated(['com.example.a.b'], ['com.example.c.d']), { added: [], removed: [] })
  assert.equal(maskSecret(raw).includes(raw), false)
})

test('one workspace cannot read another, limits are named, and credentials are masked', async () => {
  const seen: string[] = []
  const { cloud, mailer } = setup(async () => {
    seen.push('fetch')
    return new Response(JSON.stringify({ ok: true, n: seen.length }), { status: 200 })
  })
  const a = await signUp(cloud, mailer, 'a@example.com')
  const b = await signUp(cloud, mailer, 'b@example.com')
  const whoA = await cloud.principalFromToken(a.token)
  const whoB = await cloud.principalFromToken(b.token)
  const secret = 'super-secret-header-value'
  const watch = await cloud.createWatch(whoA, {
    name: 'prices',
    request: { method: 'GET', url: 'https://api.example.com/v1/prices', headers: { authorization: `Bearer ${secret}`, accept: 'application/json' } },
    every: { value: 1, unit: 'hr' },
    ignoreKeys: ['timestamp'],
  })
  assert.throws(() => cloud.getWatch(whoB, watch.id), /No such watch/)
  assert.equal(cloud.listWatches(whoB).length, 0)
  const shown = cloud.getWatch(whoA, watch.id)
  assert.equal(JSON.stringify(shown).includes(secret), false)
  assert.equal(shown.headers.find((header) => header.name === 'authorization')?.value.includes(secret), false)
  assert.equal(JSON.stringify(cloud.store.toJSON()).includes(secret), false)
  await assert.rejects(
    () => cloud.createWatch(whoA, { name: 'fast', request: { method: 'GET', url: 'https://api.example.com/v1/fast', headers: {} }, every: { value: 10, unit: 'sec' }, ignoreKeys: [] }),
    /Free plan's fastest check is every 1 hour/,
  )
  await cloud.createWatch(whoA, { name: 'two', request: { method: 'GET', url: 'https://api.example.com/two', headers: {} }, every: { value: 2, unit: 'hr' }, ignoreKeys: [] })
  await cloud.createWatch(whoA, { name: 'three', request: { method: 'GET', url: 'https://api.example.com/three', headers: {} }, every: { value: 2, unit: 'hr' }, ignoreKeys: [] })
  await assert.rejects(
    () => cloud.createWatch(whoA, { name: 'four', request: { method: 'GET', url: 'https://api.example.com/four', headers: {} }, every: { value: 2, unit: 'hr' }, ignoreKeys: [] }),
    /Free plan allows 3 watches/,
  )
  cloud.addBlock('admin-secret', 'blocked.example', 'asked')
  await assert.rejects(
    () => cloud.createWatch(whoA, { name: 'nope', request: { method: 'GET', url: 'https://api.blocked.example/v1', headers: {} }, every: { value: 2, unit: 'hr' }, ignoreKeys: [] }),
    /block list/,
  )
})

test('host caps, auth pauses, JSON diffs, and ignore-key suggestions', async () => {
  let status = 200
  let body = '{"n":1,"timestamp":1}'
  const { cloud, mailer, clock } = setup(async () => new Response(body, { status, headers: { 'content-type': 'application/json' } }))
  const session = await signUp(cloud, mailer, 'run@example.com')
  const who = await cloud.principalFromToken(session.token)
  const channel = cloud.addChannel(who, { kind: 'email', target: 'run@example.com' })
  await cloud.testChannel(who, channel.id)
  assert.match(mailer.sent.at(-1)?.text ?? '', /test/)
  const watch = await cloud.createWatch(who, {
    name: 'n',
    request: { method: 'GET', url: 'https://api.example.com/n', headers: {} },
    every: { value: 1, unit: 'hr' },
    ignoreKeys: ['timestamp'],
  })
  const row = cloud.store.watches.find((item) => item.id === watch.id)!
  row.nextRunAt = clock.t
  await cloud.runDue(clock.t)
  body = '{"n":2,"timestamp":9}'
  row.nextRunAt = clock.t
  await cloud.runDue(clock.t)
  const runs = cloud.listRuns(who, watch.id)
  const jsonRun = runs.find((run) => run.diff?.kind === 'json')
  assert.equal(jsonRun?.diff?.kind === 'json' && jsonRun.diff.changes[0]?.path, 'n')
  body = 'not json'
  row.nextRunAt = clock.t
  await cloud.runDue(clock.t)
  const textRun = cloud.listRuns(who, watch.id).find((run) => run.diff?.kind === 'text')
  assert.equal(textRun?.diff?.kind, 'text')
  status = 401
  body = ''
  for (let i = 0; i < 3; i++) {
    row.nextRunAt = clock.t
    row.paused = false
    await cloud.runDue(clock.t)
  }
  const paused = cloud.getWatch(who, watch.id)
  assert.match(paused.pauseDetail, /401 three times/)
  row.nextRunAt = clock.t
  const callsBefore = cloud.store.runs.length
  await cloud.runDue(clock.t)
  assert.equal(cloud.store.runs.length, callsBefore)
  cloud.resumeWatch(who, watch.id)
  assert.equal(cloud.getWatch(who, watch.id).paused, false)
})

test('a watch that changes the same fields suggests an ignore key instead of alerting every run', async () => {
  let n = 0
  const { cloud, mailer, clock } = setup(async () => new Response(JSON.stringify({ id: `id-${n}`, stable: true })))
  const session = await signUp(cloud, mailer, 'noisy@example.com')
  const who = await cloud.principalFromToken(session.token)
  cloud.addChannel(who, { kind: 'email', target: 'noisy@example.com' })
  const watch = await cloud.createWatch(who, { name: 'noisy', request: { method: 'GET', url: 'https://api.example.com/noisy', headers: {} }, every: { value: 1, unit: 'hr' }, ignoreKeys: [] })
  const row = cloud.store.watches.find((item) => item.id === watch.id)!
  for (let i = 0; i < 5; i++) {
    n = i
    row.nextRunAt = clock.t
    row.paused = false
    await cloud.runDue(clock.t)
  }
  assert.deepEqual(row.suggestIgnoreKeys, ['id'])
  const suggestion = mailer.sent.filter((mail) => mail.subject === 'Sideglass Cloud' && /Ignore/.test(mail.text))
  assert.equal(suggestion.length, 1)
  const alerts = mailer.sent.filter((mail) => mail.subject === 'Sideglass Cloud' && /JSON field/.test(mail.text))
  assert.ok(alerts.length < 4)
})

test('quiet hours hold an alert, and a weekly digest cites each change or sends one line', async () => {
  const pages = new Map<string, string>([['com.digest.app', listing('1.0.0')]])
  const { cloud, mailer, clock } = setup(async (url) => {
    const id = new URL(String(url)).searchParams.get('id') ?? ''
    const body = pages.get(id)
    return body ? new Response(body, { status: 200 }) : new Response('missing', { status: 404 })
  })
  const session = await signUp(cloud, mailer, 'digest@example.com')
  const who = await cloud.principalFromToken(session.token)
  cloud.addChannel(who, { kind: 'email', target: 'digest@example.com' })
  const added = await cloud.addApp(who, 'com.digest.app')
  cloud.putRule(who, { subject: 'app', subjectId: added.id, changeTypes: ['version'], quietStart: '22:00', quietEnd: '07:00', maxPerHour: 5 })
  pages.set('com.digest.app', listing('2.0.0'))
  clock.t = Date.parse('2026-06-01T23:00:00Z')
  cloud.store.apps[0].lastFetchedAt = 0
  await cloud.fetchDueListings(clock.t)
  assert.equal(cloud.store.held.length, 1)
  assert.equal(mailer.sent.some((mail) => mail.subject === 'Sideglass Cloud'), false)
  clock.t = Date.parse('2026-06-02T07:00:00Z')
  await cloud.tick(clock.t)
  assert.match(mailer.sent.find((mail) => mail.subject === 'Sideglass Cloud')?.text ?? '', /version changed/)
  cloud.digest = { write: async () => ({ sentences: [{ text: 'Invented without a source.', eventIds: [] }] }) }
  cloud.store.digests = []
  await cloud.sendDigests(clock.t)
  const digest = mailer.sent.filter((mail) => mail.subject === 'Sideglass weekly digest').at(-1)
  const changeId = cloud.store.changes.find((change) => change.type === 'version')?.id
  assert.ok(changeId)
  assert.match(digest?.text ?? '', new RegExp(changeId!))
  const empty = setup()
  const other = await signUp(empty.cloud, empty.mailer, 'empty@example.com')
  const nobody = await empty.cloud.principalFromToken(other.token)
  empty.cloud.addChannel(nobody, { kind: 'email', target: 'empty@example.com' })
  await empty.cloud.sendDigests(empty.clock.t)
  assert.equal(empty.mailer.sent.filter((mail) => mail.subject === 'Sideglass weekly digest').at(-1)?.text, 'No changes this week.')
  assert.deepEqual(deterministicDigest([]), [{ text: 'No changes this week.', eventIds: [] }])
})

test('a host is not called faster than the shared per-minute cap', async () => {
  let calls = 0
  const { cloud, mailer, clock } = setup(async () => {
    calls++
    return new Response('ok', { status: 200 })
  }, 2)
  const session = await signUp(cloud, mailer, 'cap@example.com')
  const who = await cloud.principalFromToken(session.token)
  const watch = await cloud.createWatch(who, { name: 'cap', request: { method: 'GET', url: 'https://api.example.com/cap', headers: {} }, every: { value: 1, unit: 'hr' }, ignoreKeys: [] })
  const row = cloud.store.watches.find((item) => item.id === watch.id)!
  for (let i = 0; i < 3; i++) {
    row.nextRunAt = clock.t
    await cloud.runDue(clock.t)
  }
  assert.equal(calls, 2)
})

test('with billing off, a free workspace gets every feature', async () => {
  assert.equal(enforcePlanLimits({}), false)
  assert.equal(enforcePlanLimits({ SIDEGLASS_BILLING: 'on' }), true)
  assert.equal(enforcePlanLimits({ SIDEGLASS_BILLING: 'off' }), false)
  const mailer = new Inbox()
  const cloud = new CloudService({
    mailer,
    origin: 'https://cloud.test',
    masterKey: 'k',
    enforcePlans: false,
    fetch: async () => new Response(listing('1.0.0'), { status: 200 }),
  })
  const session = await signUp(cloud, mailer, 'open@example.com')
  const who = await cloud.principalFromToken(session.token)
  const ent = await cloud.entitlements(who)
  assert.equal(ent.plan, 'free')
  assert.equal(ent.billingEnabled, false)
  assert.equal(ent.phonesRunning, true)
  assert.equal(ent.limits.shareLinks, true)
  assert.equal(ent.limits.minIntervalSeconds, 10)
  await cloud.createWatch(who, { name: 'fast', request: { method: 'GET', url: 'https://api.example.com/fast', headers: {} }, every: { value: 10, unit: 'sec' }, ignoreKeys: [] })
  const share = await cloud.createShare(who, { title: 'Capture', calls: [] })
  assert.match(share.url, /\/s\//)
  await cloud.addApp(who, 'com.open.app')
})

test('the store round-trips through SQLite and a share link is refused on Free', async () => {
  const { cloud, mailer } = setup()
  const session = await signUp(cloud, mailer, 'share@example.com')
  const who = await cloud.principalFromToken(session.token)
  await assert.rejects(() => cloud.createShare(who, { title: 'Capture', calls: [] }), /share link/)
  const dir = mkdtempSync(join(tmpdir(), 'sg-cloud-'))
  try {
    const db = new DatabaseSync(join(dir, 'cloud.sqlite'))
    db.exec('CREATE TABLE state (id TEXT PRIMARY KEY, json TEXT NOT NULL)')
    db.prepare('INSERT INTO state (id, json) VALUES (?, ?)').run('cloud', JSON.stringify(cloud.store.toJSON()))
    const row = db.prepare('SELECT json FROM state WHERE id = ?').get('cloud') as { json: string }
    const restored = new CloudService({ store: MemoryStore.fromJSON(JSON.parse(row.json)), masterKey: 'test-master-key' })
    assert.equal(restored.store.users[0]?.email, 'share@example.com')
    db.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
