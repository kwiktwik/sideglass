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
  /** The tracked app this watch belongs to (KWIK-1292). */
  appId: string | null
}

/** One watch as its page reads it: the app it belongs to, and the apps it looks like it belongs to when it has none. */
export interface WatchPage extends Watch {
  app: { id: string; packageName: string } | null
  suggestedApps: { id: string; packageName: string }[]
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
  /** How much it matters (KWIK-1289). Changes from before severities read as normal. */
  severity?: Severity
  /** The release (an app's `version` change) a linked watch's change came within 72 hours of (KWIK-1292). */
  releaseChangeId?: string | null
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
  /** A webhook with a signing secret: its posts carry `x-sideglass-signature`. */
  signed: boolean
  createdAt: number
  lastError: string | null
  lastErrorAt: number | null
  lastSentAt: number | null
  lastTestAt: number | null
  sentLastHour: number
}

export type Severity = 'high' | 'normal' | 'low'

/** What a send or held alert was about. Null for tests, older sends, and changes since removed. */
export interface AlertAbout {
  id: string
  subject: 'watch' | 'app'
  subjectId: string
  type: string
  severity: Severity
}

/** One rule per watch or app; `subjectId: '*'` is the default for every watch or every app. Quiet hours are minutes of the UTC day. */
export interface AlertRule {
  id: string
  subject: 'watch' | 'app'
  subjectId: string
  changeTypes: string[]
  quietStart: number | null
  quietEnd: number | null
  maxPerHour: number
  minSeverity: Severity
  channelIds: string[]
  highChannelIds: string[]
}

/** What PUT /rules takes: quiet hours as UTC `HH:MM`, or null for none. */
export interface RuleInput {
  subject: 'watch' | 'app'
  subjectId: string
  changeTypes: string[]
  quietStart: string | null
  quietEnd: string | null
  maxPerHour: number
  minSeverity: Severity
  channelIds: string[]
  highChannelIds: string[]
}

export interface AlertsView {
  channels: ChannelView[]
  sends: { id: string; at: number; channelId: string; test: boolean; text: string; change: AlertAbout | null }[]
  /** Waiting for quiet hours to end, soonest first. */
  held: { id: string; at: number; notBefore: number; channelId: string; text: string; change: AlertAbout | null }[]
  rules: AlertRule[]
  watches: { id: string; name: string }[]
  apps: { id: string; packageName: string }[]
  changeTypes: { watch: string[]; app: string[] }
}

export interface Token {
  id: string
  name: string
  prefix: string
  createdAt: number
  revokedAt: number | null
  lastUsedAt: number | null
}

export interface TrackedApp {
  id: string
  packageName: string
  playUrl: string
  paused: boolean
  pauseReason: string | null
  lastFetchedAt: number | null
  lastError?: string | null
}

/** One row of the Apps screen. */
export interface AppSummary extends TrackedApp {
  version: string | null
  linkedWatches: number
  /** The app's and its linked watches' changes in the last 7 days. */
  changesWeek: number
  newestChange: { id: string; subject: 'watch' | 'app'; subjectId: string; at: number; type: string; summary: string; severity: Severity } | null
}

/** One entry of an app's timeline: a feed change, with the release it came after. */
export interface TimelineEntry extends FeedChange {
  release: { id: string; version: string; at: number } | null
  /** On a release (`version`): whether the desktop app analysed that version yet. */
  analysed?: boolean
}

export type TimelineShow = 'all' | 'app' | 'api' | 'high'

export interface AppTimeline {
  app: TrackedApp
  snapshots: { id: string; fetchedAt: number; listing: { version: string; rating: number | null; price: string | null } }[]
  watches: { id: string; name: string; method: string; url: string; host: string; paused: boolean; pauseReason: string | null; lastChange: { id: string; at: number; summary: string; severity: Severity } | null }[]
  suggestions: { id: string; name: string; method: string; url: string; host: string }[]
  timeline: { entries: TimelineEntry[]; next: string | null }
}

/** One stored UI snapshot (KWIK-1295): a run of one flow on one app version. The body and screenshots stay on the server. */
export interface UiSnapshotRow {
  id: string
  packageName: string
  appId: string | null
  versionName: string
  versionCode: number | null
  flowName: string
  flowSha256: string
  capturedAt: number
  receivedAt: number
  screenCount: number
  complete: boolean
  shots: string[]
}

export interface UiCall {
  method: string
  host: string
  template: string
}

export interface UiScreen {
  id: string
  activity: string
  label: string
  step: number
  shotSha256: string | null
  calls: UiCall[]
}

export interface UiStep {
  index: number
  do: string
  ok: boolean
  error?: string
}

export interface UiScreenRef {
  id: string
  activity: string
  label: string
  step: number
}

export interface UiScreenChange {
  before: UiScreenRef
  after: UiScreenRef
  similarity: number
  structureAdded: string[]
  structureRemoved: string[]
  textChanges: { element: string; before: string; after: string }[]
  clickableAdded: string[]
  clickableRemoved: string[]
  shotChanged: boolean
  orderChanged: boolean
  callsAdded: string[]
  callsRemoved: string[]
}

/** diffUiSnapshots from src/main/ui-snapshot.ts, as the compare returns it. */
export interface UiDiff {
  changed: boolean
  incomplete: { before: boolean; after: boolean }
  comparedUpToStep: number | null
  failedSteps: { before?: UiStep; after?: UiStep }
  screens: { added: UiScreenRef[]; removed: UiScreenRef[]; changed: UiScreenChange[]; unchanged: number }
  edges: { added: string[]; removed: string[] }
  notifications: { added: string[]; removed: string[] }
  summary: string[]
}

/** A linked watch whose request a screen of the newer run calls. */
export interface UiLinkedWatch {
  id: string
  name: string
  method: string
  url: string
  lastChange: { id: string; at: number; summary: string; severity: Severity } | null
}

export interface UiComparison {
  from: UiSnapshotRow & { steps: UiStep[]; screens: UiScreen[] }
  to: UiSnapshotRow & { steps: UiStep[]; screens: UiScreen[] }
  diff: UiDiff
  /** By the newer run's screen id. */
  watches: Record<string, UiLinkedWatch[]>
}

/** A screenshot, served only to this workspace through the snapshot that names it. */
export const uiShotUrl = (snapshotId: string, sha256: string) => `${WS}/ui-snapshots/${encodeURIComponent(snapshotId)}/shots/${encodeURIComponent(sha256)}`

export interface AgentRunSummary {
  id: string
  startedAt: number
  status: 'running' | 'ended'
  endedAt: number | null
  endReason: string | null
  minutes: number
  calls: number
  failed: number
  shareUrl: string | null
}

export interface AgentRunDetail extends AgentRunSummary {
  events: { seq: number; at: number; tool: string; args?: string; ok: boolean; summary: string; shotId: string | null }[]
  files: { id: string; kind: 'screenshot' | 'video' | 'capture'; name: string; contentType: string; bytes: number; at: number; url: string }[]
}

export const api = {
  me: () => request<Me>('/v1/me'),
  agentRuns: () => request<{ runs: AgentRunSummary[] }>(`${WS}/runs`),
  agentRun: (id: string) => request<AgentRunDetail>(`${WS}/runs/${encodeURIComponent(id)}`),
  shareAgentRun: (id: string, on: boolean) => request<AgentRunSummary>(`${WS}/runs/${encodeURIComponent(id)}/share`, { method: on ? 'POST' : 'DELETE' }),
  overview: () => request<Overview>(`${WS}/overview`),
  board: () => request<{ watches: WatchSummary[] }>(`${WS}/board`),
  watch: (id: string) => request<WatchPage>(`${WS}/watches/${encodeURIComponent(id)}`),
  setWatchApp: (id: string, appId: string | null) => request<WatchPage>(`${WS}/watches/${encodeURIComponent(id)}/app`, { method: 'PUT', body: { appId } }),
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
  apps: () => request<{ apps: AppSummary[] }>(`${WS}/apps`),
  addApp: (link: string) => request<{ id: string; packageName: string }>(`${WS}/apps`, { method: 'POST', body: { link } }),
  app: (id: string, query: { show?: TimelineShow; before?: string } = {}) => {
    const params = new URLSearchParams()
    if (query.show && query.show !== 'all') params.set('show', query.show)
    if (query.before) params.set('before', query.before)
    const search = params.toString()
    return request<AppTimeline>(`${WS}/apps/${encodeURIComponent(id)}${search ? `?${search}` : ''}`)
  },
  uiSnapshots: (packageName: string) => request<{ snapshots: UiSnapshotRow[] }>(`${WS}/ui-snapshots?${new URLSearchParams({ package: packageName })}`),
  uiCompare: (from: string, to: string) => request<UiComparison>(`${WS}/ui-snapshots/compare?${new URLSearchParams({ from, to })}`),
  alerts: () => request<AlertsView>(`${WS}/alerts`),
  /** `secret` comes back for a webhook, this once. */
  addChannel: (kind: string, target: string) => request<{ id: string; secret?: string }>(`${WS}/channels`, { method: 'POST', body: { kind, target } }),
  /** A new signing secret for a webhook, shown once. The old one stops working. */
  rotateChannelSecret: (id: string) => request<{ id: string; secret: string }>(`${WS}/channels/${encodeURIComponent(id)}/secret`, { method: 'POST', body: {} }),
  testChannel: (id: string) => request<{ sent: true }>(`${WS}/channels/${encodeURIComponent(id)}/test`, { method: 'POST', body: {} }),
  putRule: (rule: RuleInput) => request<AlertRule>(`${WS}/rules`, { method: 'PUT', body: rule }),
  removeRule: (id: string) => request<{ removed: true }>(`${WS}/rules/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  removeChannel: (id: string) => request<{ removed: true }>(`${WS}/channels/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  tokens: () => request<{ tokens: Token[] }>(`${WS}/tokens`),
  createToken: (name: string) => request<{ id: string; token: string }>(`${WS}/tokens`, { method: 'POST', body: { name } }),
  revokeToken: (id: string) => request<{ revoked: true }>(`${WS}/tokens/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  requestDeletion: () => request<{ dueAt: number }>('/v1/account/deletion', { method: 'POST', body: {} }),
  cancelDeletion: () => request<{ cancelled: true }>('/v1/account/deletion', { method: 'DELETE' }),
  acceptLegal: (legal: { terms: string; privacy: string; aup: string } | undefined) => request<{ legalOutdated: string[] }>('/v1/account/legal', { method: 'POST', body: { legal } }),
}
