import type { PlanId } from './plans'
import type { Severity } from './severity'

export interface User {
  id: string
  /**
   * thecurio-auth's user id (UUIDv7, the same person in every KwikTwik app). Accounts are keyed on it.
   * Null only on rows made before sign-in moved to thecurio-auth; the first auth sign-in with that
   * verified email sets it.
   */
  authUserId: string | null
  email: string
  name: string | null
  createdAt: number
  /** The policy versions this person accepted last. */
  legal: { terms: string; privacy: string; aup: string; acceptedAt: number }
  /** Earlier acceptances, oldest first. Absent on accounts that never accepted a newer version. */
  legalHistory?: User['legal'][]
  deletion: { requestedAt: number; dueAt: number } | null
}

export interface Workspace {
  id: string
  name: string
  ownerId: string
  createdAt: number
  /** Plan last applied to pauses. The live plan is folded from billing notices. */
  appliedPlan: PlanId
  customerId: string | null
  customerEventAt: number
  subscriptionId: string | null
  wrappedKey: string
  suspendedAt: number | null
  suspendReason: string | null
  phonesStoppedAt: number | null
}

export interface Session {
  id: string
  userId: string
  workspaceId: string
  tokenHash: string
  createdAt: number
  expiresAt: number
  revokedAt: number | null
}

export interface DeviceGrant {
  id: string
  userCode: string
  deviceHash: string
  createdAt: number
  expiresAt: number
  intervalSeconds: number
  status: 'pending' | 'approved' | 'denied'
  userId: string | null
  workspaceId: string | null
  /** One-time session token, sealed with the workspace key, cleared when the device polls it. */
  sessionToken: string | null
}

export interface ApiToken {
  id: string
  workspaceId: string
  userId: string
  name: string
  prefix: string
  hash: string
  createdAt: number
  revokedAt: number | null
  lastUsedAt: number | null
}

export type BillingType = 'checkout.completed' | 'plan.changed' | 'subscription.canceled' | 'payment.failed' | 'payment.recovered'

export interface BillingNotice {
  eventId: string
  occurredAt: number
  workspaceId: string
  customerId: string | null
  subscriptionId: string | null
  type: BillingType
  plan: PlanId | null
  periodEnd: number | null
}

export interface TrackedApp {
  id: string
  workspaceId: string
  packageName: string
  playUrl: string
  createdAt: number
  paused: boolean
  pauseReason: string | null
  lastFetchedAt: number | null
  /** The last listing fetch that failed, shown on the app until a fetch succeeds. */
  lastError?: string | null
}

export interface Listing {
  version: string
  updatedAt: string | null
  changelog: string
  description: string
  rating: number | null
  screenshots: string[]
  price: string | null
  iapMin: string | null
  iapMax: string | null
}

export interface Snapshot {
  id: string
  appId: string
  workspaceId: string
  fetchedAt: number
  listing: Listing
}

export interface ChangeEvent {
  id: string
  workspaceId: string
  subject: 'app' | 'watch'
  subjectId: string
  at: number
  type: string
  summary: string
  before: unknown
  after: unknown
  /** From severity.ts when recorded. Rows from before severities read as `normal`. */
  severity: Severity
  /**
   * A watch change recorded within RELEASE_WINDOW_MS of its app's release: the id of that `version` change.
   * Null otherwise, and on rows from before releases were kept.
   */
  releaseChangeId?: string | null
}

export interface StoredHeader {
  name: string
  /** What the dashboard may show. Never the raw credential. */
  preview: string
  /** Set when the value is not a credential. */
  plain: string | null
  /** Set when the value is a credential, encrypted with the workspace key. */
  cipher: string | null
}

export interface Watch {
  id: string
  workspaceId: string
  name: string
  method: string
  url: string
  host: string
  headers: StoredHeader[]
  bodyCipher: string | null
  everySeconds: number
  ignoreKeys: string[]
  /** Managed exit country (ISO code) the watch calls from, or null for the Worker's own network. */
  country: string | null
  createdAt: number
  paused: boolean
  pauseReason: 'plan' | 'auth' | 'host' | 'user' | null
  pauseDetail: string | null
  authFails: number
  /** Runs in a row that got no answer or a 5xx. The third one alerts `watch-failing`, once per streak. */
  failStreak: number
  nextRunAt: number
  /** Where the watch calls from: `cloud` (Cloudflare) or `relay:<id>` (a relay that forwards through the phone's exit). */
  exit: string
  /** Diff paths that repeated. Three in a row means we suggest them as ignore keys. */
  streakPaths: string[] | null
  streak: number
  suggestIgnoreKeys: string[] | null
  suggestionSent: boolean
  /** Legacy: the previous response before snapshots. A run turns it into the baseline snapshot and clears it. */
  lastBodyCipher: string | null
  /** The snapshot Compare starts from (alerts diff against the previous snapshot). Never pruned while the watch exists. */
  baselineSnapshotId: string | null
  /** The tracked app this watch belongs to, in the same workspace. Set by a person or by `packageName` at creation, never guessed. */
  appId: string | null
}

/** One distinct response of a watch. The body is encrypted in R2 (r2Key), or in bodyCipher when no bucket is bound. */
export interface WatchSnapshot {
  id: string
  watchId: string
  workspaceId: string
  at: number
  sha256: string
  bytes: number
  status: number | null
  r2Key: string | null
  bodyCipher: string | null
}

export interface JsonChange {
  path: string
  old: unknown
  new: unknown
}

export type RunDiff = { kind: 'json'; changes: JsonChange[] } | { kind: 'text'; lines: string[] } | null

export interface WatchRun {
  id: string
  watchId: string
  workspaceId: string
  at: number
  status: number | null
  bytes: number
  error: string | null
  diff: RunDiff
  /** The exit the run left from: country, and the IP the relay saw. Null when it went out directly. */
  exit: { country: string; ip: string | null } | null
  /** The snapshot this run's response matched or created. Null for a run that got no usable response. */
  snapshotId: string | null
}

export interface AlertChannel {
  id: string
  workspaceId: string
  kind: 'email' | 'slack' | 'webhook'
  target: string
  createdAt: number
  /** The last send that failed. Cleared by the next send that works. */
  lastError?: string | null
  lastErrorAt?: number | null
  /** Webhooks only: the signing secret, encrypted with the workspace key. Null on a webhook added before signing; never sent to a client. */
  secretCipher?: string | null
}

export interface AlertRule {
  id: string
  workspaceId: string
  subject: 'watch' | 'app'
  subjectId: string
  changeTypes: string[]
  /** Minutes of the UTC day. The dashboard shows them in the browser's zone. */
  quietStart: number | null
  quietEnd: number | null
  maxPerHour: number
  /** Changes below this are not sent. `low` (every change) on rules from before severities. */
  minSeverity: Severity
  /** Where alerts go. Empty: every channel. An id whose channel was removed is ignored. */
  channelIds: string[]
  /** Where high-severity alerts go instead of `channelIds`. Empty: the same as the rest. */
  highChannelIds: string[]
}

export interface AlertSend {
  id: string
  workspaceId: string
  channelId: string
  watchId: string | null
  /** The watch or app the alert was about, so app alerts count against the hourly cap too. */
  subjectId?: string | null
  /** The change the alert was about. Null for tests and sends from before it was kept. */
  changeId?: string | null
  at: number
  text: string
}

export interface HeldAlert {
  id: string
  workspaceId: string
  channelId: string
  watchId: string | null
  /** The watch or app, written on the send so a held alert counts against the hourly cap. */
  subjectId: string | null
  /** The change to render when the alert goes out. Null on rows from before it was kept: then `text` goes. */
  changeId: string | null
  at: number
  notBefore: number
  text: string
}

export interface SecretView {
  kind: string
  file: string
  masked: string
}

/** Stored analysis. SDKs are computed on read from the fingerprint list, so the list can change without a deploy. */
export interface Analysis {
  id: string
  workspaceId: string
  packageName: string
  version: string
  at: number
  fileNames: string[]
  hosts: string[]
  paths: string[]
  permissions: string[]
  exported: string[]
  packageHits: string[]
  flags: string[]
  strings: string[]
  secrets: SecretView[]
}

export type { SdkRule } from '../../src/main/version-diff'

export interface BlockHost {
  host: string
  note: string
  at: number
}

export interface BlockRequest {
  id: string
  host: string
  email: string
  note: string
  at: number
}

export interface CapacityChoice {
  workspaceId: string
  watchIds: string[]
  appIds: string[]
}

export interface DigestMark {
  workspaceId: string
  week: string
}

export interface HostHit {
  host: string
  at: number
}

export interface HostBackoff {
  host: string
  until: number
}

export interface ShareLink {
  id: string
  workspaceId: string
  title: string
  createdAt: number
  calls: { method: string; host: string; template: string }[]
}

/** One thing staff did through an admin route. Kept when the workspace is deleted. */
export interface AdminAction {
  id: string
  at: number
  /** Who did it, as they named themselves on the console or in `x-admin-actor`. */
  actor: string
  action: AdminActionKind
  workspaceId: string | null
  /** The reason, or what changed. Never a token or the search text. */
  detail: string
}

export type AdminActionKind = 'workspace.lookup' | 'workspace.suspend' | 'workspace.unsuspend' | 'plans.set' | 'fingerprints.set' | 'block.add' | 'block-requests.list'

/** One rented cloud phone (P4-01, P4-03). Its id is the `jti` of the tokens minted for it. */
export interface PhoneSession {
  id: string
  workspaceId: string
  /** Lab host id: its public origin. */
  host: string
  /** Slot on that host: the `n` in /d/<n>/. */
  slot: number
  openedAt: number
  /** The last signed heartbeat from the lab. Minutes are metered up to this. */
  lastBeatAt: number
  endedAt: number | null
  endReason: string | null
  /** The newest token's expiry. The lab stops the phone by then at the latest, so the slot is safe to give away after it. */
  leaseUntil: number
  /** When the lab reported the phone rebuilt (or the lease ran out and a cron noticed). Until then the slot is taken. */
  releasedAt: number | null
}

/** A stored UI snapshot (KWIK-1295): the row. The body is in R2 at `r2Key`, encrypted with the workspace key. */
export interface UiSnapshotRow {
  id: string
  workspaceId: string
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
  r2Key: string
  shots: string[]
}

/** A saved flow (P4-11). `secretsCipher` is the sealed secrets; it never leaves the service. */
export interface FlowRow {
  id: string
  workspaceId: string
  name: string
  packageName: string
  flow: unknown
  secretsCipher: string | null
  everyMinutes: number | null
  nextRunAt: number | null
  paused: boolean
  lastRunMinutes: number | null
  /** When a person confirmed they may run and record the app; a cloud run sends that confirmation with its snapshot. */
  rightsConfirmedAt: number | null
  createdAt: number
  updatedAt: number
}

export type FlowRunStatus = 'queued' | 'running' | 'passed' | 'failed'

export interface FlowRunRow {
  id: string
  workspaceId: string
  flowId: string
  status: FlowRunStatus
  queuedAt: number
  startedAt: number | null
  endedAt: number | null
  minutes: number
  snapshotId: string | null
  failedStep: number | null
  error: string | null
  failShot: string | null
  scheduled: boolean
  /** The phone session a lab runner opened for the run. Billing is that session's minutes, not the run's. */
  sessionId: string | null
}
