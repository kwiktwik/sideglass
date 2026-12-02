/**
 * The worker's /v1 JSON API, read with the session cookie. Types mirror what worker/src/service.ts returns;
 * only the fields the screens use are listed.
 */

const WS = '/v1/workspaces/current'

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code: string,
  ) {
    super(message)
  }
}

/** Signed out or the session ended: back to sign-in, returning here after. */
function signIn(): never {
  const next = location.pathname + location.search
  location.assign(`/login?next=${encodeURIComponent(next)}`)
  throw new ApiError(401, 'Sign in again.', 'auth')
}

export async function request<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  let response: Response
  try {
    response = await fetch(path, {
      method: init.method ?? 'GET',
      credentials: 'same-origin',
      headers: init.body === undefined ? { accept: 'application/json' } : { accept: 'application/json', 'content-type': 'application/json' },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    })
  } catch {
    throw new ApiError(0, 'Could not reach Sideglass Cloud. Check your connection.', 'network')
  }
  const body = (await response.json().catch(() => ({}))) as { error?: string; code?: string }
  if (response.status === 401) signIn()
  if (!response.ok) throw new ApiError(response.status, body.error ?? `Sideglass Cloud answered ${response.status}.`, body.code ?? 'error')
  return body as T
}

export interface Me {
  email: string
  name: string | null
  workspaceId: string
  legalOutdated: string[]
  deletionDueAt: number | null
  entitlements: Entitlements
}

export interface Entitlements {
  plan: string
  planName: string
  billingEnabled: boolean
  status: string
  periodEnd: number | null
  graceUntil: number | null
  suspended: boolean
  limits: { watches: number; trackedApps: number; historyDays: number; alertsPerHour: number; minIntervalSeconds: number }
  usage: { watches: number; activeWatches: number; trackedApps: number; activeApps: number }
  paused: { watches: { id: string; name: string; reason: string }[]; apps: { id: string; packageName: string; reason: string | null }[] }
}

export interface Overview {
  watches: { total: number; active: number; paused: number; failing: number }
  apps: { total: number; paused: number }
  changes: { day: number; week: number }
  alerts: { channels: number; failing: number; sentDay: number }
  lastChangeAt: number | null
  asOf: number
}

export interface Watch {
  id: string
  name: string
  method: string
  url: string
  host: string
  everySeconds: number
  /** Where the checks are sent from (KWIK-1130): `exit` is the stored value, `callsFrom` how to say it. */
  exit: string
  callsFrom: string
  ignoreKeys: string[]
  headers: { name: string; value: string }[]
  paused: boolean
  pauseReason: 'plan' | 'auth' | 'host' | 'user' | 'suspended' | null
  pauseDetail: string | null
  suggestIgnoreKeys: string[] | null
  createdAt: number
  nextRunAt: number
  /** The stored response Compare starts from (alerts diff against the previous snapshot) (KWIK-1132). Null until the first check after the exit moved. */
  baselineSnapshotId: string | null
}

export interface WatchSummary extends Watch {
  lastRun: { at: number; status: number | null; error: string | null } | null
  changes: number
  lastChangeAt: number | null
}

export interface JsonChange {
  path: string
  old: unknown
  new: unknown
}

export type RunDiff = { kind: 'json'; changes: JsonChange[] } | { kind: 'text'; lines: string[] } | null

export interface Run {
  id: string
  at: number
  status: number | null
  bytes: number
  error: string | null
  diff: RunDiff
  /** The stored response this check matched or made. Null when the check got no usable answer. */
  snapshotId: string | null
}

/** One distinct stored response of a watch (KWIK-1132). */
export interface Snapshot {
  id: string
  at: number
  sha256: string
  bytes: number
  status: number | null
}

/** Newest first. */
export interface SnapshotList {
  baselineSnapshotId: string | null
  latestSnapshotId: string | null
  snapshots: Snapshot[]
}

/** Two stored responses with credentials masked, and the diff between them (null when they match, ignored keys aside). */
export interface Comparison {
  baselineSnapshotId: string | null
  from: Snapshot & { body: string }
  to: Snapshot & { body: string }
  diff: RunDiff
}

export interface FeedChange {
  id: string
  subject: 'watch' | 'app'
  subjectId: string
  name: string | null
  /** The line under the name: the watch's request without its scheme, or "Play Store listing". */
  where: string | null
  at: number
  type: string
  summary: string
  json?: JsonChange[] | null
  lines?: string[] | null
  before?: unknown
  after?: unknown
}

export interface Feed {
  changes: FeedChange[]
  next: string | null
}

export interface ChannelView {
  id: string
  kind: 'email' | 'slack' | 'webhook'
  target: string
  createdAt: number
  lastError: string | null
  lastErrorAt: number | null
  lastSentAt: number | null
  lastTestAt: number | null
  sentLastHour: number
}

export interface AlertsView {
  channels: ChannelView[]
  sends: { id: string; at: number; channelId: string; test: boolean; text: string }[]
}

export interface Token {
  id: string
  name: string
  prefix: string
  createdAt: number
  revokedAt: number | null
  lastUsedAt: number | null
}

export interface AppTimeline {
  app: { id: string; packageName: string; playUrl: string; paused: boolean; pauseReason: string | null; lastFetchedAt: number | null; lastError?: string | null }
  snapshots: { id: string; fetchedAt: number; listing: { version: string; rating: number | null; price: string | null } }[]
}

export const api = {
  me: () => request<Me>('/v1/me'),
  overview: () => request<Overview>(`${WS}/overview`),
  board: () => request<{ watches: WatchSummary[] }>(`${WS}/board`),
  watch: (id: string) => request<Watch>(`${WS}/watches/${encodeURIComponent(id)}`),
  runs: (id: string) => request<{ runs: Run[] }>(`${WS}/watches/${encodeURIComponent(id)}/runs`),
  snapshots: (id: string) => request<SnapshotList>(`${WS}/watches/${encodeURIComponent(id)}/snapshots`),
  /** Empty ids leave the choice to the worker: the baseline against the latest. */
  compare: (id: string, from: string, to: string) => {
    const params = new URLSearchParams()
    if (from) params.set('from', from)
    if (to) params.set('to', to)
    const query = params.toString()
    return request<Comparison>(`${WS}/watches/${encodeURIComponent(id)}/compare${query ? `?${query}` : ''}`)
  },
  setBaseline: (id: string, snapshotId: string) => request<{ baselineSnapshotId: string }>(`${WS}/watches/${encodeURIComponent(id)}/baseline`, { method: 'POST', body: { snapshotId } }),
  resumeWatch: (id: string) => request<Watch>(`${WS}/watches/${encodeURIComponent(id)}/resume`, { method: 'POST', body: {} }),
  removeWatch: (id: string) => request<{ removed: true }>(`${WS}/watches/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  feed: (query: { subject?: string; id?: string; before?: string; limit?: number }) => {
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries(query)) if (value !== undefined && value !== '') params.set(key, String(value))
    return request<Feed>(`${WS}/feed?${params}`)
  },
  app: (id: string) => request<AppTimeline>(`${WS}/apps/${encodeURIComponent(id)}`),
  alerts: () => request<AlertsView>(`${WS}/alerts`),
  addChannel: (kind: string, target: string) => request<{ id: string }>(`${WS}/channels`, { method: 'POST', body: { kind, target } }),
  testChannel: (id: string) => request<{ sent: true }>(`${WS}/channels/${encodeURIComponent(id)}/test`, { method: 'POST', body: {} }),
  removeChannel: (id: string) => request<{ removed: true }>(`${WS}/channels/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  tokens: () => request<{ tokens: Token[] }>(`${WS}/tokens`),
  createToken: (name: string) => request<{ id: string; token: string }>(`${WS}/tokens`, { method: 'POST', body: { name } }),
  revokeToken: (id: string) => request<{ revoked: true }>(`${WS}/tokens/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  requestDeletion: () => request<{ dueAt: number }>('/v1/account/deletion', { method: 'POST', body: {} }),
  cancelDeletion: () => request<{ cancelled: true }>('/v1/account/deletion', { method: 'DELETE' }),
  acceptLegal: (legal: { terms: string; privacy: string; aup: string } | undefined) => request<{ legalOutdated: string[] }>('/v1/account/legal', { method: 'POST', body: { legal } }),
}
