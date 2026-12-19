import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'
import type {
  AdminActionKind,
  AlertRule,
  BillingType,
  DeviceGrant,
  Listing,
  RunDiff,
  SecretView,
  StoredHeader,
  WatchRun,
  User,
  Watch,
} from './model'
import type { PlanId } from './plans'
import type { Severity } from './severity'

/**
 * D1 tables. Column keys match the fields in model.ts, so a selected row is the model object.
 * Every tenant table carries workspace_id, and every tenant query in store.ts filters on it (X-01).
 * Change a table here, then run `pnpm --dir worker db:generate` to write the migration.
 */

const json = <T>(name: string) => text(name, { mode: 'json' }).$type<T>()
const bool = (name: string) => integer(name, { mode: 'boolean' })

// --- accounts and sign-in ---

export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  authUserId: text('auth_user_id').unique(),
  email: text('email').notNull().unique(),
  name: text('name'),
  createdAt: integer('created_at').notNull(),
  legal: json<User['legal']>('legal').notNull(),
  legalHistory: json<User['legal'][]>('legal_history'),
  deletionRequestedAt: integer('deletion_requested_at'),
  deletionDueAt: integer('deletion_due_at'),
}, (t) => [index('users_deletion_due').on(t.deletionDueAt)])

export const workspaces = sqliteTable('workspaces', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  ownerId: text('owner_id').notNull(),
  createdAt: integer('created_at').notNull(),
  appliedPlan: text('applied_plan').$type<PlanId>().notNull(),
  customerId: text('customer_id'),
  customerEventAt: integer('customer_event_at').notNull(),
  subscriptionId: text('subscription_id'),
  wrappedKey: text('wrapped_key').notNull(),
  suspendedAt: integer('suspended_at'),
  suspendReason: text('suspend_reason'),
  phonesStoppedAt: integer('phones_stopped_at'),
}, (t) => [index('workspaces_owner').on(t.ownerId), index('workspaces_customer').on(t.customerId), index('workspaces_subscription').on(t.subscriptionId)])

export const sessions = sqliteTable('sessions', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull(),
  workspaceId: text('workspace_id').notNull(),
  tokenHash: text('token_hash').notNull().unique(),
  createdAt: integer('created_at').notNull(),
  expiresAt: integer('expires_at').notNull(),
  revokedAt: integer('revoked_at'),
}, (t) => [index('sessions_user').on(t.userId)])

export const deviceGrants = sqliteTable('device_grants', {
  id: text('id').primaryKey(),
  userCode: text('user_code').notNull(),
  deviceHash: text('device_hash').notNull().unique(),
  createdAt: integer('created_at').notNull(),
  expiresAt: integer('expires_at').notNull(),
  intervalSeconds: integer('interval_seconds').notNull(),
  status: text('status').$type<DeviceGrant['status']>().notNull(),
  userId: text('user_id'),
  workspaceId: text('workspace_id'),
  sessionToken: text('session_token'),
}, (t) => [index('device_grants_code').on(t.userCode)])

export const apiTokens = sqliteTable('api_tokens', {
  id: text('id').primaryKey(),
  workspaceId: text('workspace_id').notNull(),
  userId: text('user_id').notNull(),
  name: text('name').notNull(),
  prefix: text('prefix').notNull(),
  hash: text('hash').notNull().unique(),
  createdAt: integer('created_at').notNull(),
  revokedAt: integer('revoked_at'),
  lastUsedAt: integer('last_used_at'),
}, (t) => [index('api_tokens_workspace').on(t.workspaceId)])

// --- billing ---

export const billingNotices = sqliteTable('billing_notices', {
  eventId: text('event_id').primaryKey(),
  occurredAt: integer('occurred_at').notNull(),
  workspaceId: text('workspace_id').notNull(),
  customerId: text('customer_id'),
  subscriptionId: text('subscription_id'),
  type: text('type').$type<BillingType>().notNull(),
  plan: text('plan').$type<PlanId>(),
  periodEnd: integer('period_end'),
}, (t) => [index('billing_notices_workspace').on(t.workspaceId)])

export const capacityChoices = sqliteTable('capacity_choices', {
  workspaceId: text('workspace_id').primaryKey(),
  watchIds: json<string[]>('watch_ids').notNull(),
  appIds: json<string[]>('app_ids').notNull(),
})

// --- tracked apps and analyses ---

export const trackedApps = sqliteTable('tracked_apps', {
  id: text('id').primaryKey(),
  workspaceId: text('workspace_id').notNull(),
  packageName: text('package_name').notNull(),
  playUrl: text('play_url').notNull(),
  createdAt: integer('created_at').notNull(),
  paused: bool('paused').notNull(),
  pauseReason: text('pause_reason'),
  lastFetchedAt: integer('last_fetched_at'),
  lastError: text('last_error'),
}, (t) => [uniqueIndex('tracked_apps_package').on(t.workspaceId, t.packageName)])

export const snapshots = sqliteTable('snapshots', {
  id: text('id').primaryKey(),
  appId: text('app_id').notNull(),
  workspaceId: text('workspace_id').notNull(),
  fetchedAt: integer('fetched_at').notNull(),
  listing: json<Listing>('listing').notNull(),
}, (t) => [index('snapshots_app').on(t.workspaceId, t.appId, t.fetchedAt)])

export const changeEvents = sqliteTable('change_events', {
  id: text('id').primaryKey(),
  workspaceId: text('workspace_id').notNull(),
  subject: text('subject').$type<'app' | 'watch'>().notNull(),
  subjectId: text('subject_id').notNull(),
  at: integer('at').notNull(),
  type: text('type').notNull(),
  summary: text('summary').notNull(),
  before: json<unknown>('before'),
  after: json<unknown>('after'),
  severity: text('severity').$type<Severity>(),
  releaseChangeId: text('release_change_id'),
}, (t) => [index('change_events_workspace').on(t.workspaceId, t.at), index('change_events_subject').on(t.workspaceId, t.subject, t.subjectId)])

export const analyses = sqliteTable('analyses', {
  id: text('id').primaryKey(),
  workspaceId: text('workspace_id').notNull(),
  packageName: text('package_name').notNull(),
  version: text('version').notNull(),
  at: integer('at').notNull(),
  fileNames: json<string[]>('file_names').notNull(),
  hosts: json<string[]>('hosts').notNull(),
  paths: json<string[]>('paths').notNull(),
  permissions: json<string[]>('permissions').notNull(),
  exported: json<string[]>('exported').notNull(),
  packageHits: json<string[]>('package_hits').notNull(),
  flags: json<string[]>('flags').notNull(),
  strings: json<string[]>('strings').notNull(),
  secrets: json<SecretView[]>('secrets').notNull(),
}, (t) => [index('analyses_package').on(t.workspaceId, t.packageName, t.at)])

// --- watches ---

export const watches = sqliteTable('watches', {
  id: text('id').primaryKey(),
  workspaceId: text('workspace_id').notNull(),
  name: text('name').notNull(),
  method: text('method').notNull(),
  url: text('url').notNull(),
  host: text('host').notNull(),
  headers: json<StoredHeader[]>('headers').notNull(),
  bodyCipher: text('body_cipher'),
  everySeconds: integer('every_seconds').notNull(),
  ignoreKeys: json<string[]>('ignore_keys').notNull(),
  country: text('country'),
  createdAt: integer('created_at').notNull(),
  paused: bool('paused').notNull(),
  pauseReason: text('pause_reason').$type<Watch['pauseReason']>(),
  pauseDetail: text('pause_detail'),
  authFails: integer('auth_fails').notNull(),
  failStreak: integer('fail_streak').notNull().default(0),
  nextRunAt: integer('next_run_at').notNull(),
  exit: text('exit').notNull().default('cloud'),
  streakPaths: json<string[]>('streak_paths'),
  streak: integer('streak').notNull(),
  suggestIgnoreKeys: json<string[]>('suggest_ignore_keys'),
  suggestionSent: bool('suggestion_sent').notNull(),
  lastBodyCipher: text('last_body_cipher'),
  baselineSnapshotId: text('baseline_snapshot_id'),
  appId: text('app_id'),
}, (t) => [index('watches_workspace').on(t.workspaceId, t.createdAt), index('watches_due').on(t.paused, t.nextRunAt)])

export const watchRuns = sqliteTable('watch_runs', {
  id: text('id').primaryKey(),
  watchId: text('watch_id').notNull(),
  workspaceId: text('workspace_id').notNull(),
  at: integer('at').notNull(),
  status: integer('status'),
  bytes: integer('bytes').notNull(),
  error: text('error'),
  diff: json<RunDiff>('diff'),
  exit: json<WatchRun['exit']>('exit'),
  snapshotId: text('snapshot_id'),
}, (t) => [index('watch_runs_watch').on(t.workspaceId, t.watchId, t.at), index('watch_runs_at').on(t.workspaceId, t.at)])

/** Distinct responses of a watch, oldest first by `at`. Not the app listing snapshots above. */
export const watchSnapshots = sqliteTable('watch_snapshots', {
  id: text('id').primaryKey(),
  watchId: text('watch_id').notNull(),
  workspaceId: text('workspace_id').notNull(),
  at: integer('at').notNull(),
  sha256: text('sha256').notNull(),
  bytes: integer('bytes').notNull(),
  status: integer('status'),
  r2Key: text('r2_key'),
  bodyCipher: text('body_cipher'),
}, (t) => [index('watch_snapshots_watch').on(t.workspaceId, t.watchId, t.at)])

export const hostHits = sqliteTable('host_hits', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  host: text('host').notNull(),
  at: integer('at').notNull(),
}, (t) => [index('host_hits_host').on(t.host, t.at), index('host_hits_at').on(t.at)])

export const hostBackoffs = sqliteTable('host_backoffs', {
  host: text('host').primaryKey(),
  until: integer('until').notNull(),
})

// --- alerts ---

export const alertChannels = sqliteTable('alert_channels', {
  id: text('id').primaryKey(),
  workspaceId: text('workspace_id').notNull(),
  kind: text('kind').$type<'email' | 'slack' | 'webhook'>().notNull(),
  target: text('target').notNull(),
  createdAt: integer('created_at').notNull(),
  lastError: text('last_error'),
  lastErrorAt: integer('last_error_at'),
  secretCipher: text('secret_cipher'),
}, (t) => [index('alert_channels_workspace').on(t.workspaceId, t.createdAt)])

export const alertRules = sqliteTable('alert_rules', {
  id: text('id').primaryKey(),
  workspaceId: text('workspace_id').notNull(),
  subject: text('subject').$type<AlertRule['subject']>().notNull(),
  subjectId: text('subject_id').notNull(),
  changeTypes: json<string[]>('change_types').notNull(),
  quietStart: integer('quiet_start'),
  quietEnd: integer('quiet_end'),
  maxPerHour: integer('max_per_hour').notNull(),
  minSeverity: text('min_severity').$type<Severity>(),
  channelIds: json<string[]>('channel_ids'),
  highChannelIds: json<string[]>('high_channel_ids'),
}, (t) => [uniqueIndex('alert_rules_subject').on(t.workspaceId, t.subject, t.subjectId)])

export const alertSends = sqliteTable('alert_sends', {
  id: text('id').primaryKey(),
  workspaceId: text('workspace_id').notNull(),
  channelId: text('channel_id').notNull(),
  watchId: text('watch_id'),
  subjectId: text('subject_id'),
  changeId: text('change_id'),
  at: integer('at').notNull(),
  text: text('text').notNull(),
}, (t) => [index('alert_sends_workspace').on(t.workspaceId, t.at), index('alert_sends_channel').on(t.workspaceId, t.channelId, t.at)])

export const heldAlerts = sqliteTable('held_alerts', {
  id: text('id').primaryKey(),
  workspaceId: text('workspace_id').notNull(),
  channelId: text('channel_id').notNull(),
  watchId: text('watch_id'),
  subjectId: text('subject_id'),
  changeId: text('change_id'),
  at: integer('at').notNull(),
  notBefore: integer('not_before').notNull(),
  text: text('text').notNull(),
}, (t) => [index('held_alerts_ready').on(t.notBefore)])

export const digestMarks = sqliteTable('digest_marks', {
  workspaceId: text('workspace_id').notNull(),
  week: text('week').notNull(),
}, (t) => [primaryKey({ columns: [t.workspaceId, t.week] })])

export const shareLinks = sqliteTable('share_links', {
  id: text('id').primaryKey(),
  workspaceId: text('workspace_id').notNull(),
  title: text('title').notNull(),
  createdAt: integer('created_at').notNull(),
  calls: json<{ method: string; host: string; template: string }[]>('calls').notNull(),
}, (t) => [index('share_links_workspace').on(t.workspaceId)])

// --- operator data, not owned by a workspace ---

/** Plan records and SDK fingerprints. A missing row means the shipped defaults. */
export const settings = sqliteTable('settings', {
  key: text('key').primaryKey(),
  value: json<unknown>('value').notNull(),
})

/** Leases held across Worker invocations, such as the cron tick. */
export const locks = sqliteTable('locks', {
  name: text('name').primaryKey(),
  until: integer('until').notNull(),
})

export const blockHosts = sqliteTable('block_hosts', {
  host: text('host').primaryKey(),
  note: text('note').notNull(),
  at: integer('at').notNull(),
})

export const blockRequests = sqliteTable('block_requests', {
  id: text('id').primaryKey(),
  host: text('host').notNull(),
  email: text('email').notNull(),
  note: text('note').notNull(),
  at: integer('at').notNull(),
}, (t) => [index('block_requests_email').on(t.email)])

/** The admin audit log (P2-12). Operator data: it outlives the workspace it names. */
export const adminActions = sqliteTable('admin_actions', {
  id: text('id').primaryKey(),
  at: integer('at').notNull(),
  actor: text('actor').notNull(),
  action: text('action').$type<AdminActionKind>().notNull(),
  workspaceId: text('workspace_id'),
  detail: text('detail').notNull(),
}, (t) => [index('admin_actions_workspace').on(t.workspaceId, t.at), index('admin_actions_at').on(t.at)])

/** Cloud phone sessions: what a workspace rented, and the heartbeats that meter its minutes (P4-03, P4-04). */
export const phoneSessions = sqliteTable('phone_sessions', {
  id: text('id').primaryKey(),
  workspaceId: text('workspace_id').notNull(),
  host: text('host').notNull(),
  slot: integer('slot').notNull(),
  openedAt: integer('opened_at').notNull(),
  lastBeatAt: integer('last_beat_at').notNull(),
  endedAt: integer('ended_at'),
  endReason: text('end_reason'),
  leaseUntil: integer('lease_until').notNull(),
  releasedAt: integer('released_at'),
}, (t) => [index('phone_sessions_workspace').on(t.workspaceId, t.openedAt), index('phone_sessions_open').on(t.endedAt)])

/** UI snapshots (KWIK-1295): the row only. The body is in R2 at `r2Key`; each screenshot at `ui/<workspaceId>/shots/<sha256>`. */
export const uiSnapshots = sqliteTable('ui_snapshots', {
  id: text('id').primaryKey(),
  workspaceId: text('workspace_id').notNull(),
  packageName: text('package_name').notNull(),
  appId: text('app_id'),
  versionName: text('version_name').notNull(),
  versionCode: integer('version_code'),
  flowName: text('flow_name').notNull(),
  flowSha256: text('flow_sha256').notNull(),
  capturedAt: integer('captured_at').notNull(),
  receivedAt: integer('received_at').notNull(),
  screenCount: integer('screen_count').notNull(),
  complete: bool('complete').notNull(),
  r2Key: text('r2_key').notNull(),
  /** Every screenshot hash the body names, so a shared screenshot is found and deleted without reading bodies. */
  shots: json<string[]>('shots').notNull(),
}, (t) => [index('ui_snapshots_flow').on(t.workspaceId, t.packageName, t.flowName, t.capturedAt)])

/** Screenshots a workspace has uploaded, once each, so an upload knows which ones it still needs. */
export const uiShots = sqliteTable('ui_shots', {
  workspaceId: text('workspace_id').notNull(),
  sha256: text('sha256').notNull(),
  bytes: integer('bytes').notNull(),
  contentType: text('content_type').notNull(),
  at: integer('at').notNull(),
}, (t) => [primaryKey({ columns: [t.workspaceId, t.sha256] })])

/**
 * Saved flows (P4-11 to P4-15). `flow` is the flow file; a text step that is a secret holds only the secret's name.
 * The secret values are one encrypted JSON object in `secretsCipher`, sealed with the workspace key, and are never
 * returned by an endpoint: only the runner that claims a run gets them.
 */
export const flows = sqliteTable('flows', {
  id: text('id').primaryKey(),
  workspaceId: text('workspace_id').notNull(),
  name: text('name').notNull(),
  packageName: text('package_name').notNull(),
  flow: json<unknown>('flow').notNull(),
  secretsCipher: text('secrets_cipher'),
  /** Minutes between scheduled runs on a cloud phone, or null for a flow that only runs on demand. */
  everyMinutes: integer('every_minutes'),
  nextRunAt: integer('next_run_at'),
  paused: bool('paused').notNull(),
  /** Minutes the last run took, to project what a schedule will use. */
  lastRunMinutes: integer('last_run_minutes'),
  /** When a person confirmed they have the right to run and record the flow's app. Cloud runs need it. */
  rightsConfirmedAt: integer('rights_confirmed_at'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
}, (t) => [index('flows_workspace').on(t.workspaceId, t.name), index('flows_due').on(t.nextRunAt)])

/** One run of a flow on a cloud phone. Billed by the minute against the plan's phone minutes. */
export const flowRuns = sqliteTable('flow_runs', {
  id: text('id').primaryKey(),
  workspaceId: text('workspace_id').notNull(),
  flowId: text('flow_id').notNull(),
  status: text('status').$type<'queued' | 'running' | 'passed' | 'failed'>().notNull(),
  queuedAt: integer('queued_at').notNull(),
  startedAt: integer('started_at'),
  endedAt: integer('ended_at'),
  minutes: integer('minutes').notNull(),
  snapshotId: text('snapshot_id'),
  failedStep: integer('failed_step'),
  error: text('error'),
  /** Hash of the screenshot taken where the run failed, in the workspace's shots. */
  failShot: text('fail_shot'),
  scheduled: bool('scheduled').notNull(),
  /** The cloud phone session the run played on: its minutes are the run's bill, counted once with every other phone minute. */
  sessionId: text('session_id'),
}, (t) => [index('flow_runs_flow').on(t.workspaceId, t.flowId, t.queuedAt), index('flow_runs_month').on(t.workspaceId, t.queuedAt), index('flow_runs_status').on(t.status, t.queuedAt)])
