import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { TokenCipher } from './watcher'

/**
 * Sideglass Cloud sign-in (PRD P2-02), by the OAuth device-code flow (RFC 8628): Sideglass asks
 * the cloud for a code, opens the browser at the approval page, and polls until the user approves.
 * The token is kept like the watcher token: encrypted with the OS keychain (Electron safeStorage)
 * when it is available. Signing out deletes it here and revokes it on the server.
 *
 * Nothing local needs an account. Builds with no cloud URL have no sign-in at all, and every
 * failure here only changes what Settings shows. The wire contract is in docs/account.md.
 */

/** Sent as `client_id`. The cloud knows this public client; there is no client secret. */
export const CLIENT_ID = 'sideglass-desktop'
export const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code'
export const PATHS = {
  code: '/v1/oauth/device/code',
  token: '/v1/oauth/token',
  revoke: '/v1/oauth/revoke',
  entitlements: '/v1/entitlements',
} as const
/** Where Manage plan goes when the cloud names no page of its own. */
export const DEFAULT_MANAGE_PATH = '/billing'
/** Opening Settings again within this long reuses the plan already shown. */
const FRESH_MS = 30_000
/** RFC 8628 §3.2: when the server names no interval. */
const DEFAULT_INTERVAL_S = 5
/** RFC 8628 §3.5: `slow_down` adds this to the interval. */
const SLOW_DOWN_S = 5
/** A code that claims to live longer than this is cut short. */
const MAX_EXPIRES_S = 30 * 60

export interface AccountUser {
  email: string
  name?: string
}

export interface AccountWorkspace {
  id: string
  name: string
}

export type PlanStatus = 'active' | 'trialing' | 'past_due' | 'canceled'

/** One limit of the plan and how much of it the workspace uses. */
export interface PlanUsage {
  key: string
  /** In words, e.g. "Watches". */
  label: string
  used: number
  /** Null: no limit on this plan. */
  limit: number | null
}

/**
 * The workspace's plan, limits and usage (PRD P2-04), read only to draw Settings (P2-08). The
 * cloud enforces limits itself; nothing on this computer is ever gated by them.
 */
export interface Entitlements {
  plan: {
    id: string
    name: string
    status?: PlanStatus
    /** ISO dates from the cloud, when they apply. */
    renewsAt?: string
    endsAt?: string
    graceUntil?: string
  }
  usage: PlanUsage[]
  /** The cloud's plan and billing page, always on the cloud's own origin. */
  manageUrl: string
}

/** What the window may know: the token and the device code never go back to it. */
export type AccountState =
  | { available: false }
  | {
      available: true
      status: 'signed-out' | 'waiting' | 'signed-in'
      /** The cloud's origin, shown so the user knows where they sign in. */
      cloud: string
      /** While waiting: the code the browser page shows, to compare. */
      userCode?: string
      /** While waiting: the page to open again if the browser tab was closed. */
      verificationUri?: string
      user?: AccountUser
      workspace?: AccountWorkspace
      /** Signed in: the last plan Sideglass read, kept for when the cloud cannot be reached. */
      entitlements?: Entitlements
      /** When `entitlements` was read (ms since the epoch). */
      checkedAt?: number
      /** True while the plan is being read again. */
      refreshing?: boolean
      /** The last plan read failed (offline, say): `entitlements` is from `checkedAt`. */
      entitlementsError?: string
      /** False when the OS keychain is unavailable and the token is saved as plain text (mode 0600). */
      encrypted: boolean
      /** The last sign-in or sign-out problem, in words. */
      error?: string
    }

export interface DeviceCode {
  deviceCode: string
  userCode: string
  verificationUri: string
  /** The approval page with the code filled in, when the server gives one. */
  verificationUriComplete?: string
  expiresIn: number
  interval: number
}

export interface Session {
  token: string
  user: AccountUser
  workspace?: AccountWorkspace
  /** The last plan read and when; saved so Settings has something to show offline. */
  entitlements?: Entitlements
  checkedAt?: number
}

interface StoredAccount {
  token?: string
  /** Tokens signed out while the server could not be reached; revoked on the next launch. */
  revoke?: string[]
  encrypted?: boolean
  user?: AccountUser
  workspace?: AccountWorkspace
  entitlements?: Entitlements
  checkedAt?: number
}

type Fetch = typeof fetch

/** The cloud's origin: https only, or http on this computer for development. Null when not set. */
export function cloudOrigin(input: string | undefined): string | null {
  const text = (input ?? '').trim()
  if (!text) return null
  let parsed: URL
  try {
    parsed = new URL(text)
  } catch {
    return null
  }
  const local = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1'
  if (parsed.protocol !== 'https:' && !(local && parsed.protocol === 'http:')) return null
  return parsed.origin
}

// ---------------------------------------------------------------------------------------------
// Storage

/**
 * Reads account.json. A file that is not valid JSON loads as signed out. Throws when the keychain
 * cannot decrypt it, which happens before Electron is ready: the caller tries again later rather
 * than taking the user for signed out.
 */
export function loadAccount(file: string, cipher: TokenCipher): { session: Session | null; revoke: string[] } {
  if (!existsSync(file)) return { session: null, revoke: [] }
  let stored: StoredAccount
  try {
    stored = JSON.parse(readFileSync(file, 'utf8')) as StoredAccount
    if (!stored || typeof stored !== 'object') return { session: null, revoke: [] }
  } catch {
    return { session: null, revoke: [] }
  }
  const open = (value: unknown) => (typeof value === 'string' && value ? (stored.encrypted ? cipher.decrypt(value) : value) : null)
  const token = open(stored.token)
  const user = stored.user && typeof stored.user.email === 'string' ? stored.user : null
  const revoke = Array.isArray(stored.revoke) ? stored.revoke.map(open).filter((t): t is string => Boolean(t)) : []
  const plan = stored.entitlements && typeof stored.checkedAt === 'number' ? { entitlements: stored.entitlements, checkedAt: stored.checkedAt } : {}
  return { session: token && user ? { token, user, ...(stored.workspace ? { workspace: stored.workspace } : {}), ...plan } : null, revoke }
}

/** Saves the session and tokens still to revoke, or deletes the file when there is neither. */
export function saveAccount(file: string, cipher: TokenCipher, session: Session | null, revoke: readonly string[] = []): void {
  if (!session && !revoke.length) {
    rmSync(file, { force: true })
    return
  }
  mkdirSync(dirname(file), { recursive: true })
  const encrypted = cipher.available()
  const seal = (text: string) => (encrypted ? cipher.encrypt(text) : text)
  const stored: StoredAccount = {
    encrypted,
    ...(session
      ? {
          token: seal(session.token),
          user: session.user,
          ...(session.workspace ? { workspace: session.workspace } : {}),
          ...(session.entitlements && session.checkedAt !== undefined ? { entitlements: session.entitlements, checkedAt: session.checkedAt } : {}),
        }
      : {}),
    ...(revoke.length ? { revoke: revoke.map(seal) } : {}),
  }
  writeFileSync(file, JSON.stringify(stored, null, 2), { mode: 0o600 })
}

// ---------------------------------------------------------------------------------------------
// Wire

/** The request never got an answer (offline, DNS, timeout). Not a refusal: worth trying again. */
export class Unreachable extends Error {}

async function post(fetcher: Fetch, url: string, form: Record<string, string>): Promise<{ status: number; data: Record<string, unknown> }> {
  let response: Response
  try {
    response = await fetcher(url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams(form).toString(),
      // A redirect would carry the device code or token somewhere else.
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    })
  } catch (error) {
    throw new Unreachable(`Could not reach Sideglass Cloud: ${(error as Error).message}`)
  }
  const text = await response.text()
  let data: Record<string, unknown> = {}
  try {
    const parsed: unknown = text ? JSON.parse(text) : {}
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed as Record<string, unknown>
  } catch {
    // Not JSON: the status decides.
  }
  return { status: response.status, data }
}

const str = (value: unknown): string => (typeof value === 'string' ? value : '')

/** The approval page must be on the cloud's own origin: the browser opens it, and the user trusts it. */
function onOrigin(link: string, origin: string): string | null {
  try {
    const url = new URL(link)
    return url.origin === origin ? url.toString() : null
  } catch {
    return null
  }
}

export async function requestDeviceCode(origin: string, deviceName: string, fetcher: Fetch = fetch): Promise<DeviceCode> {
  const { status, data } = await post(fetcher, `${origin}${PATHS.code}`, { client_id: CLIENT_ID, device_name: deviceName })
  if (status !== 200) throw new Error(str(data.error_description) || `Sideglass Cloud answered ${status}`)
  const deviceCode = str(data.device_code)
  const userCode = str(data.user_code)
  const verificationUri = onOrigin(str(data.verification_uri), origin)
  const complete = data.verification_uri_complete ? onOrigin(str(data.verification_uri_complete), origin) : null
  const expiresIn = Number(data.expires_in)
  const interval = data.interval === undefined ? DEFAULT_INTERVAL_S : Number(data.interval)
  if (!deviceCode || !userCode || !verificationUri || !(expiresIn > 0) || !(interval > 0)) throw new Error('Sideglass Cloud sent a sign-in code Sideglass cannot use')
  return {
    deviceCode,
    userCode,
    verificationUri,
    ...(complete ? { verificationUriComplete: complete } : {}),
    expiresIn: Math.min(expiresIn, MAX_EXPIRES_S),
    interval: Math.min(Math.max(interval, 1), 60),
  }
}

export type PollResult = { kind: 'done'; session: Session } | { kind: 'pending' } | { kind: 'slow-down' }

/** One token request. Throws for answers that end the sign-in (denied, expired, broken). */
export async function pollToken(origin: string, deviceCode: string, fetcher: Fetch = fetch): Promise<PollResult> {
  const { status, data } = await post(fetcher, `${origin}${PATHS.token}`, { grant_type: DEVICE_GRANT, device_code: deviceCode, client_id: CLIENT_ID })
  if (status === 200) {
    const token = str(data.access_token)
    const raw = (data.user ?? {}) as Record<string, unknown>
    const email = str(raw.email)
    if (!token || str(data.token_type).toLowerCase() !== 'bearer' || !email) throw new Error('Sideglass Cloud sent a token Sideglass cannot use')
    const ws = (data.workspace ?? null) as Record<string, unknown> | null
    const workspace = ws && str(ws.id) ? { id: str(ws.id), name: str(ws.name) || str(ws.id) } : undefined
    const name = str(raw.name)
    return { kind: 'done', session: { token, user: { email, ...(name ? { name } : {}) }, ...(workspace ? { workspace } : {}) } }
  }
  switch (str(data.error)) {
    case 'authorization_pending':
      return { kind: 'pending' }
    case 'slow_down':
      return { kind: 'slow-down' }
    case 'access_denied':
      throw new Error('Sign-in was declined in the browser')
    case 'expired_token':
      throw new Error('The sign-in code expired. Try again.')
    default:
      throw new Error(str(data.error_description) || `Sideglass Cloud answered ${status}`)
  }
}

/**
 * RFC 7009. An unknown or already revoked token answers 200 too, so anything but 2xx means the
 * token may still work, and the caller keeps it to try again.
 */
export async function revokeToken(origin: string, token: string, fetcher: Fetch = fetch): Promise<void> {
  const { status } = await post(fetcher, `${origin}${PATHS.revoke}`, { token, token_type_hint: 'access_token', client_id: CLIENT_ID })
  if (status < 200 || status >= 300) throw new Error(`Sideglass Cloud answered ${status}`)
}

/** The cloud no longer accepts the token (revoked on the web, say): the sign-in is over. */
export class SignedOutError extends Error {}

const STATUSES: readonly PlanStatus[] = ['active', 'trialing', 'past_due', 'canceled']
const date = (value: unknown): string | undefined => (typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : undefined)

/** Reads the cloud's answer to `GET /v1/entitlements`; throws when it has no usable plan. */
export function parseEntitlements(data: Record<string, unknown>, origin: string): { entitlements: Entitlements; workspace?: AccountWorkspace } {
  const raw = (data.plan ?? {}) as Record<string, unknown>
  const id = str(raw.id)
  if (!id) throw new Error('Sideglass Cloud sent a plan Sideglass cannot read')
  const status = STATUSES.find((s) => s === raw.status)
  const renewsAt = date(raw.renews_at)
  const endsAt = date(raw.ends_at)
  const graceUntil = date(raw.grace_until)
  const usage: PlanUsage[] = []
  for (const item of Array.isArray(data.limits) ? data.limits : []) {
    const row = (item ?? {}) as Record<string, unknown>
    const key = str(row.key)
    const used = Number(row.used)
    const limit = row.limit === null || row.limit === undefined ? null : Number(row.limit)
    if (!key || !Number.isFinite(used) || used < 0 || (limit !== null && !(Number.isFinite(limit) && limit >= 0))) continue
    usage.push({ key, label: str(row.label) || key, used, limit })
  }
  const ws = (data.workspace ?? null) as Record<string, unknown> | null
  const workspace = ws && str(ws.id) ? { id: str(ws.id), name: str(ws.name) || str(ws.id) } : undefined
  return {
    entitlements: {
      plan: {
        id,
        name: str(raw.name) || id,
        ...(status ? { status } : {}),
        ...(renewsAt ? { renewsAt } : {}),
        ...(endsAt ? { endsAt } : {}),
        ...(graceUntil ? { graceUntil } : {}),
      },
      usage,
      // The browser opens this page: only ever the cloud's own.
      manageUrl: onOrigin(str(data.manage_url), origin) ?? `${origin}${DEFAULT_MANAGE_PATH}`,
    },
    ...(workspace ? { workspace } : {}),
  }
}

/** `GET /v1/entitlements` for the token's workspace. Throws `SignedOutError` on 401. */
export async function fetchEntitlements(
  origin: string,
  token: string,
  fetcher: Fetch = fetch,
): Promise<{ entitlements: Entitlements; workspace?: AccountWorkspace }> {
  let response: Response
  try {
    response = await fetcher(`${origin}${PATHS.entitlements}`, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      // A redirect would carry the token somewhere else.
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    })
  } catch (error) {
    throw new Unreachable(`Could not reach Sideglass Cloud: ${(error as Error).message}`)
  }
  if (response.status === 401) throw new SignedOutError('Sideglass Cloud ended this sign-in. Sign in again to see your plan.')
  if (response.status !== 200) throw new Error(`Sideglass Cloud answered ${response.status}`)
  let data: unknown
  try {
    data = await response.json()
  } catch {
    throw new Error('Sideglass Cloud sent a plan Sideglass cannot read')
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Sideglass Cloud sent a plan Sideglass cannot read')
  return parseEntitlements(data as Record<string, unknown>, origin)
}

// ---------------------------------------------------------------------------------------------
// The account, for the main process

export interface AccountDeps {
  /** Null when this build has no cloud: sign-in does not exist. */
  origin: string | null
  /** account.json in the app's data folder. */
  file: string
  cipher: TokenCipher
  /** Opens the approval page in the user's browser. */
  openExternal(url: string): Promise<unknown> | unknown
  /** Shown on the approval page so the user knows which computer asks, e.g. "Sideglass on MacBook". */
  deviceName: string
  send(channel: string, ...args: unknown[]): void
  log(line: string): void
  fetch?: Fetch
  /** Tests replace the clock and the wait. */
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

interface Waiting {
  code: DeviceCode
  /** Bumped by cancel or sign-out, so an old poll loop stops. */
  generation: number
}

export class Account {
  private session: Session | null = null
  private pendingRevoke: string[] = []
  /** account.json is read on first use after the app is ready: safeStorage cannot decrypt before. */
  private loaded = false
  private waiting: Waiting | null = null
  private generation = 0
  private error: string | undefined
  private refreshing: Promise<AccountState> | null = null
  private entitlementsError: string | undefined
  private readonly fetcher: Fetch
  private readonly now: () => number
  private readonly sleep: (ms: number) => Promise<void>
  readonly handlers: Record<string, (...args: any[]) => unknown>

  constructor(private readonly deps: AccountDeps) {
    this.fetcher = deps.fetch ?? fetch
    this.now = deps.now ?? Date.now
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
    this.handlers = {
      'account:state': () => this.state(),
      'account:sign-in': () => this.signIn(),
      'account:open': () => this.reopen(),
      'account:cancel': () => this.cancel(),
      'account:sign-out': () => this.signOut(),
      'account:refresh': (force?: unknown) => this.refresh(force === true),
      'account:manage': () => this.manage(),
    }
  }

  /** The bearer token for cloud calls. Null when signed out. Never sent to the window. */
  get token(): string | null {
    this.load()
    return this.session?.token ?? null
  }

  /**
   * Reads account.json once it can be decrypted. Until then (before Electron is ready) the
   * account looks signed out but nothing is written, so the file and its revoke list survive.
   */
  private load(): void {
    if (this.loaded || !this.deps.origin) return
    try {
      const stored = loadAccount(this.deps.file, this.deps.cipher)
      this.session = stored.session
      this.pendingRevoke = stored.revoke
      this.loaded = true
    } catch (error) {
      this.deps.log(`Account: could not read the saved sign-in yet: ${(error as Error).message}`)
    }
  }

  private save(): void {
    saveAccount(this.deps.file, this.deps.cipher, this.session, this.pendingRevoke)
  }

  /**
   * Call after the app is ready: loads the saved sign-in and retries revokes left over from an
   * offline sign-out. Quiet: the user already signed out.
   */
  async start(): Promise<void> {
    this.load()
    if (this.deps.origin && this.session) void this.refresh(true)
    if (!this.deps.origin || !this.loaded || !this.pendingRevoke.length) return
    const left = await this.revoke(this.deps.origin, [...this.pendingRevoke])
    if (left.length) this.deps.log(`Account: could not revoke ${left.length} earlier token(s) yet`)
    else this.deps.log('Account: revoked the token from an earlier sign-out')
  }

  /**
   * Revokes each token. Every token is on disk (encrypted) in the revoke list before its request
   * goes out and leaves the list only when the server confirms, so a failure or a crash is retried
   * on the next launch. Returns the tokens still to revoke.
   */
  private async revoke(origin: string, tokens: readonly string[]): Promise<string[]> {
    for (const token of tokens) if (!this.pendingRevoke.includes(token)) this.pendingRevoke.push(token)
    this.save()
    const left: string[] = []
    for (const token of tokens) {
      try {
        await revokeToken(origin, token, this.fetcher)
        this.pendingRevoke = this.pendingRevoke.filter((t) => t !== token)
      } catch {
        left.push(token)
      }
    }
    this.save()
    return left
  }

  state(): AccountState {
    const origin = this.deps.origin
    if (!origin) return { available: false }
    this.load()
    const status = this.session ? 'signed-in' : this.waiting ? 'waiting' : 'signed-out'
    return {
      available: true,
      status,
      cloud: origin,
      ...(this.waiting ? { userCode: this.waiting.code.userCode, verificationUri: this.waiting.code.verificationUri } : {}),
      ...(this.session
        ? {
            user: this.session.user,
            ...(this.session.workspace ? { workspace: this.session.workspace } : {}),
            ...(this.session.entitlements ? { entitlements: this.session.entitlements, checkedAt: this.session.checkedAt } : {}),
            ...(this.refreshing ? { refreshing: true } : {}),
            ...(this.entitlementsError ? { entitlementsError: this.entitlementsError } : {}),
          }
        : {}),
      encrypted: this.deps.cipher.available(),
      ...(this.error ? { error: this.error } : {}),
    }
  }

  private changed(): AccountState {
    const state = this.state()
    this.deps.send('account-state', state)
    return state
  }

  private requireOrigin(): string {
    if (!this.deps.origin) throw new Error('This build of Sideglass has no cloud sign-in')
    return this.deps.origin
  }

  /**
   * Gets a code, opens the browser and returns at once (status `waiting`). Polling goes on in the
   * background; the window hears `account-state` when it ends.
   */
  async signIn(): Promise<AccountState> {
    const origin = this.requireOrigin()
    this.load()
    if (this.session) return this.state()
    if (this.waiting) {
      await this.reopen()
      return this.state()
    }
    const generation = ++this.generation
    this.error = undefined
    let code: DeviceCode
    try {
      code = await requestDeviceCode(origin, this.deps.deviceName, this.fetcher)
    } catch (error) {
      if (generation === this.generation) this.error = (error as Error).message
      return this.changed()
    }
    if (generation !== this.generation) return this.state()
    const waiting: Waiting = { code, generation }
    this.waiting = waiting
    const state = this.changed()
    // Cancel can land while the browser opens (xdg-open can take a while): the poll then sees it
    // is no longer current and ends at once.
    if (generation === this.generation) await this.open(code)
    this.poll(origin, waiting).catch((error: Error) => this.deps.log(`Account: sign-in wait failed: ${error.message}`))
    return state
  }

  private async open(code: DeviceCode): Promise<void> {
    try {
      await this.deps.openExternal(code.verificationUriComplete ?? code.verificationUri)
    } catch (error) {
      // The code and page stay on screen to type by hand.
      this.deps.log(`Account: could not open the browser: ${(error as Error).message}`)
    }
  }

  /** Opens the approval page again, for a closed browser tab. */
  async reopen(): Promise<void> {
    if (this.waiting) await this.open(this.waiting.code)
  }

  /** Waits for the browser, at the server's pace, until approved, declined, expired or cancelled. */
  private async poll(origin: string, waiting: Waiting): Promise<void> {
    const deadline = this.now() + waiting.code.expiresIn * 1000
    let interval = waiting.code.interval
    const current = () => this.waiting === waiting && waiting.generation === this.generation
    while (current()) {
      await this.sleep(interval * 1000)
      if (!current()) return
      if (this.now() >= deadline) {
        this.finish(waiting, null, 'The sign-in code expired. Try again.')
        return
      }
      let result: PollResult
      try {
        result = await pollToken(origin, waiting.code.deviceCode, this.fetcher)
      } catch (error) {
        // A dropped connection is not an answer: keep waiting until the code expires.
        if (error instanceof Unreachable) continue
        this.finish(waiting, null, (error as Error).message)
        return
      }
      if (!current()) {
        // Cancelled while the request was out, and it came back with a token: do not keep it.
        // Through the revoke list, so a failed revoke is retried on the next launch.
        if (result.kind === 'done') await this.revoke(origin, [result.session.token])
        return
      }
      if (result.kind === 'slow-down') interval = Math.min(interval + SLOW_DOWN_S, 60)
      if (result.kind === 'done') {
        this.finish(waiting, result.session)
        return
      }
    }
  }

  private finish(waiting: Waiting, session: Session | null, error?: string): void {
    if (this.waiting !== waiting) return
    this.waiting = null
    this.error = error
    if (session) {
      this.session = session
      this.loaded = true
      this.save()
      this.deps.log(`Account: signed in${session.workspace ? ` to workspace ${session.workspace.id}` : ''}`)
    }
    this.changed()
    if (session) void this.refresh(true)
  }

  /**
   * Reads the plan, limits and usage again. Offline or failing, the last plan stays on screen
   * with its time. Unless forced, a plan read in the last 30 s is kept. A 401 means the cloud
   * ended this sign-in, so Sideglass forgets the token (there is nothing left to revoke).
   */
  refresh(force = false): Promise<AccountState> {
    this.load()
    const origin = this.deps.origin
    const session = this.session
    if (!origin || !session) return Promise.resolve(this.state())
    if (this.refreshing) return this.refreshing
    if (!force && session.checkedAt !== undefined && !this.entitlementsError && this.now() - session.checkedAt < FRESH_MS) {
      return Promise.resolve(this.state())
    }
    // Set before the first await finishes, so the check in `finally` sees this run.
    let run: Promise<AccountState> | null = null
    run = (async () => {
      let error: string | undefined
      try {
        const { entitlements, workspace } = await fetchEntitlements(origin, session.token, this.fetcher)
        if (this.session !== session) return this.state()
        this.session = { ...session, ...(workspace ? { workspace } : {}), entitlements, checkedAt: this.now() }
        this.save()
      } catch (e) {
        if (this.session !== session) return this.state()
        if (e instanceof SignedOutError) {
          this.session = null
          this.error = e.message
          this.save()
          this.deps.log('Account: the cloud no longer accepts this sign-in; signed out here')
        } else {
          error = (e as Error).message
        }
      } finally {
        if (this.refreshing === run) this.refreshing = null
      }
      this.entitlementsError = error
      return this.changed()
    })()
    this.refreshing = run
    this.changed()
    return run
  }

  /** Opens the cloud's plan and billing page in the browser. */
  async manage(): Promise<void> {
    const origin = this.requireOrigin()
    this.load()
    await this.deps.openExternal(this.session?.entitlements?.manageUrl ?? `${origin}${DEFAULT_MANAGE_PATH}`)
  }

  cancel(): AccountState {
    this.generation++
    this.waiting = null
    this.error = undefined
    return this.changed()
  }

  /**
   * Deletes the token here first, so sign-out always works offline, then revokes it on the
   * server. If the server cannot be reached, the token is kept (encrypted) only to revoke it on
   * the next launch; it is never used again.
   */
  async signOut(): Promise<AccountState> {
    const origin = this.requireOrigin()
    this.load()
    this.generation++
    this.waiting = null
    this.error = undefined
    const token = this.session?.token
    this.session = null
    this.entitlementsError = undefined
    const tokens = token ? [...this.pendingRevoke, token] : [...this.pendingRevoke]
    // revoke() saves first (session gone, token in the revoke list): a crash mid-revoke still
    // never leaves a usable session.
    if (!tokens.length) {
      this.save()
      return this.changed()
    }
    const left = await this.revoke(origin, tokens)
    if (token && left.includes(token)) {
      this.error = 'Signed out on this computer. Sideglass Cloud could not be reached to revoke the token, so Sideglass will try again next time it opens.'
    }
    return this.changed()
  }
}
