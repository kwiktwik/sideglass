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
export const PATHS = { code: '/v1/oauth/device/code', token: '/v1/oauth/token', revoke: '/v1/oauth/revoke' } as const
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
}

interface StoredAccount {
  token?: string
  /** Tokens signed out while the server could not be reached; revoked on the next launch. */
  revoke?: string[]
  encrypted?: boolean
  user?: AccountUser
  workspace?: AccountWorkspace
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

export function loadAccount(file: string, cipher: TokenCipher): { session: Session | null; revoke: string[] } {
  if (!existsSync(file)) return { session: null, revoke: [] }
  try {
    const stored = JSON.parse(readFileSync(file, 'utf8')) as StoredAccount
    const open = (value: unknown) => (typeof value === 'string' && value ? (stored.encrypted ? cipher.decrypt(value) : value) : null)
    const token = open(stored.token)
    const user = stored.user && typeof stored.user.email === 'string' ? stored.user : null
    const revoke = Array.isArray(stored.revoke) ? stored.revoke.map(open).filter((t): t is string => Boolean(t)) : []
    return { session: token && user ? { token, user, ...(stored.workspace ? { workspace: stored.workspace } : {}) } : null, revoke }
  } catch {
    // Unreadable (or encrypted on another computer): as good as signed out.
    return { session: null, revoke: [] }
  }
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
    ...(session ? { token: seal(session.token), user: session.user, ...(session.workspace ? { workspace: session.workspace } : {}) } : {}),
    ...(revoke.length ? { revoke: revoke.map(seal) } : {}),
  }
  writeFileSync(file, JSON.stringify(stored, null, 2), { mode: 0o600 })
}

// ---------------------------------------------------------------------------------------------
// Wire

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
    throw new Error(`Could not reach Sideglass Cloud: ${(error as Error).message}`)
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

/** RFC 7009. An unknown or already revoked token answers 200 too, so only reaching the server matters. */
export async function revokeToken(origin: string, token: string, fetcher: Fetch = fetch): Promise<void> {
  const { status } = await post(fetcher, `${origin}${PATHS.revoke}`, { token, token_type_hint: 'access_token', client_id: CLIENT_ID })
  if (status >= 500 || status === 429) throw new Error(`Sideglass Cloud answered ${status}`)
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
  private waiting: Waiting | null = null
  private generation = 0
  private error: string | undefined
  private readonly fetcher: Fetch
  private readonly now: () => number
  private readonly sleep: (ms: number) => Promise<void>
  readonly handlers: Record<string, (...args: any[]) => unknown>

  constructor(private readonly deps: AccountDeps) {
    this.fetcher = deps.fetch ?? fetch
    this.now = deps.now ?? Date.now
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
    if (deps.origin) {
      const loaded = loadAccount(deps.file, deps.cipher)
      this.session = loaded.session
      this.pendingRevoke = loaded.revoke
    }
    this.handlers = {
      'account:state': () => this.state(),
      'account:sign-in': () => this.signIn(),
      'account:open': () => this.reopen(),
      'account:cancel': () => this.cancel(),
      'account:sign-out': () => this.signOut(),
    }
  }

  /** The bearer token for cloud calls. Null when signed out. Never sent to the window. */
  get token(): string | null {
    return this.session?.token ?? null
  }

  /** Retries revokes left over from an offline sign-out. Quiet: the user already signed out. */
  async start(): Promise<void> {
    if (!this.deps.origin || !this.pendingRevoke.length) return
    const left = await this.revokeAll(this.deps.origin, this.pendingRevoke)
    if (left.length) this.deps.log(`Account: could not revoke ${left.length} earlier token(s) yet`)
    else this.deps.log('Account: revoked the token from an earlier sign-out')
  }

  /** Revokes each token; returns the ones the server could not be reached for, and saves that list. */
  private async revokeAll(origin: string, tokens: readonly string[]): Promise<string[]> {
    const left: string[] = []
    for (const token of tokens) {
      try {
        await revokeToken(origin, token, this.fetcher)
      } catch {
        left.push(token)
      }
    }
    this.pendingRevoke = left
    saveAccount(this.deps.file, this.deps.cipher, this.session, left)
    return left
  }

  state(): AccountState {
    const origin = this.deps.origin
    if (!origin) return { available: false }
    const status = this.session ? 'signed-in' : this.waiting ? 'waiting' : 'signed-out'
    return {
      available: true,
      status,
      cloud: origin,
      ...(this.waiting ? { userCode: this.waiting.code.userCode, verificationUri: this.waiting.code.verificationUri } : {}),
      ...(this.session ? { user: this.session.user, ...(this.session.workspace ? { workspace: this.session.workspace } : {}) } : {}),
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
    this.waiting = { code, generation }
    const state = this.changed()
    await this.open(code)
    void this.poll(origin, this.waiting)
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
        const message = (error as Error).message
        // A dropped connection is not an answer: keep waiting until the code expires.
        if (message.startsWith('Could not reach')) continue
        this.finish(waiting, null, message)
        return
      }
      if (!current()) {
        // Cancelled while the request was out, and it came back with a token: do not keep it.
        if (result.kind === 'done') void revokeToken(origin, result.session.token, this.fetcher).catch(() => undefined)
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
      saveAccount(this.deps.file, this.deps.cipher, session, this.pendingRevoke)
      this.deps.log(`Account: signed in${session.workspace ? ` to workspace ${session.workspace.id}` : ''}`)
    }
    this.changed()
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
    this.generation++
    this.waiting = null
    this.error = undefined
    const token = this.session?.token
    this.session = null
    const tokens = token ? [...this.pendingRevoke, token] : this.pendingRevoke
    // On disk before the network call: a crash mid-revoke still never leaves a usable session.
    saveAccount(this.deps.file, this.deps.cipher, null, tokens)
    if (!tokens.length) return this.changed()
    const left = await this.revokeAll(origin, tokens)
    if (token && left.includes(token)) {
      this.error = 'Signed out on this computer. Sideglass Cloud could not be reached to revoke the token, so Sideglass will try again next time it opens.'
    }
    return this.changed()
  }
}
