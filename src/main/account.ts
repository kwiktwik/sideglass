import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { enforcePlanLimits } from '../../worker/src/billing-flag'
import { promptToShow, type PromptLimits, type UpgradePromptId } from './prompts'
import { watchPackageOf, watchRequestOf, type TokenCipher, type WatchOptions } from './watcher'
import type { Exchange } from './proxy'

/**
 * The desktop's Sideglass Cloud session. The token is stored in the OS keychain when it
 * exists, otherwise in a file only this user can read.
 * With no account file, nothing here contacts the network.
 */

export const CLOUD_DOMAIN_ORIGIN = 'https://sideglass.kwiktwik.com'

export function cloudOrigin(): string {
  // Sideglass Cloud, served by the sideglass-worker on its custom domain.
  return (process.env.SIDEGLASS_CLOUD_URL || CLOUD_DOMAIN_ORIGIN).replace(/\/+$/, '')
}

/** The worker's workers.dev address. Accounts signed in before the custom domain saved it. */
const WORKER_DEV_ORIGINS = ['https://sideglass-worker.kwiktwik-ai.workers.dev']

/** A saved account origin, with the old workers.dev address moved to the custom domain (same worker, same tokens). */
export function accountOrigin(origin: string | undefined): string | undefined {
  if (!origin) return origin
  const trimmed = origin.replace(/\/+$/, '')
  return WORKER_DEV_ORIGINS.includes(trimmed) ? CLOUD_DOMAIN_ORIGIN : trimmed
}

export interface AccountUsage {
  watches: number
  activeWatches: number
  trackedApps: number
  activeApps: number
}

export interface AccountLimits extends PromptLimits {
  watches: number
  trackedApps: number
  listing: 'daily' | 'weekly'
  historyDays: number
}

export interface AccountSnapshot {
  signedIn: boolean
  email: string
  workspaceId: string
  plan: string
  planName: string
  billingStatus: string
  usage: AccountUsage
  limits: AccountLimits
  pausedWatches: { id: string; name: string; reason: string }[]
  pausedApps: { id: string; packageName: string; reason: string | null }[]
  /** False while every paid feature is included. True when Free, Pro, and Team limits apply. */
  billingEnabled: boolean
  fetchedAt: number | null
  /** True when the window is showing the last entitlements we could fetch. */
  offline: boolean
  encrypted: boolean
}

/** Every cloud watch and tracked app, and how many of each the plan keeps active. Drives the "choose which stay active" picker. */
export interface AccountCapacity {
  limits: { watches: number; trackedApps: number }
  watches: { id: string; name: string; paused: boolean; pauseReason: string | null; pauseDetail: string }[]
  apps: { id: string; packageName: string; paused: boolean; pauseReason: string | null }[]
}

export interface DeviceSignIn {
  deviceCode: string
  userCode: string
  verificationUrl: string
  interval: number
}

interface StoredAccount {
  origin?: string
  email?: string
  workspaceId?: string
  token?: string
  encrypted?: boolean
  entitlements?: Omit<AccountSnapshot, 'signedIn' | 'email' | 'workspaceId' | 'fetchedAt' | 'offline' | 'encrypted'>
  fetchedAt?: number
}

const EMPTY_USAGE: AccountUsage = { watches: 0, activeWatches: 0, trackedApps: 0, activeApps: 0 }
const EMPTY_LIMITS: AccountLimits = { watches: 0, minIntervalSeconds: 3600, trackedApps: 0, phones: 0, shareLinks: false, listing: 'weekly', historyDays: 7 }

export function emptyAccount(encrypted: boolean): AccountSnapshot {
  return {
    signedIn: false,
    email: '',
    workspaceId: '',
    plan: '',
    planName: '',
    billingStatus: '',
    usage: EMPTY_USAGE,
    limits: EMPTY_LIMITS,
    pausedWatches: [],
    pausedApps: [],
    billingEnabled: enforcePlanLimits(),
    fetchedAt: null,
    offline: false,
    encrypted,
  }
}

export async function loadAccount(file: string, cipher: TokenCipher): Promise<{ token: string; stored: StoredAccount } | null> {
  if (!existsSync(file)) return null
  try {
    const stored = JSON.parse(readFileSync(file, 'utf8')) as StoredAccount
    if (!stored.token || !stored.email) return null
    stored.origin = accountOrigin(stored.origin)
    if (!stored.encrypted) return { token: stored.token, stored }
    const { text: token, reEncrypt } = await cipher.decrypt(stored.token)
    if (reEncrypt) {
      // Read with an old key or the sync API: save it with the current one. If that fails, the
      // token still works and the next read tries again.
      try {
        await saveAccount(file, cipher, { ...stored, token })
      } catch {
        // Keep the file as it was.
      }
    }
    return { token, stored }
  } catch {
    return null
  }
}

export const WATCHES_PATH = '/dashboard/watches'

/** The Cloud watches page (each watch, its response changes, and alert channels) on the signed-in account's cloud, or the default one. */
export async function cloudDashboardUrl(file: string, cipher: TokenCipher): Promise<string> {
  return `${(await loadAccount(file, cipher))?.stored.origin || cloudOrigin()}${WATCHES_PATH}`
}

/**
 * The URL the Watchers button opens. Signed in, it is a one-time link minted from the saved account
 * token, so the browser lands on the watches page already signed in as this account. Signed out, or
 * when the cloud cannot be reached, it is the plain page, which asks the browser to sign in.
 */
export async function openWatchesUrl(file: string, cipher: TokenCipher, fetcher: typeof fetch = fetch): Promise<string> {
  const loaded = await loadAccount(file, cipher)
  if (!loaded) return cloudDashboardUrl(file, cipher)
  const origin = loaded.stored.origin || cloudOrigin()
  try {
    const data = await cloudJson<{ url?: unknown }>(origin, '/v1/auth/web-link', loaded.token, { method: 'POST', body: JSON.stringify({ next: WATCHES_PATH }) }, fetcher)
    // Only follow a link back to the same cloud, never to a host the response names.
    if (typeof data.url === 'string' && new URL(data.url).origin === new URL(origin).origin) return data.url
  } catch {
    // Fall back to the plain page below.
  }
  return `${origin}${WATCHES_PATH}`
}

export async function saveAccount(file: string, cipher: TokenCipher, stored: StoredAccount & { token: string }): Promise<void> {
  mkdirSync(dirname(file), { recursive: true })
  const encrypted = await cipher.available()
  const written: StoredAccount = { ...stored, token: encrypted ? await cipher.encrypt(stored.token) : stored.token, encrypted }
  writeFileSync(file, JSON.stringify(written, null, 2), { mode: 0o600 })
}

export function clearAccount(file: string): void {
  rmSync(file, { force: true })
}

function snapshotFrom(stored: StoredAccount, encrypted: boolean, offline: boolean): AccountSnapshot {
  const entitlements = stored.entitlements
  return {
    signedIn: true,
    email: stored.email ?? '',
    workspaceId: stored.workspaceId ?? '',
    plan: entitlements?.plan ?? 'free',
    planName: entitlements?.planName ?? 'Free',
    billingStatus: entitlements?.billingStatus ?? '',
    usage: entitlements?.usage ?? EMPTY_USAGE,
    limits: entitlements?.limits ?? EMPTY_LIMITS,
    pausedWatches: entitlements?.pausedWatches ?? [],
    pausedApps: entitlements?.pausedApps ?? [],
    billingEnabled: entitlements?.billingEnabled ?? enforcePlanLimits(),
    fetchedAt: stored.fetchedAt ?? null,
    offline,
    encrypted,
  }
}

async function cloudFetch(origin: string, path: string, token: string, init: RequestInit, fetcher: typeof fetch): Promise<Response> {
  return fetcher(`${origin}${path}`, {
    ...init,
    headers: { ...(init.body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...(init.headers ?? {}) },
    redirect: 'error',
  })
}

async function cloudJson<T>(origin: string, path: string, token: string, init: RequestInit, fetcher: typeof fetch): Promise<T> {
  let response: Response
  try {
    response = await cloudFetch(origin, path, token, init, fetcher)
  } catch (error) {
    throw new Error(`Could not reach Sideglass Cloud: ${(error as Error).message}`)
  }
  const text = await response.text()
  let data: { error?: string } = {}
  try {
    data = text ? (JSON.parse(text) as { error?: string }) : {}
  } catch {
    // Not JSON.
  }
  if (!response.ok) throw new Error(data.error ?? `Sideglass Cloud answered ${response.status}`)
  return data as T
}

interface MeResponse {
  email: string
  workspaceId: string
  entitlements: {
    plan: string
    planName: string
    status: string
    limits: AccountLimits
    usage: AccountUsage
    billingEnabled?: boolean
    paused: { watches: { id: string; name: string; reason: string }[]; apps: { id: string; packageName: string; reason: string | null }[] }
  }
}

function storedFromMe(origin: string, token: string, me: MeResponse, fetchedAt: number): StoredAccount & { token: string } {
  return {
    origin,
    email: me.email,
    workspaceId: me.workspaceId,
    token,
    fetchedAt,
    entitlements: {
      plan: me.entitlements.plan,
      planName: me.entitlements.planName,
      billingStatus: me.entitlements.status,
      usage: me.entitlements.usage,
      limits: me.entitlements.limits,
      billingEnabled: me.entitlements.billingEnabled ?? enforcePlanLimits(),
      pausedWatches: me.entitlements.paused.watches,
      pausedApps: me.entitlements.paused.apps,
    },
  }
}

/** Opens the browser side of the device-code flow. The token is not stored until the user approves. */
export async function beginDeviceSignIn(origin: string, fetcher: typeof fetch = fetch): Promise<DeviceSignIn> {
  const data = await cloudJson<{ deviceCode: string; userCode: string; verificationUrl: string; interval: number }>(origin, '/v1/auth/device', '', { method: 'POST', body: '{}' }, fetcher)
  return { deviceCode: data.deviceCode, userCode: data.userCode, verificationUrl: data.verificationUrl, interval: data.interval }
}

/** One poll. Pending leaves the account file alone. Approved stores the token and the entitlements. */
export async function pollDeviceSignIn(file: string, cipher: TokenCipher, origin: string, deviceCode: string, fetcher: typeof fetch = fetch): Promise<AccountSnapshot | { pending: true }> {
  const data = await cloudJson<{ status: string; accessToken?: string }>(origin, '/v1/auth/device/token', '', { method: 'POST', body: JSON.stringify({ device_code: deviceCode }) }, fetcher)
  if (data.status !== 'approved' || !data.accessToken) return { pending: true }
  const me = await cloudJson<MeResponse>(origin, '/v1/me', data.accessToken, {}, fetcher)
  await saveAccount(file, cipher, storedFromMe(origin, data.accessToken, me, Date.now()))
  return readAccount(file, cipher, fetcher, { refresh: false })
}

/**
 * Deletes the local token either way, so sign-out works offline. Revokes it on the server when the network answers.
 */
export async function signOutAccount(file: string, cipher: TokenCipher, fetcher: typeof fetch = fetch): Promise<{ revoked: boolean }> {
  const loaded = await loadAccount(file, cipher)
  clearAccount(file)
  if (!loaded) return { revoked: true }
  try {
    await cloudJson(loaded.stored.origin || cloudOrigin(), '/v1/auth/sign-out', loaded.token, { method: 'POST', body: '{}' }, fetcher)
    return { revoked: true }
  } catch {
    return { revoked: false }
  }
}

/** The account panel. A failed refresh shows the last entitlements and when they were fetched. */
export async function readAccount(file: string, cipher: TokenCipher, fetcher: typeof fetch = fetch, options: { refresh?: boolean } = {}): Promise<AccountSnapshot> {
  const loaded = await loadAccount(file, cipher)
  const encrypted = await cipher.available()
  if (!loaded) return emptyAccount(encrypted)
  const cached = snapshotFrom(loaded.stored, loaded.stored.encrypted ?? encrypted, false)
  if (options.refresh === false) return cached
  try {
    const origin = loaded.stored.origin || cloudOrigin()
    const me = await cloudJson<MeResponse>(origin, '/v1/me', loaded.token, {}, fetcher)
    await saveAccount(file, cipher, storedFromMe(origin, loaded.token, me, Date.now()))
    return snapshotFrom(storedFromMe(origin, loaded.token, me, Date.now()), encrypted, false)
  } catch {
    return { ...cached, offline: true }
  }
}

export async function openPortal(file: string, cipher: TokenCipher, fetcher: typeof fetch = fetch): Promise<string> {
  const loaded = await loadAccount(file, cipher)
  if (!loaded) throw new Error('Sign in to Sideglass Cloud first.')
  const origin = loaded.stored.origin || cloudOrigin()
  const data = await cloudJson<{ url: string }>(origin, '/v1/workspaces/current/billing/portal', loaded.token, { method: 'POST', body: '{}' }, fetcher)
  return data.url
}

interface CapacityResponse {
  entitlements: { limits: { watches: number; trackedApps: number } }
  watches: { id: string; name: string; paused: boolean; pauseReason: string | null; pauseDetail: string }[]
  apps: { id: string; packageName: string; paused: boolean; pauseReason: string | null }[]
}

function capacityFrom(data: CapacityResponse): AccountCapacity {
  return {
    limits: { watches: data.entitlements.limits.watches, trackedApps: data.entitlements.limits.trackedApps },
    watches: data.watches.map((watch) => ({ id: watch.id, name: watch.name, paused: watch.paused, pauseReason: watch.pauseReason, pauseDetail: watch.pauseDetail })),
    apps: data.apps.map((app) => ({ id: app.id, packageName: app.packageName, paused: app.paused, pauseReason: app.pauseReason })),
  }
}

export async function readCapacity(file: string, cipher: TokenCipher, fetcher: typeof fetch = fetch): Promise<AccountCapacity> {
  const loaded = await loadAccount(file, cipher)
  if (!loaded) throw new Error('Sign in to Sideglass Cloud first.')
  const origin = loaded.stored.origin || cloudOrigin()
  return capacityFrom(await cloudJson<CapacityResponse>(origin, '/v1/workspaces/current/capacity', loaded.token, {}, fetcher))
}

/** Keeps the chosen watches and apps active and pauses the rest. The server refuses a choice over the plan's limits; nothing is deleted. */
export async function chooseActive(file: string, cipher: TokenCipher, choice: { watchIds: string[]; appIds: string[] }, fetcher: typeof fetch = fetch): Promise<AccountCapacity> {
  const loaded = await loadAccount(file, cipher)
  if (!loaded) throw new Error('Sign in to Sideglass Cloud first.')
  const origin = loaded.stored.origin || cloudOrigin()
  const data = await cloudJson<CapacityResponse>(origin, '/v1/workspaces/current/capacity', loaded.token, { method: 'POST', body: JSON.stringify(choice) }, fetcher)
  return capacityFrom(data)
}

export async function createCloudWatch(file: string, cipher: TokenCipher, exchange: Exchange, options: WatchOptions, fetcher: typeof fetch = fetch): Promise<{ id: string; name: string }> {
  const loaded = await loadAccount(file, cipher)
  if (!loaded) throw new Error('Sign in to Sideglass Cloud first.')
  const origin = loaded.stored.origin || cloudOrigin()
  const request = watchRequestOf(exchange)
  return cloudJson(origin, '/v1/workspaces/current/watches', loaded.token, {
    method: 'POST',
    body: JSON.stringify({ name: options.name, request, every: options.every, ignoreKeys: options.ignoreKeys, packageName: watchPackageOf(exchange) }),
  }, fetcher)
}

export async function createShareLink(file: string, cipher: TokenCipher, title: string, calls: { method: string; host: string; template: string }[], fetcher: typeof fetch = fetch): Promise<string> {
  const loaded = await loadAccount(file, cipher)
  if (!loaded) throw new Error('Sign in to Sideglass Cloud first.')
  const origin = loaded.stored.origin || cloudOrigin()
  const data = await cloudJson<{ url: string }>(origin, '/v1/workspaces/current/shares', loaded.token, { method: 'POST', body: JSON.stringify({ title, calls }) }, fetcher)
  return data.url
}

/** Saves a flow to the workspace (P4-11). The secret values are sealed there and never come back. */
export async function saveCloudFlow(file: string, cipher: TokenCipher, body: { name: string; flow: unknown; secrets: Record<string, string>; confirmedRight?: true }, fetcher: typeof fetch = fetch): Promise<{ id: string; name: string }> {
  const loaded = await loadAccount(file, cipher)
  if (!loaded) throw new Error('Sign in to Sideglass Cloud to save flows.')
  const origin = loaded.stored.origin || cloudOrigin()
  return cloudJson(origin, '/v1/workspaces/current/flows', loaded.token, { method: 'POST', body: JSON.stringify(body) }, fetcher)
}

export async function pushAnalysis(file: string, cipher: TokenCipher, body: unknown, fetcher: typeof fetch = fetch): Promise<{ id: string }> {
  const loaded = await loadAccount(file, cipher)
  if (!loaded) throw new Error('Sign in to Sideglass Cloud to keep this analysis.')
  const origin = loaded.stored.origin || cloudOrigin()
  return cloudJson(origin, '/v1/workspaces/current/analyses', loaded.token, { method: 'POST', body: JSON.stringify(body) }, fetcher)
}

export function loadDismissed(file: string): UpgradePromptId[] {
  if (!existsSync(file)) return []
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { dismissed?: unknown }
    return Array.isArray(parsed.dismissed) ? parsed.dismissed.filter((id): id is UpgradePromptId => id === 'watch' || id === 'phone' || id === 'share') : []
  } catch {
    return []
  }
}

export function dismissPrompt(file: string, id: UpgradePromptId): UpgradePromptId[] {
  const dismissed = [...new Set([...loadDismissed(file), id])]
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({ dismissed }, null, 2), { mode: 0o600 })
  return dismissed
}

export function visiblePrompts(file: string, limits: PromptLimits | null, billingEnabled = enforcePlanLimits()): { id: UpgradePromptId; sentence: string }[] {
  if (!billingEnabled) return []
  const dismissed = loadDismissed(file)
  return (['watch', 'phone', 'share'] as const)
    .map((id) => {
      const sentence = promptToShow(id, dismissed, limits)
      return sentence ? { id, sentence } : null
    })
    .filter((item): item is { id: UpgradePromptId; sentence: string } => item !== null)
}
