import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { foldBilling, GRACE_MS, HmacBilling, type BillingProvider, type PortalFlow } from './billing'
import { enforcePlanLimits } from './billing-flag'
import { diffListing, diffObfuscated, maskSecret } from './diff'
import { app, handle } from './app'
import { LEGAL } from './legal'
import { parsePlayListing } from './listing'
import { d1Store } from './store'
import { deterministicDigest, groupDigest, CloudService, type CloudDeps, type Mail } from './service'
import type { BillingNotice, Watch } from './model'
import { SqliteD1, testStore } from '../test/d1-sqlite'
import { hmacHex } from './billing'
import { SIGNATURE_TOLERANCE_S, verifySignature } from './alert'
import { parseStripeWebhook, stripeCancelAtPeriodEnd, stripeCheckout, stripeConfirmCheckout, stripePortal, type StripeConfig } from './stripe'
import { assertPublicHost, dohResolver, isPublicAddress, makePublicFetch, publicFetch, publicFetcher } from './net'
import { FakeAuth } from '../test/fake-auth'
import { safeNext } from './service'
import { CRONS, TICK_MS } from './tick'
import { WatchAlarmCore, durableScheduler, type AlarmStorage } from './scheduler'
import type { ExportBucket } from './service'
import { DEFAULT_FINGERPRINTS } from './sdk'
import { DEFAULT_PLANS, validPlans } from './plans'
import { BEAT_LIVE_MS, parsePhoneHosts } from './phones'
import { newPhoneKey, verifyPhoneToken } from '../../src/shared-phone-token'
import type { UiSnapshot, UiSnapshotScreen } from '../../src/main/ui-snapshot'

const legal = { ...LEGAL }

/** The dashboard's index.html, as the ASSETS binding serves it from worker/dashboard/dist. */
const SHELL = '<!doctype html><title>Sideglass Cloud</title><div id="root"></div>'
const assets = { fetch: async (request: Request) => (new URL(request.url).pathname === '/dashboard/' ? new Response(SHELL, { headers: { 'content-type': 'text/html' } }) : new Response('Not found', { status: 404 })) }
const SECRET = 'billing-test-secret'

class Inbox {
  sent: Mail[] = []
  async send(mail: Mail): Promise<void> {
    this.sent.push(mail)
  }
}

const databases = new WeakMap<CloudService, SqliteD1>()

/** A service on a fresh migrated D1 (node:sqlite), as the Worker runs it on D1. */
function testCloud(deps: Omit<CloudDeps, 'store'>): CloudService {
  const { d1, store } = testStore()
  const cloud = new CloudService({ auth: new FakeAuth(deps.clock), ...deps, store })
  databases.set(cloud, d1)
  return cloud
}

/** Every row of a table, as stored. */
function rows(cloud: CloudService, table: string): Record<string, unknown>[] {
  return databases.get(cloud)!.rows(table)
}

/** Everything in the database as text, to check a secret is never stored in the clear. */
function dump(cloud: CloudService): string {
  const d1 = databases.get(cloud)!
  const tables = d1.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]
  return JSON.stringify(tables.map(({ name }) => d1.rows(name)))
}

async function watchRow(cloud: CloudService, workspaceId: string, id: string): Promise<Watch> {
  const row = await cloud.store.watches.get(workspaceId, id)
  assert.ok(row, 'watch row')
  return row
}

async function patchWatch(cloud: CloudService, workspaceId: string, id: string, patch: Partial<Watch>): Promise<void> {
  await cloud.store.watches.put({ ...(await watchRow(cloud, workspaceId, id)), ...patch })
}

function setup(fetchImpl?: typeof fetch, hostRpm = 100, resolve: (host: string) => Promise<string[]> = async () => ['93.184.216.34'], extra: Partial<CloudDeps> = {}) {
  const mailer = new Inbox()
  const clock = { t: Date.parse('2026-06-01T12:00:00Z'), now() { return this.t } }
  const billing = new HmacBilling(SECRET, 'https://billing.test')
  const auth = new FakeAuth(clock)
  const cloud = testCloud({
    mailer,
    billing,
    clock,
    masterKey: 'test-master-key',
    adminToken: 'admin-secret',
    cronSecret: 'cron-secret',
    origin: 'https://cloud.test',
    fetch: fetchImpl,
    resolve,
    hostRpm,
    enforcePlans: true,
    auth,
    ...extra,
  })
  return { cloud, mailer, clock, billing, auth }
}

/** Opens an emailed magic link through thecurio-auth (the fake) with the policies accepted on the page. */
async function consume(cloud: CloudService, token: string, accepted: unknown = legal): Promise<{ token: string; email: string; workspaceId: string }> {
  const signedIn = await cloud.signIn({ provider: 'email', token }, accepted)
  if (!signedIn.account) throw new Error('no account: the policies were not accepted')
  return { token: signedIn.token, ...signedIn.account }
}

async function signUp(cloud: CloudService, mailer: Inbox, email: string) {
  await cloud.requestMagicLink({ email, legal })
  const token = /token=([0-9a-f]+)/.exec(mailer.sent.at(-1)?.text ?? '')?.[1]
  assert.ok(token)
  return consume(cloud, token)
}

type Call = (path: string, init?: RequestInit) => Promise<Response>

/**
 * Opens an emailed link as a browser does: the page loads without the credential (it is in the fragment),
 * then its script posts it to POST /auth/session, which sets the session cookie.
 */
async function openLink(call: Call, url: string, extra: Record<string, string> = {}): Promise<{ status: number; cookie: string; next: string | null; setCookie: string }> {
  const link = new URL(url)
  assert.equal(link.search, '', 'the credential is never in the query string')
  const page = await call(link.pathname)
  assert.equal(page.status, 200)
  assert.match(await page.text(), /<script src="\/assets\/signin\.js" defer><\/script>/)
  const fragment = new URLSearchParams(link.hash.slice(1))
  const token = fragment.get('token')
  const code = fragment.get('thecurio_code')
  const credential = token ? { provider: 'email', token } : { provider: 'web', code }
  const res = await call('/auth/session', { method: 'POST', headers: { 'content-type': 'application/json', origin: link.origin, ...extra }, body: JSON.stringify({ credential, next: fragment.get('next') ?? '' }) })
  const setCookie = res.headers.getSetCookie().join('\n')
  const next = res.ok ? ((await res.json()) as { next: string }).next : null
  const session = res.headers.getSetCookie().find((cookie) => /^(__Host-)?sg_session=./.test(cookie)) ?? ''
  return { status: res.status, cookie: session.split(';')[0], next, setCookie }
}

function linkIn(mail: Mail | undefined): string {
  const url = /https?:\/\/\S+/.exec(mail?.text ?? '')?.[0]
  assert.ok(url, 'a link in the email')
  return url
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
  const [user] = rows(cloud, 'users')
  assert.equal(rows(cloud, 'workspaces').filter((workspace) => workspace.owner_id === user.id).length, 1)
  await assert.rejects(() => consume(cloud, /token=([0-9a-f]+)/.exec(mailer.sent[0].text)?.[1] ?? ''), /already used/)
  // Keyed on thecurio-auth's user id, not the email.
  assert.match(String(user.auth_user_id), /^[0-9a-f-]{36}$/)
})

test('Google sign-in through thecurio-auth makes the account only once the policies are accepted', async () => {
  const { cloud, auth } = setup()
  // Accepted on the sign-in page (kept in the browser across the trip to auth.kwiktwik.com).
  const accepted = await cloud.signIn({ provider: 'web', code: auth.googleCode('ada@example.com', 'Ada') }, legal)
  assert.equal(accepted.account?.email, 'ada@example.com')
  assert.equal((await cloud.me(accepted.token)).legal.aup, LEGAL.aup)
  assert.equal((await cloud.me(accepted.token)).name, 'Ada')
  // An existing person is not asked again.
  const again = await cloud.signIn({ provider: 'web', code: auth.googleCode('ada@example.com') })
  assert.equal(again.account?.workspaceId, accepted.account?.workspaceId)
  // A brand-new person without acceptance gets a session but no account, until they accept.
  const fresh = await cloud.signIn({ provider: 'web', code: auth.googleCode('grace@example.com', 'Grace') })
  assert.equal(fresh.account, null)
  await assert.rejects(() => cloud.principalFromToken(fresh.token), /Accept the policies/)
  await assert.rejects(() => cloud.acceptSignup(fresh.token, { ...legal, terms: '1999-01-01' }), /Accept the terms/)
  const made = await cloud.acceptSignup(fresh.token, legal)
  assert.equal(made.email, 'grace@example.com')
  assert.equal((await cloud.principalFromToken(fresh.token)).workspace.id, made.workspaceId)
  // A used Google code is refused by auth.
  const code = auth.googleCode('ada@example.com')
  await cloud.signIn({ provider: 'web', code })
  await assert.rejects(() => cloud.signIn({ provider: 'web', code }), /already used/)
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
  await cloud.revokeToken(who, created.id)
  await assert.rejects(() => cloud.me(created.token), /revoked/)
  assert.ok(!JSON.stringify(await cloud.listTokens(who)).includes(created.token))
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
  assert.equal(rows(cloud, 'snapshots').length, 3)
  const keepApps = (await cloud.listApps(who)).slice(0, 2).map((app) => app.id)
  const keepWatches = (await cloud.listWatches(who)).slice(0, 3).map((watch) => watch.id)
  const chosen = await cloud.setCapacity(who, { appIds: keepApps, watchIds: keepWatches })
  const activeApps = chosen.apps.filter((app) => !app.paused).map((app) => app.id).sort()
  assert.deepEqual(activeApps, [...keepApps].sort())
  assert.equal(chosen.watches.filter((watch) => !watch.paused).length, 3)
  const allApps = (await cloud.listApps(who)).map((app) => app.id)
  await assert.rejects(() => cloud.setCapacity(who, { appIds: allApps, watchIds: [] }), /2 tracked apps/)
})

test('saving the active pick never plan-pauses a watch the user could not pick, and new items join the pick', async () => {
  const { cloud, mailer } = setup(async () => new Response(listing('1.0.0'), { status: 200 }))
  const session = await signUp(cloud, mailer, 'held@example.com')
  const who = await cloud.principalFromToken(session.token)
  const make = (name: string) => cloud.createWatch(who, { name, request: { method: 'GET', url: `https://api.example.com/${name}`, headers: {} }, every: { value: 1, unit: 'hr' }, ignoreKeys: [] })
  const limit = (await cloud.entitlements(who)).limits.watches
  assert.ok(limit >= 2)
  const made = []
  for (let i = 0; i < limit; i++) made.push(await make(`w${i}`))
  const a = made[0]
  const b = made[limit - 1]
  await patchWatch(cloud, who.workspace.id, b.id, { paused: true, pauseReason: 'auth', pauseDetail: 'The API answered 401 three times.' })
  // The picker can only tick the running watch. Saving that must not give away the held watch's free slot.
  await cloud.setCapacity(who, { watchIds: made.slice(0, -1).map((watch) => watch.id), appIds: [] })
  assert.equal((await cloud.getWatch(who, b.id)).pauseReason, 'auth')
  await cloud.resumeWatch(who, b.id)
  await cloud.entitlements(who)
  assert.equal((await cloud.getWatch(who, b.id)).paused, false)
  assert.equal((await cloud.getWatch(who, a.id)).paused, false)

  // A watch or app created under the limit after a pick was saved stays active.
  await cloud.removeWatch(who, b.id)
  const c = await make('c')
  const app = await cloud.addApp(who, 'com.after.pick')
  await cloud.entitlements(who)
  assert.equal((await cloud.getWatch(who, c.id)).paused, false)
  assert.equal((await cloud.listApps(who)).find((item) => item.id === app.id)?.paused, false)

  // A suspended workspace shows every watch paused; it cannot save a pick, so lifting the suspension restores them.
  await cloud.suspend('admin-secret', who.workspace.id, 'review')
  const suspended = await cloud.principalFromToken(session.token)
  await assert.rejects(() => cloud.setCapacity(suspended, { watchIds: [], appIds: [] }), /suspended/)
  await cloud.unsuspend('admin-secret', who.workspace.id)
  await cloud.entitlements(who)
  assert.equal((await cloud.getWatch(who, a.id)).paused, false)
  assert.equal((await cloud.getWatch(who, c.id)).paused, false)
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
  assert.equal(rows(cloud, 'watches').length, 1)
  clock.t = dueAt
  assert.equal(await cloud.purge(clock.t), 1)
  assert.equal(rows(cloud, 'watches').length, 0)
  assert.equal(rows(cloud, 'snapshots').length, 0)
  assert.equal(rows(cloud, 'users').length, 0)
  assert.equal(rows(cloud, 'workspaces').length, 0)
  assert.equal(rows(cloud, 'sessions').length, 0)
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
  const [only] = await cloud.store.watches.list(who.workspace.id)
  await patchWatch(cloud, who.workspace.id, only.id, { nextRunAt: clock.t })
  assert.equal(await cloud.runDue(clock.t), 1)
  await cloud.suspend('admin-secret', who.workspace.id, 'abuse')
  await patchWatch(cloud, who.workspace.id, only.id, { nextRunAt: clock.t })
  const before = calls
  assert.equal(await cloud.runDue(clock.t), 0)
  assert.equal(calls, before)
  assert.equal((await cloud.entitlements(await cloud.principalFromToken(session.token))).phonesRunning, false)
  assert.ok(TICK_MS <= 60_000)
  const looked = await cloud.adminLookup('admin-secret', 'abuse@example.com')
  assert.equal(looked.workspaceId, who.workspace.id)
  assert.ok(looked.suspendedAt)
})

test('the admin console looks up a workspace, suspends it with a reason, and logs every admin action', async () => {
  // Watches run on their Durable Object alarms here, as in production.
  const { cloud, mailer, clock, alarmOf, fire } = scheduledSetup(async () => new Response('ok', { status: 200 }))
  const call = (path: string, init?: RequestInit) => handle(new Request(`https://cloud.test${path}`, init), cloud)
  const formPost = (path: string, fields: Record<string, string>) =>
    call(path, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'text/html' }, body: new URLSearchParams(fields).toString() })
  const session = await signUp(cloud, mailer, 'spammer@example.com')
  const who = await cloud.principalFromToken(session.token)
  const { token: apiToken } = await cloud.createToken(who, 'ci')
  const asToken = { authorization: `Bearer ${apiToken}`, 'content-type': 'application/json' }
  const newWatch = JSON.stringify({ name: 'w', request: { method: 'GET', url: 'https://api.example.com/run', headers: {} }, every: { value: 2, unit: 'hr' }, ignoreKeys: [] })
  assert.equal((await call('/v1/workspaces/current/watches', { method: 'POST', headers: asToken, body: newWatch })).status, 201)

  // A workspace token, a session or a wrong admin token is not an admin, and a refused call writes nothing.
  for (const authorization of [`Bearer ${apiToken}`, `Bearer ${session.token}`, 'Bearer wrong']) {
    assert.equal((await call('/v1/admin/audit', { headers: { authorization } })).status, 401)
    assert.equal((await call(`/v1/admin/workspaces?q=${who.workspace.id}`, { headers: { authorization } })).status, 401)
    assert.equal((await call(`/v1/admin/workspaces/${who.workspace.id}/suspend`, { method: 'POST', headers: { authorization, 'content-type': 'application/json' }, body: '{"reason":"x"}' })).status, 401)
  }
  assert.equal((await formPost('/admin/lookup', { token: 'wrong', actor: 'Mallory', q: 'spammer@example.com' })).status, 401)
  assert.equal(rows(cloud, 'admin_actions').length, 0)

  // The console: sign-in form, then lookup by owner email shows plan and usage, never cached.
  const signIn = await call('/admin')
  assert.match(await signIn.text(), /name="token" type="password"/)
  assert.equal(signIn.headers.get('cache-control'), 'no-store')
  const signedIn = { token: 'admin-secret', actor: 'Rajat' }
  const looked = await formPost('/admin/lookup', { ...signedIn, q: 'Spammer@Example.com' })
  assert.equal(looked.status, 200)
  assert.equal(looked.headers.get('cache-control'), 'no-store')
  const lookedPage = await looked.text()
  assert.match(lookedPage, /spammer@example\.com/)
  assert.match(lookedPage, /Watches 1 \//)
  assert.match(lookedPage, /API tokens 1/)
  assert.match(lookedPage, /action="\/admin\/suspend"/)

  // Suspending needs a reason; with one, paid calls are refused at once and the tick skips the workspace.
  assert.equal((await formPost('/admin/suspend', { ...signedIn, id: who.workspace.id, reason: ' ' })).status, 400)
  const suspended = await formPost('/admin/suspend', { ...signedIn, id: who.workspace.id, reason: 'card testing' })
  assert.equal(suspended.status, 200)
  assert.match(await suspended.text(), /Suspended.*card testing/s)
  const refused = await call('/v1/workspaces/current/watches', { method: 'POST', headers: asToken, body: newWatch })
  assert.equal(refused.status, 403)
  assert.match((await refused.json()).error, /suspended: card testing/)
  const seen = await (await call('/v1/workspaces/current/entitlements', { headers: { authorization: `Bearer ${session.token}` } })).json()
  assert.equal(seen.suspended, true)
  assert.equal(seen.phonesRunning, false)
  // The suspend cleared the watch's alarm, and the confirmation lookup after it did not set it again.
  const [watch] = await cloud.store.watches.list(who.workspace.id)
  assert.equal(alarmOf(who.workspace.id, watch.id), null)

  // The JSON routes record the actor from x-admin-actor; without one the entry says "admin".
  clock.t += 1000
  const admin = { authorization: 'Bearer admin-secret', 'content-type': 'application/json', 'x-admin-actor': 'Khush' }
  assert.equal((await call(`/v1/admin/workspaces/${who.workspace.id}/unsuspend`, { method: 'POST', headers: admin, body: '{"reason":"appeal accepted"}' })).status, 200)
  // Lifting it sets the alarm again at once, and the watch runs when it fires.
  assert.notEqual(alarmOf(who.workspace.id, watch.id), null)
  const runsBefore = rows(cloud, 'watch_runs').length
  await fire(who.workspace.id, watch.id)
  assert.equal(rows(cloud, 'watch_runs').length, runsBefore + 1)
  clock.t += 1000
  await cloud.addBlock('admin-secret', 'bad.example', 'abuse')

  const { actions } = await (await call(`/v1/admin/audit?workspace=${who.workspace.id}`, { headers: admin })).json()
  assert.deepEqual(
    actions.map((entry: { actor: string; action: string; detail: string }) => [entry.actor, entry.action, entry.detail]),
    [
      ['Khush', 'workspace.unsuspend', 'appeal accepted'],
      ['Rajat', 'workspace.lookup', ''],
      ['Rajat', 'workspace.suspend', 'card testing'],
      ['Rajat', 'workspace.lookup', ''],
    ],
  )
  const all = await (await call('/v1/admin/audit', { headers: admin })).json()
  assert.deepEqual(all.actions[0], { ...all.actions[0], actor: 'admin', action: 'block.add', workspaceId: null, detail: 'bad.example' })
  // The search text (an email) is not kept, and the audit log outlives the workspace.
  assert.doesNotMatch(JSON.stringify(rows(cloud, 'admin_actions')), /spammer/i)
  await cloud.store.eraseWorkspace(who.workspace.id)
  assert.equal(rows(cloud, 'admin_actions').length, 5)
})

test('an account on an older policy version keeps working, and accepting the new one keeps the old acceptance in its history', async () => {
  const { cloud, mailer } = setup()
  const session = await signUp(cloud, mailer, 'old@example.com')
  const stored = (await cloud.store.users.byEmail('old@example.com'))!
  await cloud.store.users.put({ ...stored, legal: { terms: '2025-01-01', privacy: LEGAL.privacy, aup: '2025-01-01', acceptedAt: 1 } })
  const me = await cloud.me(session.token)
  assert.deepEqual(me.legalOutdated, ['terms', 'aup'])
  assert.equal(me.entitlements.plan, 'free')
  const who = await cloud.principalFromToken(session.token)
  await assert.rejects(() => cloud.acceptLegal(who, { ...legal, terms: '2025-01-01' }), /out of date/)
  await assert.rejects(() => cloud.acceptLegal(who, undefined), /out of date/)
  const api = await cloud.createToken(who, 'ci')
  const viaToken = await cloud.principalFromToken(api.token)
  await assert.rejects(() => cloud.acceptLegal(viaToken, legal), /signed-in browser/)
  assert.deepEqual((await cloud.acceptLegal(who, legal)).legalOutdated, [])
  let user = (await cloud.store.users.byEmail('old@example.com'))!
  assert.equal(user.legal.terms, LEGAL.terms)
  assert.equal(user.legal.aup, LEGAL.aup)
  assert.deepEqual(user.legalHistory, [{ terms: '2025-01-01', privacy: LEGAL.privacy, aup: '2025-01-01', acceptedAt: 1 }])
  await cloud.acceptLegal(await cloud.principalFromToken(session.token), legal)
  user = (await cloud.store.users.byEmail('old@example.com'))!
  assert.equal(user.legalHistory?.length, 1)
  assert.deepEqual(((await cloud.exportAccount(await cloud.principalFromToken(session.token))).user as { legalHistory: unknown[] }).legalHistory, user.legalHistory)
})

test('the HTML sign-up refuses without acceptance, and the dashboard asks for a new policy version', async () => {
  const { cloud, mailer } = setup()
  const call = (path: string, init?: RequestInit) => handle(new Request(`https://cloud.test${path}`, init), cloud)
  const form = (fields: Record<string, string>) => ({ method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'text/html' }, body: new URLSearchParams(fields).toString() })
  const refused = await call('/login', form({ email: 'html@example.com' }))
  assert.equal(refused.status, 400)
  assert.equal(mailer.sent.length, 0)
  const stale = await call('/login', form({ email: 'html@example.com', accept: 'yes', terms: '2025-01-01', privacy: LEGAL.privacy, aup: LEGAL.aup }))
  assert.equal(stale.status, 400)
  assert.equal(rows(cloud, 'users').length, 0)
  const sent = await call('/login', form({ email: 'html@example.com', accept: 'yes', ...legal }))
  assert.equal(sent.status, 200)
  // The acceptance rides in a host-only cookie until the account exists.
  const signup = (sent.headers.get('set-cookie') ?? '').split(';')[0]
  assert.match(signup, /^__Host-sg_signup=/)
  const opened = await openLink(call, linkIn(mailer.sent[0]), { cookie: signup })
  assert.equal(opened.next, '/dashboard')
  assert.match(opened.setCookie, /__Host-sg_signup=; .*Max-Age=0/, 'the signup cookie is cleared once used')
  const cookie = opened.cookie
  const signedUp = (await cloud.store.users.byEmail('html@example.com'))!
  assert.equal(signedUp.legal.terms, LEGAL.terms)
  // The dashboard asks for the policies /v1/me lists as out of date.
  const me = async () => (await (await call('/v1/me', { headers: { cookie } })).json()) as { legalOutdated: string[] }
  assert.deepEqual((await me()).legalOutdated, [])
  await cloud.store.users.put({ ...signedUp, legal: { ...signedUp.legal, privacy: '2025-01-01' } })
  assert.deepEqual((await me()).legalOutdated, ['privacy'])
  const accepted = await call('/dashboard/legal', { ...form({ accept: 'yes', ...legal }), headers: { ...form({}).headers, cookie } })
  assert.equal(accepted.status, 303)
  assert.equal((await cloud.store.users.byEmail('html@example.com'))!.legal.privacy, LEGAL.privacy)
  const policy = await (await call('/legal/privacy')).text()
  assert.match(policy, /Draft/)
})

test('HTML sign-in lands on a dashboard that shows the email', async () => {
  const { cloud, mailer } = setup()
  const call = (path: string, init?: RequestInit) => handle(new Request(`https://cloud.test${path}`, init), cloud)
  const refused = await call('/v1/auth/magic-link', { method: 'POST', body: JSON.stringify({ email: 'page@example.com' }) })
  assert.equal(refused.status, 400)
  const sent = await call('/v1/auth/magic-link', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'page@example.com', legal }) })
  assert.equal(sent.status, 200)
  // Opened in another browser, with no signup cookie: the account is made after accepting there.
  const opened = await openLink(call, linkIn(mailer.sent[0]))
  assert.equal(opened.status, 200)
  assert.equal(opened.next, '/welcome?next=%2Fdashboard')
  // Over https the session is a __Host- cookie: Secure, host-only, Path=/, out of reach of scripts.
  assert.match(opened.cookie, /^__Host-sg_session=/)
  for (const flag of ['HttpOnly', 'Secure', 'Path=/', 'SameSite=Lax']) assert.ok(opened.setCookie.includes(flag), flag)
  assert.doesNotMatch(opened.setCookie, /Domain=/i)
  const cookie = opened.cookie
  const early = await call('/dashboard', { headers: { cookie } })
  assert.equal(early.status, 303)
  assert.equal(early.headers.get('location'), '/welcome?next=%2Fdashboard')
  assert.match(await (await call('/welcome?next=/dashboard')).text(), /Create account/)
  // The sign-in page sends a session with no account yet to finish it, like /dashboard does.
  const unfinished = await call('/login', { headers: { cookie } })
  assert.equal(unfinished.status, 303)
  assert.equal(unfinished.headers.get('location'), '/welcome?next=%2Fdashboard')
  const welcomed = await call('/welcome', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://cloud.test', cookie }, body: new URLSearchParams({ accept: 'yes', ...legal, next: '/dashboard' }).toString() })
  assert.equal(welcomed.status, 303)
  assert.equal(welcomed.headers.get('location'), '/dashboard')
  const dashboard = await handle(new Request('https://cloud.test/dashboard', { headers: { cookie } }), cloud, assets)
  assert.equal(dashboard.status, 200)
  assert.equal(await dashboard.text(), SHELL)
  const me = (await (await call('/v1/me', { headers: { cookie } })).json()) as { email: string; entitlements: { plan: string } }
  assert.equal(me.email, 'page@example.com')
  // Signed in already: the site's address and /login go on to the dashboard, or to `next`, not to the form.
  for (const path of ['/', '/login']) {
    const onward = await call(path, { headers: { cookie } })
    assert.equal(onward.status, 303, path)
    assert.equal(onward.headers.get('location'), '/dashboard', path)
  }
  assert.equal((await call('/login?next=/dashboard/watches', { headers: { cookie } })).headers.get('location'), '/dashboard/watches')
  assert.equal((await call('/login?next=https://evil.example/', { headers: { cookie } })).headers.get('location'), '/dashboard')
  // No session, or one that auth does not know: the form.
  for (const headers of [{}, { cookie: '__Host-sg_session=not-a-session' }] as Record<string, string>[]) {
    const form = await call('/login', { headers })
    assert.equal(form.status, 200)
    assert.match(await form.text(), /Sign in/)
  }
  assert.equal(me.entitlements.plan, 'free')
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
  assert.equal((await cloud.appTimeline(who, added.id)).changes.length, 0)
  pages.set('com.demo.app', listing('1.0.0', { changelog: 'Second' }))
  const refetch = async () => cloud.store.apps.put({ ...(await cloud.store.apps.get(who.workspace.id, added.id))!, lastFetchedAt: 0 })
  await refetch()
  assert.equal(await cloud.fetchDueListings(), 1)
  const changes = (await cloud.appTimeline(who, added.id)).changes
  assert.equal(changes.length, 1)
  assert.equal(changes[0].type, 'changelog')
  await refetch()
  assert.equal(await cloud.fetchDueListings(), 1)
  assert.equal((await cloud.appTimeline(who, added.id)).changes.length, 1)
  assert.equal(rows(cloud, 'snapshots').length, 3)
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
  const changes = await cloud.store.changes.list(who.workspace.id)
  const endpoints = changes.find((change) => change.type === 'endpoints')
  assert.deepEqual(endpoints?.after, ['api.example.com/v2/checkout'])
  assert.ok(!(endpoints?.before as string[]).some((item) => item.includes('/v1/a/b')))
  const analysis = (await cloud.listAnalyses(who)).at(-1)
  assert.ok(analysis?.sdks.includes('Firebase'))
  assert.equal(JSON.stringify(analysis).includes(raw), false)
  assert.notEqual(analysis?.secrets[0]?.masked, raw)
  await cloud.setFingerprints('admin-secret', [{ name: 'Home Grown', packages: ['com.example.'], hosts: [] }])
  assert.ok((await cloud.listAnalyses(who))[0]?.sdks.includes('Home Grown'))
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
  await assert.rejects(() => cloud.getWatch(whoB, watch.id), /No such watch/)
  assert.equal((await cloud.listWatches(whoB)).length, 0)
  await assert.rejects(() => cloud.removeWatch(whoB, watch.id), /No such watch/)
  await assert.rejects(() => cloud.resumeWatch(whoB, watch.id), /No such watch/)
  await assert.rejects(() => cloud.listRuns(whoB, watch.id), /No such watch/)
  // The store itself refuses a cross-workspace read or write, not only the service.
  assert.equal(await cloud.store.watches.get(whoB.workspace.id, watch.id), null)
  assert.equal(await cloud.store.watches.remove(whoB.workspace.id, watch.id), false)
  await cloud.store.watches.put({ ...(await watchRow(cloud, whoA.workspace.id, watch.id)), workspaceId: whoB.workspace.id, name: 'stolen' })
  assert.equal((await watchRow(cloud, whoA.workspace.id, watch.id)).name, 'prices')
  assert.equal((await cloud.store.watches.list(whoB.workspace.id)).length, 0)
  const shown = await cloud.getWatch(whoA, watch.id)
  assert.equal(JSON.stringify(shown).includes(secret), false)
  assert.equal(shown.headers.find((header) => header.name === 'authorization')?.value.includes(secret), false)
  assert.equal(dump(cloud).includes(secret), false)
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
  await cloud.addBlock('admin-secret', 'blocked.example', 'asked')
  await assert.rejects(
    () => cloud.createWatch(whoA, { name: 'nope', request: { method: 'GET', url: 'https://api.blocked.example/v1', headers: {} }, every: { value: 2, unit: 'hr' }, ignoreKeys: [] }),
    /block list/,
  )
})

test('entitlements and every limit come from the stored plan records, so a data change applies on the next request', async () => {
  const { cloud, mailer } = setup(async () => new Response(listing('1.0.0'), { status: 200 }))
  const call = (path: string, init?: RequestInit) => handle(new Request(`https://cloud.test${path}`, init), cloud)
  const session = await signUp(cloud, mailer, 'plans@example.com')
  const who = await cloud.principalFromToken(session.token)
  const auth = { authorization: `Bearer ${session.token}` }
  const watch = (name: string, value = 2, unit = 'hr') => cloud.createWatch(who, { name, request: { method: 'GET', url: `https://api.example.com/${name}`, headers: {} }, every: { value, unit }, ignoreKeys: [] })

  const first = await (await call('/v1/workspaces/current/entitlements', { headers: auth })).json()
  assert.equal(first.plan, 'free')
  assert.equal(first.priceUsdMonthPerUser, 0)
  assert.deepEqual(first.limits, { watches: 3, minIntervalSeconds: 3600, trackedApps: 2, listing: 'weekly', historyDays: 7, alertsPerHour: 5, phones: 0, phoneMinutes: 0, shareLinks: false })
  assert.deepEqual(first.usage, { watches: 0, activeWatches: 0, trackedApps: 0, activeApps: 0, phoneMinutes: 0 })
  await watch('one')
  await watch('two')
  assert.equal((await cloud.entitlements(who)).usage.watches, 2)

  // Only an admin reads or replaces the records, and a bad record is refused whole.
  assert.equal((await call('/v1/admin/plans', { headers: auth })).status, 401)
  const admin = { authorization: 'Bearer admin-secret', 'content-type': 'application/json' }
  const listed = await (await call('/v1/admin/plans', { headers: admin })).json()
  assert.equal(listed.custom, false)
  assert.deepEqual(listed.plans, DEFAULT_PLANS)
  const bad = await call('/v1/admin/plans', { method: 'PUT', headers: admin, body: JSON.stringify(DEFAULT_PLANS.filter((plan) => plan.id !== 'team')) })
  assert.equal(bad.status, 400)
  assert.match((await bad.json()).error, /exactly one team plan/)
  assert.equal(await cloud.store.settings.plans(), null)

  // Lower Free to 2 watches with a 10-minute floor and share links: no code change, the next request follows.
  const edited = DEFAULT_PLANS.map((plan) => (plan.id === 'free' ? { ...plan, name: 'Starter', watches: 2, minIntervalSeconds: 600, shareLinks: true } : plan))
  assert.equal((await call('/v1/admin/plans', { method: 'PUT', headers: admin, body: JSON.stringify(edited) })).status, 200)
  const after = await cloud.entitlements(who)
  assert.equal(after.planName, 'Starter')
  assert.equal(after.limits.watches, 2)
  assert.equal(after.limits.minIntervalSeconds, 600)
  await assert.rejects(() => watch('three'), /Starter plan allows 2 watches/)
  await assert.rejects(() => watch('fast', 5, 'min'), /fastest check is every 10 minutes/)
  assert.match((await cloud.createShare(who, { title: 'Capture', calls: [] })).url, /\/s\//)

  // Lowering below current usage pauses the extra watch on the next read; nothing is deleted.
  await cloud.setPlans('admin-secret', edited.map((plan) => (plan.id === 'free' ? { ...plan, watches: 1 } : plan)))
  const lowered = await cloud.entitlements(who)
  assert.equal(lowered.usage.watches, 2)
  assert.equal(lowered.usage.activeWatches, 1)
  assert.equal(lowered.paused.watches.length, 1)

  // The records survive a restart: a new store on the same database reads them.
  assert.equal((await d1Store(databases.get(cloud)!).settings.plans())?.find((plan) => plan.id === 'free')?.watches, 1)
  assert.throws(() => validPlans([{ ...DEFAULT_PLANS[0], minIntervalSeconds: 5 }, DEFAULT_PLANS[1], DEFAULT_PLANS[2]]), /under 10/)
  assert.throws(() => validPlans([{ ...DEFAULT_PLANS[0], watches: -1 }, DEFAULT_PLANS[1], DEFAULT_PLANS[2]]), /watches must be a whole number/)
})

test('host caps, auth pauses, JSON diffs, and ignore-key suggestions', async () => {
  let status = 200
  let body = '{"n":1,"timestamp":1}'
  const { cloud, mailer, clock } = setup(async () => new Response(body, { status, headers: { 'content-type': 'application/json' } }))
  const session = await signUp(cloud, mailer, 'run@example.com')
  const who = await cloud.principalFromToken(session.token)
  const channel = await cloud.addChannel(who, { kind: 'email', target: 'run@example.com' })
  await cloud.testChannel(who, channel.id)
  assert.match(mailer.sent.at(-1)?.text ?? '', /test/)
  const watch = await cloud.createWatch(who, {
    name: 'n',
    request: { method: 'GET', url: 'https://api.example.com/n', headers: {} },
    every: { value: 1, unit: 'hr' },
    ignoreKeys: ['timestamp'],
  })
  const due = (patch: Partial<Watch> = {}) => patchWatch(cloud, who.workspace.id, watch.id, { nextRunAt: clock.t, ...patch })
  await due()
  await cloud.runDue(clock.t)
  body = '{"n":2,"timestamp":9}'
  await due()
  await cloud.runDue(clock.t)
  const runs = await cloud.listRuns(who, watch.id)
  const jsonRun = runs.find((run) => run.diff?.kind === 'json')
  assert.equal(jsonRun?.diff?.kind === 'json' && jsonRun.diff.changes[0]?.path, 'n')
  body = 'not json'
  await due()
  await cloud.runDue(clock.t)
  const textRun = (await cloud.listRuns(who, watch.id)).find((run) => run.diff?.kind === 'text')
  assert.equal(textRun?.diff?.kind, 'text')
  status = 401
  body = ''
  for (let i = 0; i < 3; i++) {
    await due({ paused: false })
    await cloud.runDue(clock.t)
  }
  const paused = await cloud.getWatch(who, watch.id)
  assert.match(paused.pauseDetail, /401 three times/)
  await due()
  const callsBefore = rows(cloud, 'watch_runs').length
  await cloud.runDue(clock.t)
  assert.equal(rows(cloud, 'watch_runs').length, callsBefore)
  await cloud.resumeWatch(who, watch.id)
  assert.equal((await cloud.getWatch(who, watch.id)).paused, false)
})

test('a watch that changes the same fields suggests an ignore key instead of alerting every run', async () => {
  let n = 0
  const { cloud, mailer, clock } = setup(async () => new Response(JSON.stringify({ id: `id-${n}`, stable: true })))
  const session = await signUp(cloud, mailer, 'noisy@example.com')
  const who = await cloud.principalFromToken(session.token)
  await cloud.addChannel(who, { kind: 'email', target: 'noisy@example.com' })
  const watch = await cloud.createWatch(who, { name: 'noisy', request: { method: 'GET', url: 'https://api.example.com/noisy', headers: {} }, every: { value: 1, unit: 'hr' }, ignoreKeys: [] })
  for (let i = 0; i < 5; i++) {
    n = i
    await patchWatch(cloud, who.workspace.id, watch.id, { nextRunAt: clock.t, paused: false })
    await cloud.runDue(clock.t)
  }
  assert.deepEqual((await watchRow(cloud, who.workspace.id, watch.id)).suggestIgnoreKeys, ['id'])
  const suggestion = mailer.sent.filter((mail) => /Ignore/.test(mail.subject) && /Ignore/.test(mail.text))
  assert.equal(suggestion.length, 1)
  const alerts = mailer.sent.filter((mail) => /JSON field/.test(mail.subject))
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
  await cloud.addChannel(who, { kind: 'email', target: 'digest@example.com' })
  const added = await cloud.addApp(who, 'com.digest.app')
  await cloud.putRule(who, { subject: 'app', subjectId: added.id, changeTypes: ['version'], quietStart: '22:00', quietEnd: '07:00', maxPerHour: 5 })
  pages.set('com.digest.app', listing('2.0.0'))
  clock.t = Date.parse('2026-06-01T23:00:00Z')
  await cloud.store.apps.put({ ...(await cloud.store.apps.get(who.workspace.id, added.id))!, lastFetchedAt: 0 })
  await cloud.fetchDueListings(clock.t)
  assert.equal(rows(cloud, 'held_alerts').length, 1)
  assert.equal(mailer.sent.some((mail) => /version changed/.test(mail.subject)), false)
  clock.t = Date.parse('2026-06-02T07:00:00Z')
  await cloud.tick(clock.t)
  assert.match(mailer.sent.find((mail) => /version changed/.test(mail.subject))?.text ?? '', /version changed \(high\)\n[\s\S]*https:\/\/cloud\.test\/dashboard\/changes\?subject=app&id=app_\w+&open=chng_/)
  cloud.digest = { write: async () => ({ sentences: [{ text: 'Invented without a source.', eventIds: [] }] }) }
  databases.get(cloud)!.db.exec('DELETE FROM digest_marks')
  await cloud.sendDigests(clock.t)
  const digest = mailer.sent.filter((mail) => mail.subject === 'Sideglass weekly digest').at(-1)
  const changeId = (await cloud.store.changes.list(who.workspace.id)).find((change) => change.type === 'version')?.id
  assert.ok(changeId)
  assert.match(digest?.text ?? '', new RegExp(changeId!))
  const empty = setup()
  const other = await signUp(empty.cloud, empty.mailer, 'empty@example.com')
  const nobody = await empty.cloud.principalFromToken(other.token)
  await empty.cloud.addChannel(nobody, { kind: 'email', target: 'empty@example.com' })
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
  for (let i = 0; i < 3; i++) {
    await patchWatch(cloud, who.workspace.id, watch.id, { nextRunAt: clock.t })
    await cloud.runDue(clock.t)
  }
  assert.equal(calls, 2)
})

test('with billing off, a free workspace gets every feature', async () => {
  assert.equal(enforcePlanLimits({}), false)
  assert.equal(enforcePlanLimits({ SIDEGLASS_BILLING: 'on' }), true)
  assert.equal(enforcePlanLimits({ SIDEGLASS_BILLING: 'off' }), false)
  const mailer = new Inbox()
  const cloud = testCloud({
    mailer,
    origin: 'https://cloud.test',
    masterKey: 'k',
    enforcePlans: false,
    fetch: async () => new Response(listing('1.0.0'), { status: 200 }),
    resolve: async () => ['93.184.216.34'],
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

test('the store survives a restart on the same database and a share link is refused on Free', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-cloud-'))
  const file = join(dir, 'cloud.sqlite')
  try {
    const first = testStore(file)
    const mailer = new Inbox()
    const auth = new FakeAuth()
    const cloud = new CloudService({ store: first.store, mailer, masterKey: 'test-master-key', enforcePlans: true, auth })
    const session = await signUp(cloud, mailer, 'share@example.com')
    const who = await cloud.principalFromToken(session.token)
    await assert.rejects(() => cloud.createShare(who, { title: 'Capture', calls: [] }), /share link/)
    first.d1.close()
    const reopened = new SqliteD1(file)
    const restored = new CloudService({ store: d1Store(reopened), masterKey: 'test-master-key', auth })
    assert.equal((await restored.store.users.byEmail('share@example.com'))?.email, 'share@example.com')
    assert.equal((await restored.me(session.token)).email, 'share@example.com')
    reopened.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})


// --- review round 1 ---

async function stripeSigned(event: Record<string, unknown>) {
  const body = JSON.stringify(event)
  return { body, signature: `t=1700000000,v1=${await hmacHex('whsec', `1700000000.${body}`)}` }
}

function stripeSetup() {
  const mailer = new Inbox()
  const clock = { t: Date.parse('2026-06-01T12:00:00Z'), now() { return this.t } }
  const cloud = testCloud({
    mailer,
    clock,
    masterKey: 'k',
    origin: 'https://cloud.test',
    enforcePlans: true,
    billing: {
      checkout: async () => ({ url: 'https://stripe.test/checkout' }),
      portal: async () => ({ url: 'https://stripe.test/portal' }),
      parseWebhook: (body, signature) => parseStripeWebhook(body, signature, 'whsec', { price_pro: 'pro', price_team: 'team' }),
    },
  })
  return { cloud, mailer, clock }
}

test('without a mailer, email sign-in is refused instead of pretending a link was sent', async () => {
  const cloud = testCloud({ origin: 'https://cloud.test', masterKey: 'k' })
  await assert.rejects(() => cloud.requestMagicLink({ email: 'a@example.com', legal }), (error: Error & { status?: number }) => error.status === 503 && /not set up/.test(error.message))
  const response = await handle(new Request('https://cloud.test/login', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'text/html' }, body: 'email=a%40example.com&accept=yes' }), cloud)
  assert.equal(response.status, 503)
  assert.doesNotMatch(await response.text(), /Check your email/)
  const failing = testCloud({ origin: 'https://cloud.test', masterKey: 'k', mailer: { send: async () => { throw new Error('provider down') } } })
  await assert.rejects(() => failing.requestMagicLink({ email: 'a@example.com', legal }), /could not be sent/)
})

test('Stripe invoices find the workspace, past_due starts the grace, and a canceled plan returns to Free', async () => {
  const { cloud, mailer, clock } = stripeSetup()
  const session = await signUp(cloud, mailer, 'stripe@example.com')
  const who = await cloud.principalFromToken(session.token)
  const ws = who.workspace.id
  const t = Math.floor(clock.t / 1000)
  const checkout = await stripeSigned({ id: 'evt_1', type: 'checkout.session.completed', created: t, data: { object: { object: 'checkout.session', customer: 'cus_9', subscription: 'sub_9', client_reference_id: ws, metadata: { workspace_id: ws, plan: 'pro' } } } })
  assert.equal((await cloud.ingestWebhook(checkout.body, checkout.signature)).applied, 1)
  assert.equal((await cloud.entitlements(who)).plan, 'pro')

  // Current API: the workspace is only in parent.subscription_details.
  const failed = await stripeSigned({ id: 'evt_2', type: 'invoice.payment_failed', created: t + 60, data: { object: { object: 'invoice', customer: 'cus_9', parent: { subscription_details: { subscription: 'sub_9', metadata: { workspace_id: ws, plan: 'pro' } } } } } })
  assert.equal((await cloud.ingestWebhook(failed.body, failed.signature)).applied, 1)
  // The past_due update that follows must not turn the plan back to active or move the grace window.
  const pastDue = await stripeSigned({ id: 'evt_3', type: 'customer.subscription.updated', created: t + 120, data: { object: { object: 'subscription', id: 'sub_9', customer: 'cus_9', status: 'past_due', metadata: { workspace_id: ws, plan: 'pro' }, items: { data: [{ current_period_end: t + 30 * 86_400, price: { id: 'price_pro' } }] } } } })
  await cloud.ingestWebhook(pastDue.body, pastDue.signature)
  let view = await cloud.entitlements(who)
  assert.equal(view.plan, 'pro')
  assert.equal(view.status, 'grace')
  assert.equal(view.graceUntil, (t + 60) * 1000 + GRACE_MS)

  // An invoice with no metadata at all is matched by the stored customer id.
  const paid = await stripeSigned({ id: 'evt_4', type: 'invoice.paid', created: t + 180, data: { object: { object: 'invoice', customer: 'cus_9', subscription: 'sub_9', lines: { data: [{ period: { end: t + 30 * 86_400 } }] } } } })
  assert.equal((await cloud.ingestWebhook(paid.body, paid.signature)).applied, 1)
  view = await cloud.entitlements(who)
  assert.equal(view.status, 'active')
  assert.equal(view.plan, 'pro')

  // A deletion with no current_period_end ends the plan now.
  const deleted = await stripeSigned({ id: 'evt_5', type: 'customer.subscription.deleted', created: t + 240, data: { object: { object: 'subscription', id: 'sub_9', customer: 'cus_9', status: 'canceled', metadata: { workspace_id: ws } } } })
  await cloud.ingestWebhook(deleted.body, deleted.signature)
  clock.t = (t + 240) * 1000
  assert.equal((await cloud.entitlements(who)).plan, 'free')

  // A customer we do not know is acknowledged, not a 4xx that makes Stripe retry and disable the endpoint.
  const stranger = await stripeSigned({ id: 'evt_6', type: 'invoice.payment_failed', created: t, data: { object: { object: 'invoice', customer: 'cus_other' } } })
  assert.deepEqual(await cloud.ingestWebhook(stranger.body, stranger.signature), { applied: 0, ignored: 1 })
})

test('a past_due subscription update alone puts the plan in grace, then Free after seven days', async () => {
  const { cloud, mailer, clock } = stripeSetup()
  const session = await signUp(cloud, mailer, 'pastdue@example.com')
  const who = await cloud.principalFromToken(session.token)
  const t = Math.floor(clock.t / 1000)
  const meta = { workspace_id: who.workspace.id, plan: 'team' }
  const active = await stripeSigned({ id: 'evt_a', type: 'customer.subscription.updated', created: t, data: { object: { object: 'subscription', id: 'sub_1', customer: 'cus_1', status: 'active', metadata: meta, items: { data: [{ current_period_end: t + 86_400 * 30 }] } } } })
  await cloud.ingestWebhook(active.body, active.signature)
  assert.equal((await cloud.entitlements(who)).plan, 'team')
  assert.equal((await cloud.entitlements(who)).periodEnd, (t + 86_400 * 30) * 1000)
  const pastDue = await stripeSigned({ id: 'evt_b', type: 'customer.subscription.updated', created: t + 10, data: { object: { object: 'subscription', id: 'sub_1', customer: 'cus_1', status: 'past_due', metadata: meta } } })
  await cloud.ingestWebhook(pastDue.body, pastDue.signature)
  assert.equal((await cloud.entitlements(who)).status, 'grace')
  clock.t = (t + 10) * 1000 + GRACE_MS
  assert.equal((await cloud.entitlements(who)).plan, 'free')
})

test('watches and webhooks refuse private, loopback, link-local, and metadata addresses', async () => {
  for (const address of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:a9fe:a9fe', '64:ff9b::10.0.0.1']) {
    assert.equal(isPublicAddress(address), false, address)
  }
  for (const address of ['93.184.216.34', '8.8.8.8', '2606:4700:4700::1111']) assert.equal(isPublicAddress(address), true, address)
  await assert.rejects(() => assertPublicHost('localhost'), /not a public address/)
  await assert.rejects(() => assertPublicHost('rebind.example', async () => ['93.184.216.34', '10.0.0.5']), /private or internal/)

  const { cloud, mailer } = setup(async () => new Response('{}'), 100, async (host) => (host === 'internal.example' ? ['10.0.0.7'] : ['93.184.216.34']))
  const session = await signUp(cloud, mailer, 'ssrf@example.com')
  const who = await cloud.principalFromToken(session.token)
  const watch = (url: string) => cloud.createWatch(who, { name: 'x', request: { method: 'GET', url, headers: {} }, every: { value: 1, unit: 'hr' }, ignoreKeys: [] })
  for (const url of ['http://127.0.0.1:8787/v1/me', 'http://169.254.169.254/latest/meta-data/', 'http://[::1]/', 'http://[::ffff:7f00:1]/', 'https://internal.example/x', 'http://localhost/']) {
    await assert.rejects(() => watch(url), /public address|private or internal/, url)
  }
  await watch('https://api.example.com/ok')
  await assert.rejects(() => cloud.addChannel(who, { kind: 'webhook', target: 'https://internal.example/hook' }), /private or internal/)
  await assert.rejects(() => cloud.addChannel(who, { kind: 'webhook', target: 'https://169.254.169.254/hook' }), /private or internal/)

  // The pre-call check in publicFetch: a literal private address, localhost, and a name whose DoH answer is loopback all fail.
  await assert.rejects(() => publicFetch('http://127.0.0.1:1/'), /not a public address/)
  await assert.rejects(() => publicFetch('http://localhost:1/'), /not a public address|private or internal/)
  await assert.rejects(() => publicFetcher(async () => ['127.0.0.1'])('http://rebind.example/'), /private or internal/)
})

test('DNS-over-HTTPS answers decide whether a host is public, on every redirect hop', async () => {
  const records: Record<string, { A?: string[]; AAAA?: string[] }> = {
    'api.example.com': { A: ['93.184.216.34'], AAAA: ['2606:2800:220:1::1'] },
    'loop.example': { A: ['127.0.0.1'] },
    'ten.example': { A: ['93.184.216.34', '10.20.30.40'] },
    'meta.example': { AAAA: ['::ffff:169.254.169.254'] },
  }
  const queries: string[] = []
  const doh: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    assert.equal(url.origin + url.pathname, 'https://cloudflare-dns.com/dns-query')
    assert.equal(new Headers(init?.headers).get('accept'), 'application/dns-json')
    const name = url.searchParams.get('name')!
    const type = url.searchParams.get('type') as 'A' | 'AAAA'
    queries.push(`${name}/${type}`)
    const found = records[name]
    if (!found) return Response.json({ Status: 3 })
    return Response.json({ Status: 0, Answer: [{ name, type: 5, data: 'alias.example.' }, ...(found[type] ?? []).map((data) => ({ name, type: type === 'A' ? 1 : 28, data }))] })
  }
  const resolve = dohResolver(doh)
  assert.deepEqual(await resolve('api.example.com'), ['93.184.216.34', '2606:2800:220:1::1'])
  assert.deepEqual(queries, ['api.example.com/A', 'api.example.com/AAAA'])
  await assertPublicHost('api.example.com', resolve)
  for (const host of ['loop.example', 'ten.example', 'meta.example']) await assert.rejects(() => assertPublicHost(host, resolve), /private or internal/, host)
  await assert.rejects(() => assertPublicHost('missing.example', resolve), /does not resolve/)

  // Redirects: each hop is resolved and checked before it is sent, and nothing private is ever called.
  const sent: string[] = []
  const origin: typeof fetch = async (input, init) => {
    const url = String(input)
    sent.push(url)
    assert.equal(init?.redirect, 'manual')
    const next: Record<string, string> = {
      'https://api.example.com/a': 'http://127.0.0.1/admin',
      'https://api.example.com/b': 'http://10.0.0.8/',
      'https://api.example.com/c': 'http://169.254.169.254/latest/meta-data/',
      'https://api.example.com/d': 'https://loop.example/x',
      'https://api.example.com/e': '/ok',
    }
    if (next[url]) return new Response(null, { status: 302, headers: { location: next[url] } })
    return new Response('fine')
  }
  const safe = makePublicFetch(origin, resolve)
  for (const path of ['a', 'b', 'c']) await assert.rejects(() => safe(`https://api.example.com/${path}`), /not a public address/, path)
  await assert.rejects(() => safe('https://api.example.com/d'), /private or internal/)
  assert.equal(await (await safe('https://api.example.com/e')).text(), 'fine')
  assert.deepEqual(sent, ['https://api.example.com/a', 'https://api.example.com/b', 'https://api.example.com/c', 'https://api.example.com/d', 'https://api.example.com/e', 'https://api.example.com/ok'])
  // With redirect: 'manual' (alert webhooks) the 3xx comes back unfollowed.
  assert.equal((await safe('https://api.example.com/a', { redirect: 'manual' })).status, 302)
  for (const url of ['http://127.0.0.1/', 'http://10.0.0.1/', 'http://169.254.169.254/']) await assert.rejects(() => safe(url), /not a public address/, url)

  // A watch whose host redirects to the metadata address records a refused run instead of calling it.
  const { cloud, mailer, clock } = setup(origin, 100, resolve)
  const session = await signUp(cloud, mailer, 'hops@example.com')
  const who = await cloud.principalFromToken(session.token)
  const created = await cloud.createWatch(who, { name: 'meta', request: { method: 'GET', url: 'https://api.example.com/c', headers: {} }, every: { value: 1, unit: 'hr' }, ignoreKeys: [] })
  await patchWatch(cloud, who.workspace.id, created.id, { nextRunAt: clock.t })
  sent.length = 0
  await cloud.runDue(clock.t)
  assert.deepEqual(sent, ['https://api.example.com/c'])
  const [run] = await cloud.store.runs.list(who.workspace.id, { watchId: created.id })
  assert.match(run.error ?? '', /not a public address/)
})


test('a webhook redirect is not followed, and the failure is recorded on the channel', async () => {
  const seen: RequestInit[] = []
  const { cloud, mailer, clock } = setup(async (_url, init) => {
    seen.push(init ?? {})
    if (init?.method === 'POST') return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/' } })
    return new Response(JSON.stringify({ n: seen.length }))
  })
  const session = await signUp(cloud, mailer, 'hook@example.com')
  const who = await cloud.principalFromToken(session.token)
  const channel = await cloud.addChannel(who, { kind: 'webhook', target: 'https://hooks.example.com/x' })
  await assert.rejects(() => cloud.testChannel(who, channel.id), /answered 302/)
  assert.equal(seen.at(-1)?.redirect, 'manual')
  const created = await cloud.createWatch(who, { name: 'w', request: { method: 'GET', url: 'https://api.example.com/w', headers: {} }, every: { value: 1, unit: 'hr' }, ignoreKeys: [] })
  await patchWatch(cloud, who.workspace.id, created.id, { nextRunAt: clock.t })
  await cloud.runDue(clock.t)
  await patchWatch(cloud, who.workspace.id, created.id, { nextRunAt: clock.t })
  await cloud.runDue(clock.t)
  // The webhook failed, yet the run finished and the next run moved forward.
  assert.ok((await watchRow(cloud, who.workspace.id, created.id)).nextRunAt > clock.t)
  assert.equal((await cloud.store.runs.list(who.workspace.id, { watchId: created.id })).length, 2)
  assert.match((await cloud.store.channels.get(who.workspace.id, channel.id))?.lastError ?? '', /302/)
})

test('a webhook is signed with a secret shown once; rotating replaces it; Slack and older webhooks go unsigned', async () => {
  const posts: { url: string; body: string; headers: Record<string, string> }[] = []
  const { cloud, mailer, clock } = setup(async (url, init) => {
    if (init?.method === 'POST') posts.push({ url: String(url), body: String(init.body), headers: Object.fromEntries(new Headers(init.headers)) })
    return new Response('{}')
  })
  const session = await signUp(cloud, mailer, 'signed@example.com')
  const who = await cloud.principalFromToken(session.token)
  const signedBy = (post: (typeof posts)[number], secret: string, now = clock.t) =>
    verifySignature(secret, post.body, { timestamp: post.headers['x-sideglass-timestamp'] ?? null, signature: post.headers['x-sideglass-signature'] ?? null }, now)

  // The secret comes back once, on creation. Nothing else a client can read carries it, sealed or not.
  const hook = await cloud.addChannel(who, { kind: 'webhook', target: 'https://hooks.example.com/in' })
  assert.match(hook.secret ?? '', /^whsec_[0-9a-f]{64}$/)
  assert.equal(hook.signed, true)
  assert.ok(!('secretCipher' in hook))
  const stored = await cloud.store.channels.get(who.workspace.id, hook.id)
  assert.ok(stored?.secretCipher && !stored.secretCipher.includes(hook.secret!))
  for (const seen of [await cloud.listChannels(who), (await cloud.alertsView(who)).channels, await cloud.exportAccount(who)]) {
    const text = JSON.stringify(seen)
    assert.ok(!text.includes(hook.secret!) && !text.includes(stored.secretCipher) && !text.includes('secretCipher'))
  }
  assert.equal((await cloud.alertsView(who)).channels[0].signed, true)

  // A send carries the time and an HMAC of "<time>.<body>". A changed body, another secret, or an old time fails.
  await cloud.testChannel(who, hook.id)
  const first = posts.at(-1)!
  assert.equal(first.headers['x-sideglass-timestamp'], String(Math.floor(clock.t / 1000)))
  assert.match(first.headers['x-sideglass-signature'], /^v1=[0-9a-f]{64}$/)
  assert.equal(await signedBy(first, hook.secret!), true)
  assert.equal(await signedBy({ ...first, body: first.body.replace('test', 'tesT') }, hook.secret!), false)
  assert.equal(await signedBy(first, 'whsec_other'), false)
  assert.equal(await signedBy(first, hook.secret!, clock.t + (SIGNATURE_TOLERANCE_S + 1) * 1000), false)

  // Rotating: the new secret signs the next send and the old one no longer matches.
  const rotated = await cloud.rotateChannelSecret(who, hook.id)
  assert.notEqual(rotated.secret, hook.secret)
  await cloud.testChannel(who, hook.id)
  assert.equal(await signedBy(posts.at(-1)!, rotated.secret), true)
  assert.equal(await signedBy(posts.at(-1)!, hook.secret!), false)

  // A failed send records its error without touching the secret.
  await cloud.store.channels.setError(who.workspace.id, hook.id, 'The channel answered 500.', clock.t)
  await cloud.testChannel(who, hook.id)
  assert.equal(await signedBy(posts.at(-1)!, rotated.secret), true)
  assert.equal((await cloud.store.channels.get(who.workspace.id, hook.id))?.lastError ?? null, null)

  // Slack takes no signature, and has no secret to rotate.
  const slack = await cloud.addChannel(who, { kind: 'slack', target: 'https://hooks.slack.example.com/services/T/B/x' })
  assert.equal(slack.secret, undefined)
  assert.equal(slack.signed, false)
  await cloud.testChannel(who, slack.id)
  assert.equal(posts.at(-1)!.headers['x-sideglass-signature'], undefined)
  await assert.rejects(() => cloud.rotateChannelSecret(who, slack.id), /Only a webhook is signed/)

  // A webhook from before signing keeps sending unsigned until its owner makes a secret.
  await cloud.store.channels.put({ id: 'ch_old', workspaceId: who.workspace.id, kind: 'webhook', target: 'https://hooks.example.com/old', createdAt: clock.t })
  assert.equal((await cloud.listChannels(who)).find((channel) => channel.id === 'ch_old')?.signed, false)
  await cloud.testChannel(who, 'ch_old')
  assert.equal(posts.at(-1)!.headers['x-sideglass-signature'], undefined)
  const viaHttp = await handle(new Request('https://cloud.test/v1/workspaces/current/channels/ch_old/secret', { method: 'POST', headers: { authorization: `Bearer ${session.token}`, 'content-type': 'application/json' }, body: '{}' }), cloud)
  assert.equal(viaHttp.status, 200)
  const made = (await viaHttp.json()) as { id: string; secret: string }
  await cloud.testChannel(who, 'ch_old')
  assert.equal(await signedBy(posts.at(-1)!, made.secret), true)
})

test('an API token cannot approve a device, and the pending session is stored sealed', async () => {
  const { cloud, mailer } = setup()
  const owner = await signUp(cloud, mailer, 'device@example.com')
  const who = await cloud.principalFromToken(owner.token)
  const api = await cloud.createToken(who, 'CI')
  const device = await cloud.startDevice()
  await assert.rejects(() => cloud.approveDevice(api.token, device.userCode), /not with an API token/)
  const viaHttp = await handle(new Request('https://cloud.test/v1/auth/device/approve', { method: 'POST', headers: { authorization: `Bearer ${api.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ user_code: device.userCode }) }), cloud)
  assert.equal(viaHttp.status, 403)
  assert.equal((await cloud.pollDevice(device.deviceCode)).status, 'pending')
  await cloud.approveDevice(owner.token, device.userCode)
  const grant = rows(cloud, 'device_grants').find((item) => item.user_code === device.userCode)!
  assert.ok(grant.session_token)
  assert.doesNotMatch(dump(cloud), /sg_sess_/)
  const approved = await cloud.pollDevice(device.deviceCode)
  assert.equal(approved.status === 'approved' && approved.accessToken.startsWith('sg_sess_'), true)
})

test('one failing listing does not stop the tick, and overlapping ticks do not run twice', async () => {
  let watchCalls = 0
  let release: () => void = () => undefined
  let hold = false
  const { cloud, mailer, clock } = setup(async (url) => {
    const href = String(url)
    if (href.includes('play.google.com')) {
      if (href.includes('com.broken.app')) return new Response('gone', { status: 404 })
      return new Response(listing('1.0.0'), { status: 200 })
    }
    watchCalls++
    if (hold) await new Promise<void>((resolve) => (release = resolve))
    return new Response('{"ok":true}')
  })
  const session = await signUp(cloud, mailer, 'tick@example.com')
  const who = await cloud.principalFromToken(session.token)
  // Added while Play answered, then the listing went away.
  const app = await cloud.addApp(who, 'com.fine.app')
  await cloud.store.apps.put({ ...(await cloud.store.apps.get(who.workspace.id, app.id))!, packageName: 'com.broken.app' })
  const created = await cloud.createWatch(who, { name: 'w', request: { method: 'GET', url: 'https://api.example.com/t', headers: {} }, every: { value: 1, unit: 'hr' }, ignoreKeys: [] })
  clock.t += 7 * 86_400_000
  await patchWatch(cloud, who.workspace.id, created.id, { nextRunAt: clock.t })
  await cloud.tick(clock.t)
  assert.equal(watchCalls, 1)
  assert.ok((await cloud.store.apps.get(who.workspace.id, app.id))?.lastError)

  await patchWatch(cloud, who.workspace.id, created.id, { nextRunAt: clock.t + 1 })
  hold = true
  const first = cloud.tick(clock.t + 1)
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual(await cloud.tick(clock.t + 1), { skipped: true })
  release()
  assert.deepEqual(await first, { skipped: false })
  assert.equal(watchCalls, 2)
})

test('app alerts and channel tests count against the hourly alert cap', async () => {
  const { cloud, mailer } = setup(async () => new Response(listing('1.0.0'), { status: 200 }))
  const session = await signUp(cloud, mailer, 'cap-app@example.com')
  const who = await cloud.principalFromToken(session.token)
  const channel = await cloud.addChannel(who, { kind: 'email', target: 'cap-app@example.com' })
  const max = (await cloud.entitlements(who)).limits.alertsPerHour
  for (let i = 0; i < max; i++) await cloud.testChannel(who, channel.id)
  await assert.rejects(() => cloud.testChannel(who, channel.id), /last hour/)
  const deliver = (cloud as unknown as { deliver: (...args: unknown[]) => Promise<void> }).deliver.bind(cloud)
  const before = mailer.sent.length
  for (let i = 0; i < max + 3; i++) await deliver(who.workspace, { id: `chng_${i}`, workspaceId: who.workspace.id, subject: 'app', subjectId: 'app_1', at: 0, type: 'version', summary: `app_1: version changed ${i}`, before: null, after: null, severity: 'high' }, 'app_1', null)
  assert.equal(mailer.sent.length - before, max)
})

// --- KWIK-1289: alerts with severity, routing rules and rich payloads ---

type Delivered = { to: string; body: Record<string, unknown> }

/** A watch whose answer the test sets, with every webhook and Slack post recorded. */
async function alertWatch(email: string) {
  let answer = { status: 200, body: '{}' }
  const posts: Delivered[] = []
  const env = setup(async (url, init) => {
    const href = String(url)
    if (init?.method === 'POST' && /hooks\./.test(href)) {
      posts.push({ to: href, body: JSON.parse(String(init.body)) as Record<string, unknown> })
      return new Response('ok')
    }
    return new Response(answer.body, { status: answer.status, headers: { 'content-type': 'application/json' } })
  })
  const { cloud, mailer, clock } = env
  const who = await cloud.principalFromToken((await signUp(cloud, mailer, email)).token)
  const watch = await cloud.createWatch(who, { name: 'Checkout', request: { method: 'GET', url: 'https://api.example.com/checkout', headers: {} }, every: { value: 1, unit: 'hr' }, ignoreKeys: [] })
  /** One run, five minutes after the last, so a 5xx backoff has passed. */
  const run = async (body: string, status = 200) => {
    answer = { status, body }
    clock.t += 5 * 60_000
    await patchWatch(cloud, who.workspace.id, watch.id, { nextRunAt: clock.t })
    await cloud.runDue(clock.t)
  }
  const alertMails = () => env.mailer.sent.filter((mail) => /Checkout/.test(mail.subject))
  return { ...env, who, watch, run, posts, alertMails }
}

test('a held app alert counts against the hourly cap once it goes out (KWIK-1289)', async () => {
  const pages = new Map<string, string>([['com.held.app', listing('1.0.0')]])
  const { cloud, mailer, clock } = setup(async (url) => new Response(pages.get(new URL(String(url)).searchParams.get('id') ?? '') ?? 'missing', { status: 200 }))
  const who = await cloud.principalFromToken((await signUp(cloud, mailer, 'held-cap@example.com')).token)
  await cloud.addChannel(who, { kind: 'email', target: 'held-cap@example.com' })
  const app = await cloud.addApp(who, 'com.held.app')
  await cloud.putRule(who, { subject: 'app', subjectId: app.id, quietStart: '22:00', quietEnd: '07:00', maxPerHour: 2 })
  pages.set('com.held.app', listing('2.0.0'))
  clock.t = Date.parse('2026-06-01T23:00:00Z')
  await cloud.store.apps.put({ ...(await cloud.store.apps.get(who.workspace.id, app.id))!, lastFetchedAt: 0 })
  await cloud.fetchDueListings(clock.t)
  const [held] = rows(cloud, 'held_alerts')
  assert.equal(held.subject_id, app.id)
  assert.ok(String(held.change_id).startsWith('chng_'))
  // The alerts screen lists it with the time it goes out.
  const view = await cloud.alertsView(who)
  assert.equal(view.held.length, 1)
  assert.equal(view.held[0].notBefore, Date.parse('2026-06-02T07:00:00Z'))
  assert.equal(view.held[0].change?.subjectId, app.id)

  clock.t = Date.parse('2026-06-02T07:00:00Z')
  await cloud.tick(clock.t)
  const sent = mailer.sent.filter((mail) => /version changed/.test(mail.subject))
  assert.equal(sent.length, 1)
  // Rendered from the stored change: the same link and lines as one sent at once.
  assert.match(sent[0].text, /version: 1\.0\.0 → 2\.0\.0/)
  assert.match(sent[0].text, new RegExp(`open=${String(held.change_id)}`))
  const [send] = rows(cloud, 'alert_sends').filter((row) => row.change_id === held.change_id)
  assert.equal(send.subject_id, app.id)
  // The cap is 2 an hour: the held send counts, so only one more goes out.
  const deliver = (cloud as unknown as { deliver: (...args: unknown[]) => Promise<void> }).deliver.bind(cloud)
  for (let i = 0; i < 3; i++) await deliver(who.workspace, { id: `chng_more${i}`, workspaceId: who.workspace.id, subject: 'app', subjectId: app.id, at: clock.t, type: 'version', summary: `com.held.app: version changed again ${i}`, before: null, after: null, severity: 'high' }, 'com.held.app', null)
  assert.equal(mailer.sent.filter((mail) => /version changed again/.test(mail.subject)).length, 1)

  // Quiet hours cannot pile up past the cap: held rows count, and a flush stops at the cap.
  clock.t = Date.parse('2026-06-02T23:30:00Z')
  for (let i = 0; i < 5; i++) await deliver(who.workspace, { id: `chng_night${i}`, workspaceId: who.workspace.id, subject: 'app', subjectId: app.id, at: clock.t, type: 'version', summary: `com.held.app: night change ${i}`, before: null, after: null, severity: 'high' }, 'com.held.app', null)
  assert.equal(rows(cloud, 'held_alerts').length, 2)
  for (const id of ['chng_night0', 'chng_night1']) await cloud.store.changes.add({ id, workspaceId: who.workspace.id, subject: 'app', subjectId: app.id, at: clock.t, type: 'version', summary: `com.held.app: night change ${id}`, before: null, after: null, severity: 'high' })
  clock.t = Date.parse('2026-06-03T07:00:00Z')
  // Two sends in the hour before quiet hours end use up the cap.
  for (let i = 0; i < 2; i++) await cloud.store.alertSends.add({ id: `al_pre${i}`, workspaceId: who.workspace.id, channelId: 'ch_x', watchId: null, subjectId: app.id, changeId: null, at: clock.t - 60_000, text: 'earlier' })
  await cloud.tick(clock.t)
  assert.equal(mailer.sent.filter((mail) => /night change/.test(mail.subject)).length, 0)
  assert.equal(rows(cloud, 'held_alerts').length, 0)
})

test('a rule sends high-severity changes to Slack and the rest to email only, above its minimum severity (KWIK-1289)', async () => {
  const { cloud, who, run, posts, alertMails } = await alertWatch('route@example.com')
  const mail = await cloud.addChannel(who, { kind: 'email', target: 'route@example.com' })
  const slack = await cloud.addChannel(who, { kind: 'slack', target: 'https://hooks.slack.com/services/T/B/x' })
  await cloud.putRule(who, { subject: 'watch', subjectId: '*', channelIds: [mail.id], highChannelIds: [slack.id] })
  await run('{"price":199,"title":"a"}')
  await run('{"price":249,"title":"a"}') // price-like: high
  assert.equal(posts.length, 1)
  assert.match(String(posts[0].body.text), /\(high\)$/)
  assert.equal(alertMails().length, 0)
  await run('{"price":249,"title":"b"}') // normal
  assert.equal(posts.length, 1)
  assert.equal(alertMails().length, 1)
  assert.match(alertMails()[0].subject, /\(normal\)/)
  const changes = (await cloud.store.changes.list(who.workspace.id)).filter((change) => change.type === 'response')
  assert.deepEqual(changes.map((change) => change.severity), ['high', 'normal'])

  // The Slack channel is removed: the rule ignores its id, and high changes go to email.
  await cloud.removeChannel(who, slack.id)
  await run('{"price":299,"title":"b"}')
  assert.equal(alertMails().length, 2)
  // A rule for this watch wins over the default: high only.
  await cloud.putRule(who, { subject: 'watch', subjectId: (await cloud.store.watches.list(who.workspace.id))[0].id, minSeverity: 'high' })
  await run('{"price":299,"title":"c"}')
  assert.equal(alertMails().length, 2)
  await run('{"title":"c"}') // a removed field: high
  assert.equal(alertMails().length, 3)
})

test('webhook, Slack and email carry the link and masked change lines; a raw secret is never sent (KWIK-1289)', async () => {
  const { cloud, who, watch, run, posts, alertMails, mailer } = await alertWatch('payload@example.com')
  await cloud.addChannel(who, { kind: 'email', target: 'payload@example.com' })
  await cloud.addChannel(who, { kind: 'slack', target: 'https://hooks.slack.com/services/T/B/y' })
  await cloud.addChannel(who, { kind: 'webhook', target: 'https://hooks.example.com/sideglass' })
  const key = `AIza${'B'.repeat(35)}`
  await run('{"token":"abcdefghijklmnop","mapsKey":null,"price":"499"}')
  await run(`{"token":"zyxwvutsrqponmlk","mapsKey":"${key}","price":"549"}`)
  const change = (await cloud.store.changes.list(who.workspace.id)).find((item) => item.type === 'response')!
  const url = `https://cloud.test/dashboard/changes?subject=watch&id=${watch.id}&open=${change.id}`
  const hook = posts.find((post) => post.to.startsWith('https://hooks.example.com'))!.body
  assert.deepEqual(Object.keys(hook), ['text', 'event'])
  assert.equal(hook.text, 'Checkout: 3 JSON fields changed (high)')
  const event = hook.event as { type: string; url: string; subject: string; name: string; changes: { path: string; old: string | null; new: string | null }[] }
  assert.equal(event.type, 'response')
  assert.equal(event.url, url)
  assert.equal(event.name, 'Checkout')
  assert.deepEqual(event.changes.find((line) => line.path === 'price'), { path: 'price', old: '499', new: '549' })
  const slack = posts.find((post) => post.to.startsWith('https://hooks.slack.com'))!.body
  assert.equal(slack.text, hook.text)
  assert.match(JSON.stringify(slack.blocks), new RegExp(url.replace(/[?.]/g, '\\$&')))
  const email = alertMails().at(-1)!
  assert.match(email.text, /price: 499 → 549/)
  assert.ok(email.text.includes(url))
  // Credentials masked by key and by shape, in every channel and in what was stored as sent.
  for (const text of [JSON.stringify(posts), email.text, JSON.stringify(rows(cloud, 'alert_sends'))]) {
    assert.ok(!text.includes('zyxwvutsrqponmlk') && !text.includes('abcdefghijklmnop'), 'token masked')
    assert.ok(!text.includes(key), 'Google key masked')
  }
  // A raw secret the masking cannot see (here, in the watch's own name) refuses the send everywhere.
  const before = { posts: posts.length, mails: mailer.sent.length }
  await patchWatch(cloud, who.workspace.id, watch.id, { name: `Leak ${key}` })
  await run('{"token":"zyxwvutsrqponmlk","mapsKey":null,"price":"599"}')
  assert.deepEqual({ posts: posts.length, mails: mailer.sent.length }, before)

  // The Test button sends the same shape with type test.
  const webhook = (await cloud.listChannels(who)).find((channel) => channel.kind === 'webhook')!
  await cloud.testChannel(who, webhook.id)
  const test = posts.at(-1)!.body
  assert.deepEqual(Object.keys(test), ['text', 'event'])
  assert.equal((test.event as { type: string }).type, 'test')
})

test('watch health: failing on the third bad run once per streak, recovered on the next answer, paused for auth (KWIK-1289)', async () => {
  const { cloud, who, watch, run, alertMails } = await alertWatch('health@example.com')
  await cloud.addChannel(who, { kind: 'email', target: 'health@example.com' })
  const types = async () => (await cloud.store.changes.list(who.workspace.id)).map((change) => `${change.type}:${change.severity}`)
  await run('{"ok":true}')
  await run('', 503)
  await run('', 503)
  assert.deepEqual(await types(), [])
  await run('', 502)
  await run('', 503)
  assert.deepEqual(await types(), ['watch-failing:high'])
  assert.match(alertMails().at(-1)!.subject, /failing, got 502 from api\.example\.com 3 runs in a row \(high\)/)
  // A 401 ends the streak but is not a good run: no recovery yet.
  await run('', 503)
  await run('', 503)
  await run('', 401)
  assert.deepEqual(await types(), ['watch-failing:high'])
  // A new streak alerts again; the 2xx after it is the recovery.
  await run('', 503)
  await run('', 503)
  await run('', 503)
  await run('{"ok":true}')
  assert.deepEqual(await types(), ['watch-failing:high', 'watch-failing:high', 'watch-recovered:normal'])
  // A short streak that recovers says nothing.
  await run('', 503)
  await run('{"ok":true}')
  assert.equal((await types()).length, 3)
  // The same body under a 4xx is a high change, said once.
  await run('{"ok":true}', 404)
  await run('{"ok":true}', 404)
  assert.deepEqual((await types()).slice(3), ['response:high'])
  assert.match((await cloud.store.changes.list(who.workspace.id)).at(-1)!.summary, /status 200 → 404, same body/)
  await run('{"ok":true}')
  for (let i = 0; i < 3; i++) {
    await patchWatch(cloud, who.workspace.id, watch.id, { paused: false })
    await run('', 401)
  }
  assert.deepEqual((await types()).slice(-1), ['watch-paused:high'])
  const paused = (await cloud.store.changes.list(who.workspace.id)).at(-1)!
  assert.deepEqual(paused.after, { reason: 'auth' })
  assert.match(alertMails().at(-1)!.text, /answered 401 three times/)
})

test('alert rules: validated against the workspace, listed with recent sends, and removed by id (KWIK-1289)', async () => {
  const { cloud, who, watch, run, mailer } = await alertWatch('rules@example.com')
  const channel = await cloud.addChannel(who, { kind: 'email', target: 'rules@example.com' })
  const other = await cloud.principalFromToken((await signUp(cloud, mailer, 'rules-b@example.com')).token)
  const theirs = await cloud.addChannel(other, { kind: 'email', target: 'rules-b@example.com' })
  await assert.rejects(() => cloud.putRule(who, { subject: 'watch', subjectId: '*', channelIds: [theirs.id] }), /No such alert channel/)
  await assert.rejects(() => cloud.putRule(other, { subject: 'watch', subjectId: watch.id }), /No such watch/)
  await assert.rejects(() => cloud.putRule(who, { subject: 'watch', subjectId: '*', minSeverity: 'urgent' }), /low, normal or high/)
  const rule = await cloud.putRule(who, { subject: 'watch', subjectId: watch.id, channelIds: [channel.id], minSeverity: 'normal', quietStart: '01:30', quietEnd: '02:00', changeTypes: ['response'] })
  assert.deepEqual({ min: rule.minSeverity, channels: rule.channelIds, quiet: [rule.quietStart, rule.quietEnd] }, { min: 'normal', channels: [channel.id], quiet: [90, 120] })
  await assert.rejects(() => cloud.removeRule(other, rule.id), /No such alert rule/)

  await run('{"title":"a"}')
  await run('{"title":"b"}')
  const view = await cloud.alertsView(who)
  assert.deepEqual(view.rules.map((item) => item.id), [rule.id])
  assert.deepEqual(view.watches, [{ id: watch.id, name: 'Checkout' }])
  assert.ok(view.changeTypes.watch.includes('watch-failing'))
  const sent = view.sends.find((send) => !send.test)!
  assert.equal(sent.change?.subjectId, watch.id)
  assert.equal(sent.change?.severity, 'normal')

  assert.deepEqual(await cloud.removeRule(who, rule.id), { removed: true })
  assert.deepEqual(await cloud.listRules(who), [])
  // A rule stored before routing reads as every channel and every severity.
  databases.get(cloud)!.db.exec(`INSERT INTO alert_rules (id, workspace_id, subject, subject_id, change_types, max_per_hour) VALUES ('rule_old', '${who.workspace.id}', 'watch', '*', '[]', 5)`)
  const [old] = await cloud.listRules(who)
  assert.deepEqual({ min: old.minSeverity, channels: old.channelIds, high: old.highChannelIds }, { min: 'low', channels: [], high: [] })
  // So does a change recorded before severities.
  databases.get(cloud)!.db.exec(`INSERT INTO change_events (id, workspace_id, subject, subject_id, at, type, summary) VALUES ('chng_old', '${who.workspace.id}', 'watch', '${watch.id}', 1, 'response', 'old')`)
  assert.equal((await cloud.store.changes.list(who.workspace.id)).find((change) => change.id === 'chng_old')?.severity, 'normal')
})

test('an account needs a verified email from thecurio-auth', async () => {
  const { cloud, auth } = setup()
  // auth returns no email when the provider has not verified one.
  const original = auth.openSession.bind(auth)
  auth.openSession = async (credential) => ({ ...(await original(credential)), email: null })
  await assert.rejects(() => cloud.signIn({ provider: 'web', code: auth.googleCode('victim@example.com') }, legal), /verified email/)
  assert.equal(rows(cloud, 'users').length, 0)
})

test('the desktop token mints a one-time link to the watches page, which lists changes and adds alert channels', async () => {
  let body = JSON.stringify({ price: 1, at: 'a' })
  const { cloud, mailer, clock } = setup(async () => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }))
  const call = (path: string, init?: RequestInit) => handle(new Request(`https://cloud.test${path}`, init), cloud)
  const session = await signUp(cloud, mailer, 'watcher@example.com')
  const who = await cloud.principalFromToken(session.token)
  await cloud.createWatch(who, { name: 'Prices', request: { method: 'GET', url: 'https://api.example.com/prices', headers: {} }, every: { value: 1, unit: 'hr' }, ignoreKeys: ['at'] })
  await patchWatch(cloud, who.workspace.id, (await cloud.store.watches.list(who.workspace.id))[0].id, { nextRunAt: clock.t })
  await cloud.runDue(clock.t)
  body = JSON.stringify({ price: 2, at: 'b' })
  clock.t += 3600_000
  await cloud.runDue(clock.t)

  // An API token cannot mint a browser session.
  const api = await cloud.createToken(who, 'ci')
  const refused = await call('/v1/auth/web-link', { method: 'POST', headers: { authorization: `Bearer ${api.token}` }, body: JSON.stringify({ next: '/dashboard/watches' }) })
  assert.equal(refused.status, 403)
  assert.equal((await call('/v1/auth/web-link', { method: 'POST', body: '{}' })).status, 401)

  // A browser with no cookie is sent to sign in.
  const bare = await call('/dashboard/watches')
  assert.equal(bare.status, 303)
  assert.match(bare.headers.get('location') ?? '', /^\/login/)
  const signIn = await (await call(bare.headers.get('location') ?? '')).text()
  assert.match(signIn, /name="next" value="\/dashboard\/watches"/, 'signing in returns to the watches page')

  const minted = await call('/v1/auth/web-link', { method: 'POST', headers: { authorization: `Bearer ${session.token}` }, body: JSON.stringify({ next: '/dashboard/watches' }) })
  assert.equal(minted.status, 200)
  const link = new URL(((await minted.json()) as { url: string }).url)
  assert.equal(link.origin, 'https://cloud.test')
  const landed = await openLink(call, link.toString())
  assert.equal(landed.status, 200)
  assert.equal(landed.next, '/dashboard/watches')
  const cookie = landed.cookie
  assert.match(cookie, /^__Host-sg_session=/)
  assert.equal((await openLink(call, link.toString())).status, 400, 'the link works once')

  const page = await handle(new Request('https://cloud.test/dashboard/watches', { headers: { cookie } }), cloud, assets)
  assert.equal(page.status, 200)
  assert.equal(await page.text(), SHELL)
  // The Watches screen: each watch with its last run and its kept changes.
  const read = async <T>(path: string): Promise<T> => (await (await call(path, { headers: { cookie } })).json()) as T
  const board = await read<{ watches: { id: string; name: string; method: string; url: string; lastRun: { status: number } | null; changes: number; lastChangeAt: number | null }[] }>('/v1/workspaces/current/board')
  assert.equal(board.watches.length, 1)
  assert.equal(board.watches[0].name, 'Prices')
  assert.equal(`${board.watches[0].method} ${board.watches[0].url}`, 'GET https://api.example.com/prices')
  assert.equal(board.watches[0].lastRun?.status, 200)
  assert.equal(board.watches[0].changes, 1)
  // The Changes screen and the watch's Compare tab: the field-level diff.
  const feed = await read<{ changes: { subject: string; name: string; json: { path: string; old: unknown; new: unknown }[] }[]; next: string | null }>(`/v1/workspaces/current/feed?subject=watch&id=${board.watches[0].id}`)
  assert.equal(feed.changes.length, 1)
  assert.equal(feed.changes[0].name, 'Prices')
  assert.equal((feed.changes[0] as unknown as { where: string }).where, 'GET api.example.com/prices')
  assert.deepEqual(feed.changes[0].json.find((change) => change.path === 'price'), { path: 'price', old: 1, new: 2 })
  const runs = await read<{ runs: { diff: { kind: string } | null }[] }>(`/v1/workspaces/current/watches/${board.watches[0].id}/runs`)
  assert.equal(runs.runs.find((run) => run.diff)?.diff?.kind, 'json')
  assert.deepEqual((await read<{ channels: unknown[] }>('/v1/workspaces/current/alerts')).channels, [])

  const added = await call('/dashboard/channels', { method: 'POST', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: 'kind=email&target=alerts%40example.com' })
  assert.equal(added.status, 303)
  assert.equal(added.headers.get('location'), '/dashboard/alerts?done=added')
  assert.deepEqual((await cloud.listChannels(who)).map((channel) => channel.target), ['alerts@example.com'])
  const bad = await call('/dashboard/channels', { method: 'POST', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: 'kind=webhook&target=http%3A%2F%2Fexample.com' })
  assert.equal(bad.status, 400)
  assert.match(await bad.text(), /https URL/)

  const channelId = (await cloud.listChannels(who))[0].id
  const tested = await call('/dashboard/channels/test', { method: 'POST', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: `id=${channelId}` })
  assert.equal(tested.status, 303)
  assert.equal(mailer.sent.at(-1)?.to, 'alerts@example.com')
  assert.equal(tested.headers.get('location'), '/dashboard/alerts?done=tested')
  // The Alerts screen: the channel, its last test, and the test in the week's sends.
  const alerts = await read<{ channels: { target: string; lastTestAt: number | null; lastSentAt: number | null; lastError: string | null }[]; sends: { test: boolean }[] }>('/v1/workspaces/current/alerts')
  assert.equal(alerts.channels[0].target, 'alerts@example.com')
  assert.equal(alerts.channels[0].lastTestAt, clock.t)
  assert.equal(alerts.channels[0].lastSentAt, null)
  assert.deepEqual(alerts.sends.map((send) => send.test), [true])

  // The next change goes to the new channel.
  body = JSON.stringify({ price: 3, at: 'c' })
  clock.t += 3600_000
  const sentBefore = mailer.sent.length
  await cloud.runDue(clock.t)
  assert.ok(mailer.sent.slice(sentBefore).some((mail) => mail.to === 'alerts@example.com' && /Prices/.test(mail.text)))
  assert.equal((await read<{ channels: { lastSentAt: number | null }[] }>('/v1/workspaces/current/alerts')).channels[0].lastSentAt, clock.t)
  const overview = await read<{ watches: { total: number; active: number; failing: number }; changes: { day: number; week: number }; alerts: { channels: number; sentDay: number } }>('/v1/workspaces/current/overview')
  assert.deepEqual(overview.watches, { total: 1, active: 1, paused: 0, failing: 0 })
  assert.equal(overview.changes.day, 2)
  assert.equal(overview.changes.week, 2)
  assert.deepEqual({ channels: overview.alerts.channels, sentDay: overview.alerts.sentDay }, { channels: 1, sentDay: 1 })
  // A watch that is paused after failing counts once, as paused, never also as failing.
  const watchId = board.watches[0].id
  await cloud.store.runs.add({ id: 'run_fail', watchId, workspaceId: who.workspace.id, at: clock.t + 1, status: 401, bytes: 0, error: null, diff: null, exit: null, snapshotId: null })
  assert.equal((await read<{ watches: { failing: number } }>('/v1/workspaces/current/overview')).watches.failing, 1)
  await patchWatch(cloud, who.workspace.id, watchId, { paused: true, pauseReason: 'auth', pauseDetail: 'Paused after three 401 answers.' })
  assert.deepEqual((await read<{ watches: { failing: number; paused: number } }>('/v1/workspaces/current/overview')).watches, { total: 1, active: 0, paused: 1, failing: 0 })

  const removed = await call('/dashboard/channels/remove', { method: 'POST', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: `id=${channelId}` })
  assert.equal(removed.status, 303)
  assert.equal(removed.headers.get('location'), '/dashboard/alerts')
  assert.equal((await cloud.listChannels(who)).length, 0)
})

test('the dashboard: its shell, the changes feed in pages, masked webhooks, and a failed test on the alerts screen', async () => {
  const { cloud, mailer, clock } = setup(async (url) => {
    if (String(url).includes('play.google.com')) return new Response(listing('1.0.0'), { status: 200 })
    return new Response('nope', { status: 404 })
  })
  const session = await signUp(cloud, mailer, 'feed@example.com')
  const cookie = `__Host-sg_session=${session.token}`
  const who = await cloud.principalFromToken(session.token)
  const call = (path: string) => handle(new Request(`https://cloud.test${path}`, { headers: { cookie } }), cloud, assets)

  // Every dashboard path is the same index.html, never cached as a page of data; without a build it says so.
  const shell = await call('/dashboard/watches/w_anything?tab=history')
  assert.equal(shell.status, 200)
  assert.equal(await shell.text(), SHELL)
  assert.equal(shell.headers.get('cache-control'), 'no-cache')
  assert.match(shell.headers.get('content-security-policy') ?? '', /default-src 'self'/)
  const unbuilt = await handle(new Request('https://cloud.test/dashboard', { headers: { cookie } }), cloud)
  assert.equal(unbuilt.status, 503)
  // The app page is a dashboard screen again (KWIK-1292), and the changes feed filtered to an app still opens.
  const tracked = await cloud.addApp(who, 'com.demo.app')
  for (const path of [`/dashboard/apps/${tracked.id}`, '/dashboard/apps', `/dashboard/changes?subject=app&id=${tracked.id}`]) {
    const page = await call(path)
    assert.equal(page.status, 200, path)
    assert.equal(await page.text(), SHELL)
  }

  // Five changes in one millisecond and one older: pages of two never skip or repeat one.
  for (let index = 0; index < 5; index++) {
    await cloud.store.changes.add({ id: `chg_${index}`, workspaceId: who.workspace.id, subject: 'app', subjectId: tracked.id, at: clock.t, type: 'version', summary: `change ${index}`, before: '1', after: '2', severity: 'high' })
  }
  await cloud.store.changes.add({ id: 'chg_old', workspaceId: who.workspace.id, subject: 'app', subjectId: tracked.id, at: clock.t - 1000, type: 'version', summary: 'older', before: '0', after: '1', severity: 'high' })
  const seen: string[] = []
  let before: string | undefined
  do {
    const page = (await (await call(`/v1/workspaces/current/feed?limit=2${before ? `&before=${before}` : ''}`)).json()) as { changes: { id: string; name: string; before: unknown }[]; next: string | null }
    assert.ok(page.changes.length <= 2)
    for (const change of page.changes) assert.equal(change.name, 'com.demo.app')
    seen.push(...page.changes.map((change) => change.id))
    before = page.next ?? undefined
  } while (before)
  assert.deepEqual(seen, ['chg_4', 'chg_3', 'chg_2', 'chg_1', 'chg_0', 'chg_old'])
  // Outside the plan's history the feed has nothing.
  const later = clock.t
  clock.t += 400 * 86_400_000
  assert.deepEqual((await cloud.feed(who, {})).changes, [])
  clock.t = later

  // A webhook URL is a credential: the alerts screen shows its host and the start of the path.
  const hook = await cloud.addChannel(who, { kind: 'webhook', target: 'https://hooks.example.com/services/T000/B000/secretsecret' })
  await assert.rejects(() => cloud.testChannel(who, hook.id), /answered 404/)
  const alerts = (await (await call('/v1/workspaces/current/alerts')).json()) as { channels: { target: string; lastError: string | null; lastErrorAt: number | null; lastTestAt: number | null }[] }
  assert.equal(alerts.channels[0].target, 'hooks.example.com/services/T0…')
  assert.ok(!JSON.stringify(alerts).includes('secretsecret'))
  // A failed test shows on the channel like any failed send.
  assert.equal(alerts.channels[0].lastError, 'The channel answered 404.')
  assert.equal(alerts.channels[0].lastErrorAt, clock.t)
  assert.equal(alerts.channels[0].lastTestAt, null)
})

// --- single-use credentials when D1 round trips overlap (review round 1) ---

/** A service on a D1 that waits on every statement, so two requests interleave as they would on real D1. */
function slowSetup() {
  const { d1, store } = testStore(undefined, 15)
  const mailer = new Inbox()
  const auth = new FakeAuth()
  const cloud = new CloudService({ store, mailer, masterKey: 'test-master-key', origin: 'https://cloud.test', auth })
  return { cloud, mailer, d1, store, auth }
}

test('two first sign-ins at once make one account and one personal workspace', async () => {
  const { cloud, mailer, d1, auth } = slowSetup()
  // Two links for the same new email, opened together.
  await cloud.requestMagicLink({ email: 'twice@example.com', legal })
  await cloud.requestMagicLink({ email: 'twice@example.com', legal })
  const [first, second] = mailer.sent.map((mail) => /token=([0-9a-f]+)/.exec(mail.text)?.[1] ?? '')
  const [a, b] = await Promise.all([consume(cloud, first), consume(cloud, second)])
  assert.equal(a.workspaceId, b.workspaceId)
  assert.equal(d1.rows('users').length, 1)
  assert.equal(d1.rows('workspaces').length, 1)
  assert.equal(d1.rows('workspaces')[0].name, 'Personal')
  // A link and Google for the same new email, at once; Google's name is kept whichever wins.
  await cloud.requestMagicLink({ email: 'race@example.com', legal })
  const token = /token=([0-9a-f]+)/.exec(mailer.sent.at(-1)?.text ?? '')?.[1] ?? ''
  const [byLink, byGoogle] = await Promise.all([consume(cloud, token), cloud.signIn({ provider: 'web', code: auth.googleCode('race@example.com', 'Race') }, legal)])
  assert.equal(byLink.workspaceId, byGoogle.account?.workspaceId)
  assert.equal(d1.rows('users').filter((row) => row.email === 'race@example.com').length, 1)
  assert.equal(d1.rows('users').find((row) => row.email === 'race@example.com')?.name, 'Race')
  assert.equal(d1.rows('workspaces').length, 2)
})

test('two overlapping polls of an approved device code hand the session to one of them', async () => {
  const { cloud, mailer } = slowSetup()
  const owner = await signUp(cloud, mailer, 'race@example.com')
  const device = await cloud.startDevice()
  await cloud.approveDevice(owner.token, device.userCode)
  const polls = await Promise.all([cloud.pollDevice(device.deviceCode), cloud.pollDevice(device.deviceCode)])
  assert.deepEqual(polls.map((poll) => poll.status).sort(), ['approved', 'pending'])
  assert.equal((await cloud.pollDevice(device.deviceCode)).status, 'pending')
})

test('two overlapping approvals of one device code approve it once', async () => {
  const { cloud, mailer, d1 } = slowSetup()
  const owner = await signUp(cloud, mailer, 'race@example.com')
  const device = await cloud.startDevice()
  const sessionsBefore = d1.rows('sessions').length
  const results = await Promise.allSettled([cloud.approveDevice(owner.token, device.userCode), cloud.approveDevice(owner.token, device.userCode)])
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1)
  // Only the winning approval stores a session; the loser leaves none behind.
  assert.equal(d1.rows('sessions').length, sessionsBefore + 1)
  assert.equal((await cloud.pollDevice(device.deviceCode)).status, 'approved')
})

test('a tick on one service blocks a tick on another service over the same database, and frees it after', async () => {
  const { store } = testStore(undefined, 15)
  const first = new CloudService({ store, masterKey: 'k' })
  const second = new CloudService({ store, masterKey: 'k' })
  const [a, b] = await Promise.all([first.tick(), second.tick()])
  assert.deepEqual([a.skipped, b.skipped].sort(), [false, true])
  assert.deepEqual(await second.tick(), { skipped: false })
  // A lease left by a run that died expires instead of blocking every later tick.
  assert.equal(await store.locks.claim('tick', Date.now(), Date.now() + 60_000), true)
  assert.deepEqual(await first.tick(), { skipped: true })
  assert.equal(await store.locks.claim('tick', Date.now() + 61_000, Date.now() + 120_000), true)
})

test('releasing an expired lease does not free the run that reclaimed it', async () => {
  const { store } = testStore()
  assert.equal(await store.locks.claim('tick', 1_000, 61_000), true)
  assert.equal(await store.locks.claim('tick', 2_000, 62_000), false)
  // The first run outlived its lease; a second run took it over.
  assert.equal(await store.locks.claim('tick', 61_000, 200_000), true)
  await store.locks.release('tick', 61_000)
  assert.equal(await store.locks.claim('tick', 61_000, 300_000), false)
  await store.locks.release('tick', 200_000)
  assert.equal(await store.locks.claim('tick', 61_000, 300_000), true)
})

// --- Durable Object alarms, Cron Triggers, the deletion queue, R2 exports (KWIK-1104) ---

/** Durable Object storage as the runtime keeps it: a few keys and at most one alarm. */
class MemoryAlarmStorage implements AlarmStorage {
  values = new Map<string, unknown>()
  alarm: number | null = null
  async get<T>(key: string) {
    return this.values.get(key) as T | undefined
  }
  async put(key: string, value: unknown) {
    this.values.set(key, value)
  }
  async deleteAll() {
    this.values.clear()
  }
  async getAlarm() {
    return this.alarm
  }
  async setAlarm(at: number) {
    this.alarm = at
  }
  async deleteAlarm() {
    this.alarm = null
  }
}

class MemoryBucket implements ExportBucket {
  /** Text objects in `value`; binary ones (screenshots) also keep their `bytes`. */
  objects = new Map<string, { value: string; bytes?: Uint8Array; contentType?: string; uploaded: Date }>()
  constructor(private readonly clock: { now(): number }) {}
  async put(key: string, value: string | Uint8Array | ReadableStream, options?: { httpMetadata?: { contentType?: string } }) {
    if (value instanceof ReadableStream) value = new Uint8Array(await new Response(value).arrayBuffer())
    const bytes = typeof value === 'string' ? undefined : value
    this.objects.set(key, { value: typeof value === 'string' ? value : '', bytes, contentType: options?.httpMetadata?.contentType, uploaded: new Date(this.clock.now()) })
  }
  async get(key: string) {
    const found = this.objects.get(key)
    return found ? { body: new Response((found.bytes as BodyInit | undefined) ?? found.value).body!, httpMetadata: { contentType: found.contentType } } : null
  }
  async delete(keys: string | string[]) {
    for (const key of [keys].flat()) this.objects.delete(key)
  }
  async list({ prefix }: { prefix: string }) {
    return { objects: [...this.objects].filter(([key]) => key.startsWith(prefix)).map(([key, item]) => ({ key, uploaded: item.uploaded })), truncated: false }
  }
}

/**
 * The Worker as deployed, on one D1: the request/cron service sets alarms through a
 * WatchAlarm namespace, and each alarm runs its watch through a service without a scheduler.
 */
function scheduledSetup(fetchImpl: typeof fetch = async () => new Response('{}')) {
  const mailer = new Inbox()
  const clock = { t: Date.parse('2026-06-01T12:00:00Z'), now() { return this.t } }
  const { d1, store } = testStore()
  const base = { mailer, clock, masterKey: 'test-master-key', adminToken: 'admin-secret', origin: 'https://cloud.test', fetch: fetchImpl, resolve: async () => ['93.184.216.34'], hostRpm: 100, enforcePlans: false, auth: new FakeAuth(clock) }
  const alarmCloud = new CloudService({ ...base, store })
  const objects = new Map<string, { storage: MemoryAlarmStorage; core: WatchAlarmCore }>()
  const object = (name: string) => {
    let found = objects.get(name)
    if (!found) {
      const storage = new MemoryAlarmStorage()
      found = { storage, core: new WatchAlarmCore(storage, (workspaceId, watchId) => alarmCloud.runWatchAlarm(workspaceId, watchId), () => clock.now()) }
      objects.set(name, found)
    }
    return found
  }
  const scheduler = durableScheduler({ idFromName: (name) => name, get: (id) => ({ fetch: (input, init) => object(id as string).core.fetch(new Request(input, init)) }) })
  const queue: { userId: string }[] = []
  const bucket = new MemoryBucket(clock)
  const cloud = new CloudService({ ...base, store, scheduler, deletionQueue: { send: async (message) => void queue.push(message) }, bucket })
  databases.set(cloud, d1)
  const alarmOf = (workspaceId: string, watchId: string) => objects.get(`${workspaceId}:${watchId}`)?.storage.alarm ?? null
  /** Moves the clock to the alarm and fires it, as the runtime does. */
  const fire = async (workspaceId: string, watchId: string) => {
    const at = alarmOf(workspaceId, watchId)
    assert.ok(at !== null, 'the watch has an alarm')
    clock.t = Math.max(clock.t, at)
    await object(`${workspaceId}:${watchId}`).core.alarm()
  }
  return { cloud, mailer, clock, queue, bucket, alarmOf, fire, objects }
}

test('a watch alarm runs the due watch and records a change, below the one-minute cron floor', async () => {
  let n = 0
  const { cloud, mailer, clock, alarmOf, fire, objects } = scheduledSetup(async () => Response.json({ price: ++n, at: 'same' }))
  const who = await cloud.principalFromToken((await signUp(cloud, mailer, 'alarm@example.com')).token)
  const { id } = await cloud.createWatch(who, { name: 'price', request: { method: 'GET', url: 'https://api.example.com/price', headers: {} }, every: { value: 15, unit: 'sec' }, ignoreKeys: [] })
  const ws = who.workspace.id
  // Creating the watch set its alarm for now.
  assert.equal(alarmOf(ws, id), clock.t)
  // The minute cron no longer runs watches.
  await cloud.cron(CRONS.minute, clock.t)
  assert.equal((await cloud.store.runs.list(ws, { watchId: id })).length, 0)

  await fire(ws, id)
  const first = clock.t
  assert.equal(alarmOf(ws, id), first + 15_000)
  await fire(ws, id)
  assert.equal(clock.t, first + 15_000)
  assert.equal(alarmOf(ws, id), first + 30_000)
  const runs = await cloud.store.runs.list(ws, { watchId: id })
  assert.equal(runs.length, 2)
  const changes = await cloud.store.changes.list(ws, { subject: 'watch', subjectId: id })
  assert.equal(changes.length, 1)
  assert.match(changes[0].summary, /1 JSON field changed/)

  // An alarm that fires early (the next run moved) does not call the host.
  await patchWatch(cloud, ws, id, { nextRunAt: clock.t + 60_000 })
  await objects.get(`${ws}:${id}`)!.core.alarm()
  assert.equal((await cloud.store.runs.list(ws, { watchId: id })).length, 2)
  assert.equal(alarmOf(ws, id), clock.t + 60_000)
})

test('a paused, suspended, deselected or removed watch has no alarm', async () => {
  let status = 200
  const { cloud, mailer, clock, alarmOf, fire, objects } = scheduledSetup(async () => new Response('{}', { status }))
  const who = await cloud.principalFromToken((await signUp(cloud, mailer, 'paused@example.com')).token)
  const ws = who.workspace.id
  const watch = (name: string) => cloud.createWatch(who, { name, request: { method: 'GET', url: `https://api.example.com/${name}`, headers: {} }, every: { value: 1, unit: 'min' }, ignoreKeys: [] })
  const a = (await watch('a')).id
  const b = (await watch('b')).id

  // Three 401s pause the watch for its login, and the alarm is gone.
  status = 401
  for (let i = 0; i < 3; i++) await fire(ws, a)
  assert.equal((await watchRow(cloud, ws, a)).pauseReason, 'auth')
  assert.equal(alarmOf(ws, a), null)
  status = 200
  await cloud.resumeWatch(who, a)
  assert.equal(alarmOf(ws, a), clock.t)

  // Keeping only one watch active (as after a downgrade) clears the other's alarm.
  await cloud.setCapacity(who, { watchIds: [a], appIds: [] })
  assert.equal((await watchRow(cloud, ws, b)).pauseReason, 'plan')
  assert.equal(alarmOf(ws, b), null)
  await cloud.setCapacity(who, { watchIds: [a, b], appIds: [] })
  assert.notEqual(alarmOf(ws, b), null)

  // A suspension clears every alarm; lifting it sets them again.
  await cloud.suspend('admin-secret', ws, 'abuse report')
  assert.equal(alarmOf(ws, a), null)
  assert.equal(alarmOf(ws, b), null)
  await cloud.unsuspend('admin-secret', ws)
  assert.notEqual(alarmOf(ws, a), null)

  // Removing the watch clears the alarm and the object's storage.
  await cloud.removeWatch(who, a)
  assert.equal(alarmOf(ws, a), null)
  assert.equal(objects.get(`${ws}:${a}`)!.storage.values.size, 0)
})

test('the hourly cron queues a due deletion, and the consumer purges the workspace, its exports and alarms, then emails', async () => {
  const { cloud, mailer, clock, queue, bucket, alarmOf } = scheduledSetup()
  const session = await signUp(cloud, mailer, 'gone@example.com')
  const who = await cloud.principalFromToken(session.token)
  const ws = who.workspace.id
  const { id } = await cloud.createWatch(who, { name: 'w', request: { method: 'GET', url: 'https://api.example.com/w', headers: {} }, every: { value: 1, unit: 'hr' }, ignoreKeys: [] })
  await cloud.exportLink(who)
  assert.equal(bucket.objects.size, 1)
  const { dueAt } = await cloud.requestDeletion(who)

  await cloud.cron(CRONS.hourly, dueAt - 1)
  assert.equal(queue.length, 0)
  clock.t = dueAt + 1
  await cloud.cron(CRONS.hourly, clock.t)
  assert.deepEqual(queue, [{ userId: who.user.id }])
  // Queued, not yet deleted.
  assert.ok(await cloud.store.users.byId(who.user.id))

  const sentBefore = mailer.sent.length
  assert.equal(await cloud.purgeUser(queue[0].userId), true)
  assert.equal(await cloud.store.users.byId(who.user.id), null)
  assert.equal(await cloud.store.workspaces.byId(ws), null)
  assert.equal(rows(cloud, 'watches').length, 0)
  assert.equal(bucket.objects.size, 0)
  assert.equal(alarmOf(ws, id), null)
  assert.equal(mailer.sent.length, sentBefore + 1)
  assert.match(mailer.sent.at(-1)!.subject, /deleted/)
  await assert.rejects(() => cloud.principalFromToken(session.token))
  // A retried message is a no-op.
  assert.equal(await cloud.purgeUser(queue[0].userId), false)
})

test('a cancelled deletion is skipped by the queue consumer', async () => {
  const { cloud, mailer, clock, queue } = scheduledSetup()
  const who = await cloud.principalFromToken((await signUp(cloud, mailer, 'stay@example.com')).token)
  const { dueAt } = await cloud.requestDeletion(who)
  clock.t = dueAt + 1
  await cloud.cron(CRONS.hourly, clock.t)
  await cloud.cancelDeletion(who)
  assert.equal(await cloud.purgeUser(queue[0].userId), false)
  assert.ok(await cloud.store.users.byId(who.user.id))
})

test('an export is written to R2 and served by a signed link for 15 minutes', async () => {
  const { cloud, mailer, clock, bucket } = scheduledSetup()
  const session = await signUp(cloud, mailer, 'export@example.com')
  const call = (path: string, init: RequestInit = {}) => handle(new Request(new URL(path, 'https://cloud.test'), init), cloud)

  const api = await call('/v1/account/export', { headers: { authorization: `Bearer ${session.token}` } })
  assert.equal(api.status, 200)
  const { url, expiresAt } = (await api.json()) as { url: string; expiresAt: number }
  assert.equal(expiresAt, clock.t + 15 * 60_000)
  assert.match(url, /^https:\/\/cloud\.test\/v1\/exports\/ws_[^/]+\/exp_[\w-]+\.json\?expires=\d+&sig=[0-9a-f]{64}$/)
  assert.equal(bucket.objects.size, 1)

  const file = await call(url)
  assert.equal(file.status, 200)
  assert.match(file.headers.get('content-disposition') ?? '', /attachment/)
  assert.equal(((await file.json()) as { user: { email: string } }).user.email, 'export@example.com')

  // Another workspace's file, a changed expiry or a bad signature are refused.
  assert.equal((await call(url.replace(/sig=[0-9a-f]+/, `sig=${'0'.repeat(64)}`))).status, 403)
  assert.equal((await call(url.replace(/expires=\d+/, `expires=${expiresAt + 3_600_000}`))).status, 403)
  assert.equal((await call(url.replace(/exports\/ws_[^/]+/, 'exports/ws_other'))).status, 403)
  // The dashboard link redirects to a fresh signed link.
  const html = await call('/account/export', { headers: { cookie: `__Host-sg_session=${session.token}` } })
  assert.equal(html.status, 303)
  assert.match(html.headers.get('location') ?? '', /\/v1\/exports\//)

  clock.t = expiresAt + 1
  assert.equal((await call(url)).status, 410)
  // The hourly cron removes export files after a day.
  clock.t += 86_400_000
  await cloud.cron(CRONS.hourly, clock.t)
  assert.equal(bucket.objects.size, 0)
})

// --- review round 1: redirects keep credentials and host rules, deletion mail, rpm burst ---

test('a redirect to another origin or down to http drops credentials and the body; same-origin keeps them', async () => {
  const sent: { url: string; method: string; auth: string | null; cookie: string | null; key: string | null; accept: string | null; body: string | null }[] = []
  const hops: Record<string, [number, string]> = {
    'https://api.example.com/post': [302, 'https://other.example.net/landing'],
    'https://api.example.com/keep': [307, 'https://api.example.com/kept'],
    'https://api.example.com/307': [307, 'https://other.example.net/307'],
    'https://api.example.com/down': [301, 'http://api.example.com/plain'],
  }
  const { cloud, mailer, clock } = scheduledSetup(async (input, init) => {
    const url = String(input)
    const headers = new Headers(init?.headers)
    sent.push({ url, method: init?.method ?? 'GET', auth: headers.get('authorization'), cookie: headers.get('cookie'), key: headers.get('x-api-key'), accept: headers.get('accept'), body: typeof init?.body === 'string' ? init.body : null })
    const hop = hops[url]
    return hop ? new Response(null, { status: hop[0], headers: { location: hop[1] } }) : Response.json({ ok: true })
  })
  const who = await cloud.principalFromToken((await signUp(cloud, mailer, 'creds@example.com')).token)
  const headers = { authorization: 'Bearer secret-token', cookie: 'sid=abc', 'x-api-key': 'k-123', accept: 'application/json' }
  const run = async (path: string, method = 'POST') => {
    const { id } = await cloud.createWatch(who, { name: path, request: { method, url: `https://api.example.com/${path}`, headers, body: '{"q":1}' }, every: { value: 1, unit: 'hr' }, ignoreKeys: [] })
    sent.length = 0
    await patchWatch(cloud, who.workspace.id, id, { nextRunAt: clock.t })
    await cloud.runDue(clock.t)
    return sent.slice()
  }

  // 302 to another host: GET, no body, no credentials; other headers stay.
  const [first, cross] = await run('post')
  assert.deepEqual([first.auth, first.cookie, first.key, first.body], ['Bearer secret-token', 'sid=abc', 'k-123', '{"q":1}'])
  assert.deepEqual(cross, { url: 'https://other.example.net/landing', method: 'GET', auth: null, cookie: null, key: null, accept: 'application/json', body: null })
  // 307 on the same origin keeps the method, body and credentials.
  const [, same] = await run('keep')
  assert.deepEqual([same.url, same.method, same.auth, same.body], ['https://api.example.com/kept', 'POST', 'Bearer secret-token', '{"q":1}'])
  // 307 to another origin: the body and credentials stay behind.
  const [, cross307] = await run('307')
  assert.deepEqual([cross307.url, cross307.auth, cross307.cookie, cross307.key, cross307.body], ['https://other.example.net/307', null, null, null, null])
  // https to http on the same host is a downgrade: nothing secret goes in the clear.
  const [, down] = await run('down', 'GET')
  assert.deepEqual([down.url, down.auth, down.cookie, down.key], ['http://api.example.com/plain', null, null, null])
})

test('a redirect hop gets the block list, backoff and per-minute cap of its own host', async () => {
  const requested: string[] = []
  const { cloud, mailer, clock } = scheduledSetup(async (input) => {
    const url = String(input)
    requested.push(new URL(url).hostname)
    if (url === 'https://api.example.com/to-blocked') return new Response(null, { status: 302, headers: { location: 'https://blocked.example.org/x' } })
    if (url === 'https://api.example.com/to-busy') return new Response(null, { status: 302, headers: { location: 'https://busy.example.org/x' } })
    if (url === 'https://api.example.com/to-backoff') return new Response(null, { status: 302, headers: { location: 'https://slow.example.org/x' } })
    return Response.json({ ok: true })
  })
  const who = await cloud.principalFromToken((await signUp(cloud, mailer, 'hops2@example.com')).token)
  const ws = who.workspace.id
  const runOnce = async (path: string) => {
    const { id } = await cloud.createWatch(who, { name: path, request: { method: 'GET', url: `https://api.example.com/${path}`, headers: {} }, every: { value: 1, unit: 'hr' }, ignoreKeys: [] })
    requested.length = 0
    await patchWatch(cloud, ws, id, { nextRunAt: clock.t })
    await cloud.runDue(clock.t)
    const [run] = await cloud.store.runs.list(ws, { watchId: id })
    return { hosts: requested.slice(), error: run.error ?? '' }
  }

  await cloud.addBlock('admin-secret', 'blocked.example.org', 'abuse')
  const blocked = await runOnce('to-blocked')
  assert.deepEqual(blocked.hosts, ['api.example.com'])
  assert.match(blocked.error, /block list/)

  // The host already used its 100 calls this minute.
  for (let i = 0; i < 100; i++) assert.equal(await cloud.store.hosts.take('busy.example.org', clock.t, clock.t - 59_999, 100), true)
  const busy = await runOnce('to-busy')
  assert.deepEqual(busy.hosts, ['api.example.com'])
  assert.match(busy.error, /per-minute call limit/)

  await cloud.store.hosts.putBackoff({ host: 'slow.example.org', until: clock.t + 60_000 })
  const slow = await runOnce('to-backoff')
  assert.deepEqual(slow.hosts, ['api.example.com'])
  assert.match(slow.error, /backing off/)
})

test('the per-host cap holds when several watch alarms take a slot at the same moment', async () => {
  // A D1 that waits on every statement, so the takes interleave as separate Durable Objects would.
  const { store } = testStore(undefined, 10)
  const now = Date.parse('2026-06-01T12:00:00Z')
  const taken = await Promise.all(Array.from({ length: 8 }, () => store.hosts.take('api.example.com', now, now - 59_999, 3)))
  assert.equal(taken.filter(Boolean).length, 3)
  // A minute later the window is clear again.
  assert.equal(await store.hosts.take('api.example.com', now + 60_000, now + 1, 3), true)
})

test('a failed deletion email is retried by the queue, and the retry still has the address', async () => {
  const { cloud, mailer, clock, queue } = scheduledSetup()
  const who = await cloud.principalFromToken((await signUp(cloud, mailer, 'retry@example.com')).token)
  const { dueAt } = await cloud.requestDeletion(who)
  clock.t = dueAt + 1
  await cloud.cron(CRONS.hourly, clock.t)
  const send = mailer.send.bind(mailer)
  mailer.send = async () => {
    throw new Error('provider down')
  }
  // The consumer throws, so index.ts retries the message instead of acking it.
  await assert.rejects(() => cloud.purgeUser(queue[0].userId), /provider down/)
  assert.equal(await cloud.store.workspaces.byId(who.workspace.id), null)
  assert.ok(await cloud.store.users.byId(who.user.id), 'the user row waits for the email')
  mailer.send = send
  assert.equal(await cloud.purgeUser(queue[0].userId), true)
  assert.equal(mailer.sent.at(-1)?.to, 'retry@example.com')
  assert.equal(await cloud.store.users.byId(who.user.id), null)
})

test('the cron route runs every job, old exports and the host window included', async () => {
  const { cloud, mailer, clock, bucket } = scheduledSetup()
  const who = await cloud.principalFromToken((await signUp(cloud, mailer, 'tick@example.com')).token)
  await cloud.exportLink(who)
  assert.equal(await cloud.store.hosts.take('api.example.com', clock.t, clock.t - 59_999, 1), true)
  clock.t += 2 * 86_400_000
  assert.equal(rows(cloud, 'host_hits').length, 1)
  await cloud.tick(clock.t)
  assert.equal(bucket.objects.size, 0)
  assert.equal(rows(cloud, 'host_hits').length, 0)
})

// --- review round 2: one delivery per schedule, backoff on the host that answered ---

test('a schedule delivered twice runs once, while different schedules run side by side', async () => {
  // A D1 that waits on every statement, so the two deliveries overlap as they would on Workers.
  const { store } = testStore(undefined, 10)
  const cloud = new CloudService({ store, masterKey: 'test-master-key', enforcePlans: false })
  const now = Date.parse('2026-06-01T12:00:00Z')
  const [a, b, hourly] = await Promise.all([cloud.cron(CRONS.minute, now), cloud.cron(CRONS.minute, now), cloud.cron(CRONS.hourly, now)])
  assert.deepEqual([a.skipped, b.skipped].sort(), [false, true])
  assert.equal(hourly.skipped, false)
  // The lease is released when the run ends, so the next minute runs.
  assert.equal((await cloud.cron(CRONS.minute, now + 60_000)).skipped, false)
  // A digest delivery that finds the weekly lease held does nothing.
  assert.equal(await store.locks.claim(`cron:${CRONS.weekly}`, Date.now(), Date.now() + 60_000), true)
  assert.deepEqual(await cloud.cron(CRONS.weekly, now), { skipped: true })
})

test('a 429 after a redirect backs off the host that answered, not the saved one', async () => {
  const requested: string[] = []
  const { cloud, mailer, clock } = scheduledSetup(async (input) => {
    const url = new URL(String(input))
    requested.push(url.hostname)
    if (url.hostname === 'api.example.com') return new Response(null, { status: 302, headers: { location: 'https://cdn.example.net/data' } })
    return new Response('slow down', { status: 429 })
  })
  const who = await cloud.principalFromToken((await signUp(cloud, mailer, 'backoff@example.com')).token)
  const { id } = await cloud.createWatch(who, { name: 'r', request: { method: 'GET', url: 'https://api.example.com/r', headers: {} }, every: { value: 1, unit: 'hr' }, ignoreKeys: [] })
  await patchWatch(cloud, who.workspace.id, id, { nextRunAt: clock.t })
  await cloud.runDue(clock.t)
  assert.deepEqual(requested, ['api.example.com', 'cdn.example.net'])
  assert.ok(((await cloud.store.hosts.backoff('cdn.example.net'))?.until ?? 0) > clock.t)
  assert.equal(await cloud.store.hosts.backoff('api.example.com'), null)
  assert.ok((await watchRow(cloud, who.workspace.id, id)).nextRunAt > clock.t)
})

test('asking to delete ends the subscription at period end, pauses watches and alerts, revokes API tokens, and emails the date', async () => {
  const { cloud, mailer, clock, billing } = setup(async () => new Response('{"n":1}', { status: 200, headers: { 'content-type': 'application/json' } }))
  const cancelled: string[] = []
  ;(billing as BillingProvider).cancelAtPeriodEnd = async ({ subscriptionId }) => void cancelled.push(subscriptionId)
  const session = await signUp(cloud, mailer, 'leaving@example.com')
  const who = await cloud.principalFromToken(session.token)
  const bought = { id: 'evt_pro', occurredAt: clock.t, type: 'checkout.completed', workspaceId: who.workspace.id, plan: 'pro', customerId: 'cus_1', subscriptionId: 'sub_1', periodEnd: clock.t + 20 * 86_400_000 }
  await cloud.ingestWebhook(JSON.stringify(bought), await billing.sign(JSON.stringify(bought)))
  const api = await cloud.createToken(who, 'CI')
  await cloud.addChannel(who, { kind: 'email', target: 'alerts@example.com' })
  const watch = await cloud.createWatch(who, { name: 'w', request: { method: 'GET', url: 'https://api.example.com/w', headers: {} }, every: { value: 1, unit: 'hr' }, ignoreKeys: [] })

  await assert.rejects(async () => cloud.requestDeletion(await cloud.principalFromToken(api.token)), /from the dashboard/)
  const { dueAt, subscriptionsEnding } = await cloud.requestDeletion(who)
  assert.equal(dueAt, clock.t + 30 * 86_400_000)
  assert.equal(subscriptionsEnding, 1)
  assert.deepEqual(cancelled, ['sub_1'])
  const notice = mailer.sent.at(-1)!
  assert.equal(notice.to, 'leaving@example.com')
  assert.match(notice.subject, /will be deleted/)
  assert.match(notice.text, /2026-07-01/)
  assert.match(notice.text, /will not renew/)
  assert.match(notice.text, /https:\/\/cloud\.test\/dashboard/)

  // API tokens stop at once; the session that asked can still cancel.
  await assert.rejects(() => cloud.principalFromToken(api.token), /revoked/)
  const still = await cloud.principalFromToken(session.token)
  assert.equal(still.workspace.suspendReason, 'Account deletion requested; cancel the deletion to resume')
  // Watches do not run and send no alerts.
  const sentBefore = mailer.sent.length
  await patchWatch(cloud, who.workspace.id, watch.id, { nextRunAt: clock.t })
  assert.equal(await cloud.runDue(clock.t), 0)
  assert.equal(rows(cloud, 'watch_runs').length, 0)
  assert.equal(mailer.sent.length, sentBefore)
  // Only the owner cancelling resumes it, not an admin.
  await assert.rejects(() => cloud.unsuspend('admin-secret', who.workspace.id), /owner asked to delete/)
  // Asking again keeps the date, sends nothing and does not call billing again.
  const mailsBefore = mailer.sent.length
  assert.equal((await cloud.requestDeletion(still)).dueAt, dueAt)
  assert.deepEqual(cancelled, ['sub_1'])
  assert.equal(mailer.sent.length, mailsBefore)
  // No new tokens while the deletion is pending.
  await assert.rejects(() => cloud.createToken(still, 'again'), /waiting to be deleted/)
  // And no portal that could renew the subscription.
  assert.equal((await cloud.portal(still)).url, 'https://cloud.test/dashboard')

  await cloud.cancelDeletion(still)
  const kept = await cloud.principalFromToken(session.token)
  assert.equal(kept.user.deletion, null)
  assert.equal(kept.workspace.suspendedAt, null)
  await assert.rejects(() => cloud.principalFromToken(api.token), /revoked/)
  await patchWatch(cloud, who.workspace.id, watch.id, { nextRunAt: clock.t })
  assert.equal(await cloud.runDue(clock.t), 1)
  assert.equal(rows(cloud, 'watch_runs').length, 1)
})

test('cancelling a deletion leaves an admin suspension in place', async () => {
  const { cloud, mailer } = setup()
  const session = await signUp(cloud, mailer, 'held@example.com')
  const who = await cloud.principalFromToken(session.token)
  await cloud.suspend('admin-secret', who.workspace.id, 'abuse')
  await cloud.requestDeletion(await cloud.principalFromToken(session.token))
  await cloud.cancelDeletion(await cloud.principalFromToken(session.token))
  const after = await cloud.principalFromToken(session.token)
  assert.ok(after.workspace.suspendedAt)
  assert.equal(after.workspace.suspendReason, 'abuse')
})

test('a billing provider that refuses the cancellation leaves the account as it was', async () => {
  const { cloud, mailer, clock, billing } = setup()
  ;(billing as BillingProvider).cancelAtPeriodEnd = async () => {
    throw new Error('stripe down')
  }
  const session = await signUp(cloud, mailer, 'retry@example.com')
  const who = await cloud.principalFromToken(session.token)
  const bought = { id: 'evt_pro', occurredAt: clock.t, type: 'checkout.completed', workspaceId: who.workspace.id, plan: 'pro', customerId: 'cus_2', subscriptionId: 'sub_2' }
  await cloud.ingestWebhook(JSON.stringify(bought), await billing.sign(JSON.stringify(bought)))
  const api = await cloud.createToken(who, 'CI')
  await assert.rejects(() => cloud.requestDeletion(who), /not scheduled for deletion/)
  const after = await cloud.principalFromToken(session.token)
  assert.equal(after.user.deletion, null)
  assert.equal(after.workspace.suspendedAt, null)
  assert.ok(await cloud.principalFromToken(api.token))
})

test('a held alert is not sent once the account is waiting to be deleted', async () => {
  const { cloud, mailer, clock } = setup()
  const session = await signUp(cloud, mailer, 'quiet@example.com')
  const who = await cloud.principalFromToken(session.token)
  const channel = await cloud.addChannel(who, { kind: 'email', target: 'quiet-alerts@example.com' })
  await cloud.store.held.add({ id: 'hold_1', workspaceId: who.workspace.id, channelId: channel.id, watchId: null, subjectId: null, changeId: null, at: clock.t, notBefore: clock.t, text: 'held' })
  await cloud.requestDeletion(who)
  await cloud.tick(clock.t + 1)
  assert.ok(!mailer.sent.some((mail) => mail.to === 'quiet-alerts@example.com'))
  // Still held: it goes out once the deletion is cancelled.
  await cloud.cancelDeletion(await cloud.principalFromToken(session.token))
  await cloud.tick(clock.t + 120_000)
  assert.equal(mailer.sent.filter((mail) => mail.to === 'quiet-alerts@example.com' && mail.text === 'held').length, 1)
})

test('the export covers every workspace the account owns, with alert channels and rules, and no token secrets', async () => {
  const { cloud, mailer } = setup(async () => new Response(listing('1'), { status: 200 }))
  const session = await signUp(cloud, mailer, 'all@example.com')
  const who = await cloud.principalFromToken(session.token)
  await cloud.addApp(who, 'com.first.app')
  const api = await cloud.createToken(who, 'CI')
  await cloud.addChannel(who, { kind: 'email', target: 'first@example.com' })
  const watch = await cloud.createWatch(who, { name: 'w', request: { method: 'GET', url: 'https://api.example.com/w', headers: {} }, every: { value: 1, unit: 'hr' }, ignoreKeys: [] })
  await cloud.putRule(who, { subject: 'watch', subjectId: watch.id, changeTypes: [] })
  await cloud.store.workspaces.put({ ...who.workspace, id: 'ws_second', name: 'Second' })
  await cloud.store.apps.put({ ...(await cloud.store.apps.list(who.workspace.id))[0], id: 'app_second', workspaceId: 'ws_second', packageName: 'com.second.app' })
  // Someone else's workspace stays out.
  const other = await cloud.principalFromToken((await signUp(cloud, mailer, 'other@example.com')).token)
  await cloud.addApp(other, 'com.other.app')

  const data = (await cloud.exportAccount(who)) as { user: { email: string }; workspaces: { id: string; apps: { packageName: string }[]; alertChannels: unknown[]; alertRules: unknown[]; watches: unknown[]; apiTokens: { prefix: string }[] }[] }
  assert.equal(data.user.email, 'all@example.com')
  assert.deepEqual(data.workspaces.map((workspace) => workspace.id).sort(), [who.workspace.id, 'ws_second'].sort())
  const first = data.workspaces.find((workspace) => workspace.id === who.workspace.id)!
  assert.equal(first.alertChannels.length, 1)
  assert.equal(first.alertRules.length, 1)
  assert.equal(first.watches.length, 1)
  assert.equal(first.apiTokens.length, 1)
  assert.deepEqual(data.workspaces.find((workspace) => workspace.id === 'ws_second')!.apps.map((app) => app.packageName), ['com.second.app'])
  const text = JSON.stringify(data)
  assert.ok(!text.includes('com.other.app'))
  assert.ok(!text.includes(api.token))
  assert.ok(!text.includes('"hash"'))
})

test('Stripe: deletion sets cancel_at_period_end, and a subscription Stripe no longer has is fine', async () => {
  const seen: { url: string; body: string }[] = []
  const config = { secretKey: 'sk_test', webhookSecret: 'whsec', prices: {}, origin: 'https://cloud.test' }
  await stripeCancelAtPeriodEnd(config, { subscriptionId: 'sub_9' }, async (input, init) => {
    seen.push({ url: String(input), body: String(init?.body) })
    return new Response('{"id":"sub_9"}', { status: 200 })
  })
  assert.deepEqual(seen, [{ url: 'https://api.stripe.com/v1/subscriptions/sub_9', body: 'cancel_at_period_end=true' }])
  await stripeCancelAtPeriodEnd(config, { subscriptionId: 'sub_gone' }, async () => new Response('{"error":{"code":"resource_missing","message":"No such subscription"}}', { status: 404 }))
  await assert.rejects(() => stripeCancelAtPeriodEnd(config, { subscriptionId: 'sub_x' }, async () => new Response('{"error":{"message":"card_declined"}}', { status: 402 })), /card_declined/)
})

test('the dashboard schedules a deletion, shows it, and Keep my account cancels it', async () => {
  const { cloud, mailer } = setup()
  const session = await signUp(cloud, mailer, 'web@example.com')
  const cookie = `__Host-sg_session=${session.token}`
  const call = (path: string, init: RequestInit = {}) => handle(new Request(new URL(path, 'https://cloud.test'), init), cloud)
  const scheduled = await call('/account/delete', { method: 'POST', headers: { cookie, origin: 'https://cloud.test' } })
  assert.equal(scheduled.status, 200)
  assert.match(await scheduled.text(), /Keep my account/)
  const pending = (await (await call('/v1/me', { headers: { cookie } })).json()) as { deletionDueAt: number | null }
  assert.equal(new Date(pending.deletionDueAt!).toISOString().slice(0, 10), '2026-07-01')
  const kept = await call('/account/delete/cancel', { method: 'POST', headers: { cookie, origin: 'https://cloud.test' } })
  assert.equal(kept.status, 303)
  assert.equal(kept.headers.get('location'), '/dashboard/account')
  assert.equal((await cloud.principalFromToken(session.token)).user.deletion, null)
  assert.equal(((await (await call('/v1/me', { headers: { cookie } })).json()) as { deletionDueAt: number | null }).deletionDueAt, null)
})

test('a deletion request that stopped part way is finished by asking again, with the same date and no second email', async () => {
  const { cloud, mailer } = setup()
  const session = await signUp(cloud, mailer, 'partial@example.com')
  const who = await cloud.principalFromToken(session.token)
  const api = await cloud.createToken(who, 'CI')
  const tokenRow = (await cloud.store.tokens.list(who.workspace.id))[0]
  const { dueAt } = await cloud.requestDeletion(who)
  // As if the writes after the deletion date failed: token live, workspace running.
  await cloud.store.tokens.put({ ...tokenRow, revokedAt: null })
  const paused = (await cloud.store.workspaces.byId(who.workspace.id))!
  await cloud.store.workspaces.put({ ...paused, suspendedAt: null, suspendReason: null, phonesStoppedAt: null })
  assert.ok(await cloud.principalFromToken(api.token))
  const mails = mailer.sent.length

  const again = await cloud.requestDeletion(await cloud.principalFromToken(session.token))
  assert.equal(again.dueAt, dueAt)
  assert.equal(mailer.sent.length, mails)
  await assert.rejects(() => cloud.principalFromToken(api.token), /revoked/)
  assert.equal((await cloud.store.workspaces.byId(who.workspace.id))!.suspendReason, 'Account deletion requested; cancel the deletion to resume')
})

test('deletion ends a subscription folded back to Free after grace, and the purge ends a renewed one again first', async () => {
  const { cloud, mailer, clock, billing } = setup()
  const ended: string[] = []
  let refuse = false
  ;(billing as BillingProvider).cancelAtPeriodEnd = async ({ subscriptionId }) => {
    if (refuse) throw new Error('stripe down')
    ended.push(subscriptionId)
  }
  const session = await signUp(cloud, mailer, 'grace@example.com')
  const who = await cloud.principalFromToken(session.token)
  const notify = async (notice: Record<string, unknown>) => cloud.ingestWebhook(JSON.stringify(notice), await billing.sign(JSON.stringify(notice)))
  await notify({ id: 'evt_buy', occurredAt: clock.t, type: 'checkout.completed', workspaceId: who.workspace.id, plan: 'pro', customerId: 'cus_g', subscriptionId: 'sub_g' })
  await notify({ id: 'evt_fail', occurredAt: clock.t + 1, type: 'payment.failed', workspaceId: who.workspace.id, subscriptionId: 'sub_g' })
  clock.t += GRACE_MS + 1
  assert.equal((await cloud.entitlements(await cloud.principalFromToken(session.token))).plan, 'free')

  const { dueAt, subscriptionsEnding } = await cloud.requestDeletion(await cloud.principalFromToken(session.token))
  assert.equal(subscriptionsEnding, 1)
  assert.deepEqual(ended, ['sub_g'])

  // The person renewed it somewhere: the purge sets it to end again before erasing anything.
  clock.t = dueAt
  refuse = true
  await assert.rejects(() => cloud.purgeUser(who.user.id), /stripe down/)
  assert.ok(await cloud.store.workspaces.byId(who.workspace.id))
  refuse = false
  assert.equal(await cloud.purgeUser(who.user.id), true)
  assert.deepEqual(ended, ['sub_g', 'sub_g'])
  assert.equal(await cloud.store.workspaces.byId(who.workspace.id), null)
})

test('an admin cannot lift a suspension while the owner is waiting to be deleted, in either order', async () => {
  const { cloud, mailer } = setup()
  // Suspended first, then deletion.
  const first = await signUp(cloud, mailer, 'first@example.com')
  const a = await cloud.principalFromToken(first.token)
  await cloud.suspend('admin-secret', a.workspace.id, 'abuse')
  await cloud.requestDeletion(await cloud.principalFromToken(first.token))
  await assert.rejects(() => cloud.unsuspend('admin-secret', a.workspace.id), /owner asked to delete/)
  // Deletion first, then an admin suspension over it.
  const second = await signUp(cloud, mailer, 'second@example.com')
  const b = await cloud.principalFromToken(second.token)
  await cloud.requestDeletion(b)
  await cloud.suspend('admin-secret', b.workspace.id, 'abuse')
  await assert.rejects(() => cloud.unsuspend('admin-secret', b.workspace.id), /owner asked to delete/)
  assert.ok((await cloud.store.workspaces.byId(b.workspace.id))!.suspendedAt)
  // Once the deletion is cancelled, the admin decides.
  await cloud.cancelDeletion(await cloud.principalFromToken(second.token))
  assert.deepEqual(await cloud.unsuspend('admin-secret', b.workspace.id), { suspended: false })
})

// --- P2-05: checkout, plan change, cancel, invoices ---

/** Records each Stripe call and answers with what the test hands it. */
function stripeApi(answer: (url: string, init?: RequestInit) => unknown) {
  const calls: { url: string; body: URLSearchParams }[] = []
  const fetcher = (async (url: string, init?: RequestInit) => {
    calls.push({ url, body: new URLSearchParams(typeof init?.body === 'string' ? init.body : (init?.body as URLSearchParams | undefined)) })
    const json = answer(url, init)
    return new Response(JSON.stringify(json ?? { error: { message: 'No such checkout session' } }), { status: json ? 200 : 404 })
  }) as typeof fetch
  return { calls, fetcher }
}

const stripeConfig: StripeConfig = { secretKey: 'sk_test_x', webhookSecret: 'whsec', prices: { pro: 'price_pro', team: 'price_team' }, origin: 'https://cloud.test' }

test('Stripe checkout returns to a page that confirms it, and the portal opens on the job asked for', async () => {
  const { calls, fetcher } = stripeApi(() => ({ url: 'https://checkout.stripe.test/s' }))
  await stripeCheckout(stripeConfig, { workspaceId: 'ws_1', plan: 'team', customerId: null, email: 'a@example.com' }, fetcher)
  assert.equal(calls[0].body.get('success_url'), 'https://cloud.test/dashboard/billing/return?session_id={CHECKOUT_SESSION_ID}')
  assert.equal(calls[0].body.get('line_items[0][price]'), 'price_team')
  assert.equal(calls[0].body.get('client_reference_id'), 'ws_1')

  const flows: [string | undefined, string | null][] = [['plan', 'subscription_update'], ['cancel', 'subscription_cancel'], ['payment_method', 'payment_method_update'], ['invoices', null], [undefined, null]]
  for (const [flow, type] of flows) {
    calls.length = 0
    await stripePortal({ ...stripeConfig, portalConfiguration: 'bpc_1' }, { customerId: 'cus_1', subscriptionId: 'sub_1', flow: flow as PortalFlow | undefined }, fetcher)
    const sent = calls[0].body
    assert.equal(calls[0].url, 'https://api.stripe.com/v1/billing_portal/sessions')
    assert.equal(sent.get('customer'), 'cus_1')
    assert.equal(sent.get('configuration'), 'bpc_1')
    assert.equal(sent.get('flow_data[type]'), type, String(flow))
    if (type === 'subscription_update' || type === 'subscription_cancel') assert.equal(sent.get(`flow_data[${type}][subscription]`), 'sub_1')
    if (type) assert.equal(sent.get('flow_data[after_completion][redirect][return_url]'), 'https://cloud.test/dashboard/account')
  }
  // Without a subscription there is nothing to change or cancel: the portal home page opens instead.
  calls.length = 0
  await stripePortal(stripeConfig, { customerId: 'cus_1', subscriptionId: null, flow: 'cancel' }, fetcher)
  assert.equal(calls[0].body.get('flow_data[type]'), null)
})

test('a paid checkout session is read back as a checkout notice; an unpaid one is not', async () => {
  const t = 1_780_000_000
  const session = (status: string, payment: string) => ({
    id: 'cs_test_abc', object: 'checkout.session', created: t, status, payment_status: payment, customer: 'cus_7', client_reference_id: 'ws_7',
    metadata: { workspace_id: 'ws_7', plan: 'pro' },
    subscription: { id: 'sub_7', object: 'subscription', status: 'active', items: { data: [{ current_period_end: t + 30 * 86_400, price: { id: 'price_pro' } }] } },
  })
  let answer = session('complete', 'paid')
  const { calls, fetcher } = stripeApi(() => answer)
  const [notice] = await stripeConfirmCheckout(stripeConfig, 'cs_test_abc', fetcher)
  assert.match(calls[0].url, /\/v1\/checkout\/sessions\/cs_test_abc\?expand\[\]=subscription$/)
  assert.deepEqual(notice, { eventId: 'checkout_return:cs_test_abc', occurredAt: t * 1000, workspaceId: 'ws_7', customerId: 'cus_7', subscriptionId: 'sub_7', type: 'checkout.completed', plan: 'pro', periodEnd: (t + 30 * 86_400) * 1000 })
  // The subscription's price is what was bought, even if the session metadata says otherwise.
  answer = { ...session('complete', 'paid'), metadata: { workspace_id: 'ws_7', plan: 'team' } }
  assert.equal((await stripeConfirmCheckout(stripeConfig, 'cs_test_abc', fetcher, { price_pro: 'pro' }))[0].plan, 'pro')
  answer = session('complete', 'unpaid')
  assert.deepEqual(await stripeConfirmCheckout(stripeConfig, 'cs_test_abc', fetcher), [])
  answer = session('open', 'unpaid')
  assert.deepEqual(await stripeConfirmCheckout(stripeConfig, 'cs_test_abc', fetcher), [])
  await assert.rejects(() => stripeConfirmCheckout(stripeConfig, '../customers/cus_1', fetcher), /not a checkout session/)
})

test('returning from checkout applies the plan at once, only for the workspace that paid', async () => {
  const sessions = new Map<string, BillingNotice[]>()
  const mailer = new Inbox()
  const clock = { t: Date.parse('2026-06-01T12:00:00Z'), now() { return this.t } }
  const cloud = testCloud({
    mailer, clock, masterKey: 'k', origin: 'https://cloud.test', enforcePlans: true,
    billing: {
      checkout: async (input) => ({ url: `https://stripe.test/checkout?plan=${input.plan}` }),
      portal: async (input) => ({ url: `https://stripe.test/portal?flow=${input.flow ?? ''}&sub=${input.subscriptionId}` }),
      parseWebhook: (body, signature) => parseStripeWebhook(body, signature, 'whsec', { price_pro: 'pro', price_team: 'team' }),
      confirmCheckout: async (id) => sessions.get(id) ?? [],
    },
  })
  const buyer = await signUp(cloud, mailer, 'buyer@example.com')
  const other = await signUp(cloud, mailer, 'other@example.com')
  const who = await cloud.principalFromToken(buyer.token)
  const stranger = await cloud.principalFromToken(other.token)
  const notice = (id: string, workspaceId: string): BillingNotice => ({ eventId: `checkout_return:${id}`, occurredAt: clock.t, workspaceId, customerId: 'cus_b', subscriptionId: 'sub_b', type: 'checkout.completed', plan: 'team', periodEnd: clock.t + 30 * 86_400_000 })
  sessions.set('cs_test_b', [notice('cs_test_b', who.workspace.id)])

  // Someone else's session id is refused and changes nothing (X-01).
  await assert.rejects(() => cloud.confirmCheckout(stranger, 'cs_test_b'), (error: Error & { status?: number }) => error.status === 404)
  assert.equal((await cloud.entitlements(stranger)).plan, 'free')
  assert.equal(rows(cloud, 'billing_notices').length, 0)

  // The browser comes back from Stripe: the plan is in force before any webhook.
  const back = await handle(new Request('https://cloud.test/dashboard/billing/return?session_id=cs_test_b', { headers: { cookie: `__Host-sg_session=${buyer.token}` } }), cloud)
  assert.equal(back.status, 303)
  // The Account screen says "updated" for billing=return and "not confirmed yet" for pending (dashboard/src/screens/Account.tsx).
  assert.equal(back.headers.get('location'), '/dashboard/account?billing=return')
  let view = await cloud.entitlements(who)
  assert.equal(view.plan, 'team')
  assert.equal(view.status, 'active')
  // A session Stripe has not confirmed as paid (or a Stripe error) is "pending", never "updated".
  const unpaid = await handle(new Request('https://cloud.test/dashboard/billing/return?session_id=cs_test_unpaid', { headers: { cookie: `__Host-sg_session=${other.token}` } }), cloud)
  assert.equal(unpaid.headers.get('location'), '/dashboard/account?billing=pending')
  assert.equal((await cloud.entitlements(stranger)).plan, 'free')
  // Coming back twice, and the webhook for the same checkout, leave it as it is.
  assert.deepEqual(await cloud.confirmCheckout(who, 'cs_test_b'), { confirmed: true, plan: 'team', status: 'active' })
  const t = Math.floor(clock.t / 1000)
  const hook = await stripeSigned({ id: 'evt_cs_b', type: 'checkout.session.completed', created: t, data: { object: { object: 'checkout.session', customer: 'cus_b', subscription: 'sub_b', client_reference_id: who.workspace.id, metadata: { workspace_id: who.workspace.id, plan: 'team' } } } })
  assert.equal((await cloud.ingestWebhook(hook.body, hook.signature)).applied, 1)
  assert.equal((await cloud.entitlements(who)).plan, 'team')

  // A paying workspace changes plan on its subscription; a second checkout would bill it twice.
  assert.equal((await cloud.checkout(who, 'pro')).url, 'https://stripe.test/portal?flow=plan&sub=sub_b')
  assert.equal((await cloud.portal(who, 'cancel')).url, 'https://stripe.test/portal?flow=cancel&sub=sub_b')
  await assert.rejects(() => cloud.portal(who, 'refund'), /Pick plan, cancel/)
  // A free workspace with no billing account starts a checkout, and has no invoices to open.
  assert.match((await cloud.checkout(stranger, 'pro')).url, /checkout\?plan=pro/)
  await assert.rejects(() => cloud.portal(stranger, 'invoices'), /no billing account yet/)

  // A plan change in the portal swaps the price and keeps the metadata from the first checkout (plan: team).
  const end = t + 30 * 86_400
  const meta = { workspace_id: who.workspace.id, plan: 'team' }
  const sub = (id: string, at: number, price: string, extra: Record<string, unknown> = {}) => stripeSigned({ id, type: 'customer.subscription.updated', created: at, data: { object: { object: 'subscription', id: 'sub_b', customer: 'cus_b', status: 'active', metadata: meta, items: { data: [{ current_period_end: end, price: { id: price } }] }, ...extra } } })
  const switched = await sub('evt_switch', t + 30, 'price_pro')
  await cloud.ingestWebhook(switched.body, switched.signature)
  view = await cloud.entitlements(who)
  assert.equal(view.plan, 'pro')
  assert.equal(view.status, 'active')

  // Canceled in the portal: Stripe keeps the subscription active with cancel_at_period_end until the period ends.
  const canceled = await sub('evt_cancel', t + 60, 'price_pro', { cancel_at_period_end: true, canceled_at: t + 60, cancel_at: end })
  await cloud.ingestWebhook(canceled.body, canceled.signature)
  view = await cloud.entitlements(who)
  assert.equal(view.plan, 'pro')
  assert.equal(view.status, 'canceled')
  assert.equal(view.periodEnd, end * 1000)
  // The Account screen reads this from /v1/me: "Ends <date>" and a Renew plan button.
  const me = (await (await handle(new Request('https://cloud.test/v1/me', { headers: { cookie: `__Host-sg_session=${buyer.token}` } }), cloud)).json()) as { entitlements: { status: string; periodEnd: number } }
  assert.equal(me.entitlements.status, 'canceled')
  assert.equal(me.entitlements.periodEnd, end * 1000)
  // A plan change while the cancel is still scheduled lands, and the cancel date stays.
  const changedWhileEnding = await sub('evt_switch_ending', t + 90, 'price_team', { cancel_at_period_end: true, cancel_at: end })
  await cloud.ingestWebhook(changedWhileEnding.body, changedWhileEnding.signature)
  view = await cloud.entitlements(who)
  assert.equal(view.plan, 'team')
  assert.equal(view.status, 'canceled')
  assert.equal(view.periodEnd, end * 1000)
  // Undoing it in the portal puts it back to a normal renewal.
  const resumed = await sub('evt_resume', t + 120, 'price_team', { cancel_at_period_end: false, cancel_at: null })
  await cloud.ingestWebhook(resumed.body, resumed.signature)
  assert.equal((await cloud.entitlements(who)).status, 'active')
  // Canceled again, it lasts to the period end and not a second longer.
  const again = await sub('evt_cancel_2', t + 180, 'price_team', { cancel_at_period_end: true, cancel_at: end })
  await cloud.ingestWebhook(again.body, again.signature)
  clock.t = end * 1000 - 1
  assert.equal((await cloud.entitlements(who)).plan, 'team')
  clock.t = end * 1000
  assert.equal((await cloud.entitlements(who)).plan, 'free')
})

test('the dashboard buttons open a fresh hosted page each time', async () => {
  const { cloud, mailer } = stripeSetup()
  const session = await signUp(cloud, mailer, 'buttons@example.com')
  const post = (path: string, form: string) => handle(new Request(`https://cloud.test${path}`, { method: 'POST', headers: { cookie: `__Host-sg_session=${session.token}`, 'content-type': 'application/x-www-form-urlencoded' }, body: form }), cloud)
  // A free workspace sees Upgrade to Pro and Upgrade to Team, which post here.
  const me = (await (await handle(new Request('https://cloud.test/v1/me', { headers: { cookie: `__Host-sg_session=${session.token}` } }), cloud)).json()) as { entitlements: { plan: string } }
  assert.equal(me.entitlements.plan, 'free')
  const upgrade = await post('/dashboard/billing/checkout', 'plan=team')
  assert.equal(upgrade.status, 303)
  assert.equal(upgrade.headers.get('location'), 'https://stripe.test/checkout')
  const bad = await post('/dashboard/billing/checkout', 'plan=free')
  assert.equal(bad.status, 400)
})

// --- P2-06: replayed, reordered and overlapping billing webhooks ---

/** A small seeded PRNG (mulberry32), so a failing order can be replayed from its seed. */
function seeded(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const DAY = 86_400_000

/** Full subscription lives: checkout, renewals, a plan change, failures, recovery, cancellation. Times are offsets from the start. */
const LIVES: { name: string; events: (ws: string) => Record<string, unknown>[]; expect: { at: number; plan: string; status: string }[] }[] = [
  {
    name: 'checkout, renew, upgrade, fail, recover, fail, cancel',
    // Checks run after every event has arrived. A cancel during grace ends the grace; the plan runs to the period end.
    events: (ws) => [
      { id: 'evt_1', occurredAt: 0, type: 'checkout.completed', workspaceId: ws, customerId: 'cus_a', subscriptionId: 'sub_a', plan: 'pro', periodEnd: 30 * DAY },
      { id: 'evt_2', occurredAt: 30 * DAY, type: 'payment.recovered', workspaceId: ws, customerId: 'cus_a', subscriptionId: 'sub_a', periodEnd: 60 * DAY },
      { id: 'evt_3', occurredAt: 40 * DAY, type: 'plan.changed', workspaceId: ws, customerId: 'cus_a', subscriptionId: 'sub_a', plan: 'team', periodEnd: 60 * DAY },
      { id: 'evt_4', occurredAt: 60 * DAY, type: 'payment.failed', workspaceId: ws, customerId: 'cus_a', subscriptionId: 'sub_a' },
      // Stripe's retry and the past_due update that follow keep the first grace window.
      { id: 'evt_5', occurredAt: 63 * DAY, type: 'payment.failed', workspaceId: ws, customerId: 'cus_a', subscriptionId: 'sub_a' },
      { id: 'evt_6', occurredAt: 65 * DAY, type: 'payment.recovered', workspaceId: ws, customerId: 'cus_a', subscriptionId: 'sub_a', periodEnd: 90 * DAY },
      { id: 'evt_7', occurredAt: 90 * DAY, type: 'payment.failed', workspaceId: ws, customerId: 'cus_a', subscriptionId: 'sub_a' },
      { id: 'evt_8', occurredAt: 92 * DAY, type: 'subscription.canceled', workspaceId: ws, customerId: 'cus_a', subscriptionId: 'sub_a', periodEnd: 92 * DAY },
    ],
    expect: [
      { at: 91 * DAY, plan: 'team', status: 'canceled' },
      { at: 92 * DAY, plan: 'free', status: 'active' },
    ],
  },
  {
    name: 'checkout, renew, fail, and the grace runs out',
    events: (ws) => [
      { id: 'evt_1', occurredAt: 0, type: 'checkout.completed', workspaceId: ws, customerId: 'cus_b', subscriptionId: 'sub_b', plan: 'pro', periodEnd: 30 * DAY },
      { id: 'evt_2', occurredAt: 30 * DAY, type: 'payment.recovered', workspaceId: ws, customerId: 'cus_b', subscriptionId: 'sub_b', periodEnd: 60 * DAY },
      { id: 'evt_3', occurredAt: 60 * DAY, type: 'payment.failed', workspaceId: ws, customerId: 'cus_b', subscriptionId: 'sub_b' },
      { id: 'evt_4', occurredAt: 62 * DAY, type: 'payment.failed', workspaceId: ws, customerId: 'cus_b', subscriptionId: 'sub_b' },
    ],
    expect: [
      { at: 67 * DAY - 1, plan: 'pro', status: 'grace' },
      { at: 67 * DAY, plan: 'free', status: 'active' },
    ],
  },
  {
    name: 'checkout, fail, recover, upgrade on a new subscription id',
    events: (ws) => [
      { id: 'evt_1', occurredAt: 0, type: 'checkout.completed', workspaceId: ws, customerId: 'cus_c', subscriptionId: 'sub_c1', plan: 'pro', periodEnd: 30 * DAY },
      { id: 'evt_2', occurredAt: 30 * DAY, type: 'payment.failed', workspaceId: ws, customerId: 'cus_c', subscriptionId: 'sub_c1' },
      { id: 'evt_3', occurredAt: 33 * DAY, type: 'payment.recovered', workspaceId: ws, customerId: 'cus_c', subscriptionId: 'sub_c1', periodEnd: 60 * DAY },
      { id: 'evt_4', occurredAt: 45 * DAY, type: 'checkout.completed', workspaceId: ws, customerId: 'cus_c', subscriptionId: 'sub_c2', plan: 'team', periodEnd: 75 * DAY },
    ],
    expect: [
      { at: 50 * DAY, plan: 'team', status: 'active' },
      // Recovered and then re-bought: no grace is left to run out.
      { at: 74 * DAY, plan: 'team', status: 'active' },
    ],
  },
]

/** Delivers a life's events in the given order to a fresh service, then reads the plan and the stored workspace at each check time. */
async function deliver(life: (typeof LIVES)[number], order: (events: Record<string, unknown>[]) => Record<string, unknown>[]) {
  const { cloud, mailer, clock, billing } = setup()
  const session = await signUp(cloud, mailer, 'life@example.com')
  const who = await cloud.principalFromToken(session.token)
  const start = clock.t
  const events = life.events(who.workspace.id).map((event) => ({
    ...event,
    occurredAt: start + (event.occurredAt as number),
    ...(typeof event.periodEnd === 'number' ? { periodEnd: start + event.periodEnd } : {}),
  }))
  let applied = 0
  for (const event of order(events)) {
    const body = JSON.stringify(event)
    applied += (await cloud.ingestWebhook(body, await billing.sign(body))).applied
  }
  const seen = []
  for (const check of life.expect) {
    clock.t = start + check.at
    const view = await cloud.entitlements(who)
    const row = await cloud.store.workspaces.byId(who.workspace.id)
    seen.push({ plan: view.plan, status: view.status, periodEnd: view.periodEnd, graceUntil: view.graceUntil, row: [row?.appliedPlan, row?.customerId, row?.subscriptionId] })
  }
  return { applied, seen, stored: rows(cloud, 'billing_notices').length, start }
}

test('replayed and shuffled webhooks over whole subscription lives leave the same plan as in-order delivery', async () => {
  for (const life of LIVES) {
    const inOrder = await deliver(life, (events) => events)
    assert.equal(inOrder.applied, life.events('ws').length, life.name)
    assert.deepEqual(
      inOrder.seen.map(({ plan, status }) => ({ plan, status })),
      life.expect.map(({ plan, status }) => ({ plan, status })),
      life.name,
    )
    for (let seed = 1; seed <= 12; seed++) {
      const random = seeded(seed * 7919 + life.name.length)
      const shuffled = await deliver(life, (events) => {
        // Every event at least once, some two or three times, in a random order.
        const copies = events.flatMap((event) => Array.from({ length: 1 + Math.floor(random() * 3) }, () => event))
        for (let i = copies.length - 1; i > 0; i--) {
          const j = Math.floor(random() * (i + 1))
          ;[copies[i], copies[j]] = [copies[j], copies[i]]
        }
        return copies
      })
      assert.equal(shuffled.applied, inOrder.applied, `${life.name}, seed ${seed}: each event applies once`)
      assert.equal(shuffled.stored, inOrder.stored, `${life.name}, seed ${seed}`)
      assert.deepEqual(shuffled.seen, inOrder.seen, `${life.name}, seed ${seed}`)
    }
  }
})

test('two overlapping deliveries of one webhook apply it once', async () => {
  const { cloud, mailer } = slowSetup()
  const billing = new HmacBilling(SECRET)
  const raced = new CloudService({ store: cloud.store, mailer, masterKey: 'test-master-key', origin: 'https://cloud.test', billing, enforcePlans: true, auth: cloud.auth ?? undefined })
  const session = await signUp(raced, mailer, 'race-pay@example.com')
  const who = await raced.principalFromToken(session.token)
  const body = JSON.stringify({ id: 'evt_race', occurredAt: Date.now(), type: 'checkout.completed', workspaceId: who.workspace.id, customerId: 'cus_r', subscriptionId: 'sub_r', plan: 'pro', periodEnd: Date.now() + 30 * DAY })
  const signature = await billing.sign(body)
  const results = await Promise.all([raced.ingestWebhook(body, signature), raced.ingestWebhook(body, signature)])
  assert.deepEqual(results.map((result) => result.applied).sort(), [0, 1])
  assert.deepEqual(results.map((result) => result.ignored).sort(), [0, 1])
  assert.equal((await raced.entitlements(who)).plan, 'pro')
})

test('the cron tick drops a workspace to Free when its grace runs out, with no request from the user', async () => {
  const { cloud, mailer, clock, billing } = setup()
  const session = await signUp(cloud, mailer, 'tick-grace@example.com')
  const who = await cloud.principalFromToken(session.token)
  const send = async (event: Record<string, unknown>) => {
    const body = JSON.stringify(event)
    await cloud.ingestWebhook(body, await billing.sign(body))
  }
  await send({ id: 'evt_buy', occurredAt: clock.t, type: 'checkout.completed', workspaceId: who.workspace.id, customerId: 'cus_t', subscriptionId: 'sub_t', plan: 'pro', periodEnd: clock.t + 30 * DAY })
  const failedAt = clock.t + 30 * DAY
  await send({ id: 'evt_fail', occurredAt: failedAt, type: 'payment.failed', workspaceId: who.workspace.id, customerId: 'cus_t' })
  assert.equal((await cloud.store.workspaces.byId(who.workspace.id))?.appliedPlan, 'pro')
  clock.t = failedAt + GRACE_MS - 1
  await cloud.tick(clock.t)
  assert.equal((await cloud.store.workspaces.byId(who.workspace.id))?.appliedPlan, 'pro')
  clock.t = failedAt + GRACE_MS
  await cloud.tick(clock.t)
  // Nobody read entitlements: the scheduled reconcile wrote Free on its own.
  assert.equal((await cloud.store.workspaces.byId(who.workspace.id))?.appliedPlan, 'free')
})

// --- P2-01: sign-in through thecurio-auth ---

test('a new user goes from the sign-in page to the dashboard in a few requests', async () => {
  const { cloud, mailer } = setup()
  const call: Call = (path, init) => handle(new Request(`https://cloud.test${path}`, init), cloud)
  const started = Date.now()
  const page = await (await call('/login')).text()
  assert.match(page, /Email me a sign-in link/)
  assert.match(page, /Continue with Google/)
  // One form: the email button posts to /login, Google to /auth/google without the email field's check.
  assert.match(page, /<form class="signin-form" method="post" action="\/login"/)
  assert.match(page, /formaction="\/auth\/google" formnovalidate>Continue with Google/)
  assert.doesNotMatch(page, /GitHub/i)
  const sent = await call('/login', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://cloud.test' }, body: new URLSearchParams({ email: 'new@example.com', accept: 'yes', ...legal }).toString() })
  assert.equal(sent.status, 200)
  assert.match(mailer.sent[0].subject, /Create your Sideglass Cloud account/)
  assert.match(linkIn(mailer.sent[0]), /^https:\/\/cloud\.test\/auth\/magic#token=[0-9a-f]+$/)
  const opened = await openLink(call, linkIn(mailer.sent[0]), { cookie: (sent.headers.get('set-cookie') ?? '').split(';')[0] })
  assert.equal(opened.next, '/dashboard')
  const dashboard = await handle(new Request(`https://cloud.test${opened.next}`, { headers: { cookie: opened.cookie } }), cloud, assets)
  assert.equal(dashboard.status, 200)
  assert.ok(Date.now() - started < 60_000, 'well inside the one-minute target')
  const me = (await (await call('/v1/me', { headers: { cookie: opened.cookie } })).json()) as { email: string; workspaceId: string }
  assert.equal(me.email, 'new@example.com')
  assert.equal((await cloud.store.workspaces.byId(me.workspaceId))?.name, 'Personal')
})

test('Google goes through auth.kwiktwik.com and comes back with a code in the fragment', async () => {
  const { cloud, auth } = setup()
  const call: Call = (path, init) => handle(new Request(`https://cloud.test${path}`, init), cloud)
  const started = await call('/auth/google', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://cloud.test' }, body: new URLSearchParams({ accept: 'yes', ...legal, next: '/dashboard/watches' }).toString() })
  assert.equal(started.status, 303)
  const google = new URL(started.headers.get('location') ?? '')
  assert.equal(google.origin + google.pathname, 'https://auth.kwiktwik.com/google/start')
  assert.equal(google.searchParams.get('app'), 'sideglass')
  assert.equal(google.searchParams.get('return'), 'https://cloud.test/auth/callback')
  const signup = (started.headers.get('set-cookie') ?? '').split(';')[0]
  // auth.kwiktwik.com sends the browser back to /auth/callback#thecurio_code=…
  const back = await openLink(call, `https://cloud.test/auth/callback#thecurio_code=${auth.googleCode('ada@example.com', 'Ada')}`, { cookie: signup })
  assert.equal(back.status, 200)
  assert.equal(back.next, '/dashboard/watches')
  assert.equal((await cloud.principalFromToken(back.cookie.split('=').slice(1).join('='))).user.name, 'Ada')
  // No Google OAuth client lives here: the worker only ever called auth.
  assert.deepEqual([...new Set(auth.calls)].sort(), ['openSession:web', 'readSession', 'refreshSession'].filter((call) => auth.calls.includes(call)).sort())
  const script = await call('/assets/signin.js')
  assert.match(script.headers.get('content-type') ?? '', /javascript/)
  const js = await script.text()
  assert.match(js, /history\.replaceState\(null, '', location\.pathname\)/)
  assert.match(js, /thecurio_code/)
  assert.match(js, /next\.origin === location\.origin/)
})

test('sign-out revokes the thecurio-auth session; a near-expiry session is slid', async () => {
  const { cloud, mailer, auth, clock } = setup()
  const call: Call = (path, init) => handle(new Request(`https://cloud.test${path}`, init), cloud)
  const session = await signUp(cloud, mailer, 'out@example.com')
  const cookie = `__Host-sg_session=${session.token}`
  assert.equal((await call('/v1/me', { headers: { cookie } })).status, 200)
  assert.equal(auth.calls.includes('refreshSession'), false, 'a fresh session is not refreshed')
  clock.t += 20 * 86_400_000
  const slid = await handle(new Request('https://cloud.test/dashboard', { headers: { cookie } }), cloud, assets)
  assert.equal(slid.status, 200)
  assert.match(slid.headers.get('set-cookie') ?? '', /^__Host-sg_session=.*Max-Age=\d+/)
  assert.ok(auth.calls.includes('refreshSession'))
  const out = await call('/logout', { method: 'POST', headers: { cookie, origin: 'https://cloud.test' } })
  assert.equal(out.status, 303)
  assert.match(out.headers.get('set-cookie') ?? '', /^__Host-sg_session=; .*Max-Age=0/)
  assert.ok(auth.calls.includes('revokeSession'))
  assert.equal((await call('/v1/me', { headers: { cookie } })).status, 401)
})

test('a next path that would leave the site is replaced by /dashboard', async () => {
  const offsite = ['/\t/evil.example/phish', '/\n/evil.example', '/\r/evil.example', '//evil.example', '///evil.example', '/\\evil.example', 'https://evil.example', '/.//evil.example/phish', '/%2e//evil.example/phish', '/foo/..//evil.example/phish']
  for (const next of offsite) {
    const safe = safeNext(next)
    assert.equal(new URL(safe, 'https://cloud.test/auth/magic').origin, 'https://cloud.test', JSON.stringify(next))
    assert.ok(!safe.startsWith('//'), safe)
  }
  assert.equal(safeNext('/dashboard/watches?tab=1'), '/dashboard/watches?tab=1')
  // Through the whole flow too: a link asked for with a bad next lands on the site.
  const { cloud, mailer } = setup()
  const call: Call = (path, init) => handle(new Request(`https://cloud.test${path}`, init), cloud)
  await cloud.requestMagicLink({ email: 'next@example.com', legal, next: '/.//evil.example/phish' })
  const opened = await openLink(call, linkIn(mailer.sent[0]))
  assert.equal(opened.next, '/welcome?next=%2Fdashboard')
})

test('another site cannot sign a visitor in or act with their cookie', async () => {
  const { cloud, mailer } = setup()
  const call: Call = (path, init) => handle(new Request(`https://cloud.test${path}`, init), cloud)
  // Login CSRF: posting the attacker's own link token from another page.
  await cloud.requestMagicLink({ email: 'attacker@example.com', legal })
  const token = new URLSearchParams(new URL(linkIn(mailer.sent.at(-1))).hash.slice(1)).get('token') ?? ''
  const post = (headers: Record<string, string>) => call('/auth/session', { method: 'POST', headers, body: JSON.stringify({ credential: { provider: 'email', token } }) })
  const attempts: Record<string, string>[] = [
    { 'content-type': 'text/plain', origin: 'https://evil.example' },
    { 'content-type': 'application/json', origin: 'https://evil.example' },
    { 'content-type': 'text/plain', 'sec-fetch-site': 'cross-site' },
    { 'content-type': 'text/plain' },
  ]
  for (const headers of attempts) {
    const res = await post(headers)
    assert.ok(res.status === 403 || res.status === 415, `${JSON.stringify(headers)} answered ${res.status}`)
    assert.equal(res.headers.get('set-cookie'), null)
  }
  assert.equal((await post({ 'content-type': 'application/json', origin: 'https://cloud.test' })).status, 200, 'the link was not used up')
  // CSRF with the visitor's cookie.
  const victim = await signUp(cloud, mailer, 'victim@example.com')
  const cookie = `__Host-sg_session=${victim.token}`
  const form = { 'content-type': 'application/x-www-form-urlencoded', cookie }
  assert.equal((await call('/dashboard/tokens', { method: 'POST', headers: { ...form, origin: 'https://evil.example' }, body: 'name=stolen' })).status, 403)
  assert.equal((await call('/dashboard/tokens', { method: 'POST', headers: { ...form, 'sec-fetch-site': 'cross-site' }, body: 'name=stolen' })).status, 403)
  const who = await cloud.principalFromToken(victim.token)
  assert.equal((await cloud.listTokens(who)).length, 0)
  // Bearer API calls carry no cookie: no Origin rule.
  const api = await cloud.createToken(who, 'ci')
  assert.equal((await call('/v1/workspaces/current/tokens', { headers: { authorization: `Bearer ${api.token}`, origin: 'https://ci.example' } })).status, 200)
  // Plain http (wrangler dev): no __Host- prefix, no Secure.
  await cloud.requestMagicLink({ email: 'dev@example.com', legal })
  const devToken = new URLSearchParams(new URL(linkIn(mailer.sent.at(-1))).hash.slice(1)).get('token')
  const local = await handle(new Request('http://localhost:8787/auth/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ credential: { provider: 'email', token: devToken } }) }), cloud)
  const setCookie = local.headers.getSetCookie().join('\n')
  assert.match(setCookie, /^sg_session=/m)
  assert.doesNotMatch(setCookie.split('\n')[0], /Secure/)
})

test('without thecurio-auth there is no sign-in, and no GitHub anywhere', async () => {
  const { store } = testStore()
  const bare = new CloudService({ store, mailer: new Inbox(), masterKey: 'k', origin: 'https://cloud.test' })
  const page = await (await handle(new Request('https://cloud.test/login'), bare)).text()
  assert.doesNotMatch(page, /Continue with Google|Email me a sign-in link/)
  assert.match(page, /not set up/)
  await assert.rejects(() => bare.requestMagicLink({ email: 'a@example.com', legal }), (error: Error & { status?: number }) => error.status === 503)
  assert.equal((await handle(new Request('https://cloud.test/auth/google', { method: 'POST' }), bare)).status, 503)
  assert.ok(!app.routes.some((route) => /github|oauth/i.test(route.path)))
})

/**
 * X-01: every route of the Worker, and how it is kept to one workspace. A route that is not listed fails the
 * first assertion, so a new route cannot ship without saying how it is isolated.
 * - public: no account (sign-in itself, policies, the share link whose id is its key)
 * - admin / system: the admin token, the billing signature, the cron secret or a signed export link
 * - signed-in: the caller's own account or the workspace of its session or token
 * - by-id: names an object by id; run below as workspace B with workspace A's ids
 */
type Isolation = 'public' | 'admin' | 'system' | 'signed-in' | { byId: 'watch' | 'token' | 'channel' | 'app' | 'rule' | 'uiSnapshot' | 'flow'; form?: true }
const ROUTES: Record<string, Isolation> = {
  'GET /': 'public',
  'GET /login': 'public',
  'POST /login': 'public',
  'POST /auth/google': 'public',
  'GET /auth/magic': 'public',
  'GET /auth/callback': 'public',
  'GET /assets/signin.js': 'public',
  'POST /auth/session': 'public',
  'GET /welcome': 'public',
  // Needs the thecurio-auth session cookie; makes only that person's account.
  'POST /welcome': 'public',
  'GET /device': 'public',
  'POST /device/approve': 'public',
  'POST /logout': 'public',
  'GET /legal/terms': 'public',
  'GET /.well-known/sideglass-phone-keys.json': 'public',
  // The lab's heartbeat: the signed phone token is the credential (see the phone heartbeat test).
  'POST /cloud/heartbeat': 'public',
  // Flow replay on a lab: the runner key, then the run's phone token (see the flow runner tests).
  'POST /cloud/flows': 'public',
  'POST /cloud/flow-runs/claim': 'public',
  'POST /cloud/flow-runs/:id/snapshot': 'public',
  'PUT /cloud/flow-runs/:id/shots/:sha256': 'public',
  'POST /cloud/flow-runs/:id/token': 'public',
  'GET /cloud/flow-runs/:id/build': 'public',
  'POST /cloud/flow-runs/:id/finish': 'public',
  'GET /legal/privacy': 'public',
  'GET /legal/acceptable-use': 'public',
  'GET /s/:id': 'public',
  'POST /v1/auth/magic-link': 'public',
  'POST /v1/auth/device': 'public',
  'POST /v1/auth/device/token': 'public',
  'POST /v1/auth/device/approve': 'public',
  'POST /v1/auth/sign-out': 'public',
  'POST /v1/block-requests': 'public',
  // The empty admin sign-in form; everything behind it needs the admin token.
  'GET /admin': 'public',
  'POST /admin/lookup': 'admin',
  'POST /admin/suspend': 'admin',
  'POST /admin/unsuspend': 'admin',
  'GET /v1/admin/workspaces': 'admin',
  'POST /v1/admin/workspaces/:id/suspend': 'admin',
  'POST /v1/admin/workspaces/:id/unsuspend': 'admin',
  'GET /v1/admin/audit': 'admin',
  'GET /v1/admin/plans': 'admin',
  'PUT /v1/admin/plans': 'admin',
  'PUT /v1/admin/sdk-fingerprints': 'admin',
  'POST /v1/admin/block-hosts': 'admin',
  'GET /v1/admin/block-requests': 'admin',
  'ALL /v1/admin/*': 'admin',
  'POST /v1/billing/webhook': 'system',
  'POST /v1/cron/tick': 'system',
  'GET /v1/exports/:workspace/:file': 'system',
  'GET /v1/me': 'signed-in',
  'POST /v1/auth/web-link': 'signed-in',
  // The dashboard shell (index.html from ASSETS) for every /dashboard page; the data comes from /v1.
  'GET /dashboard': 'signed-in',
  'GET /dashboard/*': 'signed-in',
  'POST /dashboard/legal': 'signed-in',
  'POST /dashboard/channels': 'signed-in',
  'POST /dashboard/tokens': 'signed-in',
  'GET /account/export': 'signed-in',
  'POST /account/delete': 'signed-in',
  'POST /account/delete/cancel': 'signed-in',
  'POST /v1/account/deletion': 'signed-in',
  'DELETE /v1/account/deletion': 'signed-in',
  'GET /v1/account/export': 'signed-in',
  'POST /v1/account/legal': 'signed-in',
  'GET /v1/workspaces/current/entitlements': 'signed-in',
  'GET /v1/workspaces/current/tokens': 'signed-in',
  'POST /v1/workspaces/current/tokens': 'signed-in',
  'POST /v1/workspaces/current/billing/checkout': 'signed-in',
  'POST /v1/workspaces/current/billing/portal': 'signed-in',
  // P2-05: a checkout session id is checked against the caller's workspace (see the checkout-return test).
  'POST /v1/workspaces/current/billing/confirm': 'signed-in',
  'GET /dashboard/billing/return': 'signed-in',
  'POST /dashboard/billing': 'signed-in',
  'POST /dashboard/billing/checkout': 'signed-in',
  'GET /v1/workspaces/current/capacity': 'signed-in',
  'POST /v1/workspaces/current/capacity': 'signed-in',
  'GET /v1/workspaces/current/apps': 'signed-in',
  'POST /v1/workspaces/current/apps': 'signed-in',
  'POST /v1/workspaces/current/analyses': 'signed-in',
  'GET /v1/workspaces/current/analyses': 'signed-in',
  'GET /v1/workspaces/current/watches': 'signed-in',
  'POST /v1/workspaces/current/watches': 'signed-in',
  'GET /v1/workspaces/current/exits': 'signed-in',
  'GET /v1/workspaces/current/changes': 'signed-in',
  'GET /v1/workspaces/current/overview': 'signed-in',
  'GET /v1/workspaces/current/board': 'signed-in',
  // ?subject=watch|app&id= filters inside the caller's workspace; another workspace's id finds nothing (below).
  'GET /v1/workspaces/current/feed': 'signed-in',
  'GET /v1/workspaces/current/alerts': 'signed-in',
  'GET /v1/workspaces/current/channels': 'signed-in',
  'POST /v1/workspaces/current/channels': 'signed-in',
  'GET /v1/workspaces/current/rules': 'signed-in',
  'PUT /v1/workspaces/current/rules': 'signed-in',
  'POST /v1/workspaces/current/shares': 'signed-in',
  // Phones are reached by session id, scoped to the caller's workspace in the store; see the phone test for B on A's id.
  'POST /v1/workspaces/current/phones': 'signed-in',
  'POST /v1/workspaces/current/phones/:id/refresh': 'signed-in',
  'DELETE /v1/workspaces/current/phones/:id': 'signed-in',
  'DELETE /v1/workspaces/current/tokens/:id': { byId: 'token' },
  'GET /v1/workspaces/current/apps/:id': { byId: 'app' },
  'GET /v1/workspaces/current/watches/:id': { byId: 'watch' },
  'PATCH /v1/workspaces/current/watches/:id': { byId: 'watch' },
  'DELETE /v1/workspaces/current/watches/:id': { byId: 'watch' },
  'POST /v1/workspaces/current/watches/:id/resume': { byId: 'watch' },
  'GET /v1/workspaces/current/watches/:id/runs': { byId: 'watch' },
  'GET /v1/workspaces/current/watches/:id/snapshots': { byId: 'watch' },
  'GET /v1/workspaces/current/watches/:id/compare': { byId: 'watch' },
  'POST /v1/workspaces/current/watches/:id/baseline': { byId: 'watch' },
  'PUT /v1/workspaces/current/watches/:id/country': { byId: 'watch' },
  // B's own watch with A's app id is refused too (see the app-link test).
  'PUT /v1/workspaces/current/watches/:id/app': { byId: 'watch' },
  'POST /v1/workspaces/current/watches/:id/compare': { byId: 'watch' },
  'DELETE /v1/workspaces/current/channels/:id': { byId: 'channel' },
  'DELETE /v1/workspaces/current/rules/:id': { byId: 'rule' },
  'POST /v1/workspaces/current/channels/:id/test': { byId: 'channel' },
  'POST /v1/workspaces/current/channels/:id/secret': { byId: 'channel' },
  // UI snapshots (KWIK-1295). The list filters inside the caller's workspace; compare looks both ids up there (B on A's ids below).
  'GET /v1/workspaces/current/flows': 'signed-in',
  'POST /v1/workspaces/current/flows': 'signed-in',
  'GET /v1/workspaces/current/flows/:id': { byId: 'flow' },
  'PUT /v1/workspaces/current/flows/:id': { byId: 'flow' },
  'PUT /v1/workspaces/current/flows/:id/schedule': { byId: 'flow' },
  'POST /v1/workspaces/current/flows/:id/runs': { byId: 'flow' },
  'GET /v1/workspaces/current/flows/:id/runs': { byId: 'flow' },
  'GET /v1/workspaces/current/flows/:id/runs/:run': { byId: 'flow' },
  'DELETE /v1/workspaces/current/flows/:id': { byId: 'flow' },
  'POST /v1/workspaces/current/ui-snapshots': 'signed-in',
  // CI check (P4-25): the baseline is per workspace, package and flow; the check looks the run id up in the caller's workspace.
  'GET /v1/workspaces/current/ci/baseline': 'signed-in',
  'PUT /v1/workspaces/current/ci/baseline': 'signed-in',
  'POST /v1/workspaces/current/ci/check': 'signed-in',
  'GET /v1/workspaces/current/ui-snapshots': 'signed-in',
  'GET /v1/workspaces/current/ui-snapshots/compare': 'signed-in',
  'GET /v1/workspaces/current/ui-snapshots/:id': { byId: 'uiSnapshot' },
  'DELETE /v1/workspaces/current/ui-snapshots/:id': { byId: 'uiSnapshot' },
  'PUT /v1/workspaces/current/ui-snapshots/:id/shots/:sha256': { byId: 'uiSnapshot' },
  'GET /v1/workspaces/current/ui-snapshots/:id/shots/:sha256': { byId: 'uiSnapshot' },
  'POST /dashboard/channels/remove': { byId: 'channel', form: true },
  'POST /dashboard/channels/test': { byId: 'channel', form: true },
  'POST /dashboard/tokens/revoke': { byId: 'token', form: true },
}

test('X-01: every route is listed, needs its credential, and workspace B cannot reach workspace A by id', async () => {
  const served = [...new Set(app.routes.map((route) => `${route.method} ${route.path}`))].filter((route) => route !== 'ALL /*').sort()
  assert.deepEqual(served, Object.keys(ROUTES).sort(), 'list each new route in ROUTES with how it is isolated')

  const bucket = new MemoryBucket({ now: () => Date.now() })
  const { cloud, mailer } = setup(
    async (url) => {
      if (String(url).includes('play.google.com')) return new Response(listing('1.0.0'), { status: 200 })
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
    },
    100,
    undefined,
    { bucket },
  )
  const call: Call = (path, init) => handle(new Request(`https://cloud.test${path}`, init), cloud)
  let shot = 'x'
  const concrete = (route: string, id: string) => route.replace(':id', id).replace(':sha256', shot).replace(':workspace', 'ws_x').replace(':file', 'f.json')

  for (const [route, rule] of Object.entries(ROUTES)) {
    if (rule === 'public' || route.startsWith('ALL ')) continue
    const [method, path] = route.split(' ')
    const res = await call(concrete(path, 'x_1'), { method, headers: { 'content-type': 'application/json' }, body: method === 'GET' ? undefined : '{}' })
    const toLogin = res.status === 303 && (res.headers.get('location') ?? '').startsWith('/login')
    assert.ok(res.status >= 400 || toLogin, `${route} answered ${res.status} without credentials`)
  }

  const a = await signUp(cloud, mailer, 'alice@a.example')
  const b = await signUp(cloud, mailer, 'bob@b.example')
  const whoA = await cloud.principalFromToken(a.token)
  assert.notEqual(whoA.workspace.id, b.workspaceId)
  const ids = {
    watch: (await cloud.createWatch(whoA, { name: 'alice-watch', request: { method: 'GET', url: 'https://api.example.com/a', headers: {} }, every: { value: 1, unit: 'hr' }, ignoreKeys: [] })).id,
    token: (await cloud.createToken(whoA, 'alice-token')).id,
    channel: (await cloud.addChannel(whoA, { kind: 'email', target: 'alice-alerts@a.example' })).id,
    app: (await cloud.addApp(whoA, 'com.demo.app')).id,
    rule: '',
    uiSnapshot: '',
    flow: '',
  }
  ids.rule = (await cloud.putRule(whoA, { subject: 'watch', subjectId: ids.watch, minSeverity: 'high' })).id
  ids.flow = (await cloud.createFlow(whoA, { flow: FLOW })).id
  const shotA = png('alice-home')
  ids.uiSnapshot = (await cloud.uploadUiSnapshot(whoA, uiBody(uiSnap('1.0.0', { packageName: 'com.demo.app', screens: [uiScreen('home', { shot: shotA })] })))).id
  await cloud.putUiShot(whoA, ids.uiSnapshot, sha(shotA), shotA)
  shot = sha(shotA)
  const aToken = await cloud.createToken(whoA, 'alice-check')
  const cookieB = `__Host-sg_session=${b.token}`

  for (const [route, rule] of Object.entries(ROUTES)) {
    if (typeof rule !== 'object') continue
    const [method, path] = route.split(' ')
    const id = ids[rule.byId]
    const res = rule.form
      ? await call(path, { method, headers: { cookie: cookieB, origin: 'https://cloud.test', 'content-type': 'application/x-www-form-urlencoded' }, body: `id=${id}` })
      : await call(concrete(path, id), { method, headers: { cookie: cookieB, origin: 'https://cloud.test', 'content-type': 'application/json' }, body: method === 'GET' ? undefined : '{}' })
    const text = await res.text()
    if (!rule.form) assert.ok(res.status >= 400, `${route} as B on A's ${rule.byId} answered ${res.status}`)
    for (const secret of ['alice-watch', 'alice-token', 'alice-alerts', 'com.demo.app']) assert.ok(!text.includes(secret), `${route} showed A's ${secret} to B`)
  }

  // The dashboard's reads, as B with A's ids: the feed filter finds nothing, the summaries hold only B's own.
  const asB = async (path: string) => (await call(path, { headers: { cookie: cookieB } })).text()
  for (const path of [`/v1/workspaces/current/feed?subject=watch&id=${ids.watch}`, `/v1/workspaces/current/feed?subject=app&id=${ids.app}`, '/v1/workspaces/current/feed', '/v1/workspaces/current/board', '/v1/workspaces/current/overview', '/v1/workspaces/current/alerts']) {
    const text = await asB(path)
    for (const secret of ['alice-watch', 'alice-alerts', 'com.demo.app']) assert.ok(!text.includes(secret), `${path} showed A's ${secret} to B`)
  }
  assert.deepEqual(JSON.parse(await asB(`/v1/workspaces/current/feed?subject=app&id=${ids.app}`)), { changes: [], next: null })
  // The app page is the dashboard shell; its data is the app read above, which answers B with a 404.
  assert.equal(await asB(`/dashboard/apps/${ids.app}`), await asB('/dashboard/apps'))
  assert.equal((await call(`/v1/workspaces/current/apps/${ids.app}`, { headers: { cookie: cookieB } })).status, 404)
  // UI snapshots: B's compare of A's ids is a 404, and B's list by A's package finds nothing.
  assert.equal((await call(`/v1/workspaces/current/ui-snapshots/compare?from=${ids.uiSnapshot}&to=${ids.uiSnapshot}`, { headers: { cookie: cookieB } })).status, 404)
  assert.deepEqual(JSON.parse(await asB('/v1/workspaces/current/ui-snapshots?package=com.demo.app')), { snapshots: [] })
  assert.equal((await cloud.getUiSnapshot(whoA, ids.uiSnapshot)).packageName, 'com.demo.app')
  assert.equal((await cloud.uiShot(whoA, ids.uiSnapshot, shot)).status, 200)

  assert.equal((await cloud.getWatch(whoA, ids.watch)).name, 'alice-watch')
  assert.ok((await cloud.listTokens(whoA)).some((token) => token.id === ids.token))
  assert.ok((await cloud.listChannels(whoA)).some((channel) => channel.id === ids.channel))
  assert.ok((await cloud.listApps(whoA)).some((tracked) => tracked.id === ids.app))
  assert.ok((await cloud.listRules(whoA)).some((rule) => rule.id === ids.rule))
  assert.ok(await cloud.principalFromAuthorization(`Bearer ${aToken.token}`, null))
})


/** A scheduled-setup watch that answers `body()` and is run by hand, one check a minute apart. */
async function snapshotWatch(ignoreKeys: string[] = ['timestamp']) {
  let body = '{}'
  const setupResult = scheduledSetup(async () => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }))
  const { cloud, mailer, clock } = setupResult
  const who = await cloud.principalFromToken((await signUp(cloud, mailer, `snap${Math.random().toString(36).slice(2)}@example.com`)).token)
  const { id } = await cloud.createWatch(who, { name: 'snap', request: { method: 'GET', url: 'https://api.example.com/snap', headers: {} }, every: { value: 1, unit: 'hr' }, ignoreKeys })
  const check = async (next: string) => {
    body = next
    clock.t += 60_000
    await patchWatch(cloud, who.workspace.id, id, { nextRunAt: clock.t })
    await cloud.runWatchAlarm(who.workspace.id, id, clock.t)
  }
  return { ...setupResult, who, id, check, ws: who.workspace.id }
}

test('snapshots: 3 checks with 2 changes keep 3 bodies, repeats keep none, and compare returns both bodies and the diff', async () => {
  const { cloud, who, id, check, bucket } = await snapshotWatch()
  await check('{"price":1,"token":"abcdefghijklmnop","timestamp":1}')
  await check('{"price":1,"token":"abcdefghijklmnop","timestamp":2}') // only an ignored key moved
  await check('{"price":2,"token":"abcdefghijklmnop","timestamp":3}')
  await check('{"price":2,"token":"abcdefghijklmnop","timestamp":4}')
  await check('{"price":3,"token":"zyxwvutsrqponmlk","timestamp":5}')
  const list = await cloud.listSnapshots(who, id)
  assert.equal(list.snapshots.length, 3)
  assert.equal(bucket.objects.size, 3)
  assert.equal(list.snapshots.at(-1)?.id, list.baselineSnapshotId)
  assert.equal(list.snapshots[0].id, list.latestSnapshotId)
  // Bodies are encrypted at rest, in R2 and in D1.
  for (const object of bucket.objects.values()) assert.ok(!object.value.includes('price'))
  assert.ok(!JSON.stringify(rows(cloud, 'watch_snapshots')).includes('abcdefghijklmnop'))

  const runs = await cloud.listRuns(who, id)
  assert.equal(runs.length, 5)
  assert.ok(runs.every((run) => run.snapshotId))
  assert.equal(new Set(runs.map((run) => run.snapshotId)).size, 3)

  const both = await cloud.compareSnapshots(who, id)
  assert.equal(both.from.id, list.baselineSnapshotId)
  assert.equal(both.to.id, list.latestSnapshotId)
  assert.equal(JSON.parse(both.from.body).price, 1)
  assert.equal(JSON.parse(both.to.body).price, 3)
  assert.equal(both.diff?.kind, 'json')
  const paths = both.diff?.kind === 'json' ? both.diff.changes.map((change) => change.path) : []
  assert.deepEqual(paths, ['price', 'token'])
  // Credentials are masked in both bodies and in the diff.
  assert.ok(!JSON.stringify(both).includes('abcdefghijklmnop') && !JSON.stringify(both).includes('zyxwvutsrqponmlk'))
  assert.match(JSON.parse(both.to.body).token, /•/)
})

test('snapshots: the baseline moves on request, and pruning keeps the baseline and the latest only', async () => {
  const { cloud, who, id, check, bucket, clock, ws } = await snapshotWatch()
  for (const price of [1, 2, 3, 4]) await check(`{"price":${price}}`)
  const { snapshots, baselineSnapshotId } = await cloud.listSnapshots(who, id)
  assert.equal(snapshots.length, 4)
  const [latest, third, second, first] = snapshots
  assert.equal(baselineSnapshotId, first.id)
  await assert.rejects(() => cloud.setBaseline(who, id, 'snap_nope'), /No such snapshot/)
  await cloud.setBaseline(who, id, second.id)
  assert.equal((await cloud.compareSnapshots(who, id)).from.id, second.id)
  // A run's whole-row write must not undo the move.
  await check('{"price":5}')
  assert.equal((await cloud.getWatch(who, id)).baselineSnapshotId, second.id)

  clock.t += 400 * 86_400_000
  await cloud.cron(CRONS.hourly, clock.t)
  const kept = (await cloud.listSnapshots(who, id)).snapshots.map((snapshot) => snapshot.id)
  assert.equal(kept.length, 2)
  assert.ok(kept.includes(second.id), 'baseline kept')
  assert.ok(![first.id, third.id, latest.id].some((gone) => kept.includes(gone)), 'the rest went')
  assert.equal(bucket.objects.size, 2)
  await assert.rejects(() => cloud.compareSnapshots(who, id, first.id), /No such snapshot/)
})

test('snapshots: a body that returns keeps its object until the last snapshot using it goes', async () => {
  const { cloud, who, id, check, bucket, clock } = await snapshotWatch()
  await check('{"v":"a"}')
  await check('{"v":"b"}')
  await check('{"v":"a"}')
  const { snapshots } = await cloud.listSnapshots(who, id)
  assert.equal(snapshots.length, 3)
  // Two rows, one object: 'a' and 'b'.
  assert.equal(bucket.objects.size, 2)
  clock.t += 400 * 86_400_000
  await cloud.cron(CRONS.hourly, clock.t)
  // Baseline (a, first) and latest (a, third) stay; b goes.
  assert.equal(bucket.objects.size, 1)
  assert.equal((await cloud.listSnapshots(who, id)).snapshots.length, 2)
  assert.equal(JSON.parse((await cloud.compareSnapshots(who, id)).to.body).v, 'a')
})

test('snapshots: a watch from before snapshots turns its last body into the baseline', async () => {
  const { cloud, who, id, check, ws } = await snapshotWatch()
  await patchWatch(cloud, ws, id, { lastBodyCipher: await (await import('./crypto')).encryptText('test-master-key', who.workspace.wrappedKey, '{"legacy":true}') })
  await check('{"legacy":false}')
  const { snapshots, baselineSnapshotId } = await cloud.listSnapshots(who, id)
  assert.equal(snapshots.length, 2)
  assert.equal(JSON.parse((await cloud.compareSnapshots(who, id, baselineSnapshotId ?? undefined)).from.body).legacy, true)
  assert.equal((await watchRow(cloud, ws, id)).lastBodyCipher, null)
})

test('snapshots: workspace B cannot read A\'s snapshots, even through its own watch, and removing a watch removes its objects', async () => {
  const { cloud, mailer, who: whoA, id, check, bucket } = await snapshotWatch()
  await check('{"secret":"alice-body"}')
  await check('{"secret":"alice-body-2"}')
  const snapshotA = (await cloud.listSnapshots(whoA, id)).snapshots[0].id
  const whoB = await cloud.principalFromToken((await signUp(cloud, mailer, 'bob@b.example')).token)
  const own = await cloud.createWatch(whoB, { name: 'bob', request: { method: 'GET', url: 'https://api.example.com/b', headers: {} }, every: { value: 1, unit: 'hr' }, ignoreKeys: [] })
  await assert.rejects(() => cloud.listSnapshots(whoB, id), /No such watch/)
  await assert.rejects(() => cloud.compareSnapshots(whoB, id), /No such watch/)
  await assert.rejects(() => cloud.compareSnapshots(whoB, own.id, snapshotA), /No such snapshot|no snapshots/)
  await assert.rejects(() => cloud.setBaseline(whoB, own.id, snapshotA), /No such snapshot/)
  await assert.rejects(() => cloud.setBaseline(whoB, id, snapshotA), /No such watch/)
  assert.equal((await cloud.getWatch(whoA, id)).baselineSnapshotId !== snapshotA, true)

  await cloud.removeWatch(whoA, id)
  assert.equal(bucket.objects.size, 0)
  assert.equal(rows(cloud, 'watch_snapshots').length, 0)
})

test('snapshots: deleting the account removes the R2 objects', async () => {
  const { cloud, who, check, bucket, queue, clock } = await snapshotWatch()
  await check('{"n":1}')
  await check('{"n":2}')
  assert.equal(bucket.objects.size, 2)
  const { dueAt } = await cloud.requestDeletion(who)
  clock.t = dueAt + 1
  await cloud.cron(CRONS.hourly, clock.t)
  assert.equal(await cloud.purgeUser(queue[0].userId), true)
  assert.equal(bucket.objects.size, 0)
  assert.equal(rows(cloud, 'watch_snapshots').length, 0)
})

test('snapshots: pruning keeps a snapshot that a run still inside the history points at, and drops an unreferenced one', async () => {
  // scheduledSetup runs with plans off, so history is the team plan's 365 days.
  const { cloud, who, id, check, clock } = await snapshotWatch()
  const day = 86_400_000
  const start = clock.t
  await check('{"v":"a"}') // baseline
  clock.t = start + day
  await check('{"v":"c"}') // old, and no run inside the history points at it
  clock.t = start + 2 * day
  await check('{"v":"b"}') // old, but a run inside the history still points at it
  clock.t = start + 400 * day
  await check('{"v":"b"}')
  clock.t = start + 401 * day
  await check('{"v":"d"}') // latest
  const all = (await cloud.listSnapshots(who, id)).snapshots
  const idOf = async (v: string) => {
    for (const snapshot of all) if (JSON.parse((await cloud.compareSnapshots(who, id, snapshot.id, snapshot.id)).from.body).v === v) return snapshot.id
    throw new Error(`no snapshot ${v}`)
  }
  const [a, b, c, d] = [await idOf('a'), await idOf('b'), await idOf('c'), await idOf('d')]
  clock.t = start + 420 * day
  await cloud.cron(CRONS.hourly, clock.t)
  const kept = new Set((await cloud.listSnapshots(who, id)).snapshots.map((snapshot) => snapshot.id))
  assert.deepEqual([...kept].sort(), [a, b, d].sort())
  assert.ok(!kept.has(c))
  const runs = await cloud.listRuns(who, id)
  assert.equal(runs.length, 2)
  for (const run of runs) {
    assert.ok(run.snapshotId && kept.has(run.snapshotId), 'every listed run opens')
    await cloud.compareSnapshots(who, id, run.snapshotId)
  }
})

test('snapshots: a stale copy of the watch row cannot move the baseline back, and removing a watch deletes objects before the row', async () => {
  const { cloud, who, id, check, ws, bucket } = await snapshotWatch()
  await check('{"v":1}')
  await check('{"v":2}')
  const stale = await watchRow(cloud, ws, id)
  const second = (await cloud.listSnapshots(who, id)).snapshots[0].id
  await cloud.setBaseline(who, id, second)
  await cloud.store.watches.put({ ...stale, nextRunAt: 0 })
  assert.equal((await watchRow(cloud, ws, id)).baselineSnapshotId, second)
  const real = bucket.delete.bind(bucket)
  bucket.delete = async () => {
    throw new Error('r2 down')
  }
  await assert.rejects(() => cloud.removeWatch(who, id), /r2 down/)
  assert.ok(await cloud.store.watches.get(ws, id), 'watch still there to retry')
  bucket.delete = real
  await cloud.removeWatch(who, id)
  assert.equal(bucket.objects.size, 0)
})

/** A relay for each country that answers with that country's price and the IP it used. */
function fakeExits(countries: string[], seen: { url: string; country: string }[] = []) {
  const price: Record<string, { amount: number; currency: string }> = { IN: { amount: 199, currency: 'INR' }, US: { amount: 2.99, currency: 'USD' }, DE: { amount: 2.99, currency: 'USD' } }
  return {
    countries: () => countries,
    fetcher: (country: string, _resolve?: unknown): typeof fetch => async (input) => {
      seen.push({ url: String(input), country })
      if (country === 'JP') throw new TypeError('relay unreachable')
      return new Response(JSON.stringify({ title: 'Pro', price: price[country] }), { status: 200, headers: { 'x-sideglass-exit-ip': `198.51.100.${countries.indexOf(country) + 1}` } })
    },
  }
}

test('a watch calls from its chosen country and every run records the exit used (P4-27)', async () => {
  const seen: { url: string; country: string }[] = []
  const { cloud, mailer, clock } = setup(async () => new Response(JSON.stringify({ title: 'Pro', price: { amount: 0 } }), { status: 200 }))
  Object.assign(cloud, { exits: fakeExits(['IN', 'US', 'DE'], seen) })
  const session = await signUp(cloud, mailer, 'geo@example.com')
  const who = await cloud.principalFromToken(session.token)
  assert.deepEqual(cloud.listExits().map((e) => e.country), ['IN', 'US', 'DE'])
  await assert.rejects(() => cloud.createWatch(who, { name: 'x', country: 'JP', request: { method: 'GET', url: 'https://api.example.com/p', headers: {} }, every: { value: 1, unit: 'hr' }, ignoreKeys: [] }), /no exit in Japan/i)
  await assert.rejects(() => cloud.createWatch(who, { name: 'x', country: 'ZZ', request: { method: 'GET', url: 'https://api.example.com/p', headers: {} }, every: { value: 1, unit: 'hr' }, ignoreKeys: [] }), /Pick a country/)
  const made = await cloud.createWatch(who, { name: 'price', country: 'in', request: { method: 'GET', url: 'https://api.example.com/p', headers: {} }, every: { value: 1, unit: 'hr' }, ignoreKeys: [] })
  assert.equal((await cloud.getWatch(who, made.id)).country, 'IN')
  assert.equal(await cloud.runDue(clock.t), 1)
  assert.deepEqual(seen, [{ url: 'https://api.example.com/p', country: 'IN' }])
  const [run] = await cloud.listRuns(who, made.id)
  assert.deepEqual(run.exit, { country: 'IN', ip: '198.51.100.1' })

  // Moving to another country starts a new baseline instead of reporting the country change as a diff.
  const inBaseline = (await cloud.listSnapshots(who, made.id)).baselineSnapshotId
  const moved = await cloud.setWatchCountry(who, made.id, 'US')
  assert.equal(moved.country, 'US')
  assert.equal(moved.baselineSnapshotId, null)
  clock.t += 3600_000
  assert.equal(await cloud.runDue(clock.t), 1)
  const runs = await cloud.listRuns(who, made.id)
  assert.equal(runs[0].diff, null)
  // The US answer is the new baseline; the IN one stays to compare against.
  const afterMove = await cloud.listSnapshots(who, made.id)
  assert.equal(afterMove.snapshots.length, 2)
  assert.equal(afterMove.baselineSnapshotId, runs[0].snapshotId)
  assert.notEqual(afterMove.baselineSnapshotId, inBaseline)
  assert.deepEqual(runs[0].exit, { country: 'US', ip: '198.51.100.2' })

  // Back to the Worker's own network: no exit recorded.
  await cloud.setWatchCountry(who, made.id, null)
  clock.t += 3600_000
  await cloud.runDue(clock.t)
  assert.equal((await cloud.listRuns(who, made.id))[0].exit, null)
})

test('comparing a watch across countries highlights price differences and reports an unreachable country (P4-28)', async () => {
  const { cloud, mailer, clock } = setup(async () => new Response('{}'))
  Object.assign(cloud, { exits: fakeExits(['IN', 'US', 'DE', 'JP']) })
  const session = await signUp(cloud, mailer, 'cmp@example.com')
  const who = await cloud.principalFromToken(session.token)
  const made = await cloud.createWatch(who, { name: 'price', request: { method: 'GET', url: 'https://api.example.com/p', headers: {} }, every: { value: 1, unit: 'hr' }, ignoreKeys: [] })
  const before = (await cloud.store.watches.get(who.workspace.id, made.id))!
  const out = await cloud.compareWatch(who, made.id, ['IN', 'US', 'DE', 'JP'])
  assert.deepEqual(out.results.map((r) => [r.country, r.status, r.exitIp]), [['IN', 200, '198.51.100.1'], ['US', 200, '198.51.100.2'], ['DE', 200, '198.51.100.3'], ['JP', null, null]])
  assert.match(out.results[3].error ?? '', /relay unreachable/)
  assert.deepEqual(out.differences.map((d) => [d.path, d.price]), [['price.amount', true], ['price.currency', true]])
  assert.deepEqual(out.differences[0].values, { IN: 199, US: 2.99, DE: 2.99 })
  // Nothing was stored: no run, and the baseline is as it was.
  assert.equal((await cloud.listRuns(who, made.id)).length, 0)
  assert.equal((await cloud.store.watches.get(who.workspace.id, made.id))!.lastBodyCipher, before.lastBodyCipher)
  await assert.rejects(() => cloud.compareWatch(who, made.id, ['IN']), /2 to 6/)
  await assert.rejects(() => cloud.compareWatch(who, made.id, ['IN', 'ZZ']), /2 to 6/)
  void clock
})

test('a watch in another workspace cannot be compared or moved (X-01)', async () => {
  const { cloud, mailer } = setup(async () => new Response('{}'))
  Object.assign(cloud, { exits: fakeExits(['IN', 'US']) })
  const a = await cloud.principalFromToken((await signUp(cloud, mailer, 'a-geo@example.com')).token)
  const b = await cloud.principalFromToken((await signUp(cloud, mailer, 'b-geo@example.com')).token)
  const made = await cloud.createWatch(a, { name: 'price', request: { method: 'GET', url: 'https://api.example.com/p', headers: {} }, every: { value: 1, unit: 'hr' }, ignoreKeys: [] })
  await assert.rejects(() => cloud.compareWatch(b, made.id, ['IN', 'US']), /watch/i)
  await assert.rejects(() => cloud.setWatchCountry(b, made.id, 'US'), /watch/i)
})

test('relay exits: a relay failure is never the target answering, the exit IP comes from the envelope, and the Worker pins public addresses (review round 1)', async () => {
  const { relayExits } = await import('./exits')
  const sent: { url: string; body: Record<string, unknown>; auth: string | null }[] = []
  let reply: () => Response = () => new Response('{}')
  const send: typeof fetch = async (url, init) => {
    sent.push({ url: String(url), body: JSON.parse(String(init?.body)), auth: new Headers(init?.headers).get('authorization') })
    return reply()
  }
  const exits = relayExits({ DE: 'https://relay-de.test/' }, 'sek', send)
  const call = exits.fetcher('DE', async () => ['93.184.216.34'])
  const envelope = (patch: Record<string, unknown>) => new Response(JSON.stringify({ status: 200, headers: {}, body: 'hi', exitIp: '8.8.4.4', ...patch }))

  reply = () => envelope({ headers: { 'x-sideglass-exit-ip': '6.6.6.6', 'content-type': 'text/plain' } })
  const ok = await call('https://api.example.com/p')
  assert.equal(await ok.text(), 'hi')
  assert.equal(ok.headers.get('x-sideglass-exit-ip'), '8.8.4.4')
  assert.equal(ok.headers.get('content-type'), 'text/plain')
  assert.equal(sent[0].url, 'https://relay-de.test/fetch')
  assert.equal(sent[0].auth, 'Bearer sek')
  assert.deepEqual(sent[0].body.addresses, ['93.184.216.34'])

  // The target's own 403 comes back as a 403; the relay's does not.
  reply = () => envelope({ status: 403, body: 'nope' })
  assert.equal((await call('https://api.example.com/p')).status, 403)
  reply = () => new Response('forbidden', { status: 403 })
  await assert.rejects(() => call('https://api.example.com/p'), /answered 403, not the watched host/)
  reply = () => new Response('not json')
  await assert.rejects(() => call('https://api.example.com/p'), /not valid/)

  // An exit IP that is not a public address is not recorded.
  reply = () => envelope({ exitIp: '10.0.0.5' })
  assert.equal((await call('https://api.example.com/p')).headers.get('x-sideglass-exit-ip'), null)
  reply = () => envelope({ exitIp: '....' })
  assert.equal((await call('https://api.example.com/p')).headers.get('x-sideglass-exit-ip'), null)

  // A relay answer past the wire cap is dropped as a relay failure, and a body over 4 MB is refused.
  reply = () => new Response('x'.repeat(13 * 1024 * 1024))
  await assert.rejects(() => call('https://api.example.com/p'), /more than the watched host may answer/)
  reply = () => envelope({ body: 'y'.repeat(4 * 1024 * 1024 + 1) })
  await assert.rejects(() => call('https://api.example.com/p'), /over 4 MB/)

  // A name that resolves to a private address here is refused before the relay is asked.
  const before = sent.length
  const priv = exits.fetcher('DE', async () => ['93.184.216.34', '169.254.169.254'])
  await assert.rejects(() => priv('https://api.example.com/p'), /public address/)
  assert.equal(sent.length, before)
})

test('a relay that answers 403 does not pause the watch as a login failure', async () => {
  const { relayExits } = await import('./exits')
  const { cloud, mailer, clock } = setup(async () => new Response('{}'))
  Object.assign(cloud, { exits: relayExits({ DE: 'https://relay-de.test' }, 'sek', async () => new Response('gateway', { status: 403 })) })
  const who = await cloud.principalFromToken((await signUp(cloud, mailer, 'relay403@example.com')).token)
  const made = await cloud.createWatch(who, { name: 'p', country: 'DE', request: { method: 'GET', url: 'https://api.example.com/p', headers: {} }, every: { value: 1, unit: 'hr' }, ignoreKeys: [] })
  for (let i = 0; i < 4; i++) {
    clock.t += 3600_000
    await cloud.runDue(clock.t)
  }
  const watch = await cloud.getWatch(who, made.id)
  assert.equal(watch.paused, false)
  assert.match((await cloud.listRuns(who, made.id))[0].error ?? '', /not the watched host/)
})

test('a watch calls from Sideglass Cloud by default; a relay exit is refused, and another workspace cannot change it', async () => {
  const { cloud, mailer } = setup()
  const a = await signUp(cloud, mailer, 'a@example.com')
  const b = await signUp(cloud, mailer, 'b@example.com')
  const whoA = await cloud.principalFromToken(a.token)
  const whoB = await cloud.principalFromToken(b.token)
  const make = (extra: object) => cloud.createWatch(whoA, { name: 'w', request: { method: 'GET', url: 'https://api.example.com/x', headers: {} }, every: { value: 1, unit: 'hr' }, ignoreKeys: [], ...extra })
  const watch = await make({})
  const shown = await cloud.getWatch(whoA, watch.id)
  assert.equal(shown.exit, 'cloud')
  assert.equal(shown.callsFrom, 'Sideglass Cloud (Cloudflare)')
  assert.equal((await watchRow(cloud, whoA.workspace.id, watch.id)).exit, 'cloud')
  await assert.rejects(() => make({ exit: 'relay:abc' }), /not available yet/)
  await assert.rejects(() => make({ exit: 'nonsense' }), /Pick where/)
  assert.equal((await cloud.setWatchExit(whoA, watch.id, { exit: 'cloud' })).exit, 'cloud')
  await assert.rejects(() => cloud.setWatchExit(whoA, watch.id, { exit: 'relay:abc' }), /not available yet/)
  await assert.rejects(() => cloud.setWatchExit(whoB, watch.id, { exit: 'cloud' }), /No such watch/)
})

const PHONE_HOSTS = parsePhoneHosts('[{"id":"https://lab1.test","slots":[1,2]}]')

async function phoneSetup(plan: 'pro' | 'team' | 'free' = 'pro') {
  const key = await newPhoneKey()
  const env = setup(undefined, 100, undefined, { phoneKey: key.privateKey, phoneHosts: PHONE_HOSTS })
  const session = await signUp(env.cloud, env.mailer, `phone-${plan}@example.com`)
  const who = await env.cloud.principalFromToken(session.token)
  if (plan !== 'free') {
    const bought = { id: `evt_${plan}`, occurredAt: env.clock.t, type: 'checkout.completed', workspaceId: who.workspace.id, plan, customerId: 'cus' }
    await env.cloud.ingestWebhook(JSON.stringify(bought), await env.billing.sign(JSON.stringify(bought)))
  }
  return { ...env, who, key, session }
}

const beat = (cloud: CloudService, token: string, tokens: { host: string; slot: number }, state = 'running') =>
  cloud.phoneHeartbeat(`Bearer ${token}`, { host: tokens.host, phone: tokens.slot, state })

test('a Pro workspace opens a phone with a signed token the lab verifies with the public key only (P4-01, P4-02)', async () => {
  const { cloud, clock, who, key } = await phoneSetup('pro')
  const phone = await cloud.openPhone(who)
  assert.equal(phone.host, 'https://lab1.test')
  assert.equal(phone.url, `https://lab1.test/d/${phone.slot}/`)
  assert.equal(phone.minutesLeft, 300)
  const keys = (await cloud.phoneKeys()).keys.map((k) => k.x)
  assert.deepEqual(keys, [key.publicX])
  const ui = await verifyPhoneToken(keys, phone.uiToken, clock.t)
  assert.ok(ui.ok && ui.claims.scope === 'ui' && ui.claims.ws === who.workspace.id && ui.claims.phone === phone.slot && ui.claims.jti === phone.id)
  const mcp = await verifyPhoneToken(keys, phone.mcpToken, clock.t)
  assert.ok(mcp.ok && mcp.claims.scope === 'mcp')
  // Expiry, a tampered body and another key are all refused.
  assert.deepEqual(await verifyPhoneToken(keys, phone.uiToken, clock.t + 16 * 60_000), { ok: false, reason: 'expired' })
  const [head, body, sig] = phone.uiToken.split('.')
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), ws: 'ws_other' })).toString('base64url')
  assert.deepEqual(await verifyPhoneToken(keys, `${head}.${forged}.${sig}`, clock.t), { ok: false, reason: 'bad signature' })
  assert.deepEqual(await verifyPhoneToken([(await newPhoneKey()).publicX], phone.uiToken, clock.t), { ok: false, reason: 'bad signature' })
})

test('free workspaces get no phone, and a plan runs only as many as it allows (P4-07)', async () => {
  const free = await phoneSetup('free')
  await assert.rejects(() => free.cloud.openPhone(free.who), /no cloud phones/)
  const pro = await phoneSetup('pro')
  const first = await pro.cloud.openPhone(pro.who)
  await assert.rejects(() => pro.cloud.openPhone(pro.who), /1 phone at a time/)
  await pro.cloud.closePhone(pro.who, first.id)
  assert.ok(await pro.cloud.openPhone(pro.who))
})

test('without a signing key or hosts, phones are not offered', async () => {
  const { cloud, mailer } = setup()
  const session = await signUp(cloud, mailer, 'nophones@example.com')
  await assert.rejects(async () => cloud.openPhone(await cloud.principalFromToken(session.token)), /not set up/)
})

test('two workspaces never share a slot, and a slot is only given on after the lab lets go (P4-05)', async () => {
  const { cloud, mailer, billing, clock, who } = await phoneSetup('team')
  const a = await cloud.openPhone(who)
  const b = await cloud.openPhone(who)
  assert.notEqual(a.slot, b.slot)
  await assert.rejects(() => cloud.openPhone(who), /Every cloud phone is busy/)
  const other = await signUp(cloud, mailer, 'second@example.com')
  const otherWho = await cloud.principalFromToken(other.token)
  const bought = { id: 'evt_pro2', occurredAt: clock.t, type: 'checkout.completed', workspaceId: otherWho.workspace.id, plan: 'pro', customerId: 'cus2' }
  await cloud.ingestWebhook(JSON.stringify(bought), await billing.sign(JSON.stringify(bought)))
  // Going quiet does not free it: the lab may still hold the phone until its token lease runs out.
  clock.t += BEAT_LIVE_MS + 1
  assert.equal(await cloud.phones.reap(), 0)
  await assert.rejects(() => cloud.openPhone(otherWho), /Every cloud phone is busy/)
  // Closing does not free it either, until the lab reports the rebuilt phone...
  await cloud.closePhone(who, a.id)
  await assert.rejects(() => cloud.openPhone(otherWho), /Every cloud phone is busy/)
  const reported = await cloud.phoneHeartbeat(`Bearer ${a.uiToken}`, { host: a.host, phone: a.slot, state: 'ended' })
  assert.deepEqual(reported, { ok: false, stop: 'ended', revoke: [a.id] })
  assert.equal((await cloud.openPhone(otherWho)).slot, a.slot)
  // ...and a quiet session is released once its lease has passed.
  clock.t += 16 * 60_000
  assert.equal(await cloud.phones.reap(), 2)
  assert.equal((await cloud.store.phoneSessions.get(who.workspace.id, b.id))?.endReason, 'no heartbeat')
  assert.ok(await cloud.openPhone(who))
})

test('an old session cannot come back next to a new one, and its end can be reported on an expired token (P4-04, P4-05)', async () => {
  const { cloud, clock, who } = await phoneSetup('team')
  const old = await cloud.openPhone(who)
  const second = await cloud.openPhone(who)
  clock.t += 20 * 60_000
  // Tokens have expired; the lab still reports the phone ended, and the slot frees.
  assert.deepEqual(await cloud.phoneHeartbeat(`Bearer ${old.uiToken}`, { host: old.host, phone: old.slot, state: 'ended', reason: 'token expired' }), { ok: false, stop: 'ended', revoke: [old.id] })
  const taken = await cloud.openPhone(who)
  assert.equal(taken.slot, old.slot)
  // A late running heartbeat for the old session only gets "stop", and refresh is refused.
  const live = await cloud.refreshPhone(who, second.id)
  assert.equal((await cloud.phoneHeartbeat(`Bearer ${live.uiToken}`, { host: second.host, phone: second.slot, state: 'running' })).ok, true)
  // The old token is expired, and with the old session ended it could only ever get "stop".
  await assert.rejects(() => cloud.phoneHeartbeat(`Bearer ${old.uiToken}`, { host: old.host, phone: old.slot, state: 'running' }), /expired/)
  await assert.rejects(() => cloud.refreshPhone(who, old.id), /has ended/)
  const row = await cloud.store.phoneSessions.get(who.workspace.id, old.id)
  assert.equal(row?.endedAt !== null && row?.releasedAt !== null, true)
})

test('two opens at once cannot go past the plan cap on two free slots (P4-07)', async () => {
  const { cloud, who } = await phoneSetup('pro')
  const results = await Promise.allSettled([cloud.openPhone(who), cloud.openPhone(who)])
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)
  assert.equal((await cloud.store.phoneSessions.open(who.workspace.id)).length, 1)
})

test('two opens at once cannot both take the last slot (P4-05)', async () => {
  const key = await newPhoneKey()
  const { cloud, mailer, billing, clock } = setup(undefined, 100, undefined, { phoneKey: key.privateKey, phoneHosts: parsePhoneHosts('[{"id":"https://lab1.test","slots":[1]}]') })
  const session = await signUp(cloud, mailer, 'race@example.com')
  const who = await cloud.principalFromToken(session.token)
  const bought = { id: 'evt_team_r', occurredAt: clock.t, type: 'checkout.completed', workspaceId: who.workspace.id, plan: 'team', customerId: 'cus' }
  await cloud.ingestWebhook(JSON.stringify(bought), await billing.sign(JSON.stringify(bought)))
  const results = await Promise.allSettled([cloud.openPhone(who), cloud.openPhone(who), cloud.openPhone(who)])
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)
  assert.equal((await cloud.store.phoneSessions.open()).length, 1)
})

test('heartbeats meter whole minutes and stop the phone at the plan limit (P4-03, P4-04, P4-07)', async () => {
  const { cloud, clock, who } = await phoneSetup('pro')
  const phone = await cloud.openPhone(who)
  clock.t += 60_000
  assert.deepEqual(await beat(cloud, phone.uiToken, phone), { ok: true, minutesLeft: 299 })
  clock.t += 30_000
  assert.deepEqual(await beat(cloud, phone.uiToken, phone), { ok: true, minutesLeft: 298 })
  assert.equal((await cloud.entitlements(who)).usage.phoneMinutes, 2)
  // 298 more minutes of beats use the rest up. Tokens last 15 minutes, so the browser refreshes them on the way.
  let token = phone.uiToken
  let reply: Awaited<ReturnType<typeof beat>> = { ok: true, minutesLeft: 298 }
  for (let i = 0; i < 298 && reply.ok; i += 10) {
    clock.t += Math.min(10, 298 - i) * 60_000
    token = (await cloud.refreshPhone(who, phone.id).catch(() => ({ uiToken: token }))).uiToken
    reply = await beat(cloud, token, phone)
  }
  assert.deepEqual(reply, { ok: false, stop: 'out of minutes', revoke: [phone.id] })
  assert.deepEqual(await beat(cloud, token, phone), { ok: false, stop: 'out of minutes', revoke: [phone.id] })
  await assert.rejects(() => cloud.openPhone(who), /No phone minutes left/)
  // Next month the meter starts again.
  clock.t = Date.parse('2026-07-01T00:00:01Z')
  assert.ok(await cloud.openPhone(who))
})

test('a heartbeat needs a valid token for that host and slot, and the right session (X-02)', async () => {
  const { cloud, clock, who } = await phoneSetup('team')
  const phone = await cloud.openPhone(who)
  await assert.rejects(() => cloud.phoneHeartbeat('Bearer nope', { host: phone.host, phone: phone.slot, state: 'running' }), /refused/)
  await assert.rejects(() => cloud.phoneHeartbeat(null, { host: phone.host, phone: phone.slot, state: 'running' }), /refused/)
  await assert.rejects(() => beat(cloud, phone.uiToken, { host: phone.host, slot: phone.slot + 1 }), /another phone/)
  await assert.rejects(() => beat(cloud, phone.uiToken, { host: 'https://evil.test', slot: phone.slot }), /another phone/)
  clock.t += 16 * 60_000
  await assert.rejects(() => beat(cloud, phone.uiToken, phone), /expired/)
})

test('closing, suspending or going quiet ends billing and tells the lab to stop (P4-03, P4-06)', async () => {
  const { cloud, clock, who, session } = await phoneSetup('team')
  const closed = await cloud.openPhone(who)
  clock.t += 2 * 60_000
  assert.deepEqual(await cloud.closePhone(who, closed.id), { closed: true, minutes: 2 })
  assert.deepEqual(await beat(cloud, closed.uiToken, closed), { ok: false, stop: 'closed by you', revoke: [closed.id] })
  const quiet = await cloud.openPhone(who)
  clock.t += 20 * 60_000
  assert.equal(await cloud.phones.reap(), 1)
  await assert.rejects(() => beat(cloud, quiet.uiToken, quiet), /expired/)
  assert.equal((await cloud.store.phoneSessions.get(who.workspace.id, quiet.id))?.endReason, 'no heartbeat')
  // A quiet session is billed to its last beat, not to when it was noticed: the minimum of one minute here.
  const used = (await cloud.entitlements(who)).usage.phoneMinutes
  assert.equal(used, 3)
  const live = await cloud.openPhone(who)
  await cloud.suspend('admin-secret', who.workspace.id, 'abuse')
  assert.deepEqual(await beat(cloud, live.uiToken, live), { ok: false, stop: 'workspace stopped', revoke: [live.id] })
  await assert.rejects(async () => cloud.openPhone(await cloud.principalFromToken(session.token)), /suspended/)
})

test('the public keys are served for the labs and the phone routes check the session', async () => {
  const { cloud, who, key } = await phoneSetup('pro')
  const call = (path: string, init?: RequestInit) => handle(new Request(`https://cloud.test${path}`, init), cloud)
  const keys = (await (await call('/.well-known/sideglass-phone-keys.json')).json()) as { keys: { x: string }[] }
  assert.equal(keys.keys[0].x, key.publicX)
  assert.equal((await call('/v1/workspaces/current/phones', { method: 'POST' })).status, 401)
  const opened = await call('/v1/workspaces/current/phones', { method: 'POST', headers: { authorization: `Bearer ${(await cloud.createToken(who, 'cli')).token}` } })
  assert.equal(opened.status, 201)
  const phone = (await opened.json()) as { id: string; uiToken: string; host: string; slot: number }
  const beatRes = await call('/cloud/heartbeat', { method: 'POST', headers: { authorization: `Bearer ${phone.uiToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ host: phone.host, phone: phone.slot, state: 'running' }) })
  assert.equal(beatRes.status, 200)
  assert.equal(((await beatRes.json()) as { ok: boolean }).ok, true)
})

test('another workspace cannot refresh or close a phone it did not open (X-01)', async () => {
  const { cloud, mailer, who } = await phoneSetup('pro')
  const phone = await cloud.openPhone(who)
  const other = await cloud.principalFromToken((await signUp(cloud, mailer, 'intruder@example.com')).token)
  await assert.rejects(() => cloud.refreshPhone(other, phone.id), /has ended/)
  await assert.rejects(() => cloud.closePhone(other, phone.id), /No such phone session/)
  assert.equal((await cloud.store.phoneSessions.get(who.workspace.id, phone.id))?.endedAt, null)
})


/** A workspace with a tracked app whose listing version the test moves, a watch, and webhook posts kept (KWIK-1292). */
async function appWatch(email: string) {
  let version = '1.0.0'
  let answer = '{}'
  const posts: Delivered[] = []
  const env = setup(async (url, init) => {
    const href = String(url)
    if (href.includes('play.google.com')) return new Response(listing(version), { status: 200 })
    if (init?.method === 'POST' && /hooks\./.test(href)) {
      posts.push({ to: href, body: JSON.parse(String(init.body)) as Record<string, unknown> })
      return new Response('ok')
    }
    return new Response(answer, { status: 200, headers: { 'content-type': 'application/json' } })
  })
  const { cloud, mailer, clock } = env
  const who = await cloud.principalFromToken((await signUp(cloud, mailer, email)).token)
  const app = await cloud.addApp(who, 'com.shop.app')
  const watch = await cloud.createWatch(who, { name: 'Cart', packageName: 'com.shop.app', request: { method: 'GET', url: 'https://api.shop.example/v1/cart/12345', headers: {} }, every: { value: 1, unit: 'hr' }, ignoreKeys: [] })
  /** A listing check that finds `next`. */
  const release = async (next: string) => {
    version = next
    await cloud.store.apps.put({ ...(await cloud.store.apps.get(who.workspace.id, app.id))!, lastFetchedAt: 0 })
    await cloud.fetchDueListings(clock.t)
  }
  /** One watch run that gets `body`. */
  const run = async (body: string) => {
    answer = body
    await patchWatch(cloud, who.workspace.id, watch.id, { nextRunAt: clock.t })
    await cloud.runDue(clock.t)
  }
  return { ...env, who, app, watch, release, run, posts }
}

test('a watch links to an app by packageName, from the dashboard, and only in its own workspace (KWIK-1292)', async () => {
  const { cloud, mailer, who, app, watch } = await appWatch('link@example.com')
  assert.equal(watch.appId, app.id)
  assert.equal((await cloud.getWatch(who, watch.id)).app?.packageName, 'com.shop.app')
  // A package the workspace does not track, or none (an older desktop), links nothing.
  const loose = await cloud.createWatch(who, { name: 'Loose', packageName: 'com.not.tracked', request: { method: 'GET', url: 'https://api.shop.example/v1/home', headers: {} }, every: { value: 1, unit: 'hr' }, ignoreKeys: [] })
  assert.equal(loose.appId, null)
  const old = await cloud.createWatch(who, { name: 'Old desktop', request: { method: 'GET', url: 'https://other.example/x', headers: {} }, every: { value: 1, unit: 'hr' }, ignoreKeys: [] })
  assert.equal(old.appId, null)

  // Suggested by the hosts of the app's latest analysis, never linked by it.
  assert.deepEqual((await cloud.getWatch(who, loose.id)).suggestedApps, [])
  await cloud.recordAnalysis(who, { packageName: 'com.shop.app', fileNames: ['base.apk'], confirmedRight: true, facts: { version: '1.0.0', hosts: ['api.shop.example'], paths: ['/v1/cart/{cartId}'], permissions: [], exported: [], packageHits: [], flags: [], strings: [], secrets: [] } })
  assert.deepEqual((await cloud.getWatch(who, loose.id)).suggestedApps, [{ id: app.id, packageName: 'com.shop.app' }])
  assert.deepEqual((await cloud.getWatch(who, old.id)).suggestedApps, [])
  assert.equal((await cloud.getWatch(who, loose.id)).appId, null)
  const page = await cloud.appTimeline(who, app.id)
  assert.deepEqual(page.suggestions.map((item) => item.id), [loose.id])
  assert.deepEqual(page.watches.map((item) => item.id), [watch.id])

  // One click links it; null unlinks. A run that rewrites the row keeps the link.
  assert.equal((await cloud.setWatchApp(who, loose.id, { appId: app.id })).app?.id, app.id)
  await patchWatch(cloud, who.workspace.id, loose.id, { nextRunAt: 1 })
  assert.equal((await watchRow(cloud, who.workspace.id, loose.id)).appId, app.id)
  assert.deepEqual((await cloud.appTimeline(who, app.id)).suggestions, [])
  assert.equal((await cloud.setWatchApp(who, loose.id, { appId: null })).appId, null)
  await assert.rejects(() => cloud.setWatchApp(who, loose.id, { appId: 42 }), (error: Error & { status?: number }) => error.status === 400)

  // Workspace B cannot link its own watch to A's app, or A's watch to anything.
  const b = await cloud.principalFromToken((await signUp(cloud, mailer, 'link-b@example.com')).token)
  const own = await cloud.createWatch(b, { name: 'B watch', packageName: 'com.shop.app', request: { method: 'GET', url: 'https://api.shop.example/v1/cart/1', headers: {} }, every: { value: 1, unit: 'hr' }, ignoreKeys: [] })
  assert.equal(own.appId, null, "A's package does not link B's watch")
  await assert.rejects(() => cloud.setWatchApp(b, own.id, { appId: app.id }), (error: Error & { status?: number }) => error.status === 404)
  await assert.rejects(() => cloud.setWatchApp(b, watch.id, { appId: null }), (error: Error & { status?: number }) => error.status === 404)
  const call: Call = (path, init) => handle(new Request(`https://cloud.test${path}`, init), cloud)
  const tokenB = (await cloud.createToken(b, 'b')).token
  const res = await call(`/v1/workspaces/current/watches/${own.id}/app`, { method: 'PUT', headers: { authorization: `Bearer ${tokenB}`, 'content-type': 'application/json' }, body: JSON.stringify({ appId: app.id }) })
  assert.equal(res.status, 404)
  assert.ok(!(await res.text()).includes('com.shop.app'))
  assert.equal((await watchRow(cloud, b.workspace.id, own.id)).appId, null)
  assert.deepEqual((await cloud.getWatch(b, own.id)).suggestedApps, [], "A's analysis suggests nothing to B")
})

test('a linked watch change within 72 hours of a release carries it in the timeline and the alert (KWIK-1292)', async () => {
  const { cloud, clock, who, app, watch, release, run, posts } = await appWatch('release@example.com')
  await cloud.addChannel(who, { kind: 'webhook', target: 'https://hooks.example.com/sideglass' })
  await run('{"price":"499"}')
  await release('1.1.0')
  const shipped = (await cloud.store.changes.list(who.workspace.id, { type: 'version' })).at(-1)!
  clock.t += 6 * 3600_000 + 60_000
  await run('{"price":"549"}')
  const change = (await cloud.store.changes.list(who.workspace.id, { subject: 'watch' })).at(-1)!
  assert.equal(change.releaseChangeId, shipped.id)
  const hook = posts.at(-1)!.body as { text: string; event: { release?: unknown } }
  assert.match(hook.text, /, after com\.shop\.app 1\.1\.0, released 6 h ago$/)
  assert.deepEqual(hook.event.release, { appId: app.id, version: '1.1.0', at: shipped.at })

  // The timeline: one list of the app's and the watch's changes, newest first, the release marked and not yet analysed.
  const page = await cloud.appTimeline(who, app.id)
  assert.deepEqual(page.timeline.entries.map((entry) => entry.type), ['response', 'version'])
  assert.deepEqual(page.timeline.entries[0].release, { id: shipped.id, version: '1.1.0', at: shipped.at })
  assert.equal(page.timeline.entries[1].analysed, false)
  assert.equal(page.timeline.entries[0].severity, 'high')
  assert.deepEqual((await cloud.appTimeline(who, app.id, { show: 'app' })).timeline.entries.map((entry) => entry.type), ['version'])
  assert.deepEqual((await cloud.appTimeline(who, app.id, { show: 'api' })).timeline.entries.map((entry) => entry.type), ['response'])
  // Paged with the feed's cursor.
  const first = await cloud.appTimeline(who, app.id, { limit: 1 })
  assert.equal(first.timeline.entries.length, 1)
  assert.ok(first.timeline.next)
  const second = await cloud.appTimeline(who, app.id, { limit: 1, before: first.timeline.next! })
  assert.deepEqual(second.timeline.entries.map((entry) => entry.type), ['version'])
  assert.equal(second.timeline.next, null)
  await cloud.recordAnalysis(who, { packageName: 'com.shop.app', fileNames: ['base.apk'], confirmedRight: true, facts: { version: '1.1.0', hosts: [], paths: [], permissions: [], exported: [], packageHits: [], flags: [], strings: [], secrets: [] } })
  assert.equal((await cloud.appTimeline(who, app.id, { show: 'app' })).timeline.entries[0].analysed, true)

  // The apps list: the version, the linked watch, the week's changes and the newest.
  const [listed] = await cloud.listApps(who)
  assert.equal(listed.version, '1.1.0')
  assert.equal(listed.linkedWatches, 1)
  assert.equal(listed.changesWeek, 2)
  assert.equal(listed.newestChange?.id, change.id)

  // Past the window, a change is not put down to the release.
  clock.t = shipped.at + 72 * 3600_000 + 60_000
  await run('{"price":"599"}')
  const late = (await cloud.store.changes.list(who.workspace.id, { subject: 'watch' })).at(-1)!
  assert.equal(late.releaseChangeId, null)
  assert.doesNotMatch((posts.at(-1)!.body as { text: string }).text, /released/)
  // A watch not linked to the app is never put down to its release.
  await cloud.setWatchApp(who, watch.id, { appId: null })
  await release('1.2.0')
  clock.t += 60_000
  await run('{"price":"649"}')
  assert.equal((await cloud.store.changes.list(who.workspace.id, { subject: 'watch' })).at(-1)!.releaseChangeId, null)
})

test('a new build that drops a linked watch endpoint records watch-endpoint-removed (KWIK-1292)', async () => {
  const { cloud, who, watch } = await appWatch('removed@example.com')
  const other = await cloud.createWatch(who, { name: 'Home', packageName: 'com.shop.app', request: { method: 'GET', url: 'https://api.shop.example/v1/home', headers: {} }, every: { value: 1, unit: 'hr' }, ignoreKeys: [] })
  const facts = { version: '1.0.0', hosts: ['api.shop.example'], paths: ['/v1/cart/98765', '/v1/home'], permissions: [], exported: [], packageHits: [], flags: [], strings: [], secrets: [] }
  await cloud.recordAnalysis(who, { packageName: 'com.shop.app', fileNames: ['base.apk'], confirmedRight: true, facts })
  await cloud.recordAnalysis(who, { packageName: 'com.shop.app', fileNames: ['base.apk'], confirmedRight: true, facts: { ...facts, version: '1.1.0', paths: ['/v1/home', '/v2/cart/{cartId}'] } })
  const removed = (await cloud.store.changes.list(who.workspace.id, { type: 'watch-endpoint-removed' }))
  // /v1/cart/12345 and /v1/cart/98765 are the same template; /v1/home is still called.
  assert.deepEqual(removed.map((change) => change.subjectId), [watch.id])
  assert.equal(removed[0].severity, 'high')
  assert.match(removed[0].summary, /no longer calls this endpoint/)
  assert.ok(!removed.some((change) => change.subjectId === other.id))
})

test('the weekly digest groups by app and leads with high severity (KWIK-1292)', async () => {
  const groups = groupDigest(
    [
      { id: 'a', severity: 'low', group: null },
      { id: 'b', severity: 'normal', group: 'com.shop.app' },
      { id: 'c', severity: 'high', group: 'com.shop.app' },
    ],
    [{ text: 'A', eventIds: ['a'] }, { text: 'B', eventIds: ['b'] }, { text: 'C', eventIds: ['c'] }],
  )
  assert.deepEqual(groups, [
    { title: 'com.shop.app', sentences: [{ text: 'C', eventIds: ['c'] }, { text: 'B', eventIds: ['b'] }] },
    { title: null, sentences: [{ text: 'A', eventIds: ['a'] }] },
  ])
  const { cloud, mailer, clock, who, release, run } = await appWatch('digest-group@example.com')
  await cloud.addChannel(who, { kind: 'email', target: 'digest-group@example.com' })
  await cloud.createWatch(who, { name: 'Unlinked', request: { method: 'GET', url: 'https://else.example/x', headers: {} }, every: { value: 1, unit: 'hr' }, ignoreKeys: [] })
  await run('{"a":1}')
  await release('2.0.0')
  clock.t += 60_000
  await run('{"a":2}')
  await cloud.sendDigests(clock.t)
  const digest = mailer.sent.filter((mail) => mail.subject === 'Sideglass weekly digest').at(-1)!.text
  assert.ok(digest.startsWith('com.shop.app\n\n'), digest)
  assert.ok(digest.indexOf('version changed') < digest.indexOf('Cart:'), 'the high release leads')
})

// --- UI snapshots (KWIK-1295) ---

/** A PNG-shaped picture: the PNG signature, then bytes that make it unique. */
function png(seed: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new TextEncoder().encode(seed)])
}

function sha(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function uiScreen(id: string, patch: { label?: string; structure?: string[]; title?: string; shot?: Uint8Array | null; step?: number; calls?: UiSnapshotScreen['calls'] } = {}): UiSnapshotScreen {
  return {
    id,
    activity: `com.demo.shop/.${id}`,
    label: patch.label ?? id[0].toUpperCase() + id.slice(1),
    hash: (patch.structure ?? [`FrameLayout:${id}`]).join('|'),
    structure: patch.structure ?? [`FrameLayout:${id}`],
    elements: [{ text: patch.title ?? `${id} title`, desc: '', id: `${id}_title`, cls: 'android.widget.TextView', clickable: false, bounds: [0, 0, 100, 40] }],
    volatile: [],
    shotSha256: patch.shot ? sha(patch.shot) : null,
    step: patch.step ?? 0,
    calls: patch.calls ?? [],
  }
}

function uiSnap(versionName: string, patch: Partial<UiSnapshot> = {}): UiSnapshot {
  return {
    format: 1,
    packageName: 'com.demo.shop',
    versionName,
    versionCode: null,
    flow: { name: 'checkout', sha256: 'f'.repeat(64), steps: 3 },
    device: { model: 'Pixel 7', sdk: 34, width: 1080, height: 2400, density: 420, locale: 'en-IN' },
    capturedAt: Date.parse('2026-06-01T10:00:00Z'),
    durationMs: 9000,
    complete: true,
    steps: [{ index: 0, do: 'launch', ok: true }],
    screens: [uiScreen('home')],
    edges: [],
    notifications: [],
    ...patch,
  }
}

function uiBody(snapshot: UiSnapshot, confirmedRight: unknown = true): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(JSON.stringify({ ...snapshot, confirmedRight }))
}

const CART_CALL = { method: 'GET', host: 'api.example.com', template: '/v1/cart/{cartId}' }
const SHOTS = { home: png('home'), cart1: png('cart-1'), cart2: png('cart-2'), paylater: png('paylater') }

/** 4.12.0: Home → Cart, complete. 4.13.1: Home's title changed, Cart gained a widget, a Pay later screen and a notification, and the run stopped at step 3. */
function shopRuns(): [UiSnapshot, UiSnapshot] {
  const t = Date.parse('2026-06-01T10:00:00Z')
  const before = uiSnap('4.12.0', {
    capturedAt: t,
    steps: [
      { index: 0, do: 'launch', ok: true, screenId: 'home' },
      { index: 1, do: 'tap Cart', ok: true, screenId: 'cart' },
      { index: 2, do: 'tap Pay', ok: true },
      { index: 3, do: 'tap Done', ok: true },
    ],
    screens: [uiScreen('home', { title: 'Welcome', shot: SHOTS.home }), uiScreen('cart', { structure: ['FrameLayout:cart', 'Button:checkout'], shot: SHOTS.cart1, step: 1, calls: [CART_CALL] })],
    edges: [{ from: 'home', to: 'cart', step: 1, label: 'tap Cart' }],
  })
  const after = uiSnap('4.13.1', {
    capturedAt: t + 86_400_000,
    complete: false,
    steps: [
      { index: 0, do: 'launch', ok: true, screenId: 'home' },
      { index: 1, do: 'tap Cart', ok: true, screenId: 'cart' },
      { index: 2, do: 'tap Pay later', ok: true, screenId: 'paylater' },
      { index: 3, do: 'tap Done', ok: false, error: 'No element "Done"' },
    ],
    screens: [
      uiScreen('home', { title: 'Hello', shot: SHOTS.home }),
      uiScreen('cart', { structure: ['FrameLayout:cart', 'Button:checkout', 'TextView:paylater'], shot: SHOTS.cart2, step: 1, calls: [CART_CALL] }),
      uiScreen('paylater', { label: 'Pay later', shot: SHOTS.paylater, step: 2 }),
    ],
    edges: [
      { from: 'home', to: 'cart', step: 1, label: 'tap Cart' },
      { from: 'cart', to: 'paylater', step: 2, label: 'tap Pay later' },
    ],
    notifications: [{ channel: 'offers', title: 'Pay later is here', text: 'Split it in 3' }],
  })
  return [before, after]
}

/** A workspace with R2 that tracks com.demo.shop, a webhook channel, and a watch on the cart call linked to the app. */
async function uiSetup(options: { enforcePlans?: boolean } = {}) {
  const posts: unknown[] = []
  const fetchImpl = async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).includes('play.google.com')) return new Response(listing('4.12.0'), { status: 200 })
    if (String(url).startsWith('https://hooks.example.com/')) {
      posts.push(JSON.parse(String(init?.body)))
      return new Response('ok')
    }
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  }
  const clockRef = { t: Date.parse('2026-06-02T12:00:00Z'), now() { return this.t } }
  const bucket = new MemoryBucket(clockRef)
  const { cloud, mailer, clock } = setup(fetchImpl as typeof fetch, 100, undefined, { bucket, clock: clockRef, enforcePlans: options.enforcePlans ?? false })
  const who = await cloud.principalFromToken((await signUp(cloud, mailer, `ui${Math.random().toString(36).slice(2)}@example.com`)).token)
  const app = await cloud.addApp(who, 'com.demo.shop')
  await cloud.addChannel(who, { kind: 'webhook', target: 'https://hooks.example.com/sideglass' })
  const watch = await cloud.createWatch(who, { name: 'Cart', packageName: 'com.demo.shop', request: { method: 'GET', url: 'https://api.example.com/v1/cart/8812', headers: {} }, every: { value: 1, unit: 'hr' }, ignoreKeys: [] })
  const runner = await cloud.createToken(who, 'runner')
  const call: Call = (path, init) => handle(new Request(`https://cloud.test${path}`, { ...init, headers: { authorization: `Bearer ${runner.token}`, ...(init?.headers ?? {}) } }), cloud)
  return { cloud, who, app, watch, bucket, clock, posts, call, mailer }
}

const UI = '/v1/workspaces/current/ui-snapshots'

test('UI snapshots: upload, missing screenshots, list, get, a screenshot, compare and delete', async () => {
  const { cloud, who, app, watch, bucket, posts, call } = await uiSetup()
  const [before, after] = shopRuns()

  assert.equal((await call(UI, { method: 'POST', body: uiBody(before, false) })).status, 400)
  const invalid = await call(UI, { method: 'POST', body: uiBody({ ...before, screens: [{ ...before.screens[0], shotSha256: 'nope' }] }) })
  assert.equal(invalid.status, 400)
  assert.match(((await invalid.json()) as { error: string }).error, /shotSha256/)
  assert.equal((await call(UI, { method: 'POST', body: new Uint8Array(5 * 1024 * 1024 + 1) })).status, 413)

  const first = await call(UI, { method: 'POST', body: uiBody(before) })
  assert.equal(first.status, 201)
  const one = (await first.json()) as { id: string; missingShots: string[]; tracked: boolean; url: string }
  assert.equal(one.tracked, true)
  assert.deepEqual(one.missingShots.sort(), [sha(SHOTS.home), sha(SHOTS.cart1)].sort())
  assert.ok(one.url.startsWith(`https://cloud.test/dashboard/apps/${app.id}?tab=ui`))
  // The first run of a flow has nothing to compare against.
  assert.equal(posts.length, 0)
  // D1 keeps the row only; the body is encrypted in R2.
  assert.ok(!dump(cloud).includes('Welcome'))
  const body = bucket.objects.get(`ui/${who.workspace.id}/snapshots/${one.id}.json`)
  assert.ok(body && !body.value.includes('Welcome'))

  const put = (id: string, name: string, bytes: Uint8Array) => call(`${UI}/${id}/shots/${name}`, { method: 'PUT', headers: { 'content-type': 'image/png' }, body: bytes as BodyInit })
  assert.equal((await put(one.id, sha(SHOTS.paylater), SHOTS.paylater)).status, 404, 'a picture the snapshot does not name')
  assert.equal((await put(one.id, sha(SHOTS.home), SHOTS.cart1)).status, 400, 'bytes that do not hash to the name')
  const text = new TextEncoder().encode('not a picture')
  assert.equal((await put(one.id, sha(SHOTS.home), text)).status, 415)
  assert.equal((await put(one.id, sha(SHOTS.home), new Uint8Array(1024 * 1024 + 1))).status, 413)
  for (const shot of [SHOTS.home, SHOTS.cart1]) assert.equal((await put(one.id, sha(shot), shot)).status, 200)

  const second = (await (await call(UI, { method: 'POST', body: uiBody(after) })).json()) as { id: string; missingShots: string[]; tracked: boolean }
  // Home's picture is stored once per workspace.
  assert.deepEqual(second.missingShots.sort(), [sha(SHOTS.cart2), sha(SHOTS.paylater)].sort())
  for (const shot of [SHOTS.cart2, SHOTS.paylater]) assert.equal((await put(second.id, sha(shot), shot)).status, 200)
  assert.equal([...bucket.objects.keys()].filter((key) => key.includes('/shots/')).length, 4)

  // One change per kind, each alerted once, with the severity the PRD gives it.
  const changes = (await cloud.appTimeline(who, app.id)).changes.filter((change) => change.type.startsWith('ui-'))
  assert.deepEqual(Object.fromEntries(changes.map((change) => [change.type, change.severity])), {
    'ui-flow-broken': 'high',
    'ui-screens': 'normal',
    'ui-layout': 'normal',
    'ui-navigation': 'normal',
    'ui-notifications': 'normal',
    'ui-text': 'low',
  })
  const alerts = posts as { text: string; event: { type: string; url: string; changes: { new: string }[] } }[]
  assert.deepEqual(alerts.map((alert) => alert.event.type).sort(), changes.map((change) => change.type).sort())
  const broken = alerts.find((alert) => alert.event.type === 'ui-flow-broken')!
  assert.match(broken.text, /^com\.demo\.shop 4\.13\.1: The flow broke in the new version at step 3 \(tap Done\)/)
  assert.ok(broken.event.url.includes(`from=${one.id}`) && broken.event.url.includes(`to=${second.id}`))
  assert.match(alerts.find((alert) => alert.event.type === 'ui-text')!.event.changes[0].new, /home_title text changed from "Welcome" to "Hello"/)

  const list = (await (await call(`${UI}?package=com.demo.shop&flow=checkout`)).json()) as { snapshots: { id: string; versionName: string; r2Key?: string }[] }
  assert.deepEqual(list.snapshots.map((row) => row.versionName), ['4.13.1', '4.12.0'])
  assert.equal(list.snapshots[0].r2Key, undefined)
  const got = (await (await call(`${UI}/${second.id}`)).json()) as { complete: boolean; body: UiSnapshot }
  assert.equal(got.complete, false)
  assert.equal(got.body.screens[0].elements[0].text, 'Hello')

  const image = await call(`${UI}/${second.id}/shots/${sha(SHOTS.paylater)}`)
  assert.equal(image.status, 200)
  assert.equal(image.headers.get('cache-control'), 'private, no-store')
  assert.equal(image.headers.get('content-type'), 'image/png')
  assert.deepEqual(new Uint8Array(await image.arrayBuffer()), SHOTS.paylater)
  assert.equal((await call(`${UI}/${one.id}/shots/${sha(SHOTS.paylater)}`)).status, 404, 'only through a snapshot that names it')

  const compared = (await (await call(`${UI}/compare?from=${one.id}&to=${second.id}`)).json()) as {
    diff: { screens: { added: { id: string }[]; changed: { after: { id: string } }[]; unchanged: number }; incomplete: { after: boolean } }
    to: { screens: { id: string; shotSha256: string | null }[] }
    watches: Record<string, { id: string; name: string }[]>
  }
  assert.deepEqual(compared.diff.screens.added.map((screen) => screen.id), ['paylater'])
  assert.deepEqual(compared.diff.screens.changed.map((screen) => screen.after.id).sort(), ['cart', 'home'])
  assert.equal(compared.diff.incomplete.after, true)
  assert.equal(compared.to.screens.find((screen) => screen.id === 'cart')?.shotSha256, sha(SHOTS.cart2))
  // The screen that calls the linked watch's request shows that watch.
  assert.deepEqual(compared.watches, { cart: [{ id: watch.id, name: 'Cart', method: 'GET', url: 'https://api.example.com/v1/cart/8812', lastChange: null }] })
  assert.equal((await call(`${UI}/compare?from=${one.id}`)).status, 400)

  // Another app's snapshot cannot be compared with this one, and an untracked app records nothing.
  const other = (await (await call(UI, { method: 'POST', body: uiBody(uiSnap('1.0', { packageName: 'com.other.app' })) })).json()) as { id: string; tracked: boolean; missingShots: string[] }
  assert.equal(other.tracked, false)
  assert.equal((await call(`${UI}/compare?from=${one.id}&to=${other.id}`)).status, 400)
  const later = (await (await call(UI, { method: 'POST', body: uiBody(uiSnap('1.1', { packageName: 'com.other.app', capturedAt: Date.parse('2026-06-03T00:00:00Z'), screens: [] })) })).json()) as { tracked: boolean }
  assert.equal(later.tracked, false)
  assert.equal(posts.length, 6)

  // Deleting the first run removes its body and the picture only it named; Home's stays for the second run.
  assert.equal((await call(`${UI}/${one.id}`, { method: 'DELETE' })).status, 200)
  assert.equal((await call(`${UI}/${one.id}`)).status, 404)
  assert.ok(!bucket.objects.has(`ui/${who.workspace.id}/snapshots/${one.id}.json`))
  assert.ok(!bucket.objects.has(`ui/${who.workspace.id}/shots/${sha(SHOTS.cart1)}`))
  assert.ok(bucket.objects.has(`ui/${who.workspace.id}/shots/${sha(SHOTS.home)}`))
  assert.equal((await call(`${UI}/${second.id}/shots/${sha(SHOTS.home)}`)).status, 200)
  assert.deepEqual(rows(cloud, 'ui_shots').map((row) => row.sha256).sort(), [sha(SHOTS.home), sha(SHOTS.cart2), sha(SHOTS.paylater)].sort())
})

test('CI check: the first run is the baseline, a missing call or a changed shape fails, the flag updates the baseline, a baseline is never pruned', async () => {
  const { cloud, who, call } = await uiSetup()
  const login = { method: 'POST', host: 'api.demo.shop', template: '/v1/login', shape: '{token:string}' }
  const feed = { method: 'GET', host: 'api.demo.shop', template: '/v1/feed', shape: '{items:array}' }
  let day = 0
  const upload = async (version: string, calls: UiSnapshotScreen['calls'], complete = true) =>
    (await cloud.uploadUiSnapshot(who, uiBody(uiSnap(version, { complete, capturedAt: Date.parse('2026-06-01T00:00:00Z') + ++day * 86_400_000, screens: [uiScreen('home', { calls })] })))).id
  const check = async (snapshotId: string, updateBaseline?: boolean) => {
    const res = await call('/v1/workspaces/current/ci/check', { method: 'POST', body: JSON.stringify({ snapshotId, updateBaseline }), headers: { 'content-type': 'application/json' } })
    assert.equal(res.status, 200)
    return (await res.json()) as Awaited<ReturnType<typeof cloud.ciCheck>>
  }

  const v1 = await upload('1', [login, feed])
  const first = await check(v1)
  assert.deepEqual([first.firstRun, first.check.ok, first.baselineUpdated], [true, true, true])

  const v2 = await upload('2', [login])
  const missing = await check(v2)
  assert.equal(missing.check.ok, false)
  assert.deepEqual(missing.check.missing, ['GET api.demo.shop /v1/feed'])
  assert.equal(missing.baselineVersion, '1')
  assert.equal(missing.baselineUpdated, false)

  const v3 = await upload('3', [login, { ...feed, shape: '{rows:array}' }])
  const shape = await check(v3)
  assert.equal(shape.check.ok, false)
  assert.deepEqual(shape.check.shapeChanged.map((item) => [item.was, item.now]), [['{items:array}', '{rows:array}']])

  // The baseline is still v1 after newer runs; the unbilled limit keeps at least 100, so prune by hand is not reached here.
  assert.equal(((await (await call('/v1/workspaces/current/ci/baseline?package=com.demo.shop&flow=checkout')).json()) as { baseline: { id: string } }).baseline.id, v1)

  const updated = await check(v3, true)
  assert.deepEqual([updated.check.ok, updated.baselineUpdated], [false, true])
  assert.equal((await check(v3)).check.ok, true)

  const broken = await upload('4', [login], false)
  const stopped = await check(broken, true)
  assert.equal(stopped.check.ok, false)
  assert.equal(stopped.baselineUpdated, false)
  const put = await call('/v1/workspaces/current/ci/baseline', { method: 'PUT', body: JSON.stringify({ snapshotId: broken }), headers: { 'content-type': 'application/json' } })
  assert.equal(put.status, 409)
})

test('CI check: the baseline survives the plan keeping only 2 newer runs', async () => {
  const { cloud, who } = await uiSetup({ enforcePlans: true })
  const upload = async (version: string, day: number) =>
    (await cloud.uploadUiSnapshot(who, uiBody(uiSnap(version, { capturedAt: Date.parse('2026-06-01T00:00:00Z') + day * 86_400_000 })))).id
  const base = await upload('1', 1)
  assert.equal((await cloud.ciCheck(who, { snapshotId: base })).baselineUpdated, true)
  for (const day of [2, 3, 4]) await upload(String(day), day)
  const kept = (await cloud.listUiSnapshots(who, { packageName: 'com.demo.shop', flowName: 'checkout' })).snapshots.map((row) => row.versionName)
  assert.ok(kept.includes('1'), kept.join())
  assert.equal((await cloud.getCiBaseline(who, 'com.demo.shop', 'checkout')).baseline?.id, base)
})

test('CI check: a baseline inside the plan\'s keep window does not keep an older run too', async () => {
  const { cloud, who } = await uiSetup({ enforcePlans: true })
  const upload = async (version: string, day: number) =>
    (await cloud.uploadUiSnapshot(who, uiBody(uiSnap(version, { capturedAt: Date.parse('2026-06-01T00:00:00Z') + day * 86_400_000 })))).id
  await upload('1', 1)
  const base = await upload('2', 2)
  await cloud.setCiBaselineTo(who, base)
  // Free keeps 2: the new run and the baseline, which is the next newest. Run 1 falls out.
  await upload('3', 3)
  const kept = (await cloud.listUiSnapshots(who, { packageName: 'com.demo.shop', flowName: 'checkout' })).snapshots.map((row) => row.versionName)
  assert.deepEqual(kept, ['3', '2'])
})

test('UI snapshots are refused without R2, never stored in D1', async () => {
  const { cloud, mailer } = setup()
  const who = await cloud.principalFromToken((await signUp(cloud, mailer, 'nobucket@example.com')).token)
  await assert.rejects(() => cloud.uploadUiSnapshot(who, uiBody(uiSnap('1.0'))), (error: Error & { status?: number }) => error.status === 503)
  assert.equal(rows(cloud, 'ui_snapshots').length, 0)
})

test('UI snapshots: the plan keeps so many per app and flow, the oldest pruned on upload; billing off keeps at least 100', async () => {
  const { cloud, who, bucket } = await uiSetup({ enforcePlans: true })
  const upload = async (version: string, day: number, shot: Uint8Array) => {
    const result = await cloud.uploadUiSnapshot(who, uiBody(uiSnap(version, { capturedAt: Date.parse('2026-06-01T00:00:00Z') + day * 86_400_000, screens: [uiScreen('home', { shot })] })))
    await cloud.putUiShot(who, result.id, sha(shot), shot)
    return result.id
  }
  // Free keeps 2.
  const oldest = await upload('1', 1, png('one'))
  await upload('2', 2, png('two'))
  await upload('3', 3, png('three'))
  const kept = (await cloud.listUiSnapshots(who, { packageName: 'com.demo.shop', flowName: 'checkout' })).snapshots
  assert.deepEqual(kept.map((row) => row.versionName), ['3', '2'])
  assert.ok(!kept.some((row) => row.id === oldest))
  assert.ok(!bucket.objects.has(`ui/${who.workspace.id}/snapshots/${oldest}.json`))
  assert.ok(!bucket.objects.has(`ui/${who.workspace.id}/shots/${sha(png('one'))}`))
  // Another flow has its own count.
  await cloud.uploadUiSnapshot(who, uiBody(uiSnap('3', { flow: { name: 'login', sha256: 'e'.repeat(64), steps: 1 } })))
  assert.equal((await cloud.listUiSnapshots(who, { packageName: 'com.demo.shop' })).snapshots.length, 3)

  const off = await uiSetup({ enforcePlans: false })
  const plans = (await off.cloud.listPlans('admin-secret')).plans.map((plan) => ({ ...plan, uiSnapshots: 2 }))
  await off.cloud.setPlans('admin-secret', plans)
  for (let day = 1; day <= 3; day++) await off.cloud.uploadUiSnapshot(off.who, uiBody(uiSnap(String(day), { capturedAt: Date.parse('2026-06-01T00:00:00Z') + day * 86_400_000 })))
  assert.equal((await off.cloud.listUiSnapshots(off.who, {})).snapshots.length, 3)
})

test('UI snapshots follow the workspace: the export has the rows, account deletion removes the rows and ui/ in R2', async () => {
  const { cloud, who, bucket, clock } = await uiSetup()
  const [before] = shopRuns()
  const { id } = await cloud.uploadUiSnapshot(who, uiBody(before))
  await cloud.putUiShot(who, id, sha(SHOTS.home), SHOTS.home)
  const exported = (await cloud.exportAccount(who)) as { workspaces: { uiSnapshots: { id: string; r2Key?: string; flowName: string }[] }[] }
  assert.deepEqual(exported.workspaces[0].uiSnapshots.map((row) => [row.id, row.flowName, row.r2Key]), [[id, 'checkout', undefined]])
  assert.ok([...bucket.objects.keys()].some((key) => key.startsWith(`ui/${who.workspace.id}/`)))

  const { dueAt } = await cloud.requestDeletion(who)
  clock.t = dueAt + 1
  assert.equal(await cloud.purgeUser(who.user.id, clock.t), true)
  assert.ok(![...bucket.objects.keys()].some((key) => key.startsWith(`ui/${who.workspace.id}/`)))
  assert.equal(rows(cloud, 'ui_snapshots').length, 0)
  assert.equal(rows(cloud, 'ui_shots').length, 0)
})

// --- flow replay (P4-11 to P4-15) ---

const FLOW = {
  name: 'Sign in',
  package: 'com.demo.shop',
  steps: [{ do: 'launch' }, { do: 'tap', by: { text: 'Log in' } }, { do: 'text', secret: 'password' }, { do: 'capture' }],
}

test('a saved flow keeps its secrets sealed: never in a reply, a row or the export (P4-11, P4-15)', async () => {
  const { cloud, who } = await phoneSetup('pro')
  const made = await cloud.createFlow(who, { flow: FLOW, secrets: { password: 'hunter2-very-secret' } })
  assert.deepEqual(made.secrets, ['password'])
  assert.equal(JSON.stringify(made).includes('hunter2'), false)
  assert.equal(JSON.stringify(await cloud.getFlow(who, made.id)).includes('hunter2'), false)
  assert.equal(JSON.stringify(await cloud.listFlows(who)).includes('hunter2'), false)
  assert.equal(dump(cloud).includes('hunter2'), false)
  assert.ok(rows(cloud, 'flows')[0].secrets_cipher)
  // A flow with typed text is refused only when it is malformed; one that names a secret is kept as is.
  await assert.rejects(() => cloud.createFlow(who, { flow: { ...FLOW, steps: [] } }), /non-empty/)
  // Removing the secret step drops the stored value with it.
  const edited = await cloud.updateFlow(who, made.id, { flow: { ...FLOW, steps: FLOW.steps.filter((s) => s.do !== 'text') } })
  assert.deepEqual(edited.secrets, [])
  assert.equal(rows(cloud, 'flows')[0].secrets_cipher, null)
  // Another workspace cannot read it.
  const other = await phoneSetup('pro')
  await assert.rejects(() => other.cloud.getFlow(other.who, made.id), /no such flow/)
})

test('scheduled replay is paid and limited by plan minutes (P4-13)', async () => {
  const free = await phoneSetup('free')
  const freeFlow = await free.cloud.createFlow(free.who, { flow: FLOW })
  await assert.rejects(() => free.cloud.scheduleFlow(free.who, freeFlow.id, { every: 'daily' }), /Upgrade to Pro/)

  const { cloud, who } = await phoneSetup('pro')
  const made = await cloud.createFlow(who, { flow: FLOW })
  await assert.rejects(() => cloud.scheduleFlow(who, made.id, { every: 30 }), /hourly to weekly/)
  await assert.rejects(() => cloud.scheduleFlow(who, made.id, { every: 'weekly-ish' }), /hourly to weekly/)
  // Hourly is 720 runs of about 5 minutes a month: over Pro's 300.
  await assert.rejects(() => cloud.scheduleFlow(who, made.id, { every: 'hourly' }), (error: Error & { status?: number }) => error.status === 402 && /3600 phone minutes/.test(error.message))
  const daily = await cloud.scheduleFlow(who, made.id, { every: 'daily' })
  assert.equal(daily.everyMinutes, 1440)
  assert.ok(daily.nextRunAt)
  assert.equal((await cloud.scheduleFlow(who, made.id, { every: 'weekly' })).everyMinutes, 10080)
  assert.equal((await cloud.scheduleFlow(who, made.id, { every: null })).nextRunAt, null)
})

const RUNNER_KEY = 'runner-key-test'
const LAB = 'https://lab1.test'

async function runnerSetup(plan: 'pro' | 'team' | 'free' = 'pro') {
  const key = await newPhoneKey()
  const clock = { t: Date.parse('2026-06-01T12:00:00Z'), now() { return this.t } }
  // The Play listing, so a test can track the flow's app.
  const fetchImpl = async (url: string | URL | Request) => (String(url).includes('play.google.com') ? new Response(listing('4.12.0'), { status: 200 }) : new Response('{}', { status: 200 }))
  const env = setup(fetchImpl as typeof fetch, 100, undefined, { phoneKey: key.privateKey, phoneHosts: PHONE_HOSTS, flowRunnerKey: RUNNER_KEY, clock, bucket: new MemoryBucket(clock) })
  const session = await signUp(env.cloud, env.mailer, `runner-${plan}@example.com`)
  const who = await env.cloud.principalFromToken(session.token)
  if (plan !== 'free') {
    const bought = { id: `evt_${plan}`, occurredAt: env.clock.t, type: 'checkout.completed', workspaceId: who.workspace.id, plan, customerId: 'cus' }
    await env.cloud.ingestWebhook(JSON.stringify(bought), await env.billing.sign(JSON.stringify(bought)))
  }
  return { ...env, clock, who }
}

type Claimed = { run: { id: string }; flow: { steps: unknown[] }; secrets: Record<string, string>; phone: { id: string; uiToken: string; slot: number; host: string } }
const claim = (cloud: CloudService, slots = [1, 2], key = RUNNER_KEY) => cloud.claimFlowRun(`Bearer ${key}`, { host: LAB, slots })

test('a due flow queues one run, a lab claims it on its own phone with the secrets, and it is billed once as phone minutes (P4-13, P4-15)', async () => {
  const { cloud, clock, who } = await runnerSetup('pro')
  const made = await cloud.createFlow(who, { flow: FLOW, secrets: { password: 'hunter2-very-secret' } })
  await cloud.scheduleFlow(who, made.id, { every: 'daily' })
  await cloud.cron('* * * * *')
  assert.equal((await cloud.flowRuns(who, made.id)).runs.length, 0)

  clock.t += 25 * 3600_000
  await cloud.cron('* * * * *')
  clock.t += 61_000
  await cloud.cron('* * * * *')
  const queued = (await cloud.flowRuns(who, made.id)).runs
  assert.deepEqual(queued.map((run) => [run.status, run.scheduled]), [['queued', true]])

  // Only a lab with the runner key, and only for its own slots.
  await assert.rejects(() => claim(cloud, [1], 'wrong'), /Unknown flow runner/)
  await assert.rejects(() => claim(cloud, [9]), /not cloud phones of this lab/)
  await assert.rejects(() => cloud.claimFlowRun(`Bearer ${RUNNER_KEY}`, { host: 'https://other.test', slots: [1] }), /not cloud phones/)

  const claimed = (await claim(cloud, [2])) as Claimed
  assert.deepEqual(claimed.secrets, { password: 'hunter2-very-secret' })
  assert.equal(claimed.phone.slot, 2)
  assert.equal(claimed.phone.host, LAB)
  assert.equal((await claim(cloud) as { run: unknown }).run, null)
  const bearer = `Bearer ${claimed.phone.uiToken}`

  // The lab beats like any phone; the minutes are the session's, counted once.
  clock.t += 3 * 60_000 + 10_000
  await cloud.phoneHeartbeat(bearer, { host: LAB, phone: 2, state: 'running' })
  const done = await cloud.finishFlowRun(bearer, claimed.run.id, { passed: false, failedStep: 1, error: 'Typed hunter2-very-secret but no field', failShot: 'a'.repeat(64) })
  assert.equal(done.status, 'failed')
  assert.equal(done.minutes, 4)
  assert.equal(done.error, 'Typed *** but no field')
  assert.equal(done.failedStep, 1)
  assert.equal(done.failShot, 'a'.repeat(64))
  assert.equal(dump(cloud).includes('hunter2'), false)
  assert.equal((await cloud.entitlements(who)).usage.phoneMinutes, 4)
  // The session ended with the run, so a later beat bills nothing more.
  clock.t += 10 * 60_000
  await cloud.phoneHeartbeat(bearer, { host: LAB, phone: 2, state: 'running' })
  assert.equal((await cloud.entitlements(who)).usage.phoneMinutes, 4)
  await assert.rejects(() => cloud.finishFlowRun(bearer, claimed.run.id, { passed: true }), /not running/)
})

test('a CI run carries its build: stored before the run is queued, fetched by the lab with the run\'s phone token, deleted when it ends (P4-25)', async () => {
  const { cloud, who } = await runnerSetup('pro')
  const made = await cloud.createFlow(who, { flow: FLOW })
  const api = await cloud.createToken(who, 'ci')
  const call = (path: string, init?: RequestInit) => handle(new Request(`https://cloud.test${path}`, { ...init, headers: { authorization: `Bearer ${api.token}`, ...(init?.headers ?? {}) } }), cloud)
  const apk = new TextEncoder().encode('PK\x03\x04 a test build')
  const apkHeaders = { 'content-type': 'application/vnd.android.package-archive', 'content-length': String(apk.byteLength) }

  const tooBig = await call(`/v1/workspaces/current/flows/${made.id}/runs`, { method: 'POST', body: apk, headers: { ...apkHeaders, 'content-length': String(101 * 1024 * 1024) } })
  assert.equal(tooBig.status, 413)
  assert.equal((await cloud.flowRuns(who, made.id)).runs.length, 0, 'a refused build queues nothing')

  const queued = await call(`/v1/workspaces/current/flows/${made.id}/runs`, { method: 'POST', body: apk, headers: apkHeaders })
  assert.equal(queued.status, 201)
  const run = (await queued.json()) as { id: string; status: string; build: boolean }
  assert.deepEqual([run.status, run.build], ['queued', true])

  const claimed = (await claim(cloud)) as Claimed & { build: boolean }
  assert.equal(claimed.run.id, run.id)
  assert.equal(claimed.build, true)
  const bearer = `Bearer ${claimed.phone.uiToken}`
  const fetchBuild = () => handle(new Request(`https://cloud.test/cloud/flow-runs/${run.id}/build`, { headers: { authorization: bearer } }), cloud)
  const got = await fetchBuild()
  assert.equal(got.status, 200)
  assert.deepEqual(new Uint8Array(await got.arrayBuffer()), apk)
  assert.equal((await handle(new Request(`https://cloud.test/cloud/flow-runs/${run.id}/build`, { headers: { authorization: `Bearer ${api.token}` } }), cloud)).status, 401, 'only the run\'s phone token')

  const watching = (await (await call(`/v1/workspaces/current/flows/${made.id}/runs/${run.id}`)).json()) as { status: string }
  assert.equal(watching.status, 'running')
  await cloud.finishFlowRun(bearer, run.id, { passed: true })
  assert.equal((await fetchBuild()).status, 409, 'the run is over')
  assert.equal([...(cloud.bucket as MemoryBucket).objects.keys()].some((key) => key.startsWith('builds/')), false)

  // A run queued without a body has no build: the lab installs the app as before.
  await call(`/v1/workspaces/current/flows/${made.id}/runs`, { method: 'POST' })
  assert.equal(((await claim(cloud)) as { build: boolean }).build, false)
})

test('a run is taken once, even by two runners at the same time', async () => {
  const { cloud, who } = await runnerSetup('team')
  const made = await cloud.createFlow(who, { flow: FLOW })
  await cloud.runFlow(who, made.id)
  const [a, b] = await Promise.all([claim(cloud, [1]), claim(cloud, [2])])
  const got = [a, b].filter((c) => (c as { run: unknown }).run !== null)
  assert.equal(got.length, 1)
  assert.equal(rows(cloud, 'phone_sessions').length, 1)
})

test('a phone token only reaches its own run: another run or workspace is refused (P4-13)', async () => {
  const { cloud, who } = await runnerSetup('team')
  const made = await cloud.createFlow(who, { flow: FLOW })
  await cloud.runFlow(who, made.id)
  await cloud.runFlow(who, (await cloud.createFlow(who, { flow: { ...FLOW, name: 'Other' } })).id)
  const first = (await claim(cloud, [1])) as Claimed
  const second = (await claim(cloud, [2])) as Claimed
  await assert.rejects(() => cloud.finishFlowRun(`Bearer ${first.phone.uiToken}`, second.run.id, { passed: true }), /no such run on this phone/)
  await assert.rejects(() => cloud.finishFlowRun('Bearer nope', first.run.id, { passed: true }), /Phone token refused/)
  await assert.rejects(() => cloud.uploadFlowRunSnapshot(`Bearer ${second.phone.uiToken}`, first.run.id, new TextEncoder().encode('{}')), /no such run on this phone/)
})

test('a scheduled run with no minutes left is recorded as failed, not started (P4-13)', async () => {
  const { cloud, clock, who } = await runnerSetup('pro')
  const made = await cloud.createFlow(who, { flow: FLOW })
  await cloud.scheduleFlow(who, made.id, { every: 'weekly' })
  // Use up the plan's 300 minutes with one long run.
  await cloud.runFlow(who, made.id)
  const first = (await claim(cloud)) as Claimed
  // A long run keeps its 15-minute phone token fresh, as the lab runner does, until the minutes run out.
  let token = first.phone.uiToken
  for (let i = 0; i < 30; i++) {
    clock.t += 10 * 60_000
    await cloud.phoneHeartbeat(`Bearer ${token}`, { host: LAB, phone: first.phone.slot, state: 'running' })
    if (i < 29) token = (await cloud.refreshFlowRunToken(`Bearer ${token}`, first.run.id)).uiToken
  }
  await assert.rejects(() => cloud.refreshFlowRunToken(`Bearer ${token}`, first.run.id), /No phone minutes left|ended/)
  await cloud.finishFlowRun(`Bearer ${token}`, first.run.id, { passed: true })
  clock.t += 8 * 86_400_000 - 300 * 60_000
  await cloud.cron('* * * * *')
  const runs = (await cloud.flowRuns(who, made.id)).runs
  assert.deepEqual(runs.map((run) => [run.status, run.scheduled, run.error]), [['failed', true, 'No phone minutes left this month.'], ['passed', false, null]])
})

test('a runner that stops answering has its run failed and its phone closed, so it stops billing', async () => {
  const { cloud, clock, who } = await runnerSetup('pro')
  const made = await cloud.createFlow(who, { flow: FLOW })
  await cloud.runFlow(who, made.id)
  const claimed = (await claim(cloud)) as Claimed
  clock.t += 31 * 60_000
  await cloud.cron('* * * * *')
  const [run] = (await cloud.flowRuns(who, made.id)).runs
  assert.equal(run.status, 'failed')
  assert.equal(run.minutes, 31)
  assert.ok(rows(cloud, 'phone_sessions').every((s) => s.ended_at !== null))
  assert.equal(rows(cloud, 'phone_sessions')[0].id, claimed.phone.id)
})

test('a scheduled run uploads its snapshot and screenshots with the phone token, compared with the last complete run (P4-14)', async () => {
  const { cloud, who } = await runnerSetup('pro')
  const day = 86_400_000
  const [good] = shopRuns()
  await cloud.addApp(who, good.packageName)
  const base = await cloud.uploadUiSnapshot(who, uiBody(good))
  const made = await cloud.createFlow(who, { flow: { ...FLOW, package: good.packageName, name: good.flow.name } })
  await cloud.runFlow(who, made.id)
  const claimed = (await claim(cloud)) as Claimed
  const bearer = `Bearer ${claimed.phone.uiToken}`
  const shot = png('run-home')
  const next = { ...good, versionName: '4.14.0', capturedAt: good.capturedAt + day, screens: good.screens.map((s, i) => (i === 0 ? { ...s, shotSha256: sha(shot) } : s)) }
  const uploaded = await cloud.uploadFlowRunSnapshot(bearer, claimed.run.id, uiBody(next))
  assert.match(uploaded.url, new RegExp(`from=${base.id}`))
  assert.ok(uploaded.missingShots.includes(sha(shot)))
  await cloud.putFlowRunShot(bearer, claimed.run.id, sha(shot), shot)
  const done = await cloud.finishFlowRun(bearer, claimed.run.id, { passed: true })
  assert.equal(done.snapshotId, uploaded.id)
})

test('a run that broke is compared with the last run that passed, and never becomes the baseline (P4-14)', async () => {
  const { cloud, who } = await uiSetup()
  const day = 86_400_000
  const [good] = shopRuns()
  const base = await cloud.uploadUiSnapshot(who, uiBody({ ...good, capturedAt: good.capturedAt }))
  const broken = await cloud.uploadUiSnapshot(who, uiBody({ ...good, versionName: '4.13.0', complete: false, steps: [{ index: 0, do: 'launch', ok: false, error: 'x' }], capturedAt: good.capturedAt + day }))
  const again = await cloud.uploadUiSnapshot(who, uiBody({ ...good, versionName: '4.14.0', capturedAt: good.capturedAt + 2 * day }))
  assert.match(broken.url, new RegExp(`from=${base.id}`))
  assert.match(again.url, new RegExp(`from=${base.id}`))
})

test('a flow saved on a cloud phone goes to the workspace that holds the phone, only while it is open (P4-11)', async () => {
  const { cloud, who } = await runnerSetup('pro')
  const phone = await cloud.openPhone(who)
  const saved = await cloud.createFlowFromPhone(`Bearer ${phone.uiToken}`, { name: 'Checkout', flow: FLOW, secrets: { password: 'hunter2-very-secret' } })
  assert.deepEqual((await cloud.listFlows(who)).flows.map((f) => [f.id, f.name, f.secrets]), [[saved.id, 'Checkout', ['password']]])
  assert.equal(dump(cloud).includes('hunter2'), false)
  await assert.rejects(() => cloud.createFlowFromPhone('Bearer forged', { flow: FLOW }), /Phone token refused/)
  await cloud.closePhone(who, phone.id)
  await assert.rejects(() => cloud.createFlowFromPhone(`Bearer ${phone.uiToken}`, { flow: FLOW }), /session has ended/)
})
