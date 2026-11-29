import { packageFromPlayLink } from '../../src/main/store/package-name'
import { foldBilling, type BillingProvider } from './billing'
import { enforcePlanLimits } from './billing-flag'
import { decryptText, encryptText, newWrappedKey, randomId, randomToken, safeEqual, sha256, userCode } from './crypto'
import { diffBody, diffExact, diffListing, diffObfuscated, diffPaths, maskSecret } from './diff'
import { CloudError } from './errors'
import { legalMatches, outdatedPolicies, type LegalAcceptance, type PolicyId } from './legal'
import { fetchPlayListing } from './listing'
import { assertPublicHost, dnsResolve, publicFetch, type Resolver } from './net'
import type {
  AlertChannel,
  AlertRule,
  Analysis,
  BillingNotice,
  ChangeEvent,
  JsonChange,
  Listing,
  RunDiff,
  SdkRule,
  StoredHeader,
  User,
  Watch,
  Workspace,
} from './model'
import type { OAuthProvider } from './oauth'
import { DEFAULT_PLANS, everyLabel, isPlan, limitsFrom, validPlans, type PlanId, type PlanLimits, type PlanRecord } from './plans'
import { DEFAULT_FINGERPRINTS, matchSdks, validFingerprints } from './sdk'
import { MemoryStore } from './store'

const MIN_INTERVAL = 10
const MAX_INTERVAL = 30 * 86_400
const MAX_BODY = 256 * 1024
const AUTH_FAILS = 3
const SESSION_MS = 30 * 86_400_000
const LINK_MS = 15 * 60_000
/** The desktop app opens its link at once, so it only has to live long enough to reach the browser. */
const WEB_LINK_MS = 2 * 60_000
const DELETION_MS = 30 * 86_400_000
const UNIT: Record<string, number> = { sec: 1, min: 60, hr: 3600, day: 86_400 }
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const SENSITIVE = /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token|api-key)$/i

export interface Clock {
  now(): number
}

export interface Mail {
  to: string
  subject: string
  text: string
}

export interface Mailer {
  send(mail: Mail): Promise<void>
}

export interface DigestSentence {
  text: string
  eventIds: string[]
}

export interface DigestWriter {
  write(events: { id: string; summary: string }[]): Promise<{ sentences: DigestSentence[] }>
}

export interface IncomingFacts {
  version: string
  hosts: string[]
  paths: string[]
  permissions: string[]
  exported: string[]
  packageHits: string[]
  flags: string[]
  strings: string[]
  secrets: { kind: string; file: string; value: string }[]
}

export interface Principal {
  user: User
  workspace: Workspace
  kind: 'session' | 'token'
}

export interface CloudDeps {
  store?: MemoryStore
  mailer?: Mailer
  oauth?: Partial<Record<'google' | 'github', OAuthProvider>>
  billing?: BillingProvider
  clock?: Clock
  masterKey?: string
  adminToken?: string
  cronSecret?: string
  origin?: string
  /** Play listings. A fixed public host, so plain fetch. */
  fetch?: typeof fetch
  /** Watches and alert webhooks: addresses a workspace names. Defaults to fetch when that is given (tests), else publicFetch. */
  outboundFetch?: typeof fetch
  /** Resolves a watch or webhook host when it is saved, to refuse private addresses early. */
  resolve?: Resolver
  digest?: DigestWriter
  hostRpm?: number
  /** When false, every workspace gets every paid feature. Defaults to the billing flag. */
  enforcePlans?: boolean
}

export class CloudService {
  readonly store: MemoryStore
  readonly mailer: Mailer | null
  readonly oauth: Partial<Record<'google' | 'github', OAuthProvider>>
  readonly billing: BillingProvider | null
  readonly clock: Clock
  readonly masterKey: string
  readonly adminToken: string
  readonly cronSecret: string
  readonly origin: string
  fetch: typeof fetch
  outboundFetch: typeof fetch
  resolve: Resolver
  digest: DigestWriter | null
  private ticking: Promise<void> | null = null
  hostRpm: number
  readonly enforcePlans: boolean

  constructor(deps: CloudDeps = {}) {
    this.store = deps.store ?? new MemoryStore()
    this.mailer = deps.mailer ?? null
    this.oauth = deps.oauth ?? {}
    this.billing = deps.billing ?? null
    this.clock = deps.clock ?? { now: () => Date.now() }
    this.masterKey = deps.masterKey ?? 'sideglass-cloud-dev-master'
    this.adminToken = deps.adminToken ?? ''
    this.cronSecret = deps.cronSecret ?? ''
    this.origin = (deps.origin ?? 'http://localhost:8787').replace(/\/+$/, '')
    this.fetch = deps.fetch ?? fetch
    this.outboundFetch = deps.outboundFetch ?? deps.fetch ?? publicFetch
    this.resolve = deps.resolve ?? dnsResolve
    this.digest = deps.digest ?? null
    this.hostRpm = deps.hostRpm ?? 30
    this.enforcePlans = deps.enforcePlans ?? enforcePlanLimits()
  }

  /** Plan records as stored now. Read on every call, so an admin change applies to the next request. */
  private plans(): PlanRecord[] {
    return this.store.plans ?? DEFAULT_PLANS
  }

  private planRecord(plan: PlanId): PlanRecord {
    const plans = this.plans()
    return plans.find((item) => item.id === plan) ?? DEFAULT_PLANS.find((item) => item.id === plan)!
  }

  /** The limits a workspace is actually held to. With billing off, that is every feature. */
  private limitsOf(plan: PlanId): PlanLimits {
    return limitsFrom(this.planRecord(this.enforcePlans ? plan : 'team'))
  }

  private now(): number {
    return this.clock.now()
  }

  // --- auth ---

  async requestMagicLink(input: { email?: unknown; legal?: unknown; next?: unknown }): Promise<{ sent: true }> {
    const email = emailOf(input.email)
    const mailer = this.mailer
    if (!mailer) throw new CloudError(503, 'mail', 'Email sign-in is not set up on this server. Sign in with Google or GitHub.')
    const existing = this.store.users.find((user) => user.email === email)
    const legal = legalMatches(input.legal)
    if (!existing && input.legal && !legal) throw new CloudError(400, 'legal', 'Those policies are out of date. Reload the page and accept the current ones.')
    if (!existing && !legal) throw new CloudError(400, 'legal', 'Accept the terms of service, the privacy policy, and the acceptable use policy to create an account.')
    const token = randomToken(32)
    const now = this.now()
    this.store.magic.push({
      id: randomId('ml'),
      email,
      tokenHash: await sha256(token),
      legal: existing ? null : legal ? { ...legal, acceptedAt: now } : null,
      next: safeNext(input.next),
      createdAt: now,
      expiresAt: now + LINK_MS,
      usedAt: null,
    })
    const url = `${this.origin}/auth/magic?token=${token}`
    try {
      await mailer.send({
        to: email,
        subject: existing ? 'Sign in to Sideglass Cloud' : 'Create your Sideglass Cloud account',
        text: `Open this link to ${existing ? 'sign in' : 'create your account'}. It expires in 15 minutes.\n\n${url}\n`,
      })
    } catch (error) {
      const hash = await sha256(token)
      this.store.magic = this.store.magic.filter((item) => item.tokenHash !== hash)
      console.error(`magic link mail failed: ${(error as Error).message}`)
      throw new CloudError(502, 'mail', 'The sign-in email could not be sent. Try again in a minute.')
    }
    return { sent: true }
  }

  async consumeMagicLink(token: string): Promise<{ token: string; email: string; workspaceId: string; next: string }> {
    const hash = await sha256(token)
    const link = this.store.magic.find((item) => item.tokenHash === hash)
    if (!link || link.usedAt || link.expiresAt <= this.now()) throw new CloudError(400, 'link', 'This sign-in link has expired or was already used.')
    link.usedAt = this.now()
    let user = this.store.users.find((item) => item.email === link.email)
    if (!user) {
      if (!link.legal) throw new CloudError(400, 'legal', 'Accept the terms of service, the privacy policy, and the acceptable use policy to create an account.')
      user = await this.createAccount(link.email, null, link.legal)
    }
    const workspace = this.workspaceOfUser(user)
    const session = await this.issueSession(user, workspace)
    return { token: session, email: user.email, workspaceId: workspace.id, next: link.next }
  }

  async startOAuth(input: { provider?: unknown; legal?: unknown; next?: unknown }): Promise<{ url: string }> {
    const provider = input.provider === 'google' || input.provider === 'github' ? input.provider : null
    const oauth = provider ? this.oauth[provider] : undefined
    if (!provider || !oauth) throw new CloudError(503, 'oauth', 'That sign-in method is not configured.')
    const legal = legalMatches(input.legal)
    if (input.legal && !legal) throw new CloudError(400, 'legal', 'Those policies are out of date. Reload the page and accept the current ones.')
    const state = randomToken(16)
    this.store.oauth.push({
      id: randomId('oa'),
      provider,
      state,
      legal: legal ? { ...legal, acceptedAt: this.now() } : null,
      next: safeNext(input.next),
      createdAt: this.now(),
      expiresAt: this.now() + LINK_MS,
    })
    return { url: oauth.authorizationUrl(state, `${this.origin}/auth/${provider}/callback`) }
  }

  async finishOAuth(input: { provider?: unknown; code?: unknown; state?: unknown }): Promise<{ token: string; email: string; workspaceId: string; next: string }> {
    const provider = input.provider === 'google' || input.provider === 'github' ? input.provider : null
    const oauth = provider ? this.oauth[provider] : undefined
    const state = this.store.oauth.find((item) => item.provider === provider && item.state === input.state)
    if (!provider || !oauth || !state || state.expiresAt <= this.now()) throw new CloudError(400, 'oauth', 'This sign-in has expired. Start again.')
    this.store.oauth = this.store.oauth.filter((item) => item !== state)
    if (typeof input.code !== 'string' || !input.code) throw new CloudError(400, 'oauth', 'The sign-in provider did not return a code.')
    const identity = await oauth.exchange(input.code, `${this.origin}/auth/${provider}/callback`)
    const email = identity.email.trim().toLowerCase()
    let user = this.store.users.find((item) => item.email === email)
    if (!user) {
      if (!state.legal) throw new CloudError(400, 'legal', 'Accept the terms of service, the privacy policy, and the acceptable use policy to create an account.')
      user = await this.createAccount(email, identity.name, state.legal)
    }
    const workspace = this.workspaceOfUser(user)
    return { token: await this.issueSession(user, workspace), email, workspaceId: workspace.id, next: state.next }
  }

  async startDevice(): Promise<{ deviceCode: string; userCode: string; verificationUrl: string; expiresIn: number; interval: number }> {
    const deviceCode = randomToken(32)
    const code = userCode()
    const now = this.now()
    this.store.devices.push({
      id: randomId('dv'),
      userCode: code,
      deviceHash: await sha256(deviceCode),
      createdAt: now,
      expiresAt: now + LINK_MS,
      intervalSeconds: 5,
      status: 'pending',
      userId: null,
      workspaceId: null,
      sessionToken: null,
    })
    return {
      deviceCode,
      userCode: code,
      verificationUrl: `${this.origin}/device?code=${encodeURIComponent(code)}`,
      expiresIn: LINK_MS / 1000,
      interval: 5,
    }
  }

  async pollDevice(deviceCode: string): Promise<{ status: 'pending' } | { status: 'approved'; accessToken: string; workspaceId: string; email: string }> {
    const hash = await sha256(deviceCode)
    const grant = this.store.devices.find((item) => item.deviceHash === hash)
    if (!grant || grant.expiresAt <= this.now()) throw new CloudError(400, 'device', 'This code has expired. Start sign-in again.')
    if (grant.status !== 'approved' || !grant.sessionToken || !grant.userId) return { status: 'pending' }
    const sealed = grant.sessionToken
    grant.sessionToken = null
    const user = this.store.users.find((item) => item.id === grant.userId)
    const workspace = this.store.workspaces.find((item) => item.id === grant.workspaceId)
    if (!user || !workspace) throw new CloudError(400, 'device', 'This code has expired. Start sign-in again.')
    const token = await decryptText(this.masterKey, workspace.wrappedKey, sealed)
    return { status: 'approved', accessToken: token, workspaceId: workspace.id, email: user.email }
  }

  async approveDevice(sessionToken: string, userCode: string): Promise<{ approved: true }> {
    const principal = await this.principalFromToken(sessionToken)
    // Only a signed-in person approves a device. An API token must not mint a session.
    if (principal.kind !== 'session') throw new CloudError(403, 'auth', 'Approve the device from a signed-in browser, not with an API token.')
    const code = userCode.trim().toUpperCase()
    const grant = this.store.devices.find((item) => item.userCode === code && item.status === 'pending')
    if (!grant || grant.expiresAt <= this.now()) throw new CloudError(404, 'device', 'That code is not waiting for approval.')
    const token = await this.issueSession(principal.user, principal.workspace)
    grant.status = 'approved'
    grant.userId = principal.user.id
    grant.workspaceId = principal.workspace.id
    // Held only until the device polls. Sealed, so the state file never holds a live session.
    grant.sessionToken = await encryptText(this.masterKey, principal.workspace.wrappedKey, token)
    return { approved: true }
  }

  async signOut(token: string): Promise<{ revoked: true }> {
    const hash = await sha256(token)
    const session = this.store.sessions.find((item) => item.tokenHash === hash && !item.revokedAt)
    if (session) session.revokedAt = this.now()
    return { revoked: true }
  }

  async me(token: string): Promise<{ email: string; name: string | null; workspaceId: string; legal: User['legal']; legalOutdated: PolicyId[]; entitlements: Awaited<ReturnType<CloudService['entitlements']>> }> {
    const principal = await this.principalFromToken(token)
    return {
      email: principal.user.email,
      name: principal.user.name,
      workspaceId: principal.workspace.id,
      legal: principal.user.legal,
      legalOutdated: outdatedPolicies(principal.user.legal),
      entitlements: await this.entitlements(principal),
    }
  }

  /** Records that this person accepted the current policy versions. The earlier acceptance moves to the history. */
  acceptLegal(principal: Principal, input: unknown): { legal: User['legal']; legalOutdated: PolicyId[] } {
    if (principal.kind !== 'session') throw new CloudError(403, 'auth', 'Accept the policies from a signed-in browser, not with an API token.')
    const legal = legalMatches(input)
    if (!legal) throw new CloudError(400, 'legal', 'Those policies are out of date. Reload the page and accept the current ones.')
    const user = principal.user
    if (outdatedPolicies(user.legal).length) {
      user.legalHistory = [...(user.legalHistory ?? []), user.legal]
      user.legal = { ...legal, acceptedAt: this.now() }
    }
    return { legal: user.legal, legalOutdated: [] }
  }

  async principalFromAuthorization(header: string | null, cookieToken: string | null): Promise<Principal> {
    const bearer = header?.match(/^Bearer\s+(\S+)$/i)?.[1] ?? null
    return this.principalFromToken(bearer || cookieToken || '')
  }

  async principalFromToken(token: string): Promise<Principal> {
    if (!token) throw new CloudError(401, 'auth', 'Sign in again.')
    const hash = await sha256(token)
    const now = this.now()
    if (token.startsWith('sg_live_')) {
      const api = this.store.tokens.find((item) => item.hash === hash)
      if (!api || api.revokedAt) throw new CloudError(401, 'auth', 'This token was revoked.')
      api.lastUsedAt = now
      const workspace = this.store.workspaces.find((item) => item.id === api.workspaceId)
      const user = workspace && this.store.users.find((item) => item.id === workspace.ownerId)
      if (!workspace || !user) throw new CloudError(401, 'auth', 'This token was revoked.')
      return { user, workspace, kind: 'token' }
    }
    const session = this.store.sessions.find((item) => item.tokenHash === hash)
    if (!session || session.revokedAt || session.expiresAt <= now) throw new CloudError(401, 'auth', 'Sign in again.')
    const user = this.store.users.find((item) => item.id === session.userId)
    const workspace = this.store.workspaces.find((item) => item.id === session.workspaceId)
    if (!user || !workspace) throw new CloudError(401, 'auth', 'Sign in again.')
    return { user, workspace, kind: 'session' }
  }

  /**
   * A one-time link that signs a browser in as the desktop app's account and lands on `next`.
   * Only a session token (the one device approval gave the app) may mint it, never an API token.
   */
  async webLink(principal: Principal, next: unknown): Promise<{ url: string; expiresIn: number }> {
    if (principal.kind !== 'session') throw new CloudError(403, 'auth', 'Open the dashboard from the signed-in desktop app, not with an API token.')
    const token = randomToken(32)
    const now = this.now()
    this.store.magic.push({
      id: randomId('ml'),
      email: principal.user.email,
      tokenHash: await sha256(token),
      legal: null,
      next: safeNext(next),
      createdAt: now,
      expiresAt: now + WEB_LINK_MS,
      usedAt: null,
    })
    return { url: `${this.origin}/auth/magic?token=${token}`, expiresIn: WEB_LINK_MS / 1000 }
  }

  // --- tokens, entitlements, billing ---

  async createToken(principal: Principal, name: string): Promise<{ id: string; name: string; token: string; prefix: string }> {
    this.assertOwner(principal)
    const label = name.trim().slice(0, 80)
    if (!label) throw new CloudError(400, 'name', 'Give the token a name.')
    const token = `sg_live_${randomToken(24)}`
    const row = {
      id: randomId('tk'),
      workspaceId: principal.workspace.id,
      userId: principal.user.id,
      name: label,
      prefix: token.slice(0, 12),
      hash: await sha256(token),
      createdAt: this.now(),
      revokedAt: null,
      lastUsedAt: null,
    }
    this.store.tokens.push(row)
    return { id: row.id, name: label, token, prefix: row.prefix }
  }

  listTokens(principal: Principal): { id: string; name: string; prefix: string; createdAt: number; revokedAt: number | null; lastUsedAt: number | null }[] {
    this.assertOwner(principal)
    return this.store.tokens
      .filter((token) => token.workspaceId === principal.workspace.id)
      .map(({ id, name, prefix, createdAt, revokedAt, lastUsedAt }) => ({ id, name, prefix, createdAt, revokedAt, lastUsedAt }))
  }

  revokeToken(principal: Principal, tokenId: string): { revoked: true } {
    this.assertOwner(principal)
    const token = this.store.tokens.find((item) => item.id === tokenId && item.workspaceId === principal.workspace.id)
    if (!token) throw new CloudError(404, 'token', 'No such token.')
    token.revokedAt = this.now()
    return { revoked: true }
  }

  async entitlements(principal: Principal) {
    this.assertOwner(principal)
    const view = this.reconcile(principal.workspace)
    const limits = this.limitsOf(view.plan)
    const watches = this.store.watches.filter((watch) => watch.workspaceId === principal.workspace.id)
    const apps = this.store.apps.filter((app) => app.workspaceId === principal.workspace.id)
    return {
      plan: view.plan,
      planName: this.planRecord(view.plan).name,
      billingEnabled: this.enforcePlans,
      status: view.status,
      periodEnd: view.periodEnd,
      graceUntil: view.graceUntil,
      suspended: Boolean(principal.workspace.suspendedAt),
      priceUsdMonthPerUser: this.planRecord(view.plan).priceUsdMonthPerUser,
      limits: {
        watches: limits.watches,
        minIntervalSeconds: limits.minIntervalSeconds,
        trackedApps: limits.trackedApps,
        listing: limits.listing,
        historyDays: limits.historyDays,
        alertsPerHour: limits.alertsPerHour,
        phones: limits.phones,
        shareLinks: limits.shareLinks,
      },
      usage: {
        watches: watches.length,
        activeWatches: watches.filter((watch) => !watch.paused && !principal.workspace.suspendedAt).length,
        trackedApps: apps.length,
        activeApps: apps.filter((app) => !app.paused && !principal.workspace.suspendedAt).length,
      },
      paused: {
        watches: watches.filter((watch) => watch.paused || principal.workspace.suspendedAt).map((watch) => ({ id: watch.id, name: watch.name, reason: this.pauseText(watch, principal.workspace) })),
        apps: apps.filter((app) => app.paused).map((app) => ({ id: app.id, packageName: app.packageName, reason: app.pauseReason })),
      },
      phonesRunning: this.phonesRunning(principal.workspace, view.plan),
      asOf: this.now(),
    }
  }

  async checkout(principal: Principal, plan: unknown): Promise<{ url: string }> {
    this.assertOwner(principal)
    this.assertLive(principal.workspace)
    if (!isPlan(plan) || plan === 'free') throw new CloudError(400, 'plan', 'Pick Pro or Team.')
    if (!this.billing) throw new CloudError(503, 'billing', 'Billing is not configured.')
    const view = this.reconcile(principal.workspace)
    return this.billing.checkout({ workspaceId: principal.workspace.id, plan, customerId: view.customerId, email: principal.user.email })
  }

  async portal(principal: Principal): Promise<{ url: string }> {
    this.assertOwner(principal)
    if (!this.billing) return { url: `${this.origin}/dashboard/billing` }
    const view = this.reconcile(principal.workspace)
    if (!view.customerId) return this.checkout(principal, 'pro')
    return this.billing.portal({ workspaceId: principal.workspace.id, customerId: view.customerId, email: principal.user.email })
  }

  async ingestWebhook(body: string, signature: string | null): Promise<{ applied: number; ignored: number }> {
    if (!this.billing) throw new CloudError(503, 'billing', 'Billing is not configured.')
    const notices = await this.billing.parseWebhook(body, signature)
    let applied = 0
    let ignored = 0
    for (const notice of notices) {
      if (this.store.notices.some((item) => item.eventId === notice.eventId)) {
        ignored++
        continue
      }
      // Invoices often carry only the customer and subscription. Match the workspace by those.
      const workspace =
        (notice.workspaceId ? this.store.workspaces.find((item) => item.id === notice.workspaceId) : undefined) ??
        (notice.customerId ? this.store.workspaces.find((item) => item.customerId === notice.customerId) : undefined) ??
        (notice.subscriptionId ? this.store.workspaces.find((item) => item.subscriptionId === notice.subscriptionId) : undefined)
      if (!workspace) {
        // Not ours (another product on the same account, or a deleted workspace). Acknowledge it
        // so the provider does not retry it until the endpoint is disabled.
        ignored++
        continue
      }
      this.store.notices.push({ ...notice, workspaceId: workspace.id })
      if (notice.customerId && notice.occurredAt >= workspace.customerEventAt) {
        workspace.customerId = notice.customerId
        workspace.customerEventAt = notice.occurredAt
      }
      if (notice.subscriptionId) workspace.subscriptionId = notice.subscriptionId
      this.reconcile(workspace)
      applied++
    }
    return { applied, ignored }
  }

  capacity(principal: Principal) {
    const entitlements = this.viewOnly(principal)
    const watches = this.store.watches.filter((watch) => watch.workspaceId === principal.workspace.id)
    const apps = this.store.apps.filter((app) => app.workspaceId === principal.workspace.id)
    return { entitlements, watches: watches.map((watch) => this.publicWatch(watch, principal.workspace)), apps }
  }

  setCapacity(principal: Principal, input: { watchIds?: unknown; appIds?: unknown }) {
    this.assertOwner(principal)
    this.assertLive(principal.workspace)
    const view = this.reconcile(principal.workspace)
    const limits = this.limitsOf(view.plan)
    const watchIds = idList(input.watchIds)
    const appIds = idList(input.appIds)
    if (watchIds.length > limits.watches) {
      throw new CloudError(402, 'limit', `The ${limits.name} plan keeps ${limits.watches} watches active. You picked ${watchIds.length}.`)
    }
    if (appIds.length > limits.trackedApps) {
      throw new CloudError(402, 'limit', `The ${limits.name} plan keeps ${limits.trackedApps} tracked apps active. You picked ${appIds.length}.`)
    }
    const watches = this.store.watches.filter((watch) => watch.workspaceId === principal.workspace.id)
    const apps = this.store.apps.filter((app) => app.workspaceId === principal.workspace.id)
    if (watchIds.some((id) => !watches.some((watch) => watch.id === id))) throw new CloudError(404, 'watch', 'One of those watches is not in this workspace.')
    if (appIds.some((id) => !apps.some((app) => app.id === id))) throw new CloudError(404, 'app', 'One of those apps is not in this workspace.')
    // A watch paused for auth, the block list, or by hand cannot be picked, so leaving it out is not a
    // choice to give up its slot. It goes after the picked ones and runs again once resumed, if a slot is free.
    for (const watch of watches) {
      if (isHeld(watch) && !watchIds.includes(watch.id)) watchIds.push(watch.id)
    }
    const existing = this.store.choices.find((choice) => choice.workspaceId === principal.workspace.id)
    if (existing) {
      existing.watchIds = watchIds
      existing.appIds = appIds
    } else this.store.choices.push({ workspaceId: principal.workspace.id, watchIds, appIds })
    this.applyCapacity(principal.workspace, view.plan)
    return this.capacity(principal)
  }

  // --- account lifecycle ---

  async requestDeletion(principal: Principal): Promise<{ dueAt: number }> {
    this.assertOwner(principal)
    if (principal.kind !== 'session') throw new CloudError(403, 'auth', 'Delete the account from the dashboard, not with an API token.')
    const dueAt = this.now() + DELETION_MS
    principal.user.deletion = { requestedAt: this.now(), dueAt }
    return { dueAt }
  }

  cancelDeletion(principal: Principal): { cancelled: true } {
    this.assertOwner(principal)
    principal.user.deletion = null
    return { cancelled: true }
  }

  async purge(now = this.now()): Promise<number> {
    const due = this.store.users.filter((user) => user.deletion && user.deletion.dueAt <= now)
    for (const user of due) {
      const workspaces = this.store.workspaces.filter((workspace) => workspace.ownerId === user.id)
      await this.mailer
        ?.send({
          to: user.email,
          subject: 'Your Sideglass account has been deleted',
          text: 'Your Sideglass account and its captures, watches, and reports have been deleted.\n',
        })
        .catch((error: Error) => console.error(`deletion mail failed: ${error.message}`))
      for (const workspace of workspaces) this.eraseWorkspace(workspace.id)
      this.store.users = this.store.users.filter((item) => item.id !== user.id)
      this.store.sessions = this.store.sessions.filter((item) => item.userId !== user.id)
    }
    return due.length
  }

  exportAccount(principal: Principal): Record<string, unknown> {
    this.assertOwner(principal)
    const id = principal.workspace.id
    return {
      exportedAt: this.now(),
      user: { email: principal.user.email, name: principal.user.name, legal: principal.user.legal, legalHistory: principal.user.legalHistory ?? [] },
      workspace: { id, name: principal.workspace.name },
      entitlements: this.viewOnly(principal),
      apps: this.store.apps.filter((app) => app.workspaceId === id),
      snapshots: this.store.snapshots.filter((snapshot) => snapshot.workspaceId === id),
      changes: this.store.changes.filter((change) => change.workspaceId === id),
      watches: this.store.watches.filter((watch) => watch.workspaceId === id).map((watch) => this.publicWatch(watch, principal.workspace)),
      runs: this.store.runs.filter((run) => run.workspaceId === id).map(({ id: runId, watchId, at, status, bytes, error, diff }) => ({ id: runId, watchId, at, status, bytes, error, diff })),
      analyses: this.store.analyses.filter((analysis) => analysis.workspaceId === id).map((analysis) => this.publicAnalysis(analysis)),
    }
  }

  // --- admin ---

  adminLookup(adminToken: string, query: string) {
    this.assertAdmin(adminToken)
    const needle = query.trim().toLowerCase()
    const workspace = this.store.workspaces.find((item) => item.id === query.trim()) ?? this.store.workspaces.find((item) => this.store.users.find((user) => user.id === item.ownerId)?.email === needle)
    if (!workspace) throw new CloudError(404, 'workspace', 'No workspace matches that email or id.')
    const user = this.store.users.find((item) => item.id === workspace.ownerId)
    const principal = { user: user!, workspace, kind: 'session' as const }
    return { email: user?.email ?? '', workspaceId: workspace.id, suspendedAt: workspace.suspendedAt, suspendReason: workspace.suspendReason, entitlements: this.viewOnly(principal) }
  }

  suspend(adminToken: string, workspaceId: string, reason: string): { suspended: true } {
    this.assertAdmin(adminToken)
    const workspace = this.mustWorkspace(workspaceId)
    const why = reason.trim().slice(0, 500)
    if (!why) throw new CloudError(400, 'reason', 'Say why this workspace is suspended.')
    workspace.suspendedAt = this.now()
    workspace.suspendReason = why
    workspace.phonesStoppedAt = this.now()
    return { suspended: true }
  }

  unsuspend(adminToken: string, workspaceId: string): { suspended: false } {
    this.assertAdmin(adminToken)
    const workspace = this.mustWorkspace(workspaceId)
    workspace.suspendedAt = null
    workspace.suspendReason = null
    workspace.phonesStoppedAt = null
    this.reconcile(workspace)
    return { suspended: false }
  }

  listPlans(adminToken: string): { plans: PlanRecord[]; custom: boolean } {
    this.assertAdmin(adminToken)
    return { plans: this.plans(), custom: this.store.plans !== null }
  }

  /** Replaces the plan records. Workspaces over a lowered limit are paused on their next read, never deleted. */
  setPlans(adminToken: string, input: unknown): { plans: PlanRecord[] } {
    this.assertAdmin(adminToken)
    let plans: PlanRecord[]
    try {
      plans = validPlans(input)
    } catch (error) {
      throw new CloudError(400, 'plans', (error as Error).message)
    }
    this.store.plans = plans
    return { plans }
  }

  setFingerprints(adminToken: string, input: unknown): { count: number } {
    this.assertAdmin(adminToken)
    const rules = validFingerprints(input)
    this.store.fingerprints = rules
    return { count: rules.length }
  }

  addBlock(adminToken: string, host: string, note: string): { blocked: true } {
    this.assertAdmin(adminToken)
    const name = hostnameOf(host)
    if (!name) throw new CloudError(400, 'host', 'Give the host to block, such as example.com.')
    this.store.blocks = this.store.blocks.filter((block) => block.host !== name)
    this.store.blocks.push({ host: name, note: note.trim().slice(0, 500), at: this.now() })
    return { blocked: true }
  }

  listBlockRequests(adminToken: string) {
    this.assertAdmin(adminToken)
    return this.store.blockRequests
  }

  requestBlock(input: { host?: unknown; email?: unknown; note?: unknown }): { received: true } {
    const email = emailOf(input.email)
    const host = typeof input.host === 'string' ? hostnameOf(input.host) : ''
    if (!host) throw new CloudError(400, 'host', 'Give the host to exclude, such as example.com.')
    const mine = this.store.blockRequests.filter((request) => request.email === email)
    if (mine.length >= 20) throw new CloudError(429, 'limit', 'Too many exclusion requests from this email.')
    this.store.blockRequests.push({ id: randomId('br'), host, email, note: typeof input.note === 'string' ? input.note.slice(0, 500) : '', at: this.now() })
    return { received: true }
  }

  // --- tracked apps ---

  async addApp(principal: Principal, link: string): Promise<{ id: string; packageName: string; listing: Listing }> {
    this.assertOwner(principal)
    this.assertLive(principal.workspace)
    const pkg = packageFromPlayLink(link)
    if (!pkg) throw new CloudError(400, 'package', 'That is not a Play Store link or a package name.')
    const existing = this.store.apps.find((app) => app.workspaceId === principal.workspace.id && app.packageName === pkg)
    if (existing) throw new CloudError(409, 'package', `You already track ${pkg}.`)
    const view = this.reconcile(principal.workspace)
    const count = this.store.apps.filter((app) => app.workspaceId === principal.workspace.id).length
    const appLimits = this.limitsOf(view.plan)
    if (count >= appLimits.trackedApps) {
      throw new CloudError(402, 'limit', `The ${appLimits.name} plan allows ${appLimits.trackedApps} tracked apps. This workspace already has ${count}.`)
    }
    let listing: Listing
    try {
      listing = await fetchPlayListing(pkg, this.fetch)
    } catch (error) {
      if (error instanceof CloudError) throw error
      throw new CloudError(404, 'listing', `Play Store has no app with package ${pkg}.`)
    }
    const app = {
      id: randomId('app'),
      workspaceId: principal.workspace.id,
      packageName: pkg,
      playUrl: `https://play.google.com/store/apps/details?id=${pkg}`,
      createdAt: this.now(),
      paused: false,
      pauseReason: null,
      lastFetchedAt: this.now(),
    }
    this.store.apps.push(app)
    this.store.snapshots.push({ id: randomId('snap'), appId: app.id, workspaceId: principal.workspace.id, fetchedAt: this.now(), listing })
    this.store.choices.find((choice) => choice.workspaceId === principal.workspace.id)?.appIds.push(app.id)
    this.applyCapacity(principal.workspace, view.plan)
    return { id: app.id, packageName: pkg, listing }
  }

  listApps(principal: Principal) {
    this.assertOwner(principal)
    return this.store.apps.filter((app) => app.workspaceId === principal.workspace.id)
  }

  appTimeline(principal: Principal, appId: string) {
    this.assertOwner(principal)
    const app = this.store.apps.find((item) => item.id === appId && item.workspaceId === principal.workspace.id)
    if (!app) throw new CloudError(404, 'app', 'No such tracked app.')
    const snapshots = newestFirst(this.store.snapshots.filter((snapshot) => snapshot.appId === app.id), (snapshot) => snapshot.fetchedAt)
    const changes = newestFirst(this.store.changes.filter((change) => change.subject === 'app' && change.subjectId === app.id), (change) => change.at)
    return { app, snapshots, changes }
  }

  async fetchDueListings(now = this.now()): Promise<number> {
    let fetched = 0
    for (const app of this.store.apps) {
      const workspace = this.store.workspaces.find((item) => item.id === app.workspaceId)
      if (!workspace || workspace.suspendedAt || app.paused) continue
      const view = this.reconcile(workspace)
      const every = this.limitsOf(view.plan).listingEveryMs
      if (app.lastFetchedAt && now - app.lastFetchedAt < every) continue
      let listing: Listing
      try {
        listing = await fetchPlayListing(app.packageName, this.fetch)
      } catch (error) {
        // One app's 404 or a Play outage must not stop the rest of the tick. Try again next interval.
        app.lastFetchedAt = now
        app.lastError = (error as Error).message
        continue
      }
      app.lastError = null
      const prev = latest(this.store.snapshots.filter((snapshot) => snapshot.appId === app.id), (snapshot) => snapshot.fetchedAt)?.listing ?? null
      this.store.snapshots.push({ id: randomId('snap'), appId: app.id, workspaceId: workspace.id, fetchedAt: now, listing })
      app.lastFetchedAt = now
      for (const event of diffListing(prev, listing)) {
        const change = this.addChange(workspace.id, 'app', app.id, event.field, `${app.packageName}: ${event.field} changed`, event.before, event.after)
        await this.deliver(workspace, 'app', app.id, event.field, change.summary, null)
      }
      fetched++
    }
    return fetched
  }

  // --- analyses ---

  async recordAnalysis(principal: Principal, input: { packageName?: unknown; fileNames?: unknown; confirmedRight?: unknown; facts?: IncomingFacts }): Promise<{ id: string; sdks: string[] }> {
    this.assertOwner(principal)
    this.assertLive(principal.workspace)
    if (input.confirmedRight !== true) throw new CloudError(400, 'rights', 'Confirm you have the right to analyse this file.')
    const pkg = typeof input.packageName === 'string' ? packageFromPlayLink(input.packageName) : null
    if (!pkg) throw new CloudError(400, 'package', 'That is not a package name.')
    const fileNames = Array.isArray(input.fileNames) ? input.fileNames.filter((name): name is string => typeof name === 'string') : []
    if (!fileNames.length || fileNames.some((name) => !name.toLowerCase().endsWith('.apk'))) {
      throw new CloudError(400, 'apk', 'Send the APK set. Split APKs go together, and each file name ends in .apk.')
    }
    const facts = sealFacts(input.facts)
    const previous = latest(this.store.analyses.filter((item) => item.workspaceId === principal.workspace.id && item.packageName === pkg), (item) => item.at)
    const analysis: Analysis = {
      ...facts,
      id: randomId('an'),
      workspaceId: principal.workspace.id,
      packageName: pkg,
      version: facts.version || 'unknown',
      at: this.now(),
      fileNames,
    }
    this.store.analyses.push(analysis)
    if (previous) await this.recordVersionDiff(principal.workspace, previous, analysis, pkg)
    return { id: analysis.id, sdks: this.sdksOf(analysis) }
  }

  listAnalyses(principal: Principal) {
    this.assertOwner(principal)
    return this.store.analyses.filter((item) => item.workspaceId === principal.workspace.id).map((item) => this.publicAnalysis(item))
  }

  // --- watches ---

  async createWatch(principal: Principal, input: unknown): Promise<{ id: string; name: string }> {
    this.assertOwner(principal)
    this.assertLive(principal.workspace)
    const body = (input ?? {}) as Record<string, unknown>
    const name = typeof body.name === 'string' ? body.name.trim().slice(0, 200) : ''
    if (!name) throw new CloudError(400, 'name', 'Give the watch a name.')
    const request = body.request as { method?: unknown; url?: unknown; headers?: unknown; body?: unknown } | undefined
    if (!request || typeof request.url !== 'string' || typeof request.method !== 'string') throw new CloudError(400, 'request', 'The watch needs the captured request.')
    let url: URL
    try {
      url = new URL(request.url)
    } catch {
      throw new CloudError(400, 'request', 'Only http and https requests can be watched.')
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new CloudError(400, 'request', 'Only http and https requests can be watched.')
    const host = url.hostname.toLowerCase()
    if (this.blocked(host)) throw new CloudError(403, 'block', `${host} is on the Sideglass block list, so a watch cannot call it.`)
    await assertPublicHost(host, this.resolve)
    const every = body.every as { value?: unknown; unit?: unknown } | undefined
    const unit = typeof every?.unit === 'string' ? UNIT[every.unit] : undefined
    const value = Number(every?.value)
    if (!unit || !Number.isInteger(value) || value <= 0) throw new CloudError(400, 'interval', 'Pick how often to check.')
    const seconds = value * unit
    if (seconds < MIN_INTERVAL) throw new CloudError(400, 'interval', `Check at most every ${MIN_INTERVAL} seconds.`)
    if (seconds > MAX_INTERVAL) throw new CloudError(400, 'interval', 'Check at least every 30 days.')
    const view = this.reconcile(principal.workspace)
    const limits = this.limitsOf(view.plan)
    if (seconds < limits.minIntervalSeconds) {
      throw new CloudError(402, 'limit', `The ${limits.name} plan's fastest check is every ${everyLabel(limits.minIntervalSeconds)}. This watch is every ${everyLabel(seconds)}.`)
    }
    const count = this.store.watches.filter((watch) => watch.workspaceId === principal.workspace.id).length
    if (count >= limits.watches) {
      throw new CloudError(402, 'limit', `The ${limits.name} plan allows ${limits.watches} watches. This workspace already has ${count}.`)
    }
    const rawBody = typeof request.body === 'string' ? request.body : ''
    if (rawBody.length > MAX_BODY) throw new CloudError(400, 'body', 'The request body is over 256 KB, too big to watch.')
    const headers = await this.sealHeaders(principal.workspace, request.headers)
    const watch: Watch = {
      id: randomId('w'),
      workspaceId: principal.workspace.id,
      name,
      method: request.method.toUpperCase(),
      url: request.url,
      host,
      headers,
      bodyCipher: rawBody ? await encryptText(this.masterKey, principal.workspace.wrappedKey, rawBody) : null,
      everySeconds: seconds,
      ignoreKeys: stringList(body.ignoreKeys).slice(0, 100),
      createdAt: this.now(),
      paused: false,
      pauseReason: null,
      pauseDetail: null,
      authFails: 0,
      nextRunAt: this.now(),
      streakPaths: null,
      streak: 0,
      suggestIgnoreKeys: null,
      suggestionSent: false,
      lastBodyCipher: null,
    }
    this.store.watches.push(watch)
    // Created under the limit, so it is wanted: a saved choice would otherwise plan-pause it on the next read.
    this.store.choices.find((choice) => choice.workspaceId === principal.workspace.id)?.watchIds.push(watch.id)
    return { id: watch.id, name: watch.name }
  }

  listWatches(principal: Principal) {
    this.assertOwner(principal)
    return this.store.watches.filter((watch) => watch.workspaceId === principal.workspace.id).map((watch) => this.publicWatch(watch, principal.workspace))
  }

  getWatch(principal: Principal, watchId: string) {
    return this.publicWatch(this.mustWatch(principal, watchId), principal.workspace)
  }

  removeWatch(principal: Principal, watchId: string): { removed: true } {
    this.mustWatch(principal, watchId)
    this.store.watches = this.store.watches.filter((watch) => !(watch.id === watchId && watch.workspaceId === principal.workspace.id))
    return { removed: true }
  }

  resumeWatch(principal: Principal, watchId: string) {
    this.assertLive(principal.workspace)
    const watch = this.mustWatch(principal, watchId)
    if (watch.pauseReason === 'plan') throw new CloudError(402, 'limit', watch.pauseDetail ?? 'This watch is paused for the plan. Choose which watches stay active.')
    if (watch.pauseReason === 'host' || this.blocked(watch.host)) throw new CloudError(403, 'block', `${watch.host} is on the Sideglass block list, so this watch stays paused.`)
    watch.paused = false
    watch.pauseReason = null
    watch.pauseDetail = null
    watch.authFails = 0
    watch.nextRunAt = this.now()
    return this.publicWatch(watch, principal.workspace)
  }

  listRuns(principal: Principal, watchId: string) {
    this.mustWatch(principal, watchId)
    const view = this.reconcile(principal.workspace)
    const cutoff = this.now() - this.limitsOf(view.plan).historyDays * 86_400_000
    return newestFirst(
      this.store.runs.filter((run) => run.watchId === watchId && run.workspaceId === principal.workspace.id && run.at >= cutoff),
      (run) => run.at,
    ).map(({ id, at, status, bytes, error, diff }) => ({ id, at, status, bytes, error, diff }))
  }

  listChanges(principal: Principal, since: number) {
    this.assertOwner(principal)
    return this.store.changes
      .filter((change) => change.workspaceId === principal.workspace.id && change.at > since)
      .sort((a, b) => a.at - b.at)
      .map((change) => ({ id: change.id, subject: change.subject, subjectId: change.subjectId, at: change.at, type: change.type, summary: change.summary }))
  }

  async runDue(now = this.now(), limit = 20): Promise<number> {
    const due = this.store.watches.filter((watch) => !watch.paused && watch.nextRunAt <= now).slice(0, limit)
    let ran = 0
    for (const watch of due) {
      const workspace = this.store.workspaces.find((item) => item.id === watch.workspaceId)
      if (!workspace) continue
      if (workspace.suspendedAt) continue
      if (this.blocked(watch.host)) {
        watch.paused = true
        watch.pauseReason = 'host'
        watch.pauseDetail = `${watch.host} is on the Sideglass block list. This watch cannot run. Remove it, or ask for the host to be allowed.`
        continue
      }
      const backoff = this.store.hostBackoffs.find((item) => item.host === watch.host)
      if (backoff && backoff.until > now) {
        watch.nextRunAt = backoff.until
        continue
      }
      this.store.hostHits = this.store.hostHits.filter((hit) => hit.at > now - 60_000)
      const recent = this.store.hostHits.filter((hit) => hit.host === watch.host).length
      if (recent >= this.hostRpm) {
        watch.nextRunAt = now + 60_000
        continue
      }
      this.store.hostHits.push({ host: watch.host, at: now })
      try {
        await this.runOne(workspace, watch, now)
      } catch (error) {
        this.finishRun(watch, now, null, 0, (error as Error).message, null)
        watch.nextRunAt = now + watch.everySeconds * 1000
      }
      ran++
    }
    return ran
  }

  // --- alerts ---

  async addChannel(principal: Principal, input: { kind?: unknown; target?: unknown }): Promise<AlertChannel> {
    this.assertOwner(principal)
    const kind = input.kind === 'email' || input.kind === 'slack' || input.kind === 'webhook' ? input.kind : null
    const target = typeof input.target === 'string' ? input.target.trim() : ''
    if (!kind || !target) throw new CloudError(400, 'channel', 'Pick email, Slack, or a webhook, and where it sends.')
    if (kind === 'email' && !EMAIL.test(target)) throw new CloudError(400, 'channel', 'Enter the email address that should receive alerts.')
    if (kind === 'email' && !this.mailer) throw new CloudError(503, 'mail', 'Email alerts are not set up on this server. Use Slack or a webhook.')
    if (kind !== 'email') {
      let url: URL
      try {
        url = new URL(target)
      } catch {
        throw new CloudError(400, 'channel', 'The webhook must be an https URL.')
      }
      if (url.protocol !== 'https:') throw new CloudError(400, 'channel', 'The webhook must be an https URL.')
      await assertPublicHost(url.hostname.toLowerCase(), this.resolve)
    }
    const channel: AlertChannel = { id: randomId('ch'), workspaceId: principal.workspace.id, kind, target, createdAt: this.now() }
    this.store.channels.push(channel)
    return channel
  }

  listChannels(principal: Principal): AlertChannel[] {
    this.assertOwner(principal)
    return this.store.channels.filter((channel) => channel.workspaceId === principal.workspace.id)
  }

  removeChannel(principal: Principal, channelId: string): { removed: true } {
    this.assertOwner(principal)
    const before = this.store.channels.length
    this.store.channels = this.store.channels.filter((channel) => !(channel.id === channelId && channel.workspaceId === principal.workspace.id))
    if (this.store.channels.length === before) throw new CloudError(404, 'channel', 'No such alert channel.')
    return { removed: true }
  }

  /** Everything the watches page shows: each watch with its last run and recent response changes. */
  watchBoard(principal: Principal, perWatch = 10) {
    const watches = this.listWatches(principal)
    const view = this.reconcile(principal.workspace)
    const cutoff = this.now() - this.limitsOf(view.plan).historyDays * 86_400_000
    return watches.map((watch) => {
      const runs = this.store.runs.filter((run) => run.watchId === watch.id && run.workspaceId === principal.workspace.id)
      const last = runs.reduce<(typeof runs)[number] | null>((best, run) => (!best || run.at > best.at ? run : best), null)
      const changes = newestFirst(
        this.store.changes.filter((change) => change.workspaceId === principal.workspace.id && change.subject === 'watch' && change.subjectId === watch.id && change.at >= cutoff),
        (change) => change.at,
      )
        .slice(0, perWatch)
        .map((change) => ({
          id: change.id,
          at: change.at,
          type: change.type,
          summary: change.summary,
          json: Array.isArray(change.before) ? (change.before as JsonChange[]) : null,
          lines: Array.isArray(change.after) ? (change.after as string[]) : null,
        }))
      return { ...watch, lastRun: last ? { at: last.at, status: last.status, error: last.error } : null, changes }
    })
  }

  async testChannel(principal: Principal, channelId: string): Promise<{ sent: true }> {
    const channel = this.store.channels.find((item) => item.id === channelId && item.workspaceId === principal.workspace.id)
    if (!channel) throw new CloudError(404, 'channel', 'No such alert channel.')
    this.assertOwner(principal)
    const view = this.reconcile(principal.workspace)
    const max = this.limitsOf(view.plan).alertsPerHour
    const recent = this.store.alertSends.filter((send) => send.channelId === channel.id && send.at > this.now() - 3600_000).length
    if (recent >= max) throw new CloudError(429, 'limit', `This channel already sent ${recent} alerts in the last hour. Try the test again later.`)
    const text = 'Sideglass Cloud test. If you can read this, the channel works.'
    await this.sendChannel(channel, text)
    this.store.alertSends.push({ id: randomId('al'), workspaceId: principal.workspace.id, channelId: channel.id, watchId: null, subjectId: `test:${channel.id}`, at: this.now(), text })
    return { sent: true }
  }

  putRule(principal: Principal, input: Record<string, unknown>) {
    this.assertOwner(principal)
    const subject: 'watch' | 'app' | null = input.subject === 'watch' || input.subject === 'app' ? input.subject : null
    const subjectId = typeof input.subjectId === 'string' ? input.subjectId : ''
    if (!subject || !subjectId) throw new CloudError(400, 'rule', 'Say which watch or app this rule is for.')
    const view = this.reconcile(principal.workspace)
    const maxDefault = this.limitsOf(view.plan).alertsPerHour
    const maxPerHour = Number.isInteger(input.maxPerHour) ? Number(input.maxPerHour) : maxDefault
    if (maxPerHour < 1 || maxPerHour > maxDefault) {
      throw new CloudError(402, 'limit', `The ${this.limitsOf(view.plan).name} plan sends at most ${maxDefault} alerts an hour for one watch.`)
    }
    const rule: AlertRule = {
      id: randomId('rule'),
      workspaceId: principal.workspace.id,
      subject,
      subjectId,
      changeTypes: stringList(input.changeTypes),
      quietStart: minuteOf(input.quietStart),
      quietEnd: minuteOf(input.quietEnd),
      maxPerHour,
    }
    this.store.rules = this.store.rules.filter((item) => !(item.workspaceId === principal.workspace.id && item.subject === subject && item.subjectId === subjectId))
    this.store.rules.push(rule)
    return rule
  }

  listRules(principal: Principal) {
    this.assertOwner(principal)
    return this.store.rules.filter((rule) => rule.workspaceId === principal.workspace.id)
  }

  async sendDigests(now = this.now()): Promise<number> {
    let sent = 0
    for (const workspace of this.store.workspaces) {
      const week = weekKey(now)
      if (this.store.digests.some((mark) => mark.workspaceId === workspace.id && mark.week === week)) continue
      const user = this.store.users.find((item) => item.id === workspace.ownerId)
      if (!user || user.deletion) continue
      const since = now - 7 * 86_400_000
      const events = this.store.changes.filter((change) => change.workspaceId === workspace.id && change.at >= since && change.at <= now)
      const sentences = await this.digestSentences(events)
      const text = renderDigest(this.origin, sentences)
      const channels = this.store.channels.filter((channel) => channel.workspaceId === workspace.id && (channel.kind === 'email' || channel.kind === 'slack'))
      if (!channels.length && user.email && this.mailer) {
        await this.mailer.send({ to: user.email, subject: 'Sideglass weekly digest', text }).catch((error: Error) => console.error(`digest mail failed: ${error.message}`))
      }
      for (const channel of channels) await this.trySend(channel, text, 'Sideglass weekly digest')
      this.store.digests.push({ workspaceId: workspace.id, week })
      sent++
    }
    return sent
  }

  async createShare(principal: Principal, input: { title?: unknown; calls?: unknown }): Promise<{ id: string; url: string }> {
    this.assertOwner(principal)
    const view = this.reconcile(principal.workspace)
    if (!this.limitsOf(view.plan).shareLinks) {
      throw new CloudError(402, 'limit', 'A share link lets someone open this capture in the browser without the file. The Free plan does not include it.')
    }
    const calls = Array.isArray(input.calls)
      ? input.calls
          .filter((item): item is { method: string; host: string; template: string } => !!item && typeof item === 'object' && typeof (item as { method?: unknown }).method === 'string')
          .slice(0, 500)
          .map((item) => ({ method: item.method, host: item.host, template: item.template }))
      : []
    const share = { id: randomId('sh'), workspaceId: principal.workspace.id, title: typeof input.title === 'string' ? input.title.slice(0, 120) : 'Capture', createdAt: this.now(), calls }
    this.store.shares.push(share)
    return { id: share.id, url: `${this.origin}/s/${share.id}` }
  }

  getShare(id: string) {
    const share = this.store.shares.find((item) => item.id === id)
    if (!share) throw new CloudError(404, 'share', 'This share link does not exist.')
    return { title: share.title, createdAt: share.createdAt, calls: share.calls }
  }

  /** Billing fold, grace expiry, deletion, listings, watches, held alerts, digest. */
  async tick(now = this.now()): Promise<{ skipped: boolean }> {
    // The interval and the cron route can both call tick. A tick that is still running is not doubled.
    if (this.ticking) return { skipped: true }
    this.ticking = this.runTick(now)
    try {
      await this.ticking
    } finally {
      this.ticking = null
    }
    return { skipped: false }
  }

  private async runTick(now: number): Promise<void> {
    const steps: [string, () => unknown][] = [
      ['billing', () => { for (const workspace of this.store.workspaces) this.reconcile(workspace) }],
      ['purge', () => this.purge(now)],
      ['listings', () => this.fetchDueListings(now)],
      ['watches', () => this.runDue(now)],
      ['held alerts', () => this.flushHeld(now)],
      ['runs', () => this.pruneRuns(now)],
      ['digest', () => (new Date(now).getUTCDay() === 1 ? this.sendDigests(now) : undefined)],
    ]
    // Each step runs even when an earlier one failed.
    for (const [name, step] of steps) {
      try {
        await step()
      } catch (error) {
        console.error(`tick ${name} failed: ${(error as Error).message}`)
      }
    }
  }

  // --- internals ---

  private async createAccount(email: string, name: string | null, legal: LegalAcceptance & { acceptedAt: number }): Promise<User> {
    const user: User = { id: randomId('usr'), email, name, createdAt: this.now(), legal, deletion: null }
    const workspace: Workspace = {
      id: randomId('ws'),
      name: 'Personal',
      ownerId: user.id,
      createdAt: this.now(),
      appliedPlan: 'free',
      customerId: null,
      customerEventAt: 0,
      subscriptionId: null,
      wrappedKey: await newWrappedKey(this.masterKey),
      suspendedAt: null,
      suspendReason: null,
      phonesStoppedAt: null,
    }
    this.store.users.push(user)
    this.store.workspaces.push(workspace)
    return user
  }

  private workspaceOfUser(user: User): Workspace {
    const workspace = this.store.workspaces.find((item) => item.ownerId === user.id)
    if (!workspace) throw new CloudError(500, 'workspace', 'This account has no workspace.')
    return workspace
  }

  private async issueSession(user: User, workspace: Workspace): Promise<string> {
    const token = `sg_sess_${randomToken(32)}`
    this.store.sessions.push({
      id: randomId('se'),
      userId: user.id,
      workspaceId: workspace.id,
      tokenHash: await sha256(token),
      createdAt: this.now(),
      expiresAt: this.now() + SESSION_MS,
      revokedAt: null,
    })
    return token
  }

  private assertOwner(principal: Principal): void {
    if (principal.workspace.ownerId !== principal.user.id) throw new CloudError(404, 'workspace', 'No such workspace.')
  }

  private assertLive(workspace: Workspace): void {
    if (workspace.suspendedAt) throw new CloudError(403, 'suspended', `This workspace is suspended${workspace.suspendReason ? `: ${workspace.suspendReason}` : ''}. Watches and cloud phones are stopped.`)
  }

  private assertAdmin(token: string): void {
    if (!this.adminToken || !safeEqual(token, this.adminToken)) throw new CloudError(401, 'admin', 'Admin sign-in did not match.')
  }

  private mustWorkspace(id: string): Workspace {
    const workspace = this.store.workspaces.find((item) => item.id === id)
    if (!workspace) throw new CloudError(404, 'workspace', 'No such workspace.')
    return workspace
  }

  private mustWatch(principal: Principal, watchId: string): Watch {
    this.assertOwner(principal)
    const watch = this.store.watches.find((item) => item.id === watchId && item.workspaceId === principal.workspace.id)
    if (!watch) throw new CloudError(404, 'watch', 'No such watch.')
    return watch
  }

  private reconcile(workspace: Workspace) {
    const notices = this.store.notices.filter((notice) => notice.workspaceId === workspace.id)
    const view = foldBilling(notices, this.now())
    if (view.customerId && view.customerId !== workspace.customerId) {
      workspace.customerId = view.customerId
    }
    if (workspace.appliedPlan !== view.plan) {
      this.applyCapacity(workspace, view.plan)
      workspace.appliedPlan = view.plan
    } else this.applyCapacity(workspace, view.plan)
    return view
  }

  /** A read that still expires grace and cancellation, used where we already hold the principal. */
  private viewOnly(principal: Principal) {
    const view = this.reconcile(principal.workspace)
    const limits = this.limitsOf(view.plan)
    const watches = this.store.watches.filter((watch) => watch.workspaceId === principal.workspace.id)
    const apps = this.store.apps.filter((app) => app.workspaceId === principal.workspace.id)
    return {
      plan: view.plan,
      planName: this.planRecord(view.plan).name,
      billingEnabled: this.enforcePlans,
      status: view.status,
      periodEnd: view.periodEnd,
      graceUntil: view.graceUntil,
      limits,
      usage: { watches: watches.length, trackedApps: apps.length },
      phonesRunning: this.phonesRunning(principal.workspace, view.plan),
      asOf: this.now(),
    }
  }

  private applyCapacity(workspace: Workspace, plan: PlanId): void {
    const limits = this.limitsOf(plan)
    const choice = this.store.choices.find((item) => item.workspaceId === workspace.id)
    const watches = this.store.watches.filter((watch) => watch.workspaceId === workspace.id)
    let active = 0
    for (const watch of orderBy(watches, choice?.watchIds, (watch) => watch.createdAt)) {
      if (isHeld(watch)) {
        watch.paused = true
        continue
      }
      const wanted = !choice || choice.watchIds.includes(watch.id)
      if (wanted && active < limits.watches) {
        watch.paused = false
        watch.pauseReason = null
        watch.pauseDetail = null
        active++
      } else {
        watch.paused = true
        watch.pauseReason = 'plan'
        watch.pauseDetail = `The ${limits.name} plan keeps ${limits.watches} watches active. Choose which ones stay on. The watch and its history are kept.`
      }
    }
    const apps = this.store.apps.filter((app) => app.workspaceId === workspace.id)
    let appsActive = 0
    for (const app of orderBy(apps, choice?.appIds, (app) => app.createdAt)) {
      const wanted = !choice || choice.appIds.includes(app.id)
      if (wanted && appsActive < limits.trackedApps) {
        app.paused = false
        app.pauseReason = null
        appsActive++
      } else {
        app.paused = true
        app.pauseReason = `The ${limits.name} plan keeps ${limits.trackedApps} tracked apps active. Choose which ones stay on. Listings already fetched are kept.`
      }
    }
  }

  private phonesRunning(workspace: Workspace, plan: PlanId): boolean {
    if (workspace.suspendedAt || workspace.phonesStoppedAt) return false
    return this.limitsOf(plan).phones > 0
  }

  private pauseText(watch: Watch, workspace: Workspace): string {
    if (workspace.suspendedAt) return `Suspended${workspace.suspendReason ? `: ${workspace.suspendReason}` : ''}. Watches resume when the suspension is lifted.`
    return watch.pauseDetail ?? watch.pauseReason ?? 'Paused'
  }

  private publicWatch(watch: Watch, workspace: Workspace) {
    return {
      id: watch.id,
      name: watch.name,
      method: watch.method,
      url: watch.url,
      host: watch.host,
      everySeconds: watch.everySeconds,
      ignoreKeys: watch.ignoreKeys,
      headers: watch.headers.map((header) => ({ name: header.name, value: header.preview })),
      paused: watch.paused || Boolean(workspace.suspendedAt),
      pauseReason: workspace.suspendedAt ? 'suspended' : watch.pauseReason,
      pauseDetail: this.pauseText(watch, workspace),
      suggestIgnoreKeys: watch.suggestIgnoreKeys,
      createdAt: watch.createdAt,
      nextRunAt: watch.nextRunAt,
    }
  }

  private blocked(host: string): boolean {
    return this.store.blocks.some((block) => host === block.host || host.endsWith(`.${block.host}`))
  }

  private async sealHeaders(workspace: Workspace, input: unknown): Promise<StoredHeader[]> {
    const headers: StoredHeader[] = []
    const entries = input && typeof input === 'object' ? Object.entries(input as Record<string, unknown>) : []
    for (const [name, raw] of entries) {
      if (!name || name.startsWith(':')) continue
      const value = Array.isArray(raw) ? raw.join(', ') : typeof raw === 'string' ? raw : ''
      if (!value) continue
      const sensitive = SENSITIVE.test(name) || /^bearer\s+\S+/i.test(value) || value.startsWith('eyJ')
      headers.push({
        name,
        preview: sensitive ? maskSecret(value) : value.slice(0, 80),
        plain: sensitive ? null : value,
        cipher: sensitive ? await encryptText(this.masterKey, workspace.wrappedKey, value) : null,
      })
    }
    return headers
  }

  private async runOne(workspace: Workspace, watch: Watch, now: number): Promise<void> {
    const headers: Record<string, string> = {}
    for (const header of watch.headers) {
      headers[header.name] = header.cipher ? await decryptText(this.masterKey, workspace.wrappedKey, header.cipher) : (header.plain ?? '')
    }
    const body = watch.bodyCipher ? await decryptText(this.masterKey, workspace.wrappedKey, watch.bodyCipher) : undefined
    let response: Response
    try {
      response = await this.outboundFetch(watch.url, { method: watch.method, headers, body: watch.method === 'GET' || watch.method === 'HEAD' ? undefined : body, redirect: 'manual' })
    } catch (error) {
      this.finishRun(watch, now, null, 0, (error as Error).message, null)
      watch.nextRunAt = now + watch.everySeconds * 1000
      return
    }
    const text = await response.text()
    const bytes = text.length
    if (response.status === 429 || response.status >= 500) {
      const until = now + Math.min(3600_000, 60_000 * 2)
      const current = this.store.hostBackoffs.find((item) => item.host === watch.host)
      if (current) current.until = Math.max(current.until, until)
      else this.store.hostBackoffs.push({ host: watch.host, until })
      watch.nextRunAt = until
      this.finishRun(watch, now, response.status, bytes, `The host answered ${response.status}. The watch will back off and try again.`, null)
      return
    }
    if (response.status === 401 || response.status === 403) {
      watch.authFails++
      if (watch.authFails >= AUTH_FAILS) {
        watch.paused = true
        watch.pauseReason = 'auth'
        watch.pauseDetail = `${watch.host} answered ${response.status} three times in a row. Update the captured login, then resume the watch.`
      }
      this.finishRun(watch, now, response.status, bytes, watch.pauseDetail, null)
      if (!watch.paused) watch.nextRunAt = now + watch.everySeconds * 1000
      return
    }
    watch.authFails = 0
    const kept = text.length > MAX_BODY ? text.slice(0, MAX_BODY) : text
    // The first response is the baseline. A diff starts on the next run.
    if (!watch.lastBodyCipher) {
      watch.lastBodyCipher = await encryptText(this.masterKey, workspace.wrappedKey, kept)
      this.finishRun(watch, now, response.status, bytes, null, null)
      watch.nextRunAt = now + watch.everySeconds * 1000
      return
    }
    const previous = await decryptText(this.masterKey, workspace.wrappedKey, watch.lastBodyCipher)
    const diff = diffBody(previous, kept, watch.ignoreKeys)
    await this.noteDiff(workspace, watch, diff, now)
    watch.lastBodyCipher = await encryptText(this.masterKey, workspace.wrappedKey, kept)
    this.finishRun(watch, now, response.status, bytes, null, diff)
    watch.nextRunAt = now + watch.everySeconds * 1000
  }

  private async noteDiff(workspace: Workspace, watch: Watch, diff: RunDiff, now: number): Promise<void> {
    if (!diff) {
      watch.streak = 0
      watch.streakPaths = null
      return
    }
    const paths = diffPaths(diff)
    const samePaths = !!watch.streakPaths && paths.join('\n') === watch.streakPaths.join('\n')
    if (samePaths) watch.streak++
    else {
      watch.streak = 1
      watch.streakPaths = paths
      watch.suggestionSent = false
    }
    if (watch.streak >= 3 && paths.length) {
      watch.suggestIgnoreKeys = paths
      if (!watch.suggestionSent) {
        watch.suggestionSent = true
        const summary = `${watch.name} changes on every run. Ignore ${paths.join(', ')} instead of alerting each time.`
        this.addChange(workspace.id, 'watch', watch.id, 'ignore-suggestion', summary, null, paths)
        await this.deliver(workspace, 'watch', watch.id, 'ignore-suggestion', summary, watch.id)
      }
      return
    }
    const summary = diff.kind === 'json' ? `${watch.name}: ${diff.changes.length} JSON field${diff.changes.length === 1 ? '' : 's'} changed` : `${watch.name}: the response text changed`
    const change = this.addChange(workspace.id, 'watch', watch.id, 'response', summary, diff.kind === 'json' ? diff.changes : null, diff.kind === 'text' ? diff.lines : null)
    await this.deliver(workspace, 'watch', watch.id, 'response', change.summary, watch.id)
  }

  private finishRun(watch: Watch, at: number, status: number | null, bytes: number, error: string | null, diff: RunDiff): void {
    this.store.runs.push({ id: randomId('run'), watchId: watch.id, workspaceId: watch.workspaceId, at, status, bytes, error, diff })
  }

  private addChange(workspaceId: string, subject: 'app' | 'watch', subjectId: string, type: string, summary: string, before: unknown, after: unknown): ChangeEvent {
    const change: ChangeEvent = { id: randomId('chng'), workspaceId, subject, subjectId, at: this.now(), type, summary, before, after }
    this.store.changes.push(change)
    return change
  }

  private async deliver(workspace: Workspace, subject: 'app' | 'watch', subjectId: string, type: string, text: string, watchId: string | null): Promise<void> {
    if (this.rawSecretIn(text)) return
    const rules = this.store.rules.filter((rule) => rule.workspaceId === workspace.id && rule.subject === subject)
    const rule = rules.find((item) => item.subjectId === subjectId) ?? rules.find((item) => item.subjectId === '*')
    if (rule && rule.changeTypes.length && !rule.changeTypes.includes(type)) return
    const view = foldBilling(this.store.notices.filter((notice) => notice.workspaceId === workspace.id), this.now())
    const max = rule?.maxPerHour ?? this.limitsOf(view.plan).alertsPerHour
    const key = watchId ?? subjectId
    const recent = this.store.alertSends.filter((send) => send.workspaceId === workspace.id && (send.subjectId ?? send.watchId) === key && send.at > this.now() - 3600_000).length
    if (recent >= max) return
    const quiet = rule ? quietUntil(rule.quietStart, rule.quietEnd, this.now()) : null
    for (const channel of this.store.channels.filter((item) => item.workspaceId === workspace.id)) {
      if (quiet) {
        this.store.held.push({ id: randomId('hold'), workspaceId: workspace.id, channelId: channel.id, watchId, at: this.now(), notBefore: quiet, text })
        continue
      }
      // A failing channel is recorded on the channel. It does not stop the other channels or the run.
      if (!(await this.trySend(channel, text))) continue
      this.store.alertSends.push({ id: randomId('al'), workspaceId: workspace.id, channelId: channel.id, watchId, subjectId: key, at: this.now(), text })
    }
  }

  private async sendChannel(channel: AlertChannel, text: string, subject = 'Sideglass Cloud'): Promise<void> {
    if (this.rawSecretIn(text)) throw new CloudError(500, 'secret', 'Refusing to send an alert that contains a raw secret.')
    if (channel.kind === 'email') {
      if (!this.mailer) throw new CloudError(503, 'mail', 'Email alerts are not set up on this server.')
      await this.mailer.send({ to: channel.target, subject, text })
    } else {
      // Never follow a redirect: a public webhook must not bounce the post to an internal address.
      const response = await this.outboundFetch(channel.target, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }), redirect: 'manual' })
      if (!response.ok) throw new CloudError(502, 'channel', `The channel answered ${response.status}.`)
    }
    channel.lastError = null
    channel.lastErrorAt = null
  }

  /** sendChannel for the scheduler: a failure is recorded on the channel instead of thrown. */
  private async trySend(channel: AlertChannel, text: string, subject?: string): Promise<boolean> {
    try {
      await this.sendChannel(channel, text, subject)
      return true
    } catch (error) {
      channel.lastError = (error as Error).message
      channel.lastErrorAt = this.now()
      return false
    }
  }

  private rawSecretIn(text: string): boolean {
    return /AIza[0-9A-Za-z\-_]{35}/.test(text) || /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text)
  }

  private async flushHeld(now: number): Promise<void> {
    const ready = this.store.held.filter((alert) => alert.notBefore <= now)
    this.store.held = this.store.held.filter((alert) => alert.notBefore > now)
    for (const alert of ready) {
      const channel = this.store.channels.find((item) => item.id === alert.channelId)
      if (!channel) continue
      if (!(await this.trySend(channel, alert.text))) continue
      this.store.alertSends.push({ id: randomId('al'), workspaceId: alert.workspaceId, channelId: channel.id, watchId: alert.watchId, at: now, text: alert.text })
    }
  }

  private async digestSentences(events: ChangeEvent[]): Promise<DigestSentence[]> {
    const brief = events.map((event) => ({ id: event.id, summary: event.summary }))
    if (!this.digest) return deterministicDigest(brief)
    try {
      const draft = await this.digest.write(brief)
      const accepted = acceptDigest(brief, draft.sentences)
      if (brief.length && accepted.some((sentence) => !sentence.text.trim())) return deterministicDigest(brief)
      return accepted
    } catch {
      return deterministicDigest(brief)
    }
  }

  private async recordVersionDiff(workspace: Workspace, previous: Analysis, next: Analysis, packageName: string): Promise<void> {
    const endpoints = (analysis: Analysis) => analysis.hosts.flatMap((host) => analysis.paths.map((path) => `${host}${path.startsWith('/') ? '' : '/'}${path}`))
    const groups: { type: string; summary: string; before: unknown; after: unknown }[] = []
    const endpointDiff = diffObfuscated(endpoints(previous), endpoints(next))
    if (endpointDiff.added.length || endpointDiff.removed.length) groups.push({ type: 'endpoints', summary: `${next.packageName}: endpoints changed`, before: endpointDiff.removed, after: endpointDiff.added })
    const sdkDiff = diffExact(this.sdksOf(previous), this.sdksOf(next))
    if (sdkDiff.added.length || sdkDiff.removed.length) groups.push({ type: 'sdks', summary: `${next.packageName}: SDKs changed`, before: sdkDiff.removed, after: sdkDiff.added })
    const permissionDiff = diffExact(previous.permissions, next.permissions)
    if (permissionDiff.added.length || permissionDiff.removed.length) groups.push({ type: 'permissions', summary: `${next.packageName}: permissions changed`, before: permissionDiff.removed, after: permissionDiff.added })
    const stringDiff = diffObfuscated(previous.strings, next.strings)
    if (stringDiff.added.length || stringDiff.removed.length) groups.push({ type: 'strings', summary: `${next.packageName}: user-facing strings changed`, before: stringDiff.removed, after: stringDiff.added })
    const secretDiff = diffExact(previous.secrets.map((secret) => secret.masked), next.secrets.map((secret) => secret.masked))
    if (secretDiff.added.length) groups.push({ type: 'secrets', summary: `${next.packageName}: new secret-shaped strings, shown masked`, before: [], after: next.secrets })
    const tracked = this.store.apps.find((app) => app.workspaceId === workspace.id && app.packageName === packageName)
    for (const group of groups) {
      const change = this.addChange(workspace.id, 'app', tracked?.id ?? next.id, group.type, group.summary, group.before, group.after)
      await this.deliver(workspace, 'app', packageName, group.type, change.summary, null)
    }
  }

  private sdksOf(analysis: Analysis): string[] {
    return matchSdks(this.store.fingerprints ?? DEFAULT_FINGERPRINTS, analysis.hosts, analysis.packageHits)
  }

  private publicAnalysis(analysis: Analysis) {
    return { ...analysis, sdks: this.sdksOf(analysis), secrets: analysis.secrets }
  }

  private eraseWorkspace(workspaceId: string): void {
    const drop = <T extends { workspaceId: string }>(rows: T[]) => rows.filter((row) => row.workspaceId !== workspaceId)
    this.store.workspaces = this.store.workspaces.filter((workspace) => workspace.id !== workspaceId)
    this.store.tokens = drop(this.store.tokens)
    this.store.notices = this.store.notices.filter((notice) => notice.workspaceId !== workspaceId)
    this.store.apps = drop(this.store.apps)
    this.store.snapshots = drop(this.store.snapshots)
    this.store.changes = drop(this.store.changes)
    this.store.watches = drop(this.store.watches)
    this.store.runs = drop(this.store.runs)
    this.store.channels = drop(this.store.channels)
    this.store.rules = drop(this.store.rules)
    this.store.alertSends = drop(this.store.alertSends)
    this.store.held = drop(this.store.held)
    this.store.analyses = drop(this.store.analyses)
    this.store.choices = drop(this.store.choices)
    this.store.digests = drop(this.store.digests)
    this.store.shares = drop(this.store.shares)
  }

  private pruneRuns(now: number): void {
    this.store.runs = this.store.runs.filter((run) => {
      const workspace = this.store.workspaces.find((item) => item.id === run.workspaceId)
      if (!workspace) return false
      const view = foldBilling(this.store.notices.filter((notice) => notice.workspaceId === workspace.id), now)
      return run.at >= now - this.limitsOf(view.plan).historyDays * 86_400_000
    })
  }
}

function emailOf(input: unknown): string {
  const email = typeof input === 'string' ? input.trim().toLowerCase() : ''
  if (!email || email.length > 254 || !EMAIL.test(email)) throw new CloudError(400, 'email', 'Enter a valid email address.')
  return email
}

function safeNext(input: unknown): string {
  if (typeof input !== 'string' || !input.startsWith('/') || input.startsWith('//') || input.includes('\\')) return '/dashboard'
  return input.slice(0, 200)
}

function idList(input: unknown): string[] {
  if (!Array.isArray(input)) return []
  return input.filter((item): item is string => typeof item === 'string' && item.length > 0 && item.length < 80)
}

function stringList(input: unknown): string[] {
  if (!Array.isArray(input)) return []
  return input.filter((item): item is string => typeof item === 'string').map((item) => item.trim()).filter(Boolean)
}

function hostnameOf(input: string): string {
  const text = input.trim().toLowerCase()
  try {
    const url = new URL(text.includes('://') ? text : `https://${text}`)
    return url.hostname
  } catch {
    return ''
  }
}

function minuteOf(input: unknown): number | null {
  if (typeof input !== 'string' || !/^\d{2}:\d{2}$/.test(input)) return null
  const [hour, minute] = input.split(':').map(Number)
  if (hour > 23 || minute > 59) return null
  return hour * 60 + minute
}

/** Paused for a reason the plan picker does not decide: failing auth, the block list, or the user. */
function isHeld(watch: Watch): boolean {
  return watch.pauseReason === 'auth' || watch.pauseReason === 'host' || watch.pauseReason === 'user'
}

function orderBy<T extends { id: string }>(rows: T[], preferred: string[] | undefined, time: (row: T) => number): T[] {
  const rank = new Map((preferred ?? []).map((id, index) => [id, index]))
  return [...rows].sort((a, b) => {
    const ar = rank.has(a.id) ? rank.get(a.id)! : 10_000
    const br = rank.has(b.id) ? rank.get(b.id)! : 10_000
    if (ar !== br) return ar - br
    return time(a) - time(b)
  })
}

function quietUntil(start: number | null, end: number | null, now: number): number | null {
  if (start === null || end === null || start === end) return null
  const date = new Date(now)
  const minute = date.getUTCHours() * 60 + date.getUTCMinutes()
  const quiet = start < end ? minute >= start && minute < end : minute >= start || minute < end
  if (!quiet) return null
  const day = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())
  let endAt = day + end * 60_000
  if (endAt <= now) endAt += 86_400_000
  return endAt
}

/** Last item wins when two rows share a timestamp, so a second fetch in the same millisecond is the previous one. */
function latest<T>(rows: T[], time: (row: T) => number): T | undefined {
  let best: T | undefined
  let bestAt = -Infinity
  for (const row of rows) {
    const at = time(row)
    if (!best || at >= bestAt) {
      best = row
      bestAt = at
    }
  }
  return best
}

function newestFirst<T>(rows: T[], time: (row: T) => number): T[] {
  return rows.map((row, index) => ({ row, index })).sort((a, b) => time(b.row) - time(a.row) || b.index - a.index).map((item) => item.row)
}

function weekKey(now: number): string {
  const date = new Date(now)
  const yearStart = Date.UTC(date.getUTCFullYear(), 0, 1)
  const day = Math.floor((now - yearStart) / 86_400_000)
  return `${date.getUTCFullYear()}-W${String(Math.floor(day / 7)).padStart(2, '0')}`
}

export function deterministicDigest(events: { id: string; summary: string }[]): DigestSentence[] {
  if (events.length === 0) return [{ text: 'No changes this week.', eventIds: [] }]
  return events.map((event) => ({ text: event.summary, eventIds: [event.id] }))
}

export function acceptDigest(events: { id: string }[], sentences: DigestSentence[]): DigestSentence[] {
  if (events.length === 0) {
    if (sentences.length === 1 && sentences[0]?.eventIds.length === 0 && sentences[0].text.trim()) return sentences
    return deterministicDigest([])
  }
  const ids = new Set(events.map((event) => event.id))
  for (const sentence of sentences) {
    if (!sentence.text.trim() || sentence.eventIds.length === 0 || sentence.eventIds.some((id) => !ids.has(id))) return deterministicDigest(events.map((event) => ({ id: event.id, summary: '' })))
  }
  return sentences
}

function renderDigest(origin: string, sentences: DigestSentence[]): string {
  if (sentences.length === 1 && sentences[0].eventIds.length === 0) return sentences[0].text
  return sentences
    .map((sentence) => {
      const links = sentence.eventIds.map((id) => `${origin}/dashboard/changes/${id}`).join('\n')
      return `${sentence.text}\n${links}`
    })
    .join('\n\n')
}

function sealFacts(input: IncomingFacts | undefined): Omit<IncomingFacts, 'secrets'> & { secrets: { kind: string; file: string; masked: string }[] } {
  const facts = input ?? { version: '', hosts: [], paths: [], permissions: [], exported: [], packageHits: [], flags: [], strings: [], secrets: [] }
  const raws = (facts.secrets ?? []).map((secret) => secret.value).filter((value) => typeof value === 'string' && value.length > 0)
  const strings = (facts.strings ?? []).filter((value) => typeof value === 'string' && !raws.some((secret) => secret && value.includes(secret))).slice(0, 2000)
  return {
    version: typeof facts.version === 'string' ? facts.version.slice(0, 80) : '',
    hosts: stringList(facts.hosts).slice(0, 500),
    paths: stringList(facts.paths).slice(0, 2000),
    permissions: stringList(facts.permissions).slice(0, 500),
    exported: stringList(facts.exported).slice(0, 500),
    packageHits: stringList(facts.packageHits).slice(0, 5000),
    flags: stringList(facts.flags).slice(0, 500),
    strings,
    secrets: (facts.secrets ?? []).slice(0, 200).map((secret) => ({ kind: String(secret.kind ?? 'secret').slice(0, 40), file: String(secret.file ?? '').slice(0, 200), masked: maskSecret(String(secret.value ?? '')) })),
  }
}

