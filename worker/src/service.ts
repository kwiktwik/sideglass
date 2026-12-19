import { packageFromPlayLink } from '../../src/main/store/package-name'
import { foldBilling, hmacHex, isPortalFlow, type BillingProvider, type BillingView } from './billing'
import { enforcePlanLimits } from './billing-flag'
import { decryptText, encryptText, newWrappedKey, randomId, randomToken, safeEqual, sha256, sha256Bytes, userCode } from './crypto'
import { diffBody, diffExact, diffListing, diffObfuscated, diffPaths, maskSecret } from './diff'
import { CloudError } from './errors'
import { maskBody, maskChange, maskText, snapshotKey } from './snapshots'
import { buildAlert, emailMessage, newSigningSecret, publicChannel, routeChannels, signatureHeaders, slackMessage, testAlert, type AlertEvent, type PublicChannel } from './alert'
import { APP_TYPES, appSeverity, atLeast, isSeverity, SEVERITIES, WATCH_TYPES, watchSeverity, type Severity } from './severity'
import { EXIT_IP_HEADER, type GeoExits } from './exits'
import { compareCountries, geoCountry, GEO_COUNTRIES, type CountryResult } from '../../src/shared-geo'
import { legalMatches, outdatedPolicies, type LegalAcceptance, type PolicyId } from './legal'
import { fetchPlayListing } from './listing'
import { RELEASE_WINDOW_MS, releaseVersion, suggestApps, watchCallsEndpoint } from './releases'
import { checkRun } from '../../src/main/ci-check'
import { diffUiSnapshots, validateUiSnapshot, type UiSnapshot } from '../../src/main/ui-snapshot'
import { ciBaselineKey, imageType, uiChanges, uiComparePath, uiShotKey, uiSnapshotKey, uiSummary, watchMatchesCall, type UiCompareRef } from './ui-changes'
import { Flows, publicFlow, publicRun } from './flows'
import { Phones, type Allowance, type HeartbeatReply, type PhoneHost, type PhoneTokens } from './phones'
import { assertPublicHost, CREDENTIAL_HEADERS, dnsResolve, makePublicFetch, type HopGuard, type PublicFetch, type Resolver } from './net'
import type {
  AdminAction,
  AdminActionKind,
  AlertChannel,
  AlertRule,
  AlertSend,
  Analysis,
  BillingNotice,
  ChangeEvent,
  JsonChange,
  Listing,
  RunDiff,
  SdkRule,
  StoredHeader,
  TrackedApp,
  UiSnapshotRow,
  User,
  Watch,
  WatchSnapshot,
  WatchRun,
  Workspace,
} from './model'
import type { AuthApi, AuthCredential } from './auth'
import { DEFAULT_PLANS, callsFrom, everyLabel, isPlan, limitsFrom, validPlans, type PlanId, type PlanLimits, type PlanRecord } from './plans'
import { DEFAULT_FINGERPRINTS, matchSdks, validFingerprints } from './sdk'
import { alarmFor, scheduledStore, type WatchScheduler } from './scheduler'
import type { Store } from './store'
import { CRONS } from './tick'

const MIN_INTERVAL = 10
const MAX_INTERVAL = 30 * 86_400
/** Countries one comparison may call. Each is a real call to the watched host. */
const MAX_COMPARE = 6
const MAX_BODY = 256 * 1024
const AUTH_FAILS = 3
/** Runs in a row with no answer or a 5xx before a watch alerts that it is failing. */
const FAIL_ALERT_RUNS = 3
const SESSION_MS = 30 * 86_400_000
const LINK_MS = 15 * 60_000
/** Below this much session left, a browser request slides the thecurio-auth session. */
const REFRESH_WITHIN_MS = 15 * 86_400_000
const DELETION_MS = 30 * 86_400_000
/** The suspend reason on a workspace paused because its owner asked to delete the account. */
export const DELETION_PAUSE = 'Account deletion requested; cancel the deletion to resume'
/** Longest a tick may hold the lease before another run may start. A Worker cron run has at most 15 minutes. */
const TICK_LEASE_MS = 15 * 60_000
/** A signed export link works this long. */
const EXPORT_LINK_MS = 15 * 60_000
/** Export files are removed from R2 after this. */
const EXPORT_KEEP_MS = 86_400_000
/** Largest UI snapshot body (KWIK-1295), and largest screenshot. */
export const UI_SNAPSHOT_MAX_BYTES = 5 * 1024 * 1024
export const UI_SHOT_MAX_BYTES = 1024 * 1024
/** A CI build (P4-25): the APK a run installs on its cloud phone. Workers take request bodies up to 100 MB. */
export const BUILD_MAX_BYTES = 100 * 1024 * 1024
/** A build no runner took within a day is deleted; its run then fails on the phone instead of installing it. */
const BUILD_KEEP_MS = 24 * 60 * 60_000
const buildKey = (workspaceId: string, runId: string) => `builds/${workspaceId}/${runId}.apk`
/** With billing off, no flow keeps fewer UI snapshots than this. */
const UI_KEEP_UNBILLED = 100
/** An alarm this late is set again by the minute cron, in case setting it failed. */
const ALARM_SLACK_MS = 5 * 60_000
const UNIT: Record<string, number> = { sec: 1, min: 60, hr: 3600, day: 86_400 }
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const SENSITIVE = CREDENTIAL_HEADERS

/** The name an admin gave for the audit log. One shared admin token, so this is how a person is told apart. */
function adminActor(actor: string): string {
  return actor.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 100) || 'admin'
}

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
  store: Store
  /** Wraps each workspace's data key. The Worker secret SIDEGLASS_CLOUD_MASTER_KEY. */
  masterKey: string
  mailer?: Mailer
  /** thecurio-auth (app `sideglass`). Without it there is no sign-in (503). */
  auth?: AuthApi
  billing?: BillingProvider
  clock?: Clock
  adminToken?: string
  cronSecret?: string
  origin?: string
  /** Play listings. A fixed public host, so plain fetch. */
  fetch?: typeof fetch
  /** Watches and alert webhooks: addresses a workspace names. Defaults to fetch. Always wrapped so every hop is checked against resolve. */
  outboundFetch?: typeof fetch
  /** Relays that let a watch call from another country. Without them no country is offered. */
  exits?: GeoExits
  /** Resolves a watch or webhook host when it is saved, to refuse private addresses early. */
  resolve?: Resolver
  digest?: DigestWriter
  hostRpm?: number
  /** When false, every workspace gets every paid feature. Defaults to the billing flag. */
  enforcePlans?: boolean
  /** Durable Object alarms for watches. Without one (tests, the cron route) tick runs due watches itself. */
  scheduler?: WatchScheduler
  /** Account deletions due: the hourly cron enqueues them and the consumer calls purgeUser. Without one, the cron purges inline. */
  deletionQueue?: DeletionQueue
  /** R2: account exports. Without one, an export is returned in the response. */
  bucket?: ExportBucket
  /** Ed25519 JWK (d and x) that signs cloud phone tokens. The Worker secret SIDEGLASS_PHONE_SIGNING_KEY. */
  phoneKey?: string
  /** Shared with the labs that play scheduled flows: SIDEGLASS_FLOW_RUNNER_KEY on both. Unset: scheduled runs wait. */
  flowRunnerKey?: string
  /** Lab hosts that run cloud phones. Without them no phone can be opened. */
  phoneHosts?: PhoneHost[]
}

export interface DeletionQueue {
  send(message: { userId: string }): Promise<void>
}

/** The slice of an R2 bucket binding the service uses. */
export interface ExportBucket {
  put(key: string, value: string | Uint8Array | ReadableStream, options?: { httpMetadata?: { contentType?: string } }): Promise<unknown>
  get(key: string): Promise<{ body: ReadableStream; httpMetadata?: { contentType?: string } } | null>
  delete(keys: string | string[]): Promise<void>
  list(options: { prefix: string; cursor?: string }): Promise<{ objects: { key: string; uploaded: Date }[]; truncated: boolean; cursor?: string }>
}

type Job = 'builds' | 'flows' | 'billing' | 'purge' | 'listings' | 'watches' | 'alarms' | 'hosts' | 'held alerts' | 'runs' | 'exports' | 'digest' | 'phones'

export class CloudService {
  readonly store: Store
  readonly mailer: Mailer | null
  readonly auth: AuthApi | null
  readonly billing: BillingProvider | null
  readonly clock: Clock
  readonly masterKey: string
  readonly adminToken: string
  readonly cronSecret: string
  readonly origin: string
  fetch: typeof fetch
  outboundFetch: PublicFetch
  resolve: Resolver
  digest: DigestWriter | null
  private ticking: Promise<void> | null = null
  /** Plan records read once per service. The Worker makes a service per request, so an admin change applies to the next one. */
  private planCache: PlanRecord[] | null = null
  hostRpm: number
  readonly enforcePlans: boolean
  readonly scheduler: WatchScheduler | null
  readonly exits: GeoExits | null
  readonly deletionQueue: DeletionQueue | null
  readonly bucket: ExportBucket | null
  readonly phones: Phones
  readonly flows: Flows
  /** The labs' shared key for claiming flow runs (SIDEGLASS_FLOW_RUNNER_KEY). Empty: no lab may claim. */
  private readonly flowRunnerKey: string

  constructor(deps: CloudDeps) {
    if (!deps.masterKey) throw new Error('SIDEGLASS_CLOUD_MASTER_KEY is not set.')
    this.scheduler = deps.scheduler ?? null
    this.exits = deps.exits ?? null
    this.store = deps.scheduler ? scheduledStore(deps.store, deps.scheduler) : deps.store
    this.deletionQueue = deps.deletionQueue ?? null
    this.bucket = deps.bucket ?? null
    this.flows = new Flows(this.store, () => this.now(), deps.masterKey)
    this.phones = new Phones(this.store, () => this.now(), deps.phoneKey, deps.phoneHosts ?? [])
    this.flowRunnerKey = deps.flowRunnerKey ?? ''
    this.mailer = deps.mailer ?? null
    this.auth = deps.auth ?? null
    this.billing = deps.billing ?? null
    this.clock = deps.clock ?? { now: () => Date.now() }
    this.masterKey = deps.masterKey
    this.adminToken = deps.adminToken ?? ''
    this.cronSecret = deps.cronSecret ?? ''
    this.origin = (deps.origin ?? 'http://localhost:8787').replace(/\/+$/, '')
    this.fetch = deps.fetch ?? ((input, init) => fetch(input, init))
    this.resolve = deps.resolve ?? dnsResolve
    this.outboundFetch = makePublicFetch(deps.outboundFetch ?? deps.fetch ?? ((input, init) => fetch(input, init)), (host) => this.resolve(host))
    this.digest = deps.digest ?? null
    this.hostRpm = deps.hostRpm ?? 30
    this.enforcePlans = deps.enforcePlans ?? enforcePlanLimits(typeof process === 'undefined' ? {} : process.env)
  }

  /** Plan records as stored now. */
  private async plans(): Promise<PlanRecord[]> {
    if (!this.planCache) this.planCache = (await this.store.settings.plans()) ?? DEFAULT_PLANS
    return this.planCache
  }

  private async planRecord(plan: PlanId): Promise<PlanRecord> {
    const plans = await this.plans()
    return plans.find((item) => item.id === plan) ?? DEFAULT_PLANS.find((item) => item.id === plan)!
  }

  /** The limits a workspace is actually held to. With billing off, that is every feature. */
  private async limitsOf(plan: PlanId): Promise<PlanLimits> {
    return limitsFrom(await this.planRecord(this.enforcePlans ? plan : 'team'))
  }

  private now(): number {
    return this.clock.now()
  }

  // --- auth ---

  private authApi(): AuthApi {
    if (!this.auth) throw new CloudError(503, 'auth', 'Sign-in is not set up on this server.')
    return this.auth
  }

  /**
   * Emails a sign-in link. thecurio-auth makes the token; the link carries it in the fragment
   * (`/auth/magic#token=…`), so it never reaches a server log. A new email must accept the policies here;
   * the browser keeps that acceptance until the account is made.
   */
  async requestMagicLink(input: { email?: unknown; legal?: unknown; next?: unknown; ip?: string | null }): Promise<{ sent: true }> {
    const email = emailOf(input.email)
    const mailer = this.mailer
    if (!mailer) throw new CloudError(503, 'mail', 'Email sign-in is not set up on this server. Sign in with Google.')
    const existing = await this.store.users.byEmail(email)
    const legal = legalMatches(input.legal)
    if (!existing && input.legal && !legal) throw new CloudError(400, 'legal', 'Those policies are out of date. Reload the page and accept the current ones.')
    if (!existing && !legal) throw new CloudError(400, 'legal', 'Accept the terms of service, the privacy policy, and the acceptable use policy to create an account.')
    const link = await this.authApi().createMagicLink({ email, ip: input.ip ?? null })
    const url = magicLinkUrl(this.origin, link.token, safeNext(input.next))
    try {
      await mailer.send({
        to: email,
        subject: existing ? 'Sign in to Sideglass Cloud' : 'Create your Sideglass Cloud account',
        text: `Open this link to ${existing ? 'sign in' : 'create your account'}. It expires in 15 minutes.\n\n${url}\n`,
      })
    } catch (error) {
      console.error(`magic link mail failed: ${(error as Error).message}`)
      throw new CloudError(502, 'mail', 'The sign-in email could not be sent. Try again in a minute.')
    }
    return { sent: true }
  }

  /**
   * Finishes a magic link or a Google sign-in with thecurio-auth and finds the account. A person with no
   * account yet gets one, with its personal workspace, when `legal` is the current policy versions;
   * otherwise `account` is null and the browser asks for acceptance (`acceptSignup`).
   */
  async signIn(credential: AuthCredential, legal?: unknown): Promise<{ token: string; expiresAt: number; account: { email: string; workspaceId: string } | null }> {
    const issued = await this.authApi().openSession(credential)
    const expiresAt = Date.parse(issued.expiresAt)
    let user = await this.accountOf(issued.userId, issued.email)
    if (!user) {
      const accepted = legalMatches(legal)
      if (!accepted) return { token: issued.token, expiresAt, account: null }
      user = await this.createAccount(issued.userId, issued.email, issued.name, { ...accepted, acceptedAt: this.now() })
    }
    const workspace = await this.workspaceOfUser(user)
    return { token: issued.token, expiresAt, account: { email: user.email, workspaceId: workspace.id } }
  }

  /** A signed-in person with no account yet accepts the policies; the account and workspace are made then. */
  async acceptSignup(token: string, legal: unknown): Promise<{ email: string; workspaceId: string }> {
    const live = await this.authApi().readSession(token)
    if (!live) throw new CloudError(401, 'auth', 'Sign in again.')
    const accepted = legalMatches(legal)
    if (!accepted) throw new CloudError(400, 'legal', 'Accept the terms of service, the privacy policy, and the acceptable use policy to create an account.')
    const user = (await this.accountOf(live.userId, live.email)) ?? (await this.createAccount(live.userId, live.email, null, { ...accepted, acceptedAt: this.now() }))
    return { email: user.email, workspaceId: (await this.workspaceOfUser(user)).id }
  }

  /** The account of a thecurio-auth person. A row made before auth, with the same verified email, is linked. */
  private async accountOf(authUserId: string, email: string | null): Promise<User | null> {
    const user = await this.store.users.byAuthUserId(authUserId)
    if (user) return user
    const byEmail = email ? await this.store.users.byEmail(email.trim().toLowerCase()) : null
    if (!byEmail || byEmail.authUserId) return null
    byEmail.authUserId = authUserId
    await this.store.users.put(byEmail)
    return byEmail
  }

  async startDevice(): Promise<{ deviceCode: string; userCode: string; verificationUrl: string; expiresIn: number; interval: number }> {
    const deviceCode = randomToken(32)
    const code = userCode()
    const now = this.now()
    await this.store.devices.put({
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
    const grant = await this.store.devices.byHash(hash)
    if (!grant || grant.expiresAt <= this.now()) throw new CloudError(400, 'device', 'This code has expired. Start sign-in again.')
    if (grant.status !== 'approved' || !grant.sessionToken || !grant.userId) return { status: 'pending' }
    const sealed = grant.sessionToken
    // Only the poll that clears the sealed session gets it; an overlapping poll sees pending.
    if (!(await this.store.devices.takeSession(hash, sealed))) return { status: 'pending' }
    const user = await this.store.users.byId(grant.userId)
    const workspace = grant.workspaceId ? await this.store.workspaces.byId(grant.workspaceId) : null
    if (!user || !workspace) throw new CloudError(400, 'device', 'This code has expired. Start sign-in again.')
    const token = await decryptText(this.masterKey, workspace.wrappedKey, sealed)
    return { status: 'approved', accessToken: token, workspaceId: workspace.id, email: user.email }
  }

  async approveDevice(sessionToken: string, userCode: string): Promise<{ approved: true }> {
    const principal = await this.principalFromToken(sessionToken)
    // Only a signed-in person approves a device. An API token must not mint a session.
    if (principal.kind !== 'session') throw new CloudError(403, 'auth', 'Approve the device from a signed-in browser, not with an API token.')
    const code = userCode.trim().toUpperCase()
    const grant = await this.store.devices.pendingByCode(code)
    if (!grant || grant.expiresAt <= this.now()) throw new CloudError(404, 'device', 'That code is not waiting for approval.')
    const token = newSessionToken()
    grant.status = 'approved'
    grant.userId = principal.user.id
    grant.workspaceId = principal.workspace.id
    // Held only until the device polls. Sealed, so the database never holds a live session.
    grant.sessionToken = await encryptText(this.masterKey, principal.workspace.wrappedKey, token)
    if (!(await this.store.devices.approve(grant))) throw new CloudError(404, 'device', 'That code is not waiting for approval.')
    // The session exists only once this approval won, so an overlapping approval that lost leaves none behind.
    await this.issueSession(principal.user, principal.workspace, token)
    return { approved: true }
  }

  /** Desktop session tokens are revoked here; a browser session is thecurio-auth's. */
  async signOut(token: string): Promise<{ revoked: true }> {
    if (token && !isLocalToken(token)) {
      await this.auth?.revokeSession(token)
      return { revoked: true }
    }
    const hash = await sha256(token)
    const session = await this.store.sessions.byHash(hash)
    if (session && !session.revokedAt) {
      session.revokedAt = this.now()
      await this.store.sessions.put(session)
    }
    return { revoked: true }
  }

  async me(token: string): Promise<{ email: string; name: string | null; workspaceId: string; legal: User['legal']; legalOutdated: PolicyId[]; deletionDueAt: number | null; entitlements: Awaited<ReturnType<CloudService['entitlements']>> }> {
    const principal = await this.principalFromToken(token)
    return {
      email: principal.user.email,
      name: principal.user.name,
      workspaceId: principal.workspace.id,
      legal: principal.user.legal,
      legalOutdated: outdatedPolicies(principal.user.legal),
      deletionDueAt: principal.user.deletion?.dueAt ?? null,
      entitlements: await this.entitlements(principal),
    }
  }

  /** Records that this person accepted the current policy versions. The earlier acceptance moves to the history. */
  async acceptLegal(principal: Principal, input: unknown): Promise<{ legal: User['legal']; legalOutdated: PolicyId[] }> {
    if (principal.kind !== 'session') throw new CloudError(403, 'auth', 'Accept the policies from a signed-in browser, not with an API token.')
    const legal = legalMatches(input)
    if (!legal) throw new CloudError(400, 'legal', 'Those policies are out of date. Reload the page and accept the current ones.')
    const user = principal.user
    if (outdatedPolicies(user.legal).length) {
      user.legalHistory = [...(user.legalHistory ?? []), user.legal]
      user.legal = { ...legal, acceptedAt: this.now() }
      await this.store.users.put(user)
    }
    return { legal: user.legal, legalOutdated: [] }
  }

  async principalFromAuthorization(header: string | null, cookieToken: string | null): Promise<Principal> {
    const bearer = header?.match(/^Bearer\s+(\S+)$/i)?.[1] ?? null
    return this.principalFromToken(bearer || cookieToken || '')
  }

  /**
   * `sg_live_` is a workspace API token and `sg_sess_` a desktop session, both Sideglass's. Anything else
   * is a thecurio-auth browser session, read from auth on each request.
   */
  async principalFromToken(token: string): Promise<Principal> {
    if (!token) throw new CloudError(401, 'auth', 'Sign in again.')
    if (!isLocalToken(token)) return (await this.browserSession(token)).principal
    const hash = await sha256(token)
    const now = this.now()
    if (token.startsWith('sg_live_')) {
      const api = await this.store.tokens.byHash(hash)
      if (!api || api.revokedAt) throw new CloudError(401, 'auth', 'This token was revoked.')
      api.lastUsedAt = now
      await this.store.tokens.put(api)
      const workspace = await this.store.workspaces.byId(api.workspaceId)
      const user = workspace && (await this.store.users.byId(workspace.ownerId))
      if (!workspace || !user) throw new CloudError(401, 'auth', 'This token was revoked.')
      return { user, workspace, kind: 'token' }
    }
    const session = await this.store.sessions.byHash(hash)
    if (!session || session.revokedAt || session.expiresAt <= now) throw new CloudError(401, 'auth', 'Sign in again.')
    const user = await this.store.users.byId(session.userId)
    const workspace = await this.store.workspaces.byId(session.workspaceId)
    if (!user || !workspace) throw new CloudError(401, 'auth', 'Sign in again.')
    return { user, workspace, kind: 'session' }
  }

  /**
   * A browser's thecurio-auth session, its account and workspace. `refreshed` is set when the session was
   * slid; the caller puts the new token and expiry in the cookie.
   */
  async browserSession(token: string): Promise<{ principal: Principal; refreshed: { token: string; expiresAt: number } | null }> {
    const auth = this.authApi()
    let live = await auth.readSession(token)
    if (!live) throw new CloudError(401, 'auth', 'Sign in again.')
    let refreshed: { token: string; expiresAt: number } | null = null
    if (Date.parse(live.expiresAt) - this.now() < REFRESH_WITHIN_MS) {
      const next = await auth.refreshSession(token)
      if (next) {
        live = next
        refreshed = { token: next.token, expiresAt: Date.parse(next.expiresAt) }
      }
    }
    const user = await this.store.users.byAuthUserId(live.userId)
    if (!user) throw new CloudError(401, 'signup', 'Accept the policies to finish creating your account.')
    return { principal: { user, workspace: await this.workspaceOfUser(user), kind: 'session' }, refreshed }
  }

  /**
   * A one-time link that signs a browser in as the desktop app's account and lands on `next`.
   * Only a session token (the one device approval gave the app) may mint it, never an API token.
   */
  async webLink(principal: Principal, next: unknown): Promise<{ url: string; expiresIn: number }> {
    if (principal.kind !== 'session') throw new CloudError(403, 'auth', 'Open the dashboard from the signed-in desktop app, not with an API token.')
    // A thecurio-auth link for the account's email, handed to the signed-in desktop app instead of mailed.
    const link = await this.authApi().createMagicLink({ email: principal.user.email, ip: null })
    return { url: magicLinkUrl(this.origin, link.token, safeNext(next)), expiresIn: Math.max(0, Math.round((Date.parse(link.expiresAt) - this.now()) / 1000)) }
  }

  // --- tokens, entitlements, billing ---

  async createToken(principal: Principal, name: string): Promise<{ id: string; name: string; token: string; prefix: string }> {
    this.assertOwner(principal)
    if (principal.user.deletion) throw new CloudError(409, 'deletion', 'This account is waiting to be deleted, so it cannot make API tokens. Cancel the deletion first.')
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
    await this.store.tokens.put(row)
    return { id: row.id, name: label, token, prefix: row.prefix }
  }

  async listTokens(principal: Principal): Promise<{ id: string; name: string; prefix: string; createdAt: number; revokedAt: number | null; lastUsedAt: number | null }[]> {
    this.assertOwner(principal)
    return (await this.store.tokens.list(principal.workspace.id)).map(({ id, name, prefix, createdAt, revokedAt, lastUsedAt }) => ({ id, name, prefix, createdAt, revokedAt, lastUsedAt }))
  }

  async revokeToken(principal: Principal, tokenId: string): Promise<{ revoked: true }> {
    this.assertOwner(principal)
    const token = await this.store.tokens.get(principal.workspace.id, tokenId)
    if (!token) throw new CloudError(404, 'token', 'No such token.')
    token.revokedAt = this.now()
    await this.store.tokens.put(token)
    return { revoked: true }
  }

  async entitlements(principal: Principal) {
    this.assertOwner(principal)
    const view = await this.reconcile(principal.workspace)
    const limits = await this.limitsOf(view.plan)
    const record = await this.planRecord(view.plan)
    const watches = await this.store.watches.list(principal.workspace.id)
    const apps = await this.store.apps.list(principal.workspace.id)
    return {
      plan: view.plan,
      planName: record.name,
      billingEnabled: this.enforcePlans,
      status: view.status,
      periodEnd: view.periodEnd,
      graceUntil: view.graceUntil,
      suspended: Boolean(principal.workspace.suspendedAt),
      priceUsdMonthPerUser: record.priceUsdMonthPerUser,
      limits: {
        watches: limits.watches,
        minIntervalSeconds: limits.minIntervalSeconds,
        trackedApps: limits.trackedApps,
        listing: limits.listing,
        historyDays: limits.historyDays,
        alertsPerHour: limits.alertsPerHour,
        phones: limits.phones,
        phoneMinutes: limits.phoneMinutes,
        shareLinks: limits.shareLinks,
      },
      usage: {
        watches: watches.length,
        activeWatches: watches.filter((watch) => !watch.paused && !principal.workspace.suspendedAt).length,
        trackedApps: apps.length,
        activeApps: apps.filter((app) => !app.paused && !principal.workspace.suspendedAt).length,
        phoneMinutes: await this.phones.usedMinutes(principal.workspace.id),
      },
      paused: {
        watches: watches.filter((watch) => watch.paused || principal.workspace.suspendedAt).map((watch) => ({ id: watch.id, name: watch.name, reason: this.pauseText(watch, principal.workspace) })),
        apps: apps.filter((app) => app.paused).map((app) => ({ id: app.id, packageName: app.packageName, reason: app.pauseReason })),
      },
      phonesRunning: await this.phonesRunning(principal.workspace, view.plan),
      asOf: this.now(),
    }
  }

  // --- cloud phones (P4-01 to P4-04) ---

  private async phoneAllowance(workspace: Workspace): Promise<Allowance> {
    const view = await this.reconcile(workspace)
    const limits = await this.limitsOf(view.plan)
    return { phones: limits.phones, minutes: limits.phoneMinutes, running: await this.phonesRunning(workspace, view.plan) }
  }

  /** Rents a phone: checks the plan and the month's minutes, picks a free slot, and returns tokens for the lab. */
  async openPhone(principal: Principal): Promise<PhoneTokens> {
    this.assertOwner(principal)
    this.assertLive(principal.workspace)
    return this.phones.open(principal.workspace, await this.phoneAllowance(principal.workspace))
  }

  /** Fresh tokens for a phone in use. The 15-minute tokens are renewed this way while the phone is open. */
  async refreshPhone(principal: Principal, id: string): Promise<PhoneTokens> {
    this.assertOwner(principal)
    return this.phones.refresh(principal.workspace, id, await this.phoneAllowance(principal.workspace))
  }

  async closePhone(principal: Principal, id: string) {
    this.assertOwner(principal)
    return this.phones.close(principal.workspace.id, id, 'closed by you')
  }

  /** The lab's heartbeat, authorised by the phone token alone. */
  async phoneHeartbeat(authorization: string | null, input: Record<string, unknown>): Promise<HeartbeatReply> {
    const token = authorization?.startsWith('Bearer ') ? authorization.slice(7).trim() : ''
    return this.phones.heartbeat(token, { host: input.host, phone: input.phone, state: input.state, reason: input.reason }, async (workspaceId) => {
      const workspace = await this.store.workspaces.byId(workspaceId)
      return workspace ? { workspace, allowance: await this.phoneAllowance(workspace) } : null
    })
  }

  // --- flow replay (P4-11 to P4-15) ---

  /** Whether a scheduled run may start now: the plan has phones, they are running, and minutes are left. */
  private async flowAllowance(workspaceId: string): Promise<{ allowed: boolean; reason: string } | null> {
    const workspace = await this.store.workspaces.byId(workspaceId)
    if (!workspace) return null
    const allowance = await this.phoneAllowance(workspace)
    if (allowance.phones < 1) return { allowed: false, reason: 'Your plan has no cloud phones.' }
    if (!allowance.running) return { allowed: false, reason: 'Cloud phones are stopped for this workspace.' }
    if ((await this.phones.usedMinutes(workspaceId)) >= allowance.minutes) return { allowed: false, reason: 'No phone minutes left this month.' }
    return { allowed: true, reason: '' }
  }

  private tickFlows(): Promise<void> {
    return this.flows.tick(
      (workspaceId) => this.flowAllowance(workspaceId),
      (workspaceId, sessionId) => this.phones.close(workspaceId, sessionId, 'flow run timed out'),
    )
  }

  async listFlows(principal: Principal) {
    this.assertOwner(principal)
    return { flows: (await this.store.flows.list(principal.workspace.id)).map(publicFlow) }
  }

  async createFlow(principal: Principal, input: { name?: unknown; flow?: unknown; secrets?: unknown }) {
    this.assertOwner(principal)
    this.assertLive(principal.workspace)
    return publicFlow(await this.flows.create(principal.workspace, input))
  }

  async getFlow(principal: Principal, id: string) {
    this.assertOwner(principal)
    return publicFlow(await this.flows.must(principal.workspace.id, id))
  }

  async updateFlow(principal: Principal, id: string, input: { name?: unknown; flow?: unknown; secrets?: unknown }) {
    this.assertOwner(principal)
    this.assertLive(principal.workspace)
    return publicFlow(await this.flows.update(principal.workspace, id, input))
  }

  async scheduleFlow(principal: Principal, id: string, input: { every?: unknown; paused?: unknown }) {
    this.assertOwner(principal)
    this.assertLive(principal.workspace)
    const allowance = await this.phoneAllowance(principal.workspace)
    return publicFlow(await this.flows.schedule(principal.workspace, id, input, allowance))
  }

  async removeFlow(principal: Principal, id: string) {
    this.assertOwner(principal)
    await this.flows.remove(principal.workspace, id)
    return { removed: true }
  }

  /**
   * A run on a cloud phone now, billed like a scheduled one. With [build] (the CI check, P4-25) the run installs that
   * APK on the phone instead of the app from F-Droid; the build is stored before the run is queued, so a runner never
   * takes the run without it.
   */
  async runFlow(principal: Principal, id: string, build?: { body: ReadableStream | Uint8Array; bytes: number }) {
    this.assertOwner(principal)
    this.assertLive(principal.workspace)
    const verdict = await this.flowAllowance(principal.workspace.id)
    if (verdict && !verdict.allowed) throw new CloudError(402, 'minutes', verdict.reason)
    await this.flows.must(principal.workspace.id, id)
    const runId = randomId('frn')
    if (build) {
      if (!this.bucket) throw new CloudError(503, 'storage', 'Builds need R2 storage, which is not set up on this server.')
      if (!(build.bytes > 0)) throw new CloudError(400, 'build', 'Send the APK as the request body, with its Content-Length.')
      if (build.bytes > BUILD_MAX_BYTES) throw new CloudError(413, 'size', 'A build can be at most 100 MB.')
      await this.bucket.put(buildKey(principal.workspace.id, runId), build.body, { httpMetadata: { contentType: 'application/vnd.android.package-archive' } })
    }
    return { ...publicRun(await this.flows.queue(principal.workspace, id, false, runId)), build: Boolean(build) }
  }

  /** One run of a flow, for a CI job that waits on the run it queued. */
  async flowRun(principal: Principal, flowId: string, runId: string) {
    this.assertOwner(principal)
    const run = (await this.flows.runs(principal.workspace.id, flowId)).find((row) => row.id === runId)
    if (!run) throw new CloudError(404, 'run', 'There is no such run of this flow.')
    return publicRun(run)
  }

  /** The build a CI run installs, for the lab that plays the run (with the run's phone token). */
  async flowRunBuild(authorization: string | null, runId: string): Promise<Response> {
    const { run } = await this.flowRunOf(authorization, runId)
    const object = this.bucket ? await this.bucket.get(buildKey(run.workspaceId, run.id)) : null
    if (!object) throw new CloudError(404, 'build', 'This run has no build, or it was deleted after a day in the queue.')
    return new Response(object.body, { headers: { 'content-type': 'application/vnd.android.package-archive', 'cache-control': 'private, no-store' } })
  }

  private async hasBuild(workspaceId: string, runId: string): Promise<boolean> {
    if (!this.bucket) return false
    const key = buildKey(workspaceId, runId)
    return (await this.bucket.list({ prefix: key })).objects.some((object) => object.key === key)
  }

  async flowRuns(principal: Principal, flowId: string | undefined) {
    this.assertOwner(principal)
    if (flowId) await this.flows.must(principal.workspace.id, flowId)
    return { runs: (await this.flows.runs(principal.workspace.id, flowId)).map(publicRun) }
  }

  /**
   * A lab runner with free cloud phones takes the next queued run (P4-13). It proves itself with the shared runner key
   * and may only name its own slots. The reply holds the flow's secrets (the only place they leave the service) and a
   * phone session on one of those slots, whose token is the run's credential from here on.
   */
  async claimFlowRun(authorization: string | null, input: Record<string, unknown>) {
    const key = authorization?.startsWith('Bearer ') ? authorization.slice(7).trim() : ''
    if (!this.flowRunnerKey || !key || !safeEqual(key, this.flowRunnerKey)) throw new CloudError(401, 'runner', 'Unknown flow runner.')
    const host = typeof input.host === 'string' ? input.host : ''
    const slots = Array.isArray(input.slots) ? input.slots.filter((n): n is number => Number.isInteger(n)) : []
    if (!this.phones.ownsSlots(host, slots)) throw new CloudError(403, 'runner', 'Those are not cloud phones of this lab.')
    const claimed = await this.flows.claim({
      allowanceOf: (workspaceId) => this.flowAllowance(workspaceId),
      openPhone: async (workspace) => this.phones.open(workspace, await this.phoneAllowance(workspace), { host, slots }),
    })
    if (!claimed) return { run: null }
    // A CI run (P4-25) installs its build; the lab fetches it with the run's phone token.
    const { workspaceId, ...reply } = claimed
    return { ...reply, build: await this.hasBuild(workspaceId, claimed.run.id) }
  }

  /** A flow saved on a cloud phone (P4-11): the phone's token says which workspace it goes to, while the phone is open. */
  async createFlowFromPhone(authorization: string | null, input: Record<string, unknown>) {
    const token = authorization?.startsWith('Bearer ') ? authorization.slice(7).trim() : ''
    const { session } = await this.phones.sessionOf(token)
    if (session.endedAt !== null) throw new CloudError(401, 'token', 'That phone session has ended.')
    const workspace = await this.store.workspaces.byId(session.workspaceId)
    const user = workspace ? await this.store.users.byId(workspace.ownerId) : null
    if (!workspace || !user) throw new CloudError(404, 'workspace', 'No such workspace.')
    return this.createFlow({ user, workspace, kind: 'token' }, input)
  }

  /** The run a phone token plays, with its workspace and the workspace owner as the principal its uploads are made as. */
  private async flowRunOf(authorization: string | null, runId: string) {
    const token = authorization?.startsWith('Bearer ') ? authorization.slice(7).trim() : ''
    const { session } = await this.phones.sessionOf(token)
    const workspace = await this.store.workspaces.byId(session.workspaceId)
    const user = workspace ? await this.store.users.byId(workspace.ownerId) : null
    if (!workspace || !user) throw new CloudError(404, 'run', 'There is no such run on this phone.')
    const run = await this.flows.runOfSession(workspace.id, runId, session.id)
    return { run, session, principal: { user, workspace, kind: 'token' } as Principal }
  }

  /** The run's snapshot, uploaded by the lab with the run's phone token; compared with the last complete run (P4-14). */
  async uploadFlowRunSnapshot(authorization: string | null, runId: string, raw: Uint8Array) {
    const { run, principal } = await this.flowRunOf(authorization, runId)
    const uploaded = await this.uploadUiSnapshot(principal, raw)
    await this.store.flowRuns.put({ ...run, snapshotId: uploaded.id })
    return uploaded
  }

  async putFlowRunShot(authorization: string | null, runId: string, sha: string, bytes: Uint8Array) {
    const { run, principal } = await this.flowRunOf(authorization, runId)
    if (!run.snapshotId) throw new CloudError(409, 'snapshot', 'Upload the run\'s snapshot first.')
    return this.putUiShot(principal, run.snapshotId, sha, bytes)
  }

  /** New phone tokens for a run still playing: a token lasts 15 minutes and the lab stops a phone whose token ran out. */
  async refreshFlowRunToken(authorization: string | null, runId: string) {
    const { session, principal } = await this.flowRunOf(authorization, runId)
    return this.phones.refresh(principal.workspace, session.id, await this.phoneAllowance(principal.workspace))
  }

  /** The lab's result. The phone session ends here, so billing stops with the run, and its minutes are the run's. */
  async finishFlowRun(authorization: string | null, runId: string, input: Record<string, unknown>) {
    const { run, session, principal } = await this.flowRunOf(authorization, runId)
    const { minutes } = await this.phones.close(session.workspaceId, session.id, 'flow run finished')
    await this.bucket?.delete(buildKey(run.workspaceId, run.id))
    return publicRun(await this.flows.finish(principal.workspace, run, input, minutes))
  }

  phoneKeys() {
    return this.phones.publicKeys()
  }

  async checkout(principal: Principal, plan: unknown): Promise<{ url: string }> {
    this.assertOwner(principal)
    this.assertLive(principal.workspace)
    if (!isPlan(plan) || plan === 'free') throw new CloudError(400, 'plan', 'Pick Pro or Team.')
    if (!this.billing) throw new CloudError(503, 'billing', 'Billing is not configured.')
    const view = await this.reconcile(principal.workspace)
    // A workspace that still pays (or is paid up to a cancellation date) changes plan on its own
    // subscription. A second checkout would bill it twice.
    if (view.plan !== 'free' && view.customerId && view.subscriptionId) {
      return this.billing.portal({ workspaceId: principal.workspace.id, customerId: view.customerId, subscriptionId: view.subscriptionId, email: principal.user.email, flow: 'plan' })
    }
    return this.billing.checkout({ workspaceId: principal.workspace.id, plan, customerId: view.customerId, email: principal.user.email })
  }

  async portal(principal: Principal, flow?: unknown): Promise<{ url: string }> {
    this.assertOwner(principal)
    if (flow != null && flow !== '' && !isPortalFlow(flow)) throw new CloudError(400, 'flow', 'Pick plan, cancel, payment_method, or invoices.')
    if (!this.billing) return { url: `${this.origin}/dashboard` }
    // The portal can renew a subscription the deletion set to end, so it stays closed until the deletion is cancelled.
    if (principal.user.deletion) return { url: `${this.origin}/dashboard` }
    const view = await this.reconcile(principal.workspace)
    if (!view.customerId) {
      // A paused workspace cannot start a checkout, so it has no billing page to open yet.
      if (principal.workspace.suspendedAt) return { url: `${this.origin}/dashboard` }
      // Nothing to manage yet. A plain "manage plan" starts a Pro checkout; a named page has nothing to show.
      if (isPortalFlow(flow)) throw new CloudError(404, 'billing', 'There is no billing account yet. Pick a plan first.')
      return this.checkout(principal, 'pro')
    }
    return this.billing.portal({
      workspaceId: principal.workspace.id,
      customerId: view.customerId,
      subscriptionId: view.subscriptionId,
      email: principal.user.email,
      flow: isPortalFlow(flow) ? flow : undefined,
    })
  }

  /** The buyer is back from checkout. Applies a paid checkout now, so the upgrade does not wait on the webhook. */
  async confirmCheckout(principal: Principal, sessionId: string): Promise<{ confirmed: boolean; plan: PlanId; status: BillingView['status'] }> {
    this.assertOwner(principal)
    // confirmed: the provider says this workspace's checkout is paid. False while it is still settling.
    let confirmed = false
    if (this.billing?.confirmCheckout && sessionId) {
      const notices = await this.billing.confirmCheckout(sessionId)
      // A session for another workspace is answered as if it did not exist (X-01).
      if (notices.some((notice) => notice.workspaceId !== principal.workspace.id)) throw new CloudError(404, 'session', 'No such checkout session.')
      for (const notice of notices) {
        await this.applyNotice(notice, principal.workspace)
      }
      confirmed = notices.length > 0
    }
    const view = await this.reconcile(principal.workspace)
    return { confirmed, plan: view.plan, status: view.status }
  }

  async ingestWebhook(body: string, signature: string | null): Promise<{ applied: number; ignored: number }> {
    if (!this.billing) throw new CloudError(503, 'billing', 'Billing is not configured.')
    const notices = await this.billing.parseWebhook(body, signature)
    let applied = 0
    let ignored = 0
    for (const notice of notices) {
      // Invoices often carry only the customer and subscription. Match the workspace by those.
      const workspace =
        (notice.workspaceId ? await this.store.workspaces.byId(notice.workspaceId) : null) ??
        (notice.customerId ? await this.store.workspaces.byCustomer(notice.customerId) : null) ??
        (notice.subscriptionId ? await this.store.workspaces.bySubscription(notice.subscriptionId) : null)
      if (!workspace) {
        // Not ours (another product on the same account, or a deleted workspace). Acknowledge it
        // so the provider does not retry it until the endpoint is disabled.
        ignored++
        continue
      }
      // The insert is the replay check: the event id is the primary key, so a second delivery,
      // even one that overlaps the first, stores nothing and applies nothing.
      if (!(await this.applyNotice(notice, workspace))) {
        ignored++
        continue
      }
      applied++
    }
    return { applied, ignored }
  }

  /**
   * Stores the notice once (its event id is the primary key) and re-folds the workspace. The plan,
   * customer and subscription all come from the fold of every stored notice in event time, so a late
   * or replayed event cannot move them back. Returns false when the event was already stored.
   */
  private async applyNotice(notice: BillingNotice, workspace: Workspace): Promise<boolean> {
    if (!(await this.store.notices.add({ ...notice, workspaceId: workspace.id }))) return false
    await this.reconcile(workspace)
    return true
  }

  async capacity(principal: Principal) {
    const entitlements = await this.viewOnly(principal)
    const watches = await this.store.watches.list(principal.workspace.id)
    const apps = await this.store.apps.list(principal.workspace.id)
    return { entitlements, watches: watches.map((watch) => this.publicWatch(watch, principal.workspace)), apps }
  }

  async setCapacity(principal: Principal, input: { watchIds?: unknown; appIds?: unknown }) {
    this.assertOwner(principal)
    this.assertLive(principal.workspace)
    const view = await this.reconcile(principal.workspace)
    const limits = await this.limitsOf(view.plan)
    const watchIds = idList(input.watchIds)
    const appIds = idList(input.appIds)
    if (watchIds.length > limits.watches) {
      throw new CloudError(402, 'limit', `The ${limits.name} plan keeps ${limits.watches} watches active. You picked ${watchIds.length}.`)
    }
    if (appIds.length > limits.trackedApps) {
      throw new CloudError(402, 'limit', `The ${limits.name} plan keeps ${limits.trackedApps} tracked apps active. You picked ${appIds.length}.`)
    }
    const watches = await this.store.watches.list(principal.workspace.id)
    const apps = await this.store.apps.list(principal.workspace.id)
    if (watchIds.some((id) => !watches.some((watch) => watch.id === id))) throw new CloudError(404, 'watch', 'One of those watches is not in this workspace.')
    if (appIds.some((id) => !apps.some((app) => app.id === id))) throw new CloudError(404, 'app', 'One of those apps is not in this workspace.')
    // A watch paused for auth, the block list, or by hand cannot be picked, so leaving it out is not a
    // choice to give up its slot. It goes after the picked ones and runs again once resumed, if a slot is free.
    for (const watch of watches) {
      if (isHeld(watch) && !watchIds.includes(watch.id)) watchIds.push(watch.id)
    }
    await this.store.choices.put({ workspaceId: principal.workspace.id, watchIds, appIds })
    await this.applyCapacity(principal.workspace, view.plan)
    return this.capacity(principal)
  }

  // --- account lifecycle ---

  /**
   * Schedules the account for deletion in 30 days and stops it now: subscriptions are set to end
   * at the period end (so nothing renews after the data is gone), every owned workspace is paused
   * like a suspension (watches, listing checks and alerts stop), API tokens are revoked, and the
   * owner gets an email with the date. The session that asked stays signed in so it can cancel.
   * Asking again keeps the date and sends no second email, but finishes the stop, so a request
   * that failed part way can be retried.
   */
  async requestDeletion(principal: Principal): Promise<{ dueAt: number; subscriptionsEnding: number }> {
    this.assertOwner(principal)
    if (principal.kind !== 'session') throw new CloudError(403, 'auth', 'Delete the account from the dashboard, not with an API token.')
    const workspaces = await this.store.workspaces.byOwner(principal.user.id)
    const pending = principal.user.deletion
    // Billing first: if the provider refuses, the account is not scheduled and the person can try again.
    const subscriptionsEnding = pending ? 0 : await this.endSubscriptions(workspaces).catch((error: Error) => {
      throw new CloudError(502, 'billing', `The subscription could not be cancelled, so the account was not scheduled for deletion. Try again. Any subscription already set to end stays set. (${error.message})`)
    })
    const deletion = pending ?? { requestedAt: this.now(), dueAt: this.now() + DELETION_MS }
    if (!pending) {
      principal.user.deletion = deletion
      await this.store.users.put(principal.user)
    }
    for (const workspace of workspaces) {
      for (const token of await this.store.tokens.list(workspace.id)) {
        if (token.revokedAt) continue
        token.revokedAt = this.now()
        await this.store.tokens.put(token)
      }
      // An admin suspension stays as it is; cancelling the deletion must not lift it.
      if (workspace.suspendedAt) continue
      workspace.suspendedAt = this.now()
      workspace.suspendReason = DELETION_PAUSE
      workspace.phonesStoppedAt = this.now()
      await this.store.workspaces.put(workspace)
      await this.syncAlarms(workspace)
      if (workspace.id === principal.workspace.id) Object.assign(principal.workspace, workspace)
    }
    if (!pending) {
      await this.mailer
        ?.send({
          to: principal.user.email,
          subject: 'Your Sideglass account will be deleted',
          text: deletionScheduledText(this.origin, deletion.dueAt, subscriptionsEnding),
        })
        .catch((error: Error) => console.error(`deletion notice failed: ${error.message}`))
    }
    return { dueAt: deletion.dueAt, subscriptionsEnding }
  }

  /**
   * Sets every subscription of these workspaces that has not ended to end at its period end. That
   * includes one folded back to Free after grace, which Stripe may still be retrying. Safe to
   * repeat; a subscription the provider no longer has counts as ended.
   */
  private async endSubscriptions(workspaces: Workspace[]): Promise<number> {
    if (!this.billing?.cancelAtPeriodEnd) return 0
    let ending = 0
    for (const workspace of workspaces) {
      const view = foldBilling(await this.store.notices.list(workspace.id), this.now())
      if (!view.subscriptionId || view.status === 'canceled') continue
      await this.billing.cancelAtPeriodEnd({ subscriptionId: view.subscriptionId })
      ending++
    }
    return ending
  }

  /**
   * Keeps the account: workspaces paused for the deletion resume. Revoked API tokens stay revoked,
   * and a subscription set to end stays set; the billing page can renew it.
   */
  async cancelDeletion(principal: Principal): Promise<{ cancelled: true }> {
    this.assertOwner(principal)
    principal.user.deletion = null
    await this.store.users.put(principal.user)
    for (const workspace of await this.store.workspaces.byOwner(principal.user.id)) {
      if (workspace.suspendReason !== DELETION_PAUSE) continue
      workspace.suspendedAt = null
      workspace.suspendReason = null
      workspace.phonesStoppedAt = null
      await this.store.workspaces.put(workspace)
      await this.reconcile(workspace)
      await this.syncAlarms(workspace)
      if (workspace.id === principal.workspace.id) Object.assign(principal.workspace, workspace)
    }
    return { cancelled: true }
  }

  /** Accounts past their deletion date: onto the queue when there is one, else purged here. */
  async purge(now = this.now()): Promise<number> {
    const due = await this.store.users.dueForDeletion(now)
    for (const user of due) {
      if (this.deletionQueue) await this.deletionQueue.send({ userId: user.id })
      else {
        // Without a queue, a failed email leaves the user for the next hourly run to finish.
        await this.purgeUser(user.id, now).catch((error: Error) => console.error(`deletion of ${user.id} failed: ${error.message}`))
      }
    }
    return due.length
  }

  /**
   * The deletion queue consumer: hard-deletes the account's workspaces, its R2 objects and its
   * watch alarms, sends the confirmation, and only then removes the user row. A failed email
   * throws, so the queue retries: the retry finds the user (with nothing left to erase) and
   * sends again. A cancelled deletion, or one already finished, is skipped.
   */
  async purgeUser(userId: string, now = this.now()): Promise<boolean> {
    const user = await this.store.users.byId(userId)
    if (!user?.deletion || user.deletion.dueAt > now) return false
    const workspaces = await this.store.workspaces.byOwner(user.id)
    // Again here: the subscription may have been renewed since the request. A failure throws, so
    // the queue retries before anything is erased.
    await this.endSubscriptions(workspaces)
    for (const workspace of workspaces) {
      await this.deleteObjects(`exports/${workspace.id}/`)
      await this.deleteObjects(`snapshots/${workspace.id}/`)
      await this.deleteObjects(`ui/${workspace.id}/`)
      await this.store.eraseWorkspace(workspace.id)
    }
    await this.store.sessions.removeForUser(user.id)
    await this.mailer?.send({
      to: user.email,
      subject: 'Your Sideglass account has been deleted',
      text: 'Your Sideglass account and its captures, watches, and reports have been deleted.\n',
    })
    await this.store.users.remove(user.id)
    return true
  }

  private async deleteObjects(prefix: string, olderThan?: number): Promise<number> {
    if (!this.bucket) return 0
    let cursor: string | undefined
    let deleted = 0
    do {
      const page = await this.bucket.list({ prefix, cursor })
      const keys = page.objects.filter((object) => olderThan === undefined || object.uploaded.getTime() < olderThan).map((object) => object.key)
      if (keys.length) await this.bucket.delete(keys)
      deleted += keys.length
      cursor = page.truncated ? page.cursor : undefined
    } while (cursor)
    return deleted
  }

  /** Everything the account holds: the person, then each workspace they own with its data. */
  async exportAccount(principal: Principal): Promise<Record<string, unknown>> {
    this.assertOwner(principal)
    const fingerprints = await this.fingerprints()
    const workspaces = []
    for (const workspace of await this.store.workspaces.byOwner(principal.user.id)) {
      const id = workspace.id
      const owner: Principal = { user: principal.user, workspace, kind: principal.kind }
      const watches = await this.store.watches.list(id)
      const runs = await this.store.runs.list(id)
      const analyses = await this.store.analyses.list(id)
      workspaces.push({
        id,
        name: workspace.name,
        entitlements: await this.viewOnly(owner),
        apps: await this.store.apps.list(id),
        snapshots: await this.store.snapshots.list(id),
        changes: await this.store.changes.list(id),
        watches: watches.map((watch) => this.publicWatch(watch, workspace)),
        runs: runs.map(({ id: runId, watchId, at, status, bytes, error, diff, exit }) => ({ id: runId, watchId, at, status, bytes, error, diff, exit })),
        analyses: analyses.map((analysis) => this.publicAnalysis(analysis, fingerprints)),
        // The rows only: the bodies and screenshots stay in R2.
        uiSnapshots: (await this.store.uiSnapshots.list(id)).map(publicUiSnapshot),
        // The steps and the names of the secrets; the values are sealed and stay out of the export.
        flows: (await this.store.flows.list(id)).map(publicFlow),
        alertChannels: (await this.store.channels.list(id)).map(({ id: channelId, kind, target, createdAt }) => ({ id: channelId, kind, target, createdAt })),
        alertRules: await this.store.rules.list(id),
        apiTokens: (await this.store.tokens.list(id)).map(({ id: tokenId, name, prefix, createdAt, revokedAt, lastUsedAt }) => ({ id: tokenId, name, prefix, createdAt, revokedAt, lastUsedAt })),
      })
    }
    return {
      exportedAt: this.now(),
      user: { email: principal.user.email, name: principal.user.name, createdAt: principal.user.createdAt, legal: principal.user.legal, legalHistory: principal.user.legalHistory ?? [], deletion: principal.user.deletion },
      workspaces,
    }
  }

  /**
   * With R2 bound: writes the export to the bucket and returns a link that works for 15
   * minutes. Without it, null, and the route returns the export itself.
   */
  async exportLink(principal: Principal): Promise<{ url: string; expiresAt: number } | null> {
    if (!this.bucket) return null
    const data = await this.exportAccount(principal)
    const key = `exports/${principal.workspace.id}/${randomId('exp')}.json`
    await this.bucket.put(key, JSON.stringify(data, null, 2), { httpMetadata: { contentType: 'application/json' } })
    const expiresAt = this.now() + EXPORT_LINK_MS
    const signature = await this.exportSignature(key, expiresAt)
    return { url: `${this.origin}/v1/exports/${key.slice('exports/'.length)}?expires=${expiresAt}&sig=${signature}`, expiresAt }
  }

  /** The signed link: the file while the link is valid. The signature is the only credential. */
  async readExport(path: string, expires: string, signature: string): Promise<Response> {
    const key = `exports/${path}`
    const expiresAt = Number(expires)
    if (!this.bucket || !/^[\w-]+\/[\w-]+\.json$/.test(path) || !Number.isFinite(expiresAt)) throw new CloudError(404, 'export', 'This export link does not exist.')
    if (!safeEqual(signature, await this.exportSignature(key, expiresAt))) throw new CloudError(403, 'export', 'This export link is not valid.')
    if (expiresAt < this.now()) throw new CloudError(410, 'export', 'This export link has expired. Export again from the dashboard.')
    const object = await this.bucket.get(key)
    if (!object) throw new CloudError(410, 'export', 'This export has been removed. Export again from the dashboard.')
    return new Response(object.body, {
      headers: { 'content-type': 'application/json', 'content-disposition': 'attachment; filename="sideglass-export.json"', 'cache-control': 'private, no-store' },
    })
  }

  private exportSignature(key: string, expiresAt: number): Promise<string> {
    return hmacHex(this.masterKey, `export\n${key}\n${expiresAt}`)
  }

  // --- admin ---

  /**
   * Finds a workspace by id or owner email and shows its plan, limits, usage, tokens and the admin
   * actions on it. The lookup itself goes to the audit log under the workspace id, not the search text.
   */
  async adminLookup(adminToken: string, query: string, actor = '') {
    this.assertAdmin(adminToken)
    const needle = query.trim().toLowerCase()
    let workspace = await this.store.workspaces.byId(query.trim())
    if (!workspace) {
      const owner = await this.store.users.byEmail(needle)
      workspace = owner ? ((await this.store.workspaces.byOwner(owner.id))[0] ?? null) : null
    }
    if (!workspace) throw new CloudError(404, 'workspace', 'No workspace matches that email or id.')
    await this.audit(actor, 'workspace.lookup', workspace.id, '')
    return this.adminView(workspace)
  }

  /** Stops the workspace: its paid calls are refused, its watch alarms are cleared, and its cloud phones report stopped. */
  async suspend(adminToken: string, workspaceId: string, reason: string, actor = ''): Promise<{ suspended: true }> {
    this.assertAdmin(adminToken)
    const workspace = await this.mustWorkspace(workspaceId)
    const why = reason.trim().slice(0, 500)
    if (!why) throw new CloudError(400, 'reason', 'Say why this workspace is suspended.')
    workspace.suspendedAt = this.now()
    workspace.suspendReason = why
    workspace.phonesStoppedAt = this.now()
    await this.store.workspaces.put(workspace)
    // Apply any pending plan change first: a later read (the console's confirmation lookup) then has
    // no watch row left to write, so it cannot set an alarm after the clear below.
    await this.reconcile(workspace)
    await this.syncAlarms(workspace)
    await this.audit(actor, 'workspace.suspend', workspace.id, why)
    return { suspended: true }
  }

  async unsuspend(adminToken: string, workspaceId: string, actor = '', note = ''): Promise<{ suspended: false }> {
    this.assertAdmin(adminToken)
    const workspace = await this.mustWorkspace(workspaceId)
    const owner = await this.store.users.byId(workspace.ownerId)
    if (workspace.suspendReason === DELETION_PAUSE || owner?.deletion) throw new CloudError(409, 'deletion', 'This workspace is paused because its owner asked to delete the account. Only the owner cancelling the deletion resumes it.')
    workspace.suspendedAt = null
    workspace.suspendReason = null
    workspace.phonesStoppedAt = null
    await this.store.workspaces.put(workspace)
    await this.reconcile(workspace)
    await this.syncAlarms(workspace)
    await this.audit(actor, 'workspace.unsuspend', workspace.id, note.trim().slice(0, 500))
    return { suspended: false }
  }

  /** The audit log, newest first: one workspace's entries, or everything. Reading it is not itself logged. */
  async adminActions(adminToken: string, workspaceId?: string): Promise<AdminAction[]> {
    this.assertAdmin(adminToken)
    return this.store.adminActions.list({ workspaceId: workspaceId?.trim() || undefined, limit: 200 })
  }

  async listPlans(adminToken: string): Promise<{ plans: PlanRecord[]; custom: boolean }> {
    this.assertAdmin(adminToken)
    const stored = await this.store.settings.plans()
    return { plans: stored ?? DEFAULT_PLANS, custom: stored !== null }
  }

  /** Replaces the plan records. Workspaces over a lowered limit are paused on their next read, never deleted. */
  async setPlans(adminToken: string, input: unknown, actor = ''): Promise<{ plans: PlanRecord[] }> {
    this.assertAdmin(adminToken)
    let plans: PlanRecord[]
    try {
      plans = validPlans(input)
    } catch (error) {
      throw new CloudError(400, 'plans', (error as Error).message)
    }
    await this.store.settings.setPlans(plans)
    this.planCache = plans
    await this.audit(actor, 'plans.set', null, plans.map((plan) => plan.id).join(', '))
    return { plans }
  }

  async setFingerprints(adminToken: string, input: unknown, actor = ''): Promise<{ count: number }> {
    this.assertAdmin(adminToken)
    const rules = validFingerprints(input)
    await this.store.settings.setFingerprints(rules)
    await this.audit(actor, 'fingerprints.set', null, `${rules.length} rules`)
    return { count: rules.length }
  }

  async addBlock(adminToken: string, host: string, note: string, actor = ''): Promise<{ blocked: true }> {
    this.assertAdmin(adminToken)
    const name = hostnameOf(host)
    if (!name) throw new CloudError(400, 'host', 'Give the host to block, such as example.com.')
    await this.store.blocks.put({ host: name, note: note.trim().slice(0, 500), at: this.now() })
    await this.audit(actor, 'block.add', null, name)
    return { blocked: true }
  }

  async listBlockRequests(adminToken: string, actor = '') {
    this.assertAdmin(adminToken)
    // The requests carry people's email addresses, so reading them is logged.
    await this.audit(actor, 'block-requests.list', null, '')
    return this.store.blockRequests.list()
  }

  async requestBlock(input: { host?: unknown; email?: unknown; note?: unknown }): Promise<{ received: true }> {
    const email = emailOf(input.email)
    const host = typeof input.host === 'string' ? hostnameOf(input.host) : ''
    if (!host) throw new CloudError(400, 'host', 'Give the host to exclude, such as example.com.')
    if ((await this.store.blockRequests.countByEmail(email)) >= 20) throw new CloudError(429, 'limit', 'Too many exclusion requests from this email.')
    await this.store.blockRequests.add({ id: randomId('br'), host, email, note: typeof input.note === 'string' ? input.note.slice(0, 500) : '', at: this.now() })
    return { received: true }
  }

  // --- tracked apps ---

  async addApp(principal: Principal, link: string): Promise<{ id: string; packageName: string; listing: Listing }> {
    this.assertOwner(principal)
    this.assertLive(principal.workspace)
    const pkg = packageFromPlayLink(link)
    if (!pkg) throw new CloudError(400, 'package', 'That is not a Play Store link or a package name.')
    const existing = await this.store.apps.byPackage(principal.workspace.id, pkg)
    if (existing) throw new CloudError(409, 'package', `You already track ${pkg}.`)
    const view = await this.reconcile(principal.workspace)
    const count = (await this.store.apps.list(principal.workspace.id)).length
    const appLimits = await this.limitsOf(view.plan)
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
    const app: TrackedApp = {
      id: randomId('app'),
      workspaceId: principal.workspace.id,
      packageName: pkg,
      playUrl: `https://play.google.com/store/apps/details?id=${pkg}`,
      createdAt: this.now(),
      paused: false,
      pauseReason: null,
      lastFetchedAt: this.now(),
    }
    await this.store.apps.put(app)
    await this.store.snapshots.add({ id: randomId('snap'), appId: app.id, workspaceId: principal.workspace.id, fetchedAt: this.now(), listing })
    const appChoice = await this.store.choices.get(principal.workspace.id)
    if (appChoice) await this.store.choices.put({ ...appChoice, appIds: [...appChoice.appIds, app.id] })
    await this.applyCapacity(principal.workspace, view.plan)
    return { id: app.id, packageName: pkg, listing }
  }

  /** The tracked apps, each with its current version, linked watches, and its and their changes. */
  async listApps(principal: Principal) {
    this.assertOwner(principal)
    const workspaceId = principal.workspace.id
    const now = this.now()
    const [apps, watches] = [await this.store.apps.list(workspaceId), await this.store.watches.list(workspaceId)]
    const from = await this.historyFrom(principal.workspace)
    const out = []
    for (const app of apps) {
      const linked = watches.filter((watch) => watch.appId === app.id).map((watch) => watch.id)
      const changes = await this.store.changes.forApp(workspaceId, app.id, linked, { from })
      const newest = latest(changes, (change) => change.at)
      out.push({
        ...app,
        version: (await this.store.snapshots.latest(workspaceId, app.id))?.listing.version ?? null,
        lastError: app.lastError ?? null,
        linkedWatches: linked.length,
        changesWeek: changes.filter((change) => change.at >= now - 7 * DAY_MS).length,
        newestChange: newest ? { id: newest.id, subject: newest.subject, subjectId: newest.subjectId, at: newest.at, type: newest.type, summary: newest.summary, severity: newest.severity } : null,
      })
    }
    return out
  }

  /**
   * One app's page: the app, its listing versions, the watches linked to it and the ones that look like they
   * belong to it, and one timeline of its own changes and its watches' changes, newest first, inside the plan's
   * history. `before` is the feed's cursor (`<at>_<id>`). `show` narrows the timeline: `app`, `api` or `high`.
   * `changes` (the app's own changes, newest first) is kept for older clients.
   */
  async appTimeline(principal: Principal, appId: string, input: { before?: string; limit?: number; show?: string } = {}) {
    this.assertOwner(principal)
    const workspaceId = principal.workspace.id
    const app = await this.store.apps.get(workspaceId, appId)
    if (!app) throw new CloudError(404, 'app', 'No such tracked app.')
    const snapshots = newestFirst(await this.store.snapshots.list(workspaceId, app.id), (snapshot) => snapshot.fetchedAt)
    const changes = newestFirst(await this.store.changes.list(workspaceId, { subject: 'app', subjectId: app.id }), (change) => change.at)
    const watches = await this.store.watches.list(workspaceId)
    const linked = watches.filter((watch) => watch.appId === app.id)
    const merged = await this.store.changes.forApp(workspaceId, app.id, linked.map((watch) => watch.id), { from: await this.historyFrom(principal.workspace) })
    const show = input.show === 'app' || input.show === 'api' || input.show === 'high' ? input.show : 'all'
    const shown = merged.filter((change) => (show === 'app' ? change.subject === 'app' : show === 'api' ? change.subject === 'watch' : show === 'high' ? change.severity === 'high' : true))
    const { page, next } = pageOf(shown, input)
    // Releases the page points at, even when the release itself is on another page or past the history.
    const releaseIds = [...new Set(page.map((change) => change.releaseChangeId).filter((id): id is string => !!id))]
    const releases = new Map((await this.store.changes.byIds(workspaceId, releaseIds)).map((change) => [change.id, change]))
    const analysed = new Set((await this.store.analyses.list(workspaceId)).filter((analysis) => analysis.packageName === app.packageName).map((analysis) => analysis.version))
    const names = this.namesOf(watches, [app])
    const suggestions = await this.appSuggestions(workspaceId, watches, [app])
    return {
      app: { ...app, lastError: app.lastError ?? null },
      snapshots,
      changes,
      watches: linked.map((watch) => {
        const last = latest(merged.filter((change) => change.subject === 'watch' && change.subjectId === watch.id), (change) => change.at)
        return {
          id: watch.id,
          name: watch.name,
          method: watch.method,
          url: watch.url,
          host: watch.host,
          paused: watch.paused || Boolean(principal.workspace.suspendedAt),
          pauseReason: principal.workspace.suspendedAt ? 'suspended' : watch.pauseReason,
          lastChange: last ? { id: last.id, at: last.at, summary: last.summary, severity: last.severity } : null,
        }
      }),
      suggestions: watches.filter((watch) => suggestions.get(watch.id)?.length).map((watch) => ({ id: watch.id, name: watch.name, method: watch.method, url: watch.url, host: watch.host })),
      timeline: {
        entries: page.map((change) => {
          const release = change.releaseChangeId ? releases.get(change.releaseChangeId) : undefined
          const isRelease = change.subject === 'app' && change.type === 'version'
          return {
            ...this.feedEntry(change, names),
            release: release ? { id: release.id, version: releaseVersion(release.after), at: release.at } : null,
            // A release with no analysis of that version: the dashboard asks for one, since the cloud cannot fetch the APK.
            ...(isRelease ? { analysed: analysed.has(releaseVersion(change.after)) } : {}),
          }
        }),
        next,
      },
    }
  }

  /** Apps each watch with no app looks like it belongs to, by the hosts of each app's latest analysis. */
  private async appSuggestions(workspaceId: string, watches: Watch[], apps: TrackedApp[]): Promise<Map<string, TrackedApp[]>> {
    const out = new Map<string, TrackedApp[]>()
    const open = watches.filter((watch) => !watch.appId)
    if (!open.length) return out
    const hosts = []
    for (const app of apps) hosts.push({ app, hosts: (await this.store.analyses.latest(workspaceId, app.packageName))?.hosts ?? [] })
    for (const watch of open) {
      const found = suggestApps(watch, hosts)
      if (found.length) out.set(watch.id, found)
    }
    return out
  }

  async fetchDueListings(now = this.now()): Promise<number> {
    let fetched = 0
    for (const app of await this.store.apps.all()) {
      const workspace = await this.store.workspaces.byId(app.workspaceId)
      if (!workspace || workspace.suspendedAt) continue
      const view = await this.reconcile(workspace)
      // Reconcile may have paused it for the plan.
      const current = await this.store.apps.get(workspace.id, app.id)
      if (!current || current.paused) continue
      const every = (await this.limitsOf(view.plan)).listingEveryMs
      if (current.lastFetchedAt && now - current.lastFetchedAt < every) continue
      let listing: Listing
      try {
        listing = await fetchPlayListing(current.packageName, this.fetch)
      } catch (error) {
        // One app's 404 or a Play outage must not stop the rest of the tick. Try again next interval.
        current.lastFetchedAt = now
        current.lastError = (error as Error).message
        await this.store.apps.put(current)
        continue
      }
      current.lastError = null
      const prev = (await this.store.snapshots.latest(workspace.id, current.id))?.listing ?? null
      await this.store.snapshots.add({ id: randomId('snap'), appId: current.id, workspaceId: workspace.id, fetchedAt: now, listing })
      current.lastFetchedAt = now
      await this.store.apps.put(current)
      for (const event of diffListing(prev, listing)) {
        const change = await this.addChange(workspace.id, 'app', current.id, event.field, `${current.packageName}: ${event.field} changed`, event.before, event.after, appSeverity(event.field))
        await this.deliver(workspace, change, current.packageName, null)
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
    const previous = await this.store.analyses.latest(principal.workspace.id, pkg)
    const analysis: Analysis = {
      ...facts,
      id: randomId('an'),
      workspaceId: principal.workspace.id,
      packageName: pkg,
      version: facts.version || 'unknown',
      at: this.now(),
      fileNames,
    }
    await this.store.analyses.add(analysis)
    const fingerprints = await this.fingerprints()
    if (previous) await this.recordVersionDiff(principal.workspace, previous, analysis, pkg, fingerprints)
    return { id: analysis.id, sdks: this.sdksOf(analysis, fingerprints) }
  }

  async listAnalyses(principal: Principal) {
    this.assertOwner(principal)
    const fingerprints = await this.fingerprints()
    return (await this.store.analyses.list(principal.workspace.id)).map((item) => this.publicAnalysis(item, fingerprints))
  }

  // --- UI snapshots (KWIK-1295) ---

  /** UI snapshot bodies and screenshots live only in R2: without a bucket they are refused, never put in D1. */
  private uiBucket(): ExportBucket {
    if (!this.bucket) throw new CloudError(503, 'storage', 'UI snapshots need R2 storage, which is not set up on this server.')
    return this.bucket
  }

  /**
   * Stores one UI snapshot from the runner (KWIK-1287): the row in D1, the body encrypted in R2. When the
   * workspace tracks the package, it is diffed against the newest one captured before it for the same flow, and
   * each kind of finding is recorded on the app and alerted. `missingShots` are the screenshots to PUT next.
   */
  async uploadUiSnapshot(principal: Principal, raw: Uint8Array): Promise<{ id: string; missingShots: string[]; tracked: boolean; url: string }> {
    this.assertOwner(principal)
    this.assertLive(principal.workspace)
    const bucket = this.uiBucket()
    if (raw.byteLength > UI_SNAPSHOT_MAX_BYTES) throw new CloudError(413, 'size', 'A UI snapshot can be at most 5 MB.')
    let input: unknown
    try {
      input = JSON.parse(new TextDecoder().decode(raw))
    } catch {
      throw new CloudError(400, 'json', 'The request body is not JSON.')
    }
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new CloudError(400, 'json', 'The request body is not a JSON object.')
    const { confirmedRight, ...rest } = input as Record<string, unknown>
    if (confirmedRight !== true) throw new CloudError(400, 'rights', 'Confirm you have the right to run and record this app.')
    let snapshot: UiSnapshot
    try {
      snapshot = validateUiSnapshot(rest)
    } catch (error) {
      throw new CloudError(400, 'snapshot', (error as Error).message)
    }
    const pkg = packageFromPlayLink(snapshot.packageName)
    if (!pkg || pkg !== snapshot.packageName) throw new CloudError(400, 'package', 'That is not a package name.')
    const workspace = principal.workspace
    const app = await this.store.apps.byPackage(workspace.id, pkg)
    const id = randomId('uis')
    const r2Key = uiSnapshotKey(workspace.id, id)
    await bucket.put(r2Key, await encryptText(this.masterKey, workspace.wrappedKey, JSON.stringify(snapshot)), { httpMetadata: { contentType: 'text/plain' } })
    const shots = [...new Set(snapshot.screens.map((screen) => screen.shotSha256).filter((sha): sha is string => !!sha))]
    const row: UiSnapshotRow = {
      id,
      workspaceId: workspace.id,
      packageName: pkg,
      appId: app?.id ?? null,
      versionName: snapshot.versionName,
      versionCode: snapshot.versionCode,
      flowName: snapshot.flow.name,
      flowSha256: snapshot.flow.sha256,
      capturedAt: snapshot.capturedAt,
      receivedAt: this.now(),
      screenCount: snapshot.screens.length,
      complete: snapshot.complete,
      r2Key,
      shots,
    }
    await this.store.uiSnapshots.add(row)
    const present = new Set(await this.store.uiShots.present(workspace.id, shots))
    const flowRows = await this.store.uiSnapshots.list(workspace.id, { packageName: pkg, flowName: row.flowName })
    // The last run that got to the end is the baseline: a broken run is compared with it, never used as one (P4-14).
    const previous = flowRows.find((item) => item.id !== id && item.capturedAt < row.capturedAt && item.complete)
    if (app && previous) await this.recordUiChanges(workspace, app, previous, row, snapshot)
    await this.pruneUiSnapshots(workspace, flowRows, id)
    const ref = previous ? { from: previous.id, to: id, flow: row.flowName } : { from: id, to: id, flow: row.flowName }
    return {
      id,
      missingShots: shots.filter((sha) => !present.has(sha)),
      tracked: Boolean(app),
      url: app ? `${this.origin}${uiComparePath(app.id, ref)}` : `${this.origin}/dashboard/apps`,
    }
  }

  /** One change per kind of finding, on the app, through the same rules and alerts as every app change. */
  private async recordUiChanges(workspace: Workspace, app: TrackedApp, previous: UiSnapshotRow, row: UiSnapshotRow, snapshot: UiSnapshot): Promise<void> {
    // A previous body gone from R2 leaves nothing to compare against; the new run is still stored.
    const before = await this.uiBody(workspace, previous).catch((error) => {
      if (error instanceof CloudError && error.status === 410) return null
      throw error
    })
    if (!before) return
    const diff = diffUiSnapshots(before, snapshot)
    const ref: UiCompareRef = { from: previous.id, to: row.id, flow: row.flowName, fromVersion: previous.versionName, toVersion: row.versionName }
    for (const found of uiChanges(before, snapshot, diff)) {
      const change = await this.addChange(workspace.id, 'app', app.id, found.type, uiSummary(app.packageName, row.versionName, found.lines), ref, found.lines, appSeverity(found.type))
      await this.deliver(workspace, change, app.packageName, null)
    }
  }

  /** Keeps the plan's number of snapshots per app and flow, newest captured first, and always the one just uploaded. */
  private async pruneUiSnapshots(workspace: Workspace, flowRows: UiSnapshotRow[], keepId: string): Promise<void> {
    const view = foldBilling(await this.store.notices.list(workspace.id), this.now())
    const limit = (await this.limitsOf(view.plan)).uiSnapshots
    const keep = this.enforcePlans ? limit : Math.max(limit, UI_KEEP_UNBILLED)
    // The CI baseline is never pruned: the check needs it however many newer runs there are.
    const baselineId = flowRows[0] ? await this.ciBaselineId(workspace.id, flowRows[0].packageName, flowRows[0].flowName) : null
    // The keep window is counted first; the baseline is then spared from what falls outside it, so a baseline inside
    // the window does not also keep an older run the plan would drop.
    const doomed = flowRows
      .filter((item) => item.id !== keepId)
      .slice(Math.max(keep - 1, 0))
      .filter((item) => item.id !== baselineId)
    if (doomed.length) await this.removeUiSnapshots(workspace.id, doomed)
  }

  /** Removes rows and their bodies, and every screenshot no snapshot left in the workspace names. */
  private async removeUiSnapshots(workspaceId: string, rows: UiSnapshotRow[]): Promise<void> {
    await this.store.uiSnapshots.remove(workspaceId, rows.map((item) => item.id))
    const bucket = this.uiBucket()
    await bucket.delete(rows.map((item) => item.r2Key))
    const named = new Set((await this.store.uiSnapshots.list(workspaceId)).flatMap((item) => item.shots))
    const orphans = [...new Set(rows.flatMap((item) => item.shots))].filter((sha) => !named.has(sha))
    if (!orphans.length) return
    await bucket.delete(orphans.map((sha) => uiShotKey(workspaceId, sha)))
    await this.store.uiShots.remove(workspaceId, orphans)
  }

  private async uiBody(workspace: Workspace, row: UiSnapshotRow): Promise<UiSnapshot> {
    const object = await this.uiBucket().get(row.r2Key)
    if (!object) throw new CloudError(410, 'snapshot', 'This UI snapshot is no longer stored.')
    return JSON.parse(await decryptText(this.masterKey, workspace.wrappedKey, await new Response(object.body).text())) as UiSnapshot
  }

  private async mustUiSnapshot(principal: Principal, id: string): Promise<UiSnapshotRow> {
    this.assertOwner(principal)
    const row = await this.store.uiSnapshots.get(principal.workspace.id, id)
    if (!row) throw new CloudError(404, 'snapshot', 'No such UI snapshot.')
    return row
  }

  /** A screenshot the snapshot named and the workspace does not have yet. The bytes must hash to the name. */
  async putUiShot(principal: Principal, id: string, sha: string, bytes: Uint8Array): Promise<{ stored: true; sha256: string }> {
    const row = await this.mustUiSnapshot(principal, id)
    this.assertLive(principal.workspace)
    const bucket = this.uiBucket()
    if (!row.shots.includes(sha)) throw new CloudError(404, 'shot', 'This UI snapshot names no such screenshot.')
    if (bytes.byteLength > UI_SHOT_MAX_BYTES) throw new CloudError(413, 'size', 'A screenshot can be at most 1 MB.')
    const type = imageType(bytes)
    if (!type) throw new CloudError(415, 'image', 'Send the screenshot as PNG, JPEG or WebP.')
    if ((await sha256Bytes(bytes)) !== sha) throw new CloudError(400, 'hash', 'The screenshot does not match its sha256.')
    await bucket.put(uiShotKey(row.workspaceId, sha), bytes, { httpMetadata: { contentType: type } })
    await this.store.uiShots.add({ workspaceId: row.workspaceId, sha256: sha, bytes: bytes.byteLength, contentType: type, at: this.now() })
    return { stored: true, sha256: sha }
  }

  /** The picture, only to the workspace and only through a snapshot that names it. Never cached, never a public link. */
  async uiShot(principal: Principal, id: string, sha: string): Promise<Response> {
    const row = await this.mustUiSnapshot(principal, id)
    const bucket = this.uiBucket()
    const shot = row.shots.includes(sha) ? await this.store.uiShots.get(row.workspaceId, sha) : null
    const object = shot ? await bucket.get(uiShotKey(row.workspaceId, sha)) : null
    if (!shot || !object) throw new CloudError(404, 'shot', 'This screenshot was not uploaded.')
    return new Response(object.body, { headers: { 'content-type': shot.contentType, 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' } })
  }

  /** Newest captured first, for one package and flow when given. */
  async listUiSnapshots(principal: Principal, filter: { packageName?: string; flowName?: string }) {
    this.assertOwner(principal)
    const rows = await this.store.uiSnapshots.list(principal.workspace.id, { packageName: filter.packageName || undefined, flowName: filter.flowName || undefined })
    return { snapshots: rows.map(publicUiSnapshot) }
  }

  async getUiSnapshot(principal: Principal, id: string) {
    const row = await this.mustUiSnapshot(principal, id)
    return { ...publicUiSnapshot(row), body: await this.uiBody(principal.workspace, row) }
  }

  /**
   * Two snapshots of one package and their diff, with what the UI tab draws beside it: each screen's screenshot
   * and calls, and the linked watches whose request a screen of the newer one calls.
   */
  async compareUiSnapshots(principal: Principal, fromId: string | undefined, toId: string | undefined) {
    this.assertOwner(principal)
    if (!fromId || !toId) throw new CloudError(400, 'compare', 'Pick two UI snapshots to compare.')
    const from = await this.mustUiSnapshot(principal, fromId)
    const to = await this.mustUiSnapshot(principal, toId)
    if (from.packageName !== to.packageName) throw new CloudError(400, 'compare', 'Both UI snapshots must be of the same app.')
    const workspace = principal.workspace
    const [before, after] = [await this.uiBody(workspace, from), await this.uiBody(workspace, to)]
    const diff = diffUiSnapshots(before, after)
    const app = await this.store.apps.byPackage(workspace.id, to.packageName)
    const linked = app ? (await this.store.watches.list(workspace.id)).filter((watch) => watch.appId === app.id) : []
    const screens = (snapshot: UiSnapshot) => snapshot.screens.map(({ id, activity, label, step, shotSha256, calls }) => ({ id, activity, label, step, shotSha256, calls }))
    const watches: Record<string, { id: string; name: string; method: string; url: string; lastChange: { id: string; at: number; summary: string; severity: string } | null }[]> = {}
    const lastChange = new Map<string, ChangeEvent | null>()
    for (const screen of after.screens) {
      const matched = linked.filter((watch) => screen.calls.some((call) => watchMatchesCall(watch, call)))
      if (!matched.length) continue
      watches[screen.id] = []
      for (const watch of matched) {
        if (!lastChange.has(watch.id)) lastChange.set(watch.id, latest(await this.store.changes.list(workspace.id, { subject: 'watch', subjectId: watch.id }), (change) => change.at) ?? null)
        const last = lastChange.get(watch.id)
        watches[screen.id].push({ id: watch.id, name: watch.name, method: watch.method, url: watch.url, lastChange: last ? { id: last.id, at: last.at, summary: last.summary, severity: last.severity } : null })
      }
    }
    return {
      from: { ...publicUiSnapshot(from), steps: before.steps, screens: screens(before) },
      to: { ...publicUiSnapshot(to), steps: after.steps, screens: screens(after) },
      diff,
      watches,
    }
  }

  // --- CI regression check (P4-25, P4-26) ---

  private async ciBaselineId(workspaceId: string, packageName: string, flowName: string): Promise<string | null> {
    const object = await this.uiBucket().get(ciBaselineKey(workspaceId, packageName, flowName))
    if (!object) return null
    try {
      const id = (JSON.parse(await new Response(object.body).text()) as { snapshotId?: unknown }).snapshotId
      return typeof id === 'string' ? id : null
    } catch {
      return null
    }
  }

  private async setCiBaseline(row: UiSnapshotRow): Promise<void> {
    await this.uiBucket().put(ciBaselineKey(row.workspaceId, row.packageName, row.flowName), JSON.stringify({ snapshotId: row.id }), { httpMetadata: { contentType: 'application/json' } })
  }

  /** The baseline snapshot of one flow, or null when none was set. A baseline whose snapshot was deleted is none. */
  async getCiBaseline(principal: Principal, packageName: string | undefined, flowName: string | undefined) {
    this.assertOwner(principal)
    if (!packageName || !flowName) throw new CloudError(400, 'baseline', 'Name the package and the flow.')
    const id = await this.ciBaselineId(principal.workspace.id, packageName, flowName)
    const row = id ? await this.store.uiSnapshots.get(principal.workspace.id, id) : null
    return { baseline: row ? publicUiSnapshot(row) : null }
  }

  /** Makes one snapshot the baseline of its package and flow (the dashboard's button, and `--update-baseline`). */
  async setCiBaselineTo(principal: Principal, snapshotId: unknown) {
    const row = await this.mustUiSnapshot(principal, typeof snapshotId === 'string' ? snapshotId : '')
    this.assertLive(principal.workspace)
    if (!row.complete) throw new CloudError(409, 'baseline', 'A run that stopped early cannot be the baseline.')
    await this.setCiBaseline(row)
    return { baseline: publicUiSnapshot(row) }
  }

  /**
   * Judges an uploaded run against its flow's baseline (see src/main/ci-check.ts). With no baseline yet, a complete
   * run becomes it and passes. `updateBaseline` makes this run the baseline after judging it, whatever the verdict.
   */
  async ciCheck(principal: Principal, input: { snapshotId?: unknown; updateBaseline?: unknown }) {
    const run = await this.mustUiSnapshot(principal, typeof input.snapshotId === 'string' ? input.snapshotId : '')
    this.assertLive(principal.workspace)
    const workspace = principal.workspace
    const baselineId = await this.ciBaselineId(workspace.id, run.packageName, run.flowName)
    const baselineRow = baselineId && baselineId !== run.id ? await this.store.uiSnapshots.get(workspace.id, baselineId) : null
    const runBody = await this.uiBody(workspace, run)
    const first = !baselineRow && baselineId !== run.id
    const check = checkRun(baselineRow ? await this.uiBody(workspace, baselineRow) : runBody, runBody)
    let baselineUpdated = false
    if ((input.updateBaseline === true || first) && run.complete) {
      await this.setCiBaseline(run)
      baselineUpdated = true
    }
    const app = await this.store.apps.byPackage(workspace.id, run.packageName)
    const ref = { from: baselineRow?.id ?? run.id, to: run.id, flow: run.flowName }
    return {
      check,
      firstRun: first,
      baselineUpdated,
      baselineId: baselineRow?.id ?? null,
      baselineVersion: baselineRow?.versionName ?? null,
      versionName: run.versionName,
      packageName: run.packageName,
      flow: run.flowName,
      url: app ? `${this.origin}${uiComparePath(app.id, ref)}` : `${this.origin}/dashboard/apps`,
    }
  }

  async removeUiSnapshot(principal: Principal, id: string): Promise<{ removed: true }> {
    const row = await this.mustUiSnapshot(principal, id)
    this.assertLive(principal.workspace)
    await this.removeUiSnapshots(row.workspaceId, [row])
    return { removed: true }
  }

  // --- watches ---

  async createWatch(principal: Principal, input: unknown): Promise<{ id: string; name: string; appId: string | null }> {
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
    if (await this.blocked(host)) throw new CloudError(403, 'block', `${host} is on the Sideglass block list, so a watch cannot call it.`)
    await assertPublicHost(host, this.resolve)
    const every = body.every as { value?: unknown; unit?: unknown } | undefined
    const unit = typeof every?.unit === 'string' ? UNIT[every.unit] : undefined
    const value = Number(every?.value)
    if (!unit || !Number.isInteger(value) || value <= 0) throw new CloudError(400, 'interval', 'Pick how often to check.')
    const seconds = value * unit
    if (seconds < MIN_INTERVAL) throw new CloudError(400, 'interval', `Check at most every ${MIN_INTERVAL} seconds.`)
    if (seconds > MAX_INTERVAL) throw new CloudError(400, 'interval', 'Check at least every 30 days.')
    const view = await this.reconcile(principal.workspace)
    const limits = await this.limitsOf(view.plan)
    if (seconds < limits.minIntervalSeconds) {
      throw new CloudError(402, 'limit', `The ${limits.name} plan's fastest check is every ${everyLabel(limits.minIntervalSeconds)}. This watch is every ${everyLabel(seconds)}.`)
    }
    const count = (await this.store.watches.list(principal.workspace.id)).length
    if (count >= limits.watches) {
      throw new CloudError(402, 'limit', `The ${limits.name} plan allows ${limits.watches} watches. This workspace already has ${count}.`)
    }
    const rawBody = typeof request.body === 'string' ? request.body : ''
    if (rawBody.length > MAX_BODY) throw new CloudError(400, 'body', 'The request body is over 256 KB, too big to watch.')
    const headers = await this.sealHeaders(principal.workspace, request.headers)
    // The desktop sends the package of the captured call when it knows it. A package this workspace does not track links nothing.
    const pkg = typeof body.packageName === 'string' ? packageFromPlayLink(body.packageName) : null
    const linked = pkg ? await this.store.apps.byPackage(principal.workspace.id, pkg) : null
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
      country: this.pickCountry(body.country),
      createdAt: this.now(),
      paused: false,
      pauseReason: null,
      pauseDetail: null,
      authFails: 0,
      failStreak: 0,
      nextRunAt: this.now(),
      exit: this.parseExit(body.exit),
      streakPaths: null,
      streak: 0,
      suggestIgnoreKeys: null,
      suggestionSent: false,
      lastBodyCipher: null,
      baselineSnapshotId: null,
      appId: linked?.id ?? null,
    }
    await this.store.watches.put(watch)
    // Created under the limit, so it is wanted: a saved choice would otherwise plan-pause it on the next read.
    const choice = await this.store.choices.get(principal.workspace.id)
    if (choice) await this.store.choices.put({ ...choice, watchIds: [...choice.watchIds, watch.id] })
    return { id: watch.id, name: watch.name, appId: watch.appId }
  }

  async listWatches(principal: Principal) {
    this.assertOwner(principal)
    return (await this.store.watches.list(principal.workspace.id)).map((watch) => this.publicWatch(watch, principal.workspace))
  }

  /** Only `cloud` is runnable today. `relay:<id>` is a valid shape but refused until a relay exists (KWIK-1130 proposal). */
  private parseExit(input: unknown): string {
    if (input === undefined || input === null || input === 'cloud') return 'cloud'
    if (typeof input === 'string' && /^relay:[A-Za-z0-9_-]{1,64}$/.test(input)) {
      throw new CloudError(400, 'exit', 'Calling through the same exit as the phone is not available yet. The watch can call from Sideglass Cloud.')
    }
    throw new CloudError(400, 'exit', 'Pick where the watch calls from: Sideglass Cloud.')
  }

  async setWatchExit(principal: Principal, watchId: string, input: unknown) {
    this.assertOwner(principal)
    const watch = await this.mustWatch(principal, watchId)
    watch.exit = this.parseExit((input as { exit?: unknown } | null)?.exit)
    await this.store.watches.put(watch)
    return this.publicWatch(watch, principal.workspace)
  }

  /** The watch, the app it belongs to, and the apps it looks like it belongs to when it has none. */
  async getWatch(principal: Principal, watchId: string) {
    const watch = await this.mustWatch(principal, watchId)
    const apps = await this.store.apps.list(principal.workspace.id)
    const app = watch.appId ? apps.find((item) => item.id === watch.appId) : undefined
    const suggestions = await this.appSuggestions(principal.workspace.id, [watch], apps)
    return {
      ...this.publicWatch(watch, principal.workspace),
      app: app ? { id: app.id, packageName: app.packageName } : null,
      suggestedApps: (suggestions.get(watch.id) ?? []).map((item) => ({ id: item.id, packageName: item.packageName })),
    }
  }

  /** Links a watch to a tracked app in the same workspace, or unlinks it with `appId: null`. */
  async setWatchApp(principal: Principal, watchId: string, input: unknown) {
    const watch = await this.mustWatch(principal, watchId)
    const appId = (input as { appId?: unknown } | null)?.appId
    if (appId !== null && typeof appId !== 'string') throw new CloudError(400, 'app', 'Say which tracked app this watch belongs to, or null for none.')
    if (appId !== null && !(await this.store.apps.get(principal.workspace.id, appId))) throw new CloudError(404, 'app', 'No such tracked app.')
    await this.store.watches.setApp(principal.workspace.id, watch.id, appId)
    return this.getWatch(principal, watch.id)
  }

  async removeWatch(principal: Principal, watchId: string): Promise<{ removed: true }> {
    await this.mustWatch(principal, watchId)
    // Objects and rows first: if one throws the watch is still there to retry.
    await this.deleteObjects(`snapshots/${principal.workspace.id}/${watchId}/`)
    await this.store.watchSnapshots.remove(principal.workspace.id, watchId, (await this.store.watchSnapshots.list(principal.workspace.id, watchId)).map((snapshot) => snapshot.id))
    await this.store.watches.remove(principal.workspace.id, watchId)
    return { removed: true }
  }

  async resumeWatch(principal: Principal, watchId: string) {
    this.assertLive(principal.workspace)
    const watch = await this.mustWatch(principal, watchId)
    if (watch.pauseReason === 'plan') throw new CloudError(402, 'limit', watch.pauseDetail ?? 'This watch is paused for the plan. Choose which watches stay active.')
    if (watch.pauseReason === 'host' || (await this.blocked(watch.host))) throw new CloudError(403, 'block', `${watch.host} is on the Sideglass block list, so this watch stays paused.`)
    watch.paused = false
    watch.pauseReason = null
    watch.pauseDetail = null
    watch.authFails = 0
    watch.nextRunAt = this.now()
    await this.store.watches.put(watch)
    return this.publicWatch(watch, principal.workspace)
  }

  async listRuns(principal: Principal, watchId: string) {
    await this.mustWatch(principal, watchId)
    const view = await this.reconcile(principal.workspace)
    const cutoff = this.now() - (await this.limitsOf(view.plan)).historyDays * 86_400_000
    return newestFirst(await this.store.runs.list(principal.workspace.id, { watchId, from: cutoff }), (run) => run.at).map(({ id, at, status, bytes, error, diff, exit, snapshotId }) => ({ id, at, status, bytes, error, diff, exit, snapshotId }))
  }

  async listChanges(principal: Principal, since: number) {
    this.assertOwner(principal)
    // A since that is not a number matches nothing, as it did before.
    if (Number.isNaN(since)) return []
    return (await this.store.changes.list(principal.workspace.id, { since }))
      .sort((a, b) => a.at - b.at)
      .map((change) => ({ id: change.id, subject: change.subject, subjectId: change.subjectId, at: change.at, type: change.type, summary: change.summary }))
  }

  /** Due watches in one pass: the cron route and tests. The Worker runs each watch on its own alarm. */
  async runDue(now = this.now(), limit = 20): Promise<number> {
    const due = await this.store.watches.due(now, limit)
    let ran = 0
    await this.store.hosts.pruneHits(now - 60_000 + 1)
    for (const watch of due) {
      const workspace = await this.store.workspaces.byId(watch.workspaceId)
      if (!workspace || workspace.suspendedAt) continue
      if (await this.runWatch(workspace, watch, now)) ran++
    }
    return ran
  }

  /**
   * A watch's Durable Object alarm fired. Runs the watch when it is due and returns when the
   * alarm should fire next, or null when it should not (removed, paused, suspended).
   */
  async runWatchAlarm(workspaceId: string, watchId: string, now = this.now()): Promise<number | null> {
    const watch = await this.store.watches.get(workspaceId, watchId)
    if (!watch || watch.paused) return null
    const workspace = await this.store.workspaces.byId(workspaceId)
    if (!workspace || workspace.suspendedAt) return null
    if (watch.nextRunAt <= now) await this.runWatch(workspace, watch, now)
    return alarmFor(watch)
  }

  /** Block list, host backoff and the per-host rpm cap, then one run. False when it did not call the host. */
  private async runWatch(workspace: Workspace, watch: Watch, now: number): Promise<boolean> {
    if (await this.blocked(watch.host)) {
      watch.paused = true
      watch.pauseReason = 'host'
      watch.pauseDetail = `${watch.host} is on the Sideglass block list. This watch cannot run. Remove it, or ask for the host to be allowed.`
      await this.store.watches.put(watch)
      await this.notePaused(workspace, watch)
      return false
    }
    const backoff = await this.store.hosts.backoff(watch.host)
    if (backoff && backoff.until > now) {
      watch.nextRunAt = backoff.until
      await this.store.watches.put(watch)
      return false
    }
    if (!(await this.store.hosts.take(watch.host, now, now - 60_000 + 1, this.hostRpm))) {
      watch.nextRunAt = now + 60_000
      await this.store.watches.put(watch)
      return false
    }
    try {
      await this.runOne(workspace, watch, now)
    } catch (error) {
      await this.finishRun(watch, now, null, 0, (error as Error).message, null)
      watch.nextRunAt = now + watch.everySeconds * 1000
    }
    await this.store.watches.put(watch)
    return true
  }

  /**
   * A watch's redirect leaves its saved host. The new host gets the same rules before it is
   * called: the block list, its backoff, and its per-minute cap (a slot is taken for it).
   */
  private hopGuard(watch: Watch, now: number, last: { host: string }): HopGuard {
    return async (url) => {
      const host = url.hostname.toLowerCase()
      last.host = host
      if (await this.blocked(host)) throw new TypeError(`${watch.host} redirected to ${host}, which is on the Sideglass block list. The redirect was not followed.`)
      const backoff = await this.store.hosts.backoff(host)
      if (backoff && backoff.until > now) throw new TypeError(`${watch.host} redirected to ${host}, which is backing off after errors. The redirect was not followed.`)
      if (!(await this.store.hosts.take(host, now, now - 60_000 + 1, this.hostRpm))) {
        throw new TypeError(`${watch.host} redirected to ${host}, which is at its per-minute call limit. The redirect was not followed.`)
      }
    }
  }

  /** Sets or clears every alarm in the workspace, after a suspension changes. */
  private async syncAlarms(workspace: Workspace): Promise<void> {
    if (!this.scheduler) return
    for (const watch of await this.store.watches.list(workspace.id)) await this.scheduler.set(workspace.id, watch.id, alarmFor(watch, Boolean(workspace.suspendedAt)))
  }

  /** Watches well past their run time: their alarm was lost (a failed set), so set it again. */
  private async resyncLateAlarms(now: number): Promise<number> {
    if (!this.scheduler) return 0
    const late = await this.store.watches.due(now - ALARM_SLACK_MS, 100)
    for (const watch of late) {
      const workspace = await this.store.workspaces.byId(watch.workspaceId)
      await this.scheduler.set(watch.workspaceId, watch.id, alarmFor(watch, !workspace || Boolean(workspace.suspendedAt)))
    }
    return late.length
  }

  // --- alerts ---

  /** Adds a channel. A webhook gets a signing secret, returned here once and never again. */
  async addChannel(principal: Principal, input: { kind?: unknown; target?: unknown }): Promise<PublicChannel & { secret?: string }> {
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
    const secret = kind === 'webhook' ? newSigningSecret() : null
    const channel: AlertChannel = { id: randomId('ch'), workspaceId: principal.workspace.id, kind, target, createdAt: this.now(), secretCipher: secret ? await encryptText(this.masterKey, principal.workspace.wrappedKey, secret) : null }
    await this.store.channels.put(channel)
    return secret ? { ...publicChannel(channel), secret } : publicChannel(channel)
  }

  async listChannels(principal: Principal): Promise<PublicChannel[]> {
    this.assertOwner(principal)
    return (await this.store.channels.list(principal.workspace.id)).map(publicChannel)
  }

  /**
   * A new signing secret for a webhook, returned once. The old one stops working at once: the next
   * send is signed with the new one. A webhook added before signing gets its first secret this way.
   */
  async rotateChannelSecret(principal: Principal, channelId: string): Promise<{ id: string; secret: string }> {
    const channel = await this.store.channels.get(principal.workspace.id, channelId)
    if (!channel) throw new CloudError(404, 'channel', 'No such alert channel.')
    this.assertOwner(principal)
    if (channel.kind !== 'webhook') throw new CloudError(400, 'channel', 'Only a webhook is signed. Slack and email do not check a signature.')
    const secret = newSigningSecret()
    await this.store.channels.setSecret(principal.workspace.id, channel.id, await encryptText(this.masterKey, principal.workspace.wrappedKey, secret))
    return { id: channel.id, secret }
  }

  async removeChannel(principal: Principal, channelId: string): Promise<{ removed: true }> {
    this.assertOwner(principal)
    if (!(await this.store.channels.remove(principal.workspace.id, channelId))) throw new CloudError(404, 'channel', 'No such alert channel.')
    return { removed: true }
  }

  /** Everything the watches page shows: each watch with its last run and recent response changes. */
  async watchBoard(principal: Principal, perWatch = 10) {
    const watches = await this.listWatches(principal)
    const view = await this.reconcile(principal.workspace)
    const cutoff = this.now() - (await this.limitsOf(view.plan)).historyDays * 86_400_000
    const board = []
    for (const watch of watches) {
      const last = await this.store.runs.latest(principal.workspace.id, watch.id)
      const changes = newestFirst(await this.store.changes.list(principal.workspace.id, { subject: 'watch', subjectId: watch.id, from: cutoff }), (change) => change.at)
        .slice(0, perWatch)
        .map((change) => ({
          id: change.id,
          at: change.at,
          type: change.type,
          summary: change.summary,
          json: Array.isArray(change.before) ? (change.before as JsonChange[]) : null,
          lines: Array.isArray(change.after) ? (change.after as string[]) : null,
        }))
      board.push({ ...watch, lastRun: last ? { at: last.at, status: last.status, error: last.error } : null, changes })
    }
    return board
  }

  /** The dashboard's watches list: each watch with its last run and its changes inside the plan's history. */
  async watchSummaries(principal: Principal) {
    const watches = await this.listWatches(principal)
    const changes = await this.store.changes.list(principal.workspace.id, { subject: 'watch', from: await this.historyFrom(principal.workspace) })
    const summaries = []
    for (const watch of watches) {
      const last = await this.store.runs.latest(principal.workspace.id, watch.id)
      const own = changes.filter((change) => change.subjectId === watch.id)
      summaries.push({
        ...watch,
        lastRun: last ? { at: last.at, status: last.status, error: last.error } : null,
        changes: own.length,
        lastChangeAt: own.length ? Math.max(...own.map((change) => change.at)) : null,
      })
    }
    return summaries
  }

  /** The dashboard's overview: counts the workspace's own records, nothing estimated. */
  async overview(principal: Principal) {
    this.assertOwner(principal)
    const workspace = principal.workspace
    const now = this.now()
    const watches = await this.store.watches.list(workspace.id)
    const apps = await this.store.apps.list(workspace.id)
    const channels = await this.store.channels.list(workspace.id)
    // Failing means an active watch whose last check failed. A paused one counts as paused only, as the dashboard lists it.
    let failing = 0
    for (const watch of watches) {
      if (watch.paused || workspace.suspendedAt) continue
      const last = await this.store.runs.latest(workspace.id, watch.id)
      if (last && (last.error || (last.status !== null && last.status >= 400))) failing++
    }
    const week = await this.store.changes.list(workspace.id, { from: now - 7 * DAY_MS })
    const sends = await this.store.alertSends.list(workspace.id, { from: now - DAY_MS, limit: 1000 })
    const paused = watches.filter((watch) => watch.paused || workspace.suspendedAt).length
    return {
      watches: { total: watches.length, active: watches.length - paused, paused, failing },
      apps: { total: apps.length, paused: apps.filter((app) => app.paused).length },
      changes: { day: week.filter((change) => change.at >= now - DAY_MS).length, week: week.length },
      alerts: { channels: channels.length, failing: channels.filter((channel) => channel.lastError).length, sentDay: sends.filter((send) => !isTestSend(send)).length },
      lastChangeAt: week.length ? Math.max(...week.map((change) => change.at)) : null,
      asOf: now,
    }
  }

  /**
   * Changes across watches and apps, newest first, inside the plan's history. `before` is the `next`
   * cursor of the page before (`<at>_<id>`), so changes made in the same millisecond are not skipped.
   */
  async feed(principal: Principal, input: { subject?: string; id?: string; before?: string; limit?: number }) {
    this.assertOwner(principal)
    const workspaceId = principal.workspace.id
    const subject = input.subject === 'watch' || input.subject === 'app' ? input.subject : undefined
    const limit = Number.isInteger(input.limit) && input.limit! > 0 ? Math.min(input.limit!, 100) : 50
    const cursor = /^(\d+)_(.+)$/.exec(input.before ?? '')
    const all = await this.store.changes.list(workspaceId, {
      subject,
      subjectId: subject && input.id ? input.id : undefined,
      from: await this.historyFrom(principal.workspace),
      to: cursor ? Number(cursor[1]) : undefined,
    })
    const { page, next } = pageOf(all, { before: input.before, limit })
    const names = this.namesOf(await this.store.watches.list(workspaceId), await this.store.apps.list(workspaceId))
    return { changes: page.map((change) => this.feedEntry(change, names)), next }
  }

  /** `where` is the line under the name: the watch's request without its scheme, or the listing an app change came from. */
  private namesOf(watches: Watch[], apps: TrackedApp[]): Map<string, { name: string; where: string }> {
    const names = new Map<string, { name: string; where: string }>()
    for (const watch of watches) names.set(`watch:${watch.id}`, { name: watch.name, where: `${watch.method} ${watch.url.replace(/^https?:\/\//, '')}` })
    for (const app of apps) names.set(`app:${app.id}`, { name: app.packageName, where: 'Play Store listing' })
    return names
  }

  /** One change as the feed and the app timeline show it. */
  private feedEntry(change: ChangeEvent, names: Map<string, { name: string; where: string }>) {
    return {
      id: change.id,
      subject: change.subject,
      subjectId: change.subjectId,
      name: names.get(`${change.subject}:${change.subjectId}`)?.name ?? null,
      where: names.get(`${change.subject}:${change.subjectId}`)?.where ?? null,
      at: change.at,
      type: change.type,
      summary: change.summary,
      severity: change.severity,
      releaseChangeId: change.releaseChangeId ?? null,
      // A watch change keeps its JSON diff in `before` and its text diff in `after`; an app change, the two listing values.
      ...(change.subject === 'watch'
        ? { json: Array.isArray(change.before) ? (change.before as JsonChange[]) : null, lines: Array.isArray(change.after) ? (change.after as string[]) : null }
        : { before: change.before, after: change.after }),
    }
  }

  /** The alerts screen: each channel with its last send and last test, and the week's sends. Webhook URLs are masked. */
  async alertsView(principal: Principal) {
    this.assertOwner(principal)
    const workspaceId = principal.workspace.id
    const now = this.now()
    const channels = await this.store.channels.list(workspaceId)
    const sends = await this.store.alertSends.list(workspaceId, { from: now - 7 * DAY_MS, limit: 500 })
    const recent = sends.slice(0, 50)
    const held = (await this.store.held.list(workspaceId)).slice(0, 50)
    const [rules, watches, apps] = [await this.store.rules.list(workspaceId), await this.store.watches.list(workspaceId), await this.store.apps.list(workspaceId)]
    const ids = [...new Set([...recent, ...held].map((row) => row.changeId).filter((id): id is string => !!id))]
    const changes = new Map((await this.store.changes.byIds(workspaceId, ids)).map((change) => [change.id, change]))
    // What a send was about, for the link to the change. Null for tests, older sends, and changes since removed.
    const about = (id: string | null | undefined) => {
      const change = id ? changes.get(id) : undefined
      return change ? { id: change.id, subject: change.subject, subjectId: change.subjectId, type: change.type, severity: change.severity } : null
    }
    return {
      channels: channels.map((channel) => {
        const own = sends.filter((send) => send.channelId === channel.id)
        return {
          id: channel.id,
          kind: channel.kind,
          target: maskedTarget(channel),
          signed: !!channel.secretCipher,
          createdAt: channel.createdAt,
          lastError: channel.lastError ?? null,
          lastErrorAt: channel.lastErrorAt ?? null,
          lastSentAt: own.find((send) => !isTestSend(send))?.at ?? null,
          lastTestAt: own.find(isTestSend)?.at ?? null,
          sentLastHour: own.filter((send) => send.at > now - 3600_000).length,
        }
      }),
      sends: recent.map((send) => ({ id: send.id, at: send.at, channelId: send.channelId, test: isTestSend(send), text: send.text, change: about(send.changeId) })),
      held: held.map((alert) => ({ id: alert.id, at: alert.at, notBefore: alert.notBefore, channelId: alert.channelId, text: alert.text, change: about(alert.changeId) })),
      rules,
      watches: watches.map((watch) => ({ id: watch.id, name: watch.name })),
      apps: apps.map((app) => ({ id: app.id, packageName: app.packageName })),
      changeTypes: { watch: WATCH_TYPES, app: APP_TYPES },
    }
  }

  async testChannel(principal: Principal, channelId: string): Promise<{ sent: true }> {
    const channel = await this.store.channels.get(principal.workspace.id, channelId)
    if (!channel) throw new CloudError(404, 'channel', 'No such alert channel.')
    this.assertOwner(principal)
    const view = await this.reconcile(principal.workspace)
    const max = (await this.limitsOf(view.plan)).alertsPerHour
    const recent = await this.store.alertSends.countForChannel(principal.workspace.id, channel.id, this.now() - 3600_000)
    if (recent >= max) throw new CloudError(429, 'limit', `This channel already sent ${recent} alerts in the last hour. Try the test again later.`)
    const alert = testAlert(this.origin, channel.id, this.now())
    const text = alert.text
    try {
      await this.sendChannel(channel, alert)
    } catch (error) {
      // A failed test shows on the alerts screen like any failed send.
      await this.store.channels.setError(channel.workspaceId, channel.id, (error as Error).message, this.now())
      throw error
    }
    await this.store.alertSends.add({ id: randomId('al'), workspaceId: principal.workspace.id, channelId: channel.id, watchId: null, subjectId: `test:${channel.id}`, at: this.now(), text })
    return { sent: true }
  }

  async putRule(principal: Principal, input: Record<string, unknown>) {
    this.assertOwner(principal)
    const subject: 'watch' | 'app' | null = input.subject === 'watch' || input.subject === 'app' ? input.subject : null
    const subjectId = typeof input.subjectId === 'string' ? input.subjectId : ''
    if (!subject || !subjectId) throw new CloudError(400, 'rule', 'Say which watch or app this rule is for.')
    const workspaceId = principal.workspace.id
    if (subjectId !== '*') {
      const found = subject === 'watch' ? await this.store.watches.get(workspaceId, subjectId) : await this.store.apps.get(workspaceId, subjectId)
      if (!found) throw new CloudError(404, 'rule', subject === 'watch' ? 'No such watch.' : 'No such tracked app.')
    }
    if (input.minSeverity !== undefined && !isSeverity(input.minSeverity)) throw new CloudError(400, 'rule', 'Minimum severity is low, normal or high.')
    const channels = new Set((await this.store.channels.list(workspaceId)).map((channel) => channel.id))
    const channelIds = [...new Set(idList(input.channelIds))]
    const highChannelIds = [...new Set(idList(input.highChannelIds))]
    if ([...channelIds, ...highChannelIds].some((id) => !channels.has(id))) throw new CloudError(404, 'channel', 'No such alert channel.')
    const view = await this.reconcile(principal.workspace)
    const limits = await this.limitsOf(view.plan)
    const maxDefault = limits.alertsPerHour
    const maxPerHour = Number.isInteger(input.maxPerHour) ? Number(input.maxPerHour) : maxDefault
    if (maxPerHour < 1 || maxPerHour > maxDefault) {
      throw new CloudError(402, 'limit', `The ${limits.name} plan sends at most ${maxDefault} alerts an hour for one watch.`)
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
      minSeverity: isSeverity(input.minSeverity) ? input.minSeverity : 'low',
      channelIds,
      highChannelIds,
    }
    await this.store.rules.put(rule)
    return rule
  }

  async removeRule(principal: Principal, ruleId: string): Promise<{ removed: true }> {
    this.assertOwner(principal)
    if (!(await this.store.rules.remove(principal.workspace.id, ruleId))) throw new CloudError(404, 'rule', 'No such alert rule.')
    return { removed: true }
  }

  async listRules(principal: Principal) {
    this.assertOwner(principal)
    return this.store.rules.list(principal.workspace.id)
  }

  async sendDigests(now = this.now()): Promise<number> {
    let sent = 0
    for (const workspace of await this.store.workspaces.all()) {
      const week = weekKey(now)
      if (await this.store.digests.has(workspace.id, week)) continue
      const user = await this.store.users.byId(workspace.ownerId)
      if (!user || user.deletion) continue
      const since = now - 7 * 86_400_000
      // An app's changes, and its linked watches' changes, go under the app's package. Other watches go together.
      const apps = new Map((await this.store.apps.list(workspace.id)).map((app) => [app.id, app.packageName]))
      const appOfWatch = new Map((await this.store.watches.list(workspace.id)).map((watch) => [watch.id, watch.appId ? apps.get(watch.appId) ?? null : null]))
      const groupOf = (event: ChangeEvent) => (event.subject === 'app' ? apps.get(event.subjectId) ?? null : appOfWatch.get(event.subjectId) ?? null)
      const events = await this.store.changes.list(workspace.id, { from: since, to: now })
      // High-severity changes first, so the writer (and the fallback) lead with them.
      const ordered = [...events].sort((a, b) => SEVERITIES.indexOf(b.severity) - SEVERITIES.indexOf(a.severity))
      const sentences = await this.digestSentences(ordered)
      const text = renderDigest(this.origin, groupDigest(ordered.map((event) => ({ id: event.id, severity: event.severity, group: groupOf(event) })), sentences))
      const channels = (await this.store.channels.list(workspace.id)).filter((channel) => channel.kind === 'email' || channel.kind === 'slack')
      if (!channels.length && user.email && this.mailer) {
        await this.mailer.send({ to: user.email, subject: 'Sideglass weekly digest', text }).catch((error: Error) => console.error(`digest mail failed: ${error.message}`))
      }
      for (const channel of channels) await this.trySend(channel, { text, subject: 'Sideglass weekly digest' })
      await this.store.digests.add(workspace.id, week)
      sent++
    }
    return sent
  }

  async createShare(principal: Principal, input: { title?: unknown; calls?: unknown }): Promise<{ id: string; url: string }> {
    this.assertOwner(principal)
    const view = await this.reconcile(principal.workspace)
    if (!(await this.limitsOf(view.plan)).shareLinks) {
      throw new CloudError(402, 'limit', 'A share link lets someone open this capture in the browser without the file. The Free plan does not include it.')
    }
    const calls = Array.isArray(input.calls)
      ? input.calls
          .filter((item): item is { method: string; host: string; template: string } => !!item && typeof item === 'object' && typeof (item as { method?: unknown }).method === 'string')
          .slice(0, 500)
          .map((item) => ({ method: item.method, host: item.host, template: item.template }))
      : []
    const share = { id: randomId('sh'), workspaceId: principal.workspace.id, title: typeof input.title === 'string' ? input.title.slice(0, 120) : 'Capture', createdAt: this.now(), calls }
    await this.store.shares.add(share)
    return { id: share.id, url: `${this.origin}/s/${share.id}` }
  }

  async getShare(id: string) {
    const share = await this.store.shares.byId(id)
    if (!share) throw new CloudError(404, 'share', 'This share link does not exist.')
    return { title: share.title, createdAt: share.createdAt, calls: share.calls }
  }

  /** Every scheduled job at once: the cron route and tests. Watches only when there is no scheduler. */
  async tick(now = this.now()): Promise<{ skipped: boolean }> {
    // The cron and the cron route can both call tick. A tick that is still running is not doubled.
    if (this.ticking) return { skipped: true }
    // The manual cron route builds a service per request, so the single flight is a D1 lease (the
    // Cron Triggers take their own, per schedule, in cron()). It expires after TICK_LEASE_MS, so a
    // run that died does not block the next one.
    const started = Date.now()
    if (!(await this.store.locks.claim('tick', started, started + TICK_LEASE_MS))) return { skipped: true }
    this.ticking = this.runJobs(['billing', 'purge', 'listings', 'watches', 'hosts', 'held alerts', 'runs', 'exports', 'digest'], now)
    try {
      await this.ticking
    } finally {
      this.ticking = null
      await this.store.locks.release('tick', started + TICK_LEASE_MS)
    }
    return { skipped: false }
  }

  /**
   * One Cron Trigger (see CRONS in tick.ts). Watches run on their own alarms, not here.
   * Cloudflare can deliver the same schedule twice, and listings and the digest check then
   * write, so each schedule holds its own D1 lease: a second delivery is skipped. Different
   * schedules (minute, hourly, weekly) still run side by side.
   */
  async cron(schedule: string, now = this.now()): Promise<{ skipped: boolean }> {
    const jobs: Job[] | undefined = {
      [CRONS.minute]: ['listings', 'held alerts', 'hosts', 'alarms', 'phones', 'flows'] as Job[],
      [CRONS.hourly]: ['billing', 'purge', 'runs', 'exports', 'builds'] as Job[],
      [CRONS.weekly]: ['digest'] as Job[],
    }[schedule]
    if (!jobs) {
      console.error(`no jobs for cron ${schedule}`)
      return { skipped: true }
    }
    const lock = `cron:${schedule}`
    const started = Date.now()
    if (!(await this.store.locks.claim(lock, started, started + TICK_LEASE_MS))) return { skipped: true }
    try {
      await this.runJobs(jobs, now)
    } finally {
      await this.store.locks.release(lock, started + TICK_LEASE_MS)
    }
    return { skipped: false }
  }

  private async runJobs(names: Job[], now: number): Promise<void> {
    const jobs: Record<Job, () => unknown> = {
      // Expires grace and cancellations, which pauses watches over the plan and clears their alarms.
      billing: async () => { for (const workspace of await this.store.workspaces.all()) await this.reconcile(workspace) },
      purge: () => this.purge(now),
      listings: () => this.fetchDueListings(now),
      watches: () => (this.scheduler ? this.resyncLateAlarms(now) : this.runDue(now)),
      alarms: () => this.resyncLateAlarms(now),
      phones: () => this.phones.reap(),
      flows: () => this.tickFlows(),
      hosts: () => this.store.hosts.pruneHits(now - 60_000 + 1),
      'held alerts': () => this.flushHeld(now),
      runs: () => this.pruneRuns(now),
      exports: () => this.deleteObjects('exports/', now - EXPORT_KEEP_MS),
      builds: () => this.deleteObjects('builds/', now - BUILD_KEEP_MS),
      digest: () => (new Date(now).getUTCDay() === 1 ? this.sendDigests(now) : undefined),
    }
    // Each job runs even when an earlier one failed.
    for (const name of names) {
      try {
        await jobs[name]()
      } catch (error) {
        console.error(`${name} failed: ${(error as Error).message}`)
      }
    }
  }

  // --- internals ---

  /**
   * The account of a thecurio-auth person and its personal workspace, made together in one batch. Two first
   * sign-ins at once (two links, or a link and Google) both end on the one account the winner made.
   */
  private async createAccount(authUserId: string, verifiedEmail: string | null, name: string | null, legal: LegalAcceptance & { acceptedAt: number }): Promise<User> {
    const email = verifiedEmail?.trim().toLowerCase()
    if (!email) throw new CloudError(400, 'email', 'Sign in with an account that has a verified email address.')
    const user: User = { id: randomId('usr'), authUserId, email, name, createdAt: this.now(), legal, deletion: null }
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
    if (await this.store.users.create(user, workspace)) return user
    const existing = await this.accountOf(authUserId, email)
    if (!existing) throw new CloudError(409, 'account', 'That email already has an account under another sign-in.')
    if (name && !existing.name) {
      existing.name = name
      await this.store.users.put(existing)
    }
    return existing
  }

  private async workspaceOfUser(user: User): Promise<Workspace> {
    const [workspace] = await this.store.workspaces.byOwner(user.id)
    if (!workspace) throw new CloudError(500, 'workspace', 'This account has no workspace.')
    return workspace
  }

  private async issueSession(user: User, workspace: Workspace, token = newSessionToken()): Promise<string> {
    await this.store.sessions.put({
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

  private async audit(actor: string, action: AdminActionKind, workspaceId: string | null, detail: string): Promise<void> {
    await this.store.adminActions.add({ id: randomId('aa'), at: this.now(), actor: adminActor(actor), action, workspaceId, detail })
  }

  private async adminView(workspace: Workspace) {
    const user = await this.store.users.byId(workspace.ownerId)
    const principal = { user: user!, workspace, kind: 'session' as const }
    const tokens = await this.store.tokens.list(workspace.id)
    return {
      email: user?.email ?? '',
      workspaceId: workspace.id,
      name: workspace.name,
      createdAt: workspace.createdAt,
      suspendedAt: workspace.suspendedAt,
      suspendReason: workspace.suspendReason,
      customerId: workspace.customerId,
      subscriptionId: workspace.subscriptionId,
      activeTokens: tokens.filter((token) => !token.revokedAt).length,
      deletionDueAt: user?.deletion?.dueAt ?? null,
      entitlements: await this.viewOnly(principal),
      actions: await this.store.adminActions.list({ workspaceId: workspace.id, limit: 50 }),
    }
  }

  private async mustWorkspace(id: string): Promise<Workspace> {
    const workspace = await this.store.workspaces.byId(id)
    if (!workspace) throw new CloudError(404, 'workspace', 'No such workspace.')
    return workspace
  }

  private async mustWatch(principal: Principal, watchId: string): Promise<Watch> {
    this.assertOwner(principal)
    const watch = await this.store.watches.get(principal.workspace.id, watchId)
    if (!watch) throw new CloudError(404, 'watch', 'No such watch.')
    return watch
  }

  private async reconcile(workspace: Workspace): Promise<BillingView> {
    const view = foldBilling(await this.store.notices.list(workspace.id), this.now())
    await this.applyCapacity(workspace, view.plan)
    const billing = {
      customerId: view.customerId ?? workspace.customerId,
      subscriptionId: view.subscriptionId ?? workspace.subscriptionId,
      appliedPlan: view.plan,
    }
    if (billing.customerId !== workspace.customerId || billing.subscriptionId !== workspace.subscriptionId || billing.appliedPlan !== workspace.appliedPlan) {
      Object.assign(workspace, billing)
      await this.store.workspaces.setBilling(workspace.id, billing)
    }
    return view
  }

  /** A read that still expires grace and cancellation, used where we already hold the principal. */
  private async viewOnly(principal: Principal) {
    const view = await this.reconcile(principal.workspace)
    const limits = await this.limitsOf(view.plan)
    const watches = await this.store.watches.list(principal.workspace.id)
    const apps = await this.store.apps.list(principal.workspace.id)
    return {
      plan: view.plan,
      planName: (await this.planRecord(view.plan)).name,
      billingEnabled: this.enforcePlans,
      status: view.status,
      periodEnd: view.periodEnd,
      graceUntil: view.graceUntil,
      limits,
      usage: { watches: watches.length, trackedApps: apps.length },
      phonesRunning: await this.phonesRunning(principal.workspace, view.plan),
      asOf: this.now(),
    }
  }

  /** Pauses what is over the plan, in the order the workspace chose, and unpauses the rest. Writes only rows that changed. */
  private async applyCapacity(workspace: Workspace, plan: PlanId): Promise<void> {
    const limits = await this.limitsOf(plan)
    const choice = await this.store.choices.get(workspace.id)
    const watches = await this.store.watches.list(workspace.id)
    let active = 0
    for (const watch of orderBy(watches, choice?.watchIds, (watch) => watch.createdAt)) {
      const before = [watch.paused, watch.pauseReason, watch.pauseDetail].join('\n')
      if (isHeld(watch)) {
        watch.paused = true
      } else {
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
      if ([watch.paused, watch.pauseReason, watch.pauseDetail].join('\n') !== before) await this.store.watches.put(watch)
    }
    const apps = await this.store.apps.list(workspace.id)
    let appsActive = 0
    for (const app of orderBy(apps, choice?.appIds, (app) => app.createdAt)) {
      const before = [app.paused, app.pauseReason].join('\n')
      const wanted = !choice || choice.appIds.includes(app.id)
      if (wanted && appsActive < limits.trackedApps) {
        app.paused = false
        app.pauseReason = null
        appsActive++
      } else {
        app.paused = true
        app.pauseReason = `The ${limits.name} plan keeps ${limits.trackedApps} tracked apps active. Choose which ones stay on. Listings already fetched are kept.`
      }
      if ([app.paused, app.pauseReason].join('\n') !== before) await this.store.apps.put(app)
    }
  }

  private async phonesRunning(workspace: Workspace, plan: PlanId): Promise<boolean> {
    if (workspace.suspendedAt || workspace.phonesStoppedAt) return false
    return (await this.limitsOf(plan)).phones > 0
  }

  private pauseText(watch: Watch, workspace: Workspace): string {
    if (workspace.suspendedAt) return `Suspended${workspace.suspendReason ? `: ${workspace.suspendReason}` : ''}. Watches resume when the suspension is lifted.`
    return watch.pauseDetail ?? watch.pauseReason ?? 'Paused'
  }

  /** The oldest time the workspace's plan keeps history for. */
  private async historyFrom(workspace: Workspace): Promise<number> {
    const view = await this.reconcile(workspace)
    return this.now() - (await this.limitsOf(view.plan)).historyDays * DAY_MS
  }

  /** The ISO code for a watch's country, or null for none. A country with no relay is refused. */
  private pickCountry(value: unknown): string | null {
    if (value === undefined || value === null || value === '') return null
    const code = geoCountry(value)
    if (!code) throw new CloudError(400, 'country', 'Pick a country from the list.')
    if (!this.exits?.countries().includes(code)) throw new CloudError(400, 'country', `There is no exit in ${GEO_COUNTRIES[code]} yet.`)
    return code
  }

  /** Every call checks the address and each redirect hop, from the Worker or through the country's relay. */
  private fetchFor(country: string | null): PublicFetch {
    if (!country) return this.outboundFetch
    if (!this.exits) throw new Error(`There is no exit in ${country}.`)
    return makePublicFetch(this.exits.fetcher(country, (host) => this.resolve(host)), (host) => this.resolve(host))
  }

  /** Countries a watch can call from, with their names. Empty when no relay is configured. */
  listExits(): { country: string; name: string }[] {
    return (this.exits?.countries() ?? []).map((country) => ({ country, name: GEO_COUNTRIES[country] ?? country }))
  }

  /** Moves a watch to another exit (or back to the Worker with null). Its baseline is dropped: another country's answer is not a change. */
  async setWatchCountry(principal: Principal, watchId: string, country: unknown) {
    this.assertOwner(principal)
    this.assertLive(principal.workspace)
    const watch = await this.mustWatch(principal, watchId)
    watch.country = this.pickCountry(country)
    watch.lastBodyCipher = null
    watch.streak = 0
    watch.streakPaths = null
    await this.store.watches.put(watch)
    // The next response is the new baseline; earlier snapshots stay to compare against.
    watch.baselineSnapshotId = null
    await this.store.watches.setBaseline(principal.workspace.id, watchId, null)
    return this.publicWatch(watch, principal.workspace)
  }

  /**
   * Calls the watch once from each country (P4-28) and lists what is not the same everywhere,
   * price-like fields first. Nothing is stored and the watch's baseline is untouched. Each call
   * takes the host's per-minute slot like a normal run; a country that cannot be reached is
   * reported on its own and left out of the comparison.
   */
  async compareWatch(principal: Principal, watchId: string, countries: unknown) {
    this.assertOwner(principal)
    this.assertLive(principal.workspace)
    const watch = await this.mustWatch(principal, watchId)
    const list = Array.isArray(countries) ? [...new Set(countries.map(geoCountry))] : []
    if (list.length < 2 || list.length > MAX_COMPARE || list.some((code) => !code)) {
      throw new CloudError(400, 'countries', `Pick from 2 to ${MAX_COMPARE} countries to compare.`)
    }
    const codes = list as string[]
    for (const code of codes) this.pickCountry(code)
    if (await this.blocked(watch.host)) throw new CloudError(403, 'block', `${watch.host} is on the Sideglass block list, so it cannot be compared.`)
    const headers: Record<string, string> = {}
    for (const header of watch.headers) headers[header.name] = header.cipher ? await decryptText(this.masterKey, principal.workspace.wrappedKey, header.cipher) : (header.plain ?? '')
    const body = watch.bodyCipher ? await decryptText(this.masterKey, principal.workspace.wrappedKey, watch.bodyCipher) : undefined
    const results: CountryResult[] = []
    for (const country of codes) {
      const now = this.now()
      const result: CountryResult = { country, status: null, error: null, body: null, exitIp: null }
      try {
        if (!(await this.store.hosts.take(watch.host, now, now - 60_000 + 1, this.hostRpm))) throw new Error(`${watch.host} is at its per-minute call limit. Try again in a minute.`)
        const response = await this.fetchFor(country)(watch.url, { method: watch.method, headers, body: watch.method === 'GET' || watch.method === 'HEAD' ? undefined : body, redirect: 'follow' }, this.hopGuard(watch, now, { host: watch.host }))
        const text = await response.text()
        result.status = response.status
        result.exitIp = response.headers.get(EXIT_IP_HEADER)
        try {
          result.body = JSON.parse(text)
        } catch {
          result.body = text.slice(0, MAX_BODY)
        }
      } catch (error) {
        result.error = (error as Error).message
      }
      results.push(result)
    }
    return { watchId: watch.id, results, differences: compareCountries(results, new Set(watch.ignoreKeys)) }
  }

  private publicWatch(watch: Watch, workspace: Workspace) {
    return {
      id: watch.id,
      name: watch.name,
      method: watch.method,
      url: watch.url,
      host: watch.host,
      everySeconds: watch.everySeconds,
      exit: watch.exit,
      callsFrom: callsFrom(watch.exit),
      ignoreKeys: watch.ignoreKeys,
      country: watch.country,
      headers: watch.headers.map((header) => ({ name: header.name, value: header.preview })),
      paused: watch.paused || Boolean(workspace.suspendedAt),
      pauseReason: workspace.suspendedAt ? 'suspended' : watch.pauseReason,
      pauseDetail: this.pauseText(watch, workspace),
      suggestIgnoreKeys: watch.suggestIgnoreKeys,
      createdAt: watch.createdAt,
      nextRunAt: watch.nextRunAt,
      baselineSnapshotId: watch.baselineSnapshotId,
      appId: watch.appId ?? null,
    }
  }

  private async blocked(host: string): Promise<boolean> {
    return (await this.store.blocks.list()).some((block) => host === block.host || host.endsWith(`.${block.host}`))
  }

  private async fingerprints(): Promise<SdkRule[]> {
    return (await this.store.settings.fingerprints()) ?? DEFAULT_FINGERPRINTS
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

  /** Calls the watch once and records the run. Changes `watch` in place; runDue puts it back. */
  private async runOne(workspace: Workspace, watch: Watch, now: number): Promise<void> {
    const headers: Record<string, string> = {}
    for (const header of watch.headers) {
      headers[header.name] = header.cipher ? await decryptText(this.masterKey, workspace.wrappedKey, header.cipher) : (header.plain ?? '')
    }
    const body = watch.bodyCipher ? await decryptText(this.masterKey, workspace.wrappedKey, watch.bodyCipher) : undefined
    let response: Response
    let exit: WatchRun['exit'] = watch.country ? { country: watch.country, ip: null } : null
    // The host that sent the final response; hopGuard moves it along each redirect.
    const answered = { host: watch.host }
    try {
      response = await this.fetchFor(watch.country)(watch.url, { method: watch.method, headers, body: watch.method === 'GET' || watch.method === 'HEAD' ? undefined : body, redirect: 'follow' }, this.hopGuard(watch, now, answered))
    } catch (error) {
      await this.finishRun(watch, now, null, 0, (error as Error).message, null, exit)
      await this.noteFailure(workspace, watch, null)
      watch.nextRunAt = now + watch.everySeconds * 1000
      return
    }
    if (exit) exit = { country: exit.country, ip: response.headers.get(EXIT_IP_HEADER) }
    const text = await response.text()
    const bytes = text.length
    if (response.status === 429 || response.status >= 500) {
      const until = now + Math.min(3600_000, 60_000 * 2)
      // Back off the host that answered, which after a redirect is not the saved one.
      const current = await this.store.hosts.backoff(answered.host)
      await this.store.hosts.putBackoff({ host: answered.host, until: current ? Math.max(current.until, until) : until })
      watch.nextRunAt = until
      await this.finishRun(watch, now, response.status, bytes, `The host answered ${response.status}. The watch will back off and try again.`, null, exit)
      // A 429 is the host asking us to slow down, not the API failing.
      if (response.status >= 500) await this.noteFailure(workspace, watch, response.status)
      return
    }
    await this.noteAnswered(workspace, watch, response.status)
    if (response.status === 401 || response.status === 403) {
      watch.authFails++
      if (watch.authFails >= AUTH_FAILS) {
        watch.paused = true
        watch.pauseReason = 'auth'
        watch.pauseDetail = `${watch.host} answered ${response.status} three times in a row. Update the captured login, then resume the watch.`
      }
      await this.finishRun(watch, now, response.status, bytes, watch.pauseDetail, null, exit)
      if (watch.paused) await this.notePaused(workspace, watch)
      if (!watch.paused) watch.nextRunAt = now + watch.everySeconds * 1000
      return
    }
    watch.authFails = 0
    const kept = text.length > MAX_BODY ? text.slice(0, MAX_BODY) : text
    let latest = await this.store.watchSnapshots.latest(workspace.id, watch.id)
    // A watch from before snapshots: its last body becomes the baseline, so nothing is lost.
    if (!latest && watch.lastBodyCipher) {
      latest = await this.saveSnapshot(workspace, watch, await decryptText(this.masterKey, workspace.wrappedKey, watch.lastBodyCipher), null, now)
      watch.lastBodyCipher = null
    }
    // The first response is the baseline. A diff starts on the next run. No baseline (the exit moved): start again.
    if (!latest || !watch.baselineSnapshotId) {
      const first = await this.saveSnapshot(workspace, watch, kept, response.status, now)
      await this.finishRun(watch, now, response.status, bytes, null, null, exit, first.id)
      watch.nextRunAt = now + watch.everySeconds * 1000
      return
    }
    const previous = await this.snapshotBody(workspace, latest)
    const diff = diffBody(previous, kept, watch.ignoreKeys)
    await this.noteDiff(workspace, watch, diff, latest.status, response.status)
    // A new snapshot when the response differs from the last one (ignore keys aside), or its status class moved.
    const statusMoved = movedClass(latest.status, response.status)
    const current = diff || statusMoved ? await this.saveSnapshot(workspace, watch, kept, response.status, now) : latest
    await this.finishRun(watch, now, response.status, bytes, null, diff, exit, current.id)
    watch.nextRunAt = now + watch.everySeconds * 1000
  }

  private async noteDiff(workspace: Workspace, watch: Watch, diff: RunDiff, statusBefore: number | null, statusAfter: number): Promise<void> {
    if (!diff) {
      watch.streak = 0
      watch.streakPaths = null
      // The same body under another status class (a 200 that is now a 404) is still a change.
      if (movedClass(statusBefore, statusAfter)) {
        const summary = `${watch.name}: status ${statusBefore} → ${statusAfter}, same body`
        const change = await this.addChange(workspace.id, 'watch', watch.id, 'response', summary, null, [`- status ${statusBefore}`, `+ status ${statusAfter}`], watchSeverity({ type: 'response', statusBefore, statusAfter }))
        await this.deliver(workspace, change, watch.name, watch.id)
      }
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
        const change = await this.addChange(workspace.id, 'watch', watch.id, 'ignore-suggestion', summary, null, paths, watchSeverity({ type: 'ignore-suggestion' }))
        await this.deliver(workspace, change, watch.name, watch.id)
      }
      return
    }
    const summary = diff.kind === 'json' ? `${watch.name}: ${diff.changes.length} JSON field${diff.changes.length === 1 ? '' : 's'} changed` : `${watch.name}: the response text changed`
    const severity = watchSeverity({ type: 'response', statusBefore, statusAfter, changes: diff.kind === 'json' ? diff.changes : null, suggestIgnoreKeys: watch.suggestIgnoreKeys })
    const change = await this.addChange(workspace.id, 'watch', watch.id, 'response', summary, diff.kind === 'json' ? diff.changes : null, diff.kind === 'text' ? diff.lines : null, severity)
    await this.deliver(workspace, change, watch.name, watch.id)
  }

  /** A run with no answer or a 5xx. The third in a row alerts once; the streak ends on the next answer. */
  private async noteFailure(workspace: Workspace, watch: Watch, status: number | null): Promise<void> {
    watch.failStreak = (watch.failStreak ?? 0) + 1
    if (watch.failStreak !== FAIL_ALERT_RUNS) return
    const what = status === null ? 'got no answer' : `got ${status} from ${watch.host}`
    const summary = `${watch.name}: failing, ${what} ${FAIL_ALERT_RUNS} runs in a row`
    const change = await this.addChange(workspace.id, 'watch', watch.id, 'watch-failing', summary, null, { status }, watchSeverity({ type: 'watch-failing' }))
    await this.deliver(workspace, change, watch.name, watch.id)
  }

  /**
   * Any answer that is not a 5xx or a 429 ends a failing streak, so a later outage alerts again. Only a 2xx
   * is a good run: after a streak that alerted, it sends `watch-recovered`. A 401, 403 or 404 does not.
   */
  private async noteAnswered(workspace: Workspace, watch: Watch, status: number): Promise<void> {
    const streak = watch.failStreak ?? 0
    watch.failStreak = 0
    if (streak < FAIL_ALERT_RUNS || status < 200 || status >= 300) return
    const summary = `${watch.name}: answering again (${status}) after ${streak} failed runs`
    const change = await this.addChange(workspace.id, 'watch', watch.id, 'watch-recovered', summary, null, { status }, watchSeverity({ type: 'watch-recovered' }))
    await this.deliver(workspace, change, watch.name, watch.id)
  }

  /** Paused by us for its login (auth) or the block list (host). A person's or the plan's pause is not alerted. */
  private async notePaused(workspace: Workspace, watch: Watch): Promise<void> {
    if (watch.pauseReason !== 'auth' && watch.pauseReason !== 'host') return
    const summary = `${watch.name}: paused. ${watch.pauseDetail ?? ''}`.trim()
    const change = await this.addChange(workspace.id, 'watch', watch.id, 'watch-paused', summary, null, { reason: watch.pauseReason }, watchSeverity({ type: 'watch-paused' }))
    await this.deliver(workspace, change, watch.name, watch.id)
  }

  private async finishRun(watch: Watch, at: number, status: number | null, bytes: number, error: string | null, diff: RunDiff, exit: WatchRun['exit'] = null, snapshotId: string | null = null): Promise<void> {
    await this.store.runs.add({ id: randomId('run'), watchId: watch.id, workspaceId: watch.workspaceId, at, status, bytes, error, diff, exit, snapshotId })
  }

  /** Stores a body encrypted (R2 when bound, else in the row) and records it. The first one becomes the baseline. */
  private async saveSnapshot(workspace: Workspace, watch: Watch, body: string, status: number | null, at: number): Promise<WatchSnapshot> {
    const sha = await sha256(body)
    const cipher = await encryptText(this.masterKey, workspace.wrappedKey, body)
    const r2Key = this.bucket ? snapshotKey(workspace.id, watch.id, sha) : null
    if (this.bucket && r2Key) await this.bucket.put(r2Key, cipher, { httpMetadata: { contentType: 'text/plain' } })
    const snapshot: WatchSnapshot = { id: randomId('snap'), watchId: watch.id, workspaceId: workspace.id, at, sha256: sha, bytes: body.length, status, r2Key, bodyCipher: r2Key ? null : cipher }
    await this.store.watchSnapshots.add(snapshot)
    if (!watch.baselineSnapshotId) {
      watch.baselineSnapshotId = snapshot.id
      await this.store.watches.setBaseline(workspace.id, watch.id, snapshot.id)
    }
    return snapshot
  }

  private async snapshotBody(workspace: Workspace, snapshot: WatchSnapshot): Promise<string> {
    let cipher = snapshot.bodyCipher
    if (snapshot.r2Key) {
      const object = this.bucket ? await this.bucket.get(snapshot.r2Key) : null
      if (!object) throw new CloudError(410, 'snapshot', 'This snapshot is no longer stored.')
      cipher = await new Response(object.body).text()
    }
    if (!cipher) throw new CloudError(410, 'snapshot', 'This snapshot is no longer stored.')
    return decryptText(this.masterKey, workspace.wrappedKey, cipher)
  }

  async listSnapshots(principal: Principal, watchId: string) {
    const watch = await this.mustWatch(principal, watchId)
    const snapshots = await this.store.watchSnapshots.list(principal.workspace.id, watchId)
    const latest = snapshots[snapshots.length - 1]
    return {
      baselineSnapshotId: watch.baselineSnapshotId,
      latestSnapshotId: latest?.id ?? null,
      snapshots: snapshots.map(({ id, at, sha256: sha, bytes, status }) => ({ id, at, sha256: sha, bytes, status })).reverse(),
    }
  }

  /** Two snapshots of one watch: both bodies with credentials masked, and the diff. Defaults: baseline against latest. */
  async compareSnapshots(principal: Principal, watchId: string, fromId?: string, toId?: string) {
    const watch = await this.mustWatch(principal, watchId)
    const workspace = principal.workspace
    const latest = await this.store.watchSnapshots.latest(workspace.id, watchId)
    const pick = async (id: string | undefined, fallback: string | null) => {
      const wanted = id || fallback
      if (!wanted) throw new CloudError(404, 'snapshot', 'This watch has no snapshots yet. The first check makes one.')
      const found = await this.store.watchSnapshots.get(workspace.id, watchId, wanted)
      if (!found) throw new CloudError(404, 'snapshot', 'No such snapshot on this watch. It may have aged out of the plan history.')
      return found
    }
    const from = await pick(fromId, watch.baselineSnapshotId ?? latest?.id ?? null)
    const to = await pick(toId, latest?.id ?? null)
    const [before, after] = [await this.snapshotBody(workspace, from), await this.snapshotBody(workspace, to)]
    const diff = diffBody(before, after, watch.ignoreKeys)
    const view = (snapshot: WatchSnapshot, body: string) => ({ id: snapshot.id, at: snapshot.at, sha256: snapshot.sha256, bytes: snapshot.bytes, status: snapshot.status, body: maskBody(body) })
    return {
      baselineSnapshotId: watch.baselineSnapshotId,
      from: view(from, before),
      to: view(to, after),
      diff: !diff ? null : diff.kind === 'json' ? { kind: 'json' as const, changes: diff.changes.map(maskChange) } : { kind: 'text' as const, lines: diff.lines.map(maskText) },
    }
  }

  async setBaseline(principal: Principal, watchId: string, snapshotId: unknown) {
    const watch = await this.mustWatch(principal, watchId)
    const snapshot = typeof snapshotId === 'string' ? await this.store.watchSnapshots.get(principal.workspace.id, watchId, snapshotId) : null
    if (!snapshot) throw new CloudError(404, 'snapshot', 'No such snapshot on this watch.')
    // A targeted write: the watch row is also written by its runs, and a whole-row put could undo this.
    await this.store.watches.setBaseline(principal.workspace.id, watchId, snapshot.id)
    return { baselineSnapshotId: snapshot.id, name: watch.name }
  }

  private async addChange(workspaceId: string, subject: 'app' | 'watch', subjectId: string, type: string, summary: string, before: unknown, after: unknown, severity: Severity): Promise<ChangeEvent> {
    const at = this.now()
    const release = subject === 'watch' ? await this.releaseFor(workspaceId, subjectId, at) : null
    const change: ChangeEvent = { id: randomId('chng'), workspaceId, subject, subjectId, at, type, summary, before, after, severity, releaseChangeId: release?.id ?? null }
    await this.store.changes.add(change)
    return change
  }

  /** The newest release (a listing `version` change) of the watch's app inside the release window before `at`. */
  private async releaseFor(workspaceId: string, watchId: string, at: number): Promise<ChangeEvent | null> {
    const appId = (await this.store.watches.get(workspaceId, watchId))?.appId
    if (!appId) return null
    const releases = await this.store.changes.list(workspaceId, { subject: 'app', subjectId: appId, type: 'version', from: at - RELEASE_WINDOW_MS, to: at })
    return latest(releases, (change) => change.at) ?? null
  }

  /** The alert for a change, with the release it came after when it has one. `name` is the watch's name or the app's package. */
  private async alertFor(workspaceId: string, change: ChangeEvent, name: string): Promise<AlertEvent> {
    const [release] = change.releaseChangeId ? await this.store.changes.byIds(workspaceId, [change.releaseChangeId]) : []
    const app = release ? await this.store.apps.get(workspaceId, release.subjectId) : null
    return buildAlert(this.origin, change, name, release && app ? { appId: app.id, packageName: app.packageName, version: releaseVersion(release.after), at: release.at } : undefined)
  }

  /**
   * Sends one change to the channels its rule picks, or holds it for quiet hours. The rule for the
   * watch or app wins over the default (`*`); it filters by type and minimum severity, and the hourly
   * cap counts every send about the same watch or app. `name` is the watch's name or the app's package.
   */
  private async deliver(workspace: Workspace, change: ChangeEvent, name: string, watchId: string | null): Promise<void> {
    const alert = await this.alertFor(workspace.id, change, name)
    if (this.rawSecretIn(JSON.stringify(alert)) || workspace.suspendedAt) return
    const rules = (await this.store.rules.list(workspace.id)).filter((rule) => rule.subject === change.subject)
    const rule = rules.find((item) => item.subjectId === change.subjectId) ?? rules.find((item) => item.subjectId === '*')
    if (rule && rule.changeTypes.length && !rule.changeTypes.includes(change.type)) return
    if (rule && !atLeast(change.severity, rule.minSeverity)) return
    const max = await this.capFor(workspace, rule)
    const key = watchId ?? change.subjectId
    // Held alerts count too, so quiet hours cannot pile up more than the cap.
    const recent = (await this.store.alertSends.countForSubject(workspace.id, key, this.now() - 3600_000)) + (await this.store.held.countForSubject(workspace.id, key))
    if (recent >= max) return
    const quiet = rule ? quietUntil(rule.quietStart, rule.quietEnd, this.now()) : null
    for (const channel of routeChannels(await this.store.channels.list(workspace.id), rule, change.severity)) {
      if (quiet) {
        await this.store.held.add({ id: randomId('hold'), workspaceId: workspace.id, channelId: channel.id, watchId, subjectId: key, changeId: change.id, at: this.now(), notBefore: quiet, text: alert.text })
        continue
      }
      // A failing channel is recorded on the channel. It does not stop the other channels or the run.
      if (!(await this.trySend(channel, alert))) continue
      await this.store.alertSends.add({ id: randomId('al'), workspaceId: workspace.id, channelId: channel.id, watchId, subjectId: key, changeId: change.id, at: this.now(), text: alert.text })
    }
  }

  /** An alert (rendered per channel kind) or a plain message such as the digest. Refused when a raw secret is in it. */
  private async sendChannel(channel: AlertChannel, message: AlertEvent | { text: string; subject?: string }): Promise<void> {
    const alert = 'event' in message ? message : null
    if (this.rawSecretIn(alert ? JSON.stringify(alert) : message.text)) throw new CloudError(500, 'secret', 'Refusing to send an alert that contains a raw secret.')
    if (channel.kind === 'email') {
      if (!this.mailer) throw new CloudError(503, 'mail', 'Email alerts are not set up on this server.')
      const mail = alert ? emailMessage(alert) : { subject: ('subject' in message && message.subject) || 'Sideglass Cloud', text: message.text }
      await this.mailer.send({ to: channel.target, ...mail })
    } else {
      const payload = !alert ? { text: message.text } : channel.kind === 'slack' ? slackMessage(alert) : alert
      const body = JSON.stringify(payload)
      const headers: Record<string, string> = { 'content-type': 'application/json' }
      if (channel.kind === 'webhook' && channel.secretCipher) {
        const workspace = await this.store.workspaces.byId(channel.workspaceId)
        if (!workspace) throw new CloudError(404, 'channel', 'No such alert channel.')
        // Signed over the exact bytes sent, with the time, so the receiver can refuse a forged or replayed post.
        Object.assign(headers, await signatureHeaders(await decryptText(this.masterKey, workspace.wrappedKey, channel.secretCipher), body, this.now()))
      }
      // Never follow a redirect: a public webhook must not bounce the post to an internal address.
      const response = await this.outboundFetch(channel.target, { method: 'POST', headers, body, redirect: 'manual' })
      if (!response.ok) throw new CloudError(502, 'channel', `The channel answered ${response.status}.`)
    }
    if (channel.lastError || channel.lastErrorAt) {
      channel.lastError = null
      channel.lastErrorAt = null
      await this.store.channels.setError(channel.workspaceId, channel.id, null, null)
    }
  }

  /** sendChannel for the scheduler: a failure is recorded on the channel instead of thrown. */
  private async trySend(channel: AlertChannel, message: AlertEvent | { text: string; subject?: string }): Promise<boolean> {
    try {
      await this.sendChannel(channel, message)
      return true
    } catch (error) {
      channel.lastError = (error as Error).message
      channel.lastErrorAt = this.now()
      await this.store.channels.setError(channel.workspaceId, channel.id, channel.lastError, channel.lastErrorAt)
      return false
    }
  }

  /** Alerts an hour for one watch or app: the rule's cap, else the plan's. */
  private async capFor(workspace: Workspace, rule: AlertRule | undefined): Promise<number> {
    if (rule) return rule.maxPerHour
    return (await this.limitsOf(foldBilling(await this.store.notices.list(workspace.id), this.now()).plan)).alertsPerHour
  }

  /** The watch's name or the app's package, for an alert. */
  private async subjectName(workspaceId: string, change: ChangeEvent): Promise<string> {
    if (change.subject === 'watch') return (await this.store.watches.get(workspaceId, change.subjectId))?.name ?? 'A removed watch'
    return (await this.store.apps.get(workspaceId, change.subjectId))?.packageName ?? change.summary.split(':')[0]
  }

  private rawSecretIn(text: string): boolean {
    return /AIza[0-9A-Za-z\-_]{35}/.test(text) || /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text)
  }

  private async flushHeld(now: number): Promise<void> {
    for (const alert of await this.store.held.takeReady(now)) {
      const channel = await this.store.channels.get(alert.workspaceId, alert.channelId)
      if (!channel) continue
      // A suspended workspace, or one waiting to be deleted, sends nothing. The alert stays held, so
      // it goes out if the pause ends; the purge erases it otherwise.
      if ((await this.store.workspaces.byId(alert.workspaceId))?.suspendedAt) {
        await this.store.held.add(alert)
        continue
      }
      // Rendered from the stored change, so a held alert carries the same link and lines as one sent at once.
      const [change] = alert.changeId ? await this.store.changes.byIds(alert.workspaceId, [alert.changeId]) : []
      // The hourly cap still holds when quiet hours end: past it, the alert is dropped as deliver drops it.
      const key = alert.subjectId ?? alert.watchId
      if (key && change) {
        const workspace = await this.store.workspaces.byId(alert.workspaceId)
        if (!workspace) continue
        const rules = (await this.store.rules.list(alert.workspaceId)).filter((rule) => rule.subject === change.subject)
        const rule = rules.find((item) => item.subjectId === change.subjectId) ?? rules.find((item) => item.subjectId === '*')
        if ((await this.store.alertSends.countForSubject(alert.workspaceId, key, now - 3600_000)) >= (await this.capFor(workspace, rule))) continue
      }
      const message = change ? await this.alertFor(alert.workspaceId, change, await this.subjectName(alert.workspaceId, change)) : { text: alert.text }
      if (!(await this.trySend(channel, message))) continue
      await this.store.alertSends.add({ id: randomId('al'), workspaceId: alert.workspaceId, channelId: channel.id, watchId: alert.watchId, subjectId: alert.subjectId ?? alert.watchId, changeId: alert.changeId, at: now, text: alert.text })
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

  private async recordVersionDiff(workspace: Workspace, previous: Analysis, next: Analysis, packageName: string, fingerprints: SdkRule[]): Promise<void> {
    const endpoints = (analysis: Analysis) => analysis.hosts.flatMap((host) => analysis.paths.map((path) => `${host}${path.startsWith('/') ? '' : '/'}${path}`))
    const groups: { type: string; summary: string; before: unknown; after: unknown }[] = []
    const endpointDiff = diffObfuscated(endpoints(previous), endpoints(next))
    if (endpointDiff.added.length || endpointDiff.removed.length) groups.push({ type: 'endpoints', summary: `${next.packageName}: endpoints changed`, before: endpointDiff.removed, after: endpointDiff.added })
    const sdkDiff = diffExact(this.sdksOf(previous, fingerprints), this.sdksOf(next, fingerprints))
    if (sdkDiff.added.length || sdkDiff.removed.length) groups.push({ type: 'sdks', summary: `${next.packageName}: SDKs changed`, before: sdkDiff.removed, after: sdkDiff.added })
    const permissionDiff = diffExact(previous.permissions, next.permissions)
    if (permissionDiff.added.length || permissionDiff.removed.length) groups.push({ type: 'permissions', summary: `${next.packageName}: permissions changed`, before: permissionDiff.removed, after: permissionDiff.added })
    const stringDiff = diffObfuscated(previous.strings, next.strings)
    if (stringDiff.added.length || stringDiff.removed.length) groups.push({ type: 'strings', summary: `${next.packageName}: user-facing strings changed`, before: stringDiff.removed, after: stringDiff.added })
    const secretDiff = diffExact(previous.secrets.map((secret) => secret.masked), next.secrets.map((secret) => secret.masked))
    if (secretDiff.added.length) groups.push({ type: 'secrets', summary: `${next.packageName}: new secret-shaped strings, shown masked`, before: [], after: next.secrets })
    const tracked = await this.store.apps.byPackage(workspace.id, packageName)
    for (const group of groups) {
      const change = await this.addChange(workspace.id, 'app', tracked?.id ?? next.id, group.type, group.summary, group.before, group.after, appSeverity(group.type))
      await this.deliver(workspace, change, packageName, null)
    }
    if (tracked && endpointDiff.removed.length) await this.noteRemovedEndpoints(workspace, tracked, next, endpointDiff.removed)
  }

  /** A linked watch whose endpoint the new build no longer calls gets its own change (high), once per analysis. */
  private async noteRemovedEndpoints(workspace: Workspace, app: TrackedApp, next: Analysis, removed: string[]): Promise<void> {
    for (const watch of await this.store.watches.list(workspace.id)) {
      if (watch.appId !== app.id) continue
      const endpoint = removed.find((item) => watchCallsEndpoint(watch, item))
      if (!endpoint) continue
      const summary = `${watch.name}: the new build (${app.packageName} ${next.version}) no longer calls this endpoint`
      const change = await this.addChange(workspace.id, 'watch', watch.id, 'watch-endpoint-removed', summary, endpoint, null, watchSeverity({ type: 'watch-endpoint-removed' }))
      await this.deliver(workspace, change, watch.name, watch.id)
    }
  }

  private sdksOf(analysis: Analysis, fingerprints: SdkRule[]): string[] {
    return matchSdks(fingerprints, analysis.hosts, analysis.packageHits)
  }

  private publicAnalysis(analysis: Analysis, fingerprints: SdkRule[]) {
    return { ...analysis, sdks: this.sdksOf(analysis, fingerprints), secrets: analysis.secrets }
  }

  private async pruneRuns(now: number): Promise<void> {
    for (const workspace of await this.store.workspaces.all()) {
      const view = foldBilling(await this.store.notices.list(workspace.id), now)
      const cutoff = now - (await this.limitsOf(view.plan)).historyDays * 86_400_000
      await this.store.runs.prune(workspace.id, cutoff)
      await this.pruneSnapshots(workspace.id, cutoff)
    }
  }

  /** Snapshots past the plan's history go, except each watch's baseline and latest. Their R2 objects go with them. */
  private async pruneSnapshots(workspaceId: string, cutoff: number): Promise<void> {
    const old = await this.store.watchSnapshots.olderThan(workspaceId, cutoff)
    const byWatch = new Map<string, WatchSnapshot[]>()
    for (const snapshot of old) byWatch.set(snapshot.watchId, [...(byWatch.get(snapshot.watchId) ?? []), snapshot])
    for (const [watchId, snapshots] of byWatch) {
      const watch = await this.store.watches.get(workspaceId, watchId)
      const latest = await this.store.watchSnapshots.latest(workspaceId, watchId)
      // Runs still inside the history keep their snapshot, so a run's snapshotId always opens. A watch already gone keeps nothing.
      const used = new Set(watch ? await this.store.runs.snapshotIds(workspaceId, watchId) : [])
      const doomed = snapshots.filter((snapshot) => !watch || (snapshot.id !== watch.baselineSnapshotId && snapshot.id !== latest?.id && !used.has(snapshot.id)))
      if (!doomed.length) continue
      await this.store.watchSnapshots.remove(workspaceId, watchId, doomed.map((snapshot) => snapshot.id))
      for (const key of new Set(doomed.map((snapshot) => snapshot.r2Key).filter((key): key is string => !!key))) {
        // The same body can come back (A, B, A): the object stays while a kept snapshot points at it.
        if (this.bucket && !(await this.store.watchSnapshots.countKey(workspaceId, watchId, key))) await this.bucket.delete(key)
      }
    }
  }
}

/** A UI snapshot row as the API shows it: without its R2 key. */
function publicUiSnapshot(row: UiSnapshotRow) {
  const { r2Key: _key, workspaceId: _workspace, ...rest } = row
  return rest
}

function emailOf(input: unknown): string {
  const email = typeof input === 'string' ? input.trim().toLowerCase() : ''
  if (!email || email.length > 254 || !EMAIL.test(email)) throw new CloudError(400, 'email', 'Enter a valid email address.')
  return email
}

/**
 * A path on this site to land on after sign-in, or /dashboard. Control characters are refused (the URL
 * parser drops tab, CR and LF, so `/\t/evil.example` would become `//evil.example`), and so is anything that
 * resolves off-site, checked again on the string returned (`/.//evil.example` normalises to `//evil.example`).
 */
export function safeNext(input: unknown): string {
  if (typeof input !== 'string' || input.length > 200 || !input.startsWith('/') || input.startsWith('//') || input.includes('\\')) return '/dashboard'
  if (/[\u0000-\u001f\u007f]/.test(input)) return '/dashboard'
  const base = 'https://next.invalid'
  const resolved = new URL(input, base)
  if (resolved.origin !== base) return '/dashboard'
  const out = `${resolved.pathname}${resolved.search}${resolved.hash}`
  if (out.startsWith('//') || out.includes('\\') || new URL(out, base).origin !== base) return '/dashboard'
  return out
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

/** The link the person opens. The token and `next` are in the fragment, which no server or log sees. */
function magicLinkUrl(origin: string, token: string, next: string): string {
  const fragment = new URLSearchParams({ token })
  if (next !== '/dashboard') fragment.set('next', next)
  return `${origin}/auth/magic#${fragment.toString()}`
}

/** Sideglass's own tokens: workspace API tokens and desktop sessions. Everything else is thecurio-auth's. */
function isLocalToken(token: string): boolean {
  return token.startsWith('sg_live_') || token.startsWith('sg_sess_')
}

function newSessionToken(): string {
  return `sg_sess_${randomToken(32)}`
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

/** True when a status moved between 2xx and 4xx/5xx, the move severity.ts calls high. */
function movedClass(before: number | null, after: number | null): boolean {
  const kind = (status: number | null) => (status === null ? null : status >= 200 && status < 300 ? 'ok' : status >= 400 ? 'error' : null)
  return !!kind(before) && !!kind(after) && kind(before) !== kind(after)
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

const DAY_MS = 86_400_000

function isTestSend(send: AlertSend): boolean {
  return send.subjectId === `test:${send.channelId}`
}

/** A webhook URL is a credential. Show its host and the start of the path only. */
export function maskedTarget(channel: Pick<AlertChannel, 'kind' | 'target'>): string {
  if (channel.kind === 'email') return channel.target
  try {
    const url = new URL(channel.target)
    return `${url.host}${url.pathname.slice(0, 12)}…`
  } catch {
    return '…'
  }
}

/**
 * Newest first, one page. `before` is the `next` of the page before (`<at>_<id>`), so changes made in the
 * same millisecond are not skipped. The feed and the app timeline page the same way.
 */
function pageOf(changes: ChangeEvent[], input: { before?: string; limit?: number }): { page: ChangeEvent[]; next: string | null } {
  const limit = Number.isInteger(input.limit) && input.limit! > 0 ? Math.min(input.limit!, 100) : 50
  const cursor = /^(\d+)_(.+)$/.exec(input.before ?? '')
  const all = [...changes]
    .sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
    .filter((change) => !cursor || change.at < Number(cursor[1]) || (change.at === Number(cursor[1]) && change.id < cursor[2]))
  const page = all.slice(0, limit)
  const last = page.at(-1)
  return { page, next: last && all.length > limit ? `${last.at}_${last.id}` : null }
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

/** Digest sentences under one app's package, or `null` for watches not linked to an app. */
export interface DigestGroup {
  title: string | null
  sentences: DigestSentence[]
}

/**
 * The digest's sentences grouped by app: a sentence goes under the app of its first change. Groups with a
 * high-severity change come first, and inside a group the sentences about high changes lead. Otherwise the
 * order the sentences came in is kept.
 */
export function groupDigest(events: { id: string; severity: Severity; group: string | null }[], sentences: DigestSentence[]): DigestGroup[] {
  const byId = new Map(events.map((event) => [event.id, event]))
  const rank = (sentence: DigestSentence) => Math.max(-1, ...sentence.eventIds.map((id) => SEVERITIES.indexOf(byId.get(id)?.severity ?? 'low')))
  const groups: (DigestGroup & { rank: number; order: number })[] = []
  for (const sentence of sentences) {
    const title = byId.get(sentence.eventIds[0] ?? '')?.group ?? null
    let group = groups.find((item) => item.title === title)
    if (!group) groups.push((group = { title, sentences: [], rank: -1, order: groups.length }))
    group.sentences.push(sentence)
    group.rank = Math.max(group.rank, rank(sentence))
  }
  return groups
    .sort((a, b) => b.rank - a.rank || a.order - b.order)
    .map((group) => ({ title: group.title, sentences: group.sentences.map((sentence, index) => ({ sentence, index })).sort((a, b) => rank(b.sentence) - rank(a.sentence) || a.index - b.index).map((item) => item.sentence) }))
}

function renderDigest(origin: string, groups: DigestGroup[]): string {
  const sentences = groups.flatMap((group) => group.sentences)
  if (sentences.length === 1 && sentences[0].eventIds.length === 0) return sentences[0].text
  const render = (list: DigestSentence[]) =>
    list
      .map((sentence) => {
        const links = sentence.eventIds.map((id) => `${origin}/dashboard/changes/${id}`).join('\n')
        return `${sentence.text}\n${links}`
      })
      .join('\n\n')
  // No app in it: the plain list, as before apps were grouped.
  if (groups.every((group) => group.title === null)) return render(sentences)
  return groups.map((group) => `${group.title ?? 'Other watches'}\n\n${render(group.sentences)}`).join('\n\n')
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

function deletionScheduledText(origin: string, dueAt: number, subscriptionsEnding: number): string {
  const date = new Date(dueAt).toISOString().slice(0, 10)
  return [
    `You asked us to delete your Sideglass account. Its captures, watches, and reports will be deleted by ${date}, and we will email you when that is done.`,
    'Until then your watches, listing checks, and alerts are paused, and your API tokens no longer work.',
    subscriptionsEnding ? 'Your subscription will not renew, so you will not be charged again.' : '',
    `Changed your mind? Cancel the deletion before ${date} at ${origin}/dashboard.`,
    '',
  ]
    .filter((line, index, lines) => line || index === lines.length - 1)
    .join('\n')
}
