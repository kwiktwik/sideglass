import { and, asc, desc, eq, getTableColumns, gt, gte, inArray, isNotNull, isNull, lt, lte, or, sql, type SQL } from 'drizzle-orm'
import { drizzle, type DrizzleD1Database } from 'drizzle-orm/d1'
import type { SQLiteTable } from 'drizzle-orm/sqlite-core'
import type {
  AdminAction,
  AlertChannel,
  AlertRule,
  AlertSend,
  Analysis,
  ApiToken,
  BillingNotice,
  BlockHost,
  BlockRequest,
  CapacityChoice,
  ChangeEvent,
  DeviceGrant,
  HeldAlert,
  HostBackoff,
  PhoneSession,
  SdkRule,
  Session,
  ShareLink,
  Snapshot,
  TrackedApp,
  UiSnapshotRow,
  FlowRow,
  FlowRunRow,
  User,
  Watch,
  WatchRun,
  WatchSnapshot,
  Workspace,
} from './model'
import type { PlanRecord } from './plans'
import { isSeverity, storedSeverity } from './severity'
import * as t from './schema'

/**
 * Every read and write CloudService makes. It is async because D1 is.
 *
 * Tenant rows (anything with a workspaceId) are only reached through a method that takes the
 * workspace id, and the query filters on it, so one workspace cannot read or change another's
 * rows even with a guessed id (X-01). The exceptions are named for what they are:
 * - lookups by a secret (session, token, magic link, device code, OAuth state, share id), where
 *   knowing the key is the authorisation;
 * - billing webhooks matched by the provider's customer or subscription id;
 * - the scheduled jobs (`due`, `all`), which walk every workspace and then call the scoped methods.
 *
 * Writes are whole-row upserts (`put`): read a row, change it, put it back.
 */
export interface Store {
  users: {
    byId(id: string): Promise<User | null>
    byEmail(email: string): Promise<User | null>
    /** The account of a thecurio-auth person. */
    byAuthUserId(authUserId: string): Promise<User | null>
    /** Scheduled: accounts whose deletion date has passed. */
    dueForDeletion(now: number): Promise<User[]>
    put(user: User): Promise<void>
    /**
     * A new account and its personal workspace, in one transaction: never one without the other.
     * False when that person or email already has an account (another sign-in made it first).
     */
    create(user: User, workspace: Workspace): Promise<boolean>
    remove(id: string): Promise<void>
  }
  workspaces: {
    byId(id: string): Promise<Workspace | null>
    byOwner(userId: string): Promise<Workspace[]>
    /** Billing webhooks: the provider's ids, when the notice has no workspace id. */
    byCustomer(customerId: string): Promise<Workspace | null>
    bySubscription(subscriptionId: string): Promise<Workspace | null>
    /** Scheduled: every workspace. */
    all(): Promise<Workspace[]>
    put(workspace: Workspace): Promise<void>
    /** Billing webhooks: writes only the billing columns, so a webhook never overwrites a concurrent edit to the rest of the row. */
    setBilling(id: string, billing: Pick<Workspace, 'customerId' | 'subscriptionId' | 'appliedPlan'>): Promise<void>
  }
  sessions: {
    byHash(tokenHash: string): Promise<Session | null>
    put(session: Session): Promise<void>
    removeForUser(userId: string): Promise<void>
  }
  devices: {
    byHash(deviceHash: string): Promise<DeviceGrant | null>
    pendingByCode(userCode: string): Promise<DeviceGrant | null>
    put(grant: DeviceGrant): Promise<void>
    /** Approves a grant only while it is still pending. False when another approval got there first. */
    approve(grant: DeviceGrant): Promise<boolean>
    /** Clears the sealed session only if it is still `sealed`. True for exactly one caller. */
    takeSession(deviceHash: string, sealed: string): Promise<boolean>
  }
  /** Named leases across Worker invocations, such as the cron tick. */
  locks: {
    /** True when the lease was free or expired and is now held until `until`. */
    claim(name: string, now: number, until: number): Promise<boolean>
    /** Frees the lease only if it is still the one this caller wrote (same `until`), never a newer holder's. */
    release(name: string, until: number): Promise<void>
  }
  tokens: {
    /** The token itself is the credential. */
    byHash(hash: string): Promise<ApiToken | null>
    list(workspaceId: string): Promise<ApiToken[]>
    get(workspaceId: string, id: string): Promise<ApiToken | null>
    put(token: ApiToken): Promise<void>
  }
  notices: {
    list(workspaceId: string): Promise<BillingNotice[]>
    /** Stores a notice once, keyed by the provider's event id. False when that event is already stored, so of two overlapping deliveries only one applies. */
    add(notice: BillingNotice): Promise<boolean>
  }
  choices: {
    get(workspaceId: string): Promise<CapacityChoice | null>
    put(choice: CapacityChoice): Promise<void>
  }
  apps: {
    list(workspaceId: string): Promise<TrackedApp[]>
    get(workspaceId: string, id: string): Promise<TrackedApp | null>
    byPackage(workspaceId: string, packageName: string): Promise<TrackedApp | null>
    /** Scheduled: every tracked app, for the listing fetch. */
    all(): Promise<TrackedApp[]>
    put(app: TrackedApp): Promise<void>
  }
  snapshots: {
    /** Oldest first. */
    list(workspaceId: string, appId?: string): Promise<Snapshot[]>
    latest(workspaceId: string, appId: string): Promise<Snapshot | null>
    add(snapshot: Snapshot): Promise<void>
  }
  changes: {
    /** Oldest first. `since` is exclusive, `from` and `to` inclusive. */
    list(workspaceId: string, filter?: { subject?: 'app' | 'watch'; subjectId?: string; since?: number; from?: number; to?: number; type?: string }): Promise<ChangeEvent[]>
    /** An app's own changes and its linked watches' changes, oldest first by time. `from` and `to` inclusive. */
    forApp(workspaceId: string, appId: string, watchIds: string[], filter?: { from?: number; to?: number }): Promise<ChangeEvent[]>
    /** The named changes of one workspace, in no order. */
    byIds(workspaceId: string, ids: string[]): Promise<ChangeEvent[]>
    add(change: ChangeEvent): Promise<void>
  }
  analyses: {
    /** Oldest first. */
    list(workspaceId: string): Promise<Analysis[]>
    latest(workspaceId: string, packageName: string): Promise<Analysis | null>
    add(analysis: Analysis): Promise<void>
  }
  watches: {
    /** Oldest first. */
    list(workspaceId: string): Promise<Watch[]>
    get(workspaceId: string, id: string): Promise<Watch | null>
    /** Scheduled: unpaused watches whose next run is due, oldest first. */
    due(now: number, limit: number): Promise<Watch[]>
    put(watch: Watch): Promise<void>
    /** Moves the baseline without rewriting the rest of the row. Null drops it, so the next response starts a new one. */
    setBaseline(workspaceId: string, id: string, snapshotId: string | null): Promise<void>
    /** Links the watch to a tracked app (or unlinks it with null) without rewriting the rest of the row. */
    setApp(workspaceId: string, id: string, appId: string | null): Promise<void>
    remove(workspaceId: string, id: string): Promise<boolean>
  }
  runs: {
    /** Oldest first. With a watch id, only that watch. `from` is inclusive. */
    list(workspaceId: string, filter?: { watchId?: string; from?: number }): Promise<WatchRun[]>
    latest(workspaceId: string, watchId: string): Promise<WatchRun | null>
    /** The snapshots the watch's remaining runs point at. */
    snapshotIds(workspaceId: string, watchId: string): Promise<string[]>
    add(run: WatchRun): Promise<void>
    /** Deletes runs older than `before`. */
    prune(workspaceId: string, before: number): Promise<void>
  }
  watchSnapshots: {
    /** Oldest first. */
    list(workspaceId: string, watchId: string): Promise<WatchSnapshot[]>
    get(workspaceId: string, watchId: string, id: string): Promise<WatchSnapshot | null>
    latest(workspaceId: string, watchId: string): Promise<WatchSnapshot | null>
    add(snapshot: WatchSnapshot): Promise<void>
    /** Deletes the named snapshots of one watch. */
    remove(workspaceId: string, watchId: string, ids: string[]): Promise<void>
    /** Scheduled prune: snapshots taken before `before`, with their r2 keys, for the service to filter. */
    olderThan(workspaceId: string, before: number): Promise<WatchSnapshot[]>
    /** How many snapshots of the watch still point at this object, so a shared key is deleted once. */
    countKey(workspaceId: string, watchId: string, r2Key: string): Promise<number>
  }
  flows: {
    list(workspaceId: string): Promise<FlowRow[]>
    get(workspaceId: string, id: string): Promise<FlowRow | null>
    put(flow: FlowRow): Promise<void>
    remove(workspaceId: string, id: string): Promise<void>
    /** Scheduled, not paused, and due at or before `now`. Everyone's. */
    due(now: number): Promise<FlowRow[]>
  }
  flowRuns: {
    get(workspaceId: string, id: string): Promise<FlowRunRow | null>
    /** Newest queued first, for one flow when given. */
    list(workspaceId: string, flowId?: string, limit?: number): Promise<FlowRunRow[]>
    /** Runs queued at or after `since`, for the month's meter. */
    listSince(workspaceId: string, since: number): Promise<FlowRunRow[]>
    /** Claimed and not finished. Everyone's. */
    running(): Promise<FlowRunRow[]>
    /** Waiting for a runner, oldest first. Everyone's. */
    queued(limit: number): Promise<FlowRunRow[]>
    /** Writes [next] only while the stored run still has status [from]: two runners cannot both take one run. */
    move(next: FlowRunRow, from: FlowRunRow['status']): Promise<boolean>
    put(run: FlowRunRow): Promise<void>
  }
  uiSnapshots: {
    /** Newest captured first, narrowed to one package and one flow when given. */
    list(workspaceId: string, filter?: { packageName?: string; flowName?: string }): Promise<UiSnapshotRow[]>
    get(workspaceId: string, id: string): Promise<UiSnapshotRow | null>
    add(row: UiSnapshotRow): Promise<void>
    remove(workspaceId: string, ids: string[]): Promise<void>
  }
  uiShots: {
    /** The hashes, of those asked about, this workspace has uploaded. */
    present(workspaceId: string, sha256s: string[]): Promise<string[]>
    add(shot: { workspaceId: string; sha256: string; bytes: number; contentType: string; at: number }): Promise<void>
    get(workspaceId: string, sha256: string): Promise<{ contentType: string } | null>
    remove(workspaceId: string, sha256s: string[]): Promise<void>
  }
  hosts: {
    backoff(host: string): Promise<HostBackoff | null>
    putBackoff(backoff: HostBackoff): Promise<void>
    /**
     * Records a call at `at` only while the host has fewer than `cap` calls at or after `since`,
     * in one statement, so watches on separate Durable Objects cannot all pass the check together.
     */
    take(host: string, at: number, since: number, cap: number): Promise<boolean>
    pruneHits(before: number): Promise<void>
  }
  channels: {
    /** Oldest first. */
    list(workspaceId: string): Promise<AlertChannel[]>
    get(workspaceId: string, id: string): Promise<AlertChannel | null>
    put(channel: AlertChannel): Promise<void>
    /** Records or clears the last failed send without rewriting the rest of the row, so a send that ends late cannot undo a new signing secret. */
    setError(workspaceId: string, id: string, error: string | null, at: number | null): Promise<void>
    /** Replaces the signing secret without rewriting the rest of the row. */
    setSecret(workspaceId: string, id: string, secretCipher: string): Promise<void>
    remove(workspaceId: string, id: string): Promise<boolean>
  }
  rules: {
    list(workspaceId: string): Promise<AlertRule[]>
    /** One rule per subject: replaces the rule for the same watch or app. */
    put(rule: AlertRule): Promise<void>
    remove(workspaceId: string, id: string): Promise<boolean>
  }
  alertSends: {
    /** Sends about one watch or app (subjectId, else watchId) after `since`. */
    countForSubject(workspaceId: string, key: string, since: number): Promise<number>
    countForChannel(workspaceId: string, channelId: string, since: number): Promise<number>
    /** Newest first, at or after `from`, at most `limit`. */
    list(workspaceId: string, filter: { from: number; limit: number }): Promise<AlertSend[]>
    add(send: AlertSend): Promise<void>
  }
  held: {
    add(alert: HeldAlert): Promise<void>
    /** Soonest first. */
    list(workspaceId: string): Promise<HeldAlert[]>
    /** Held alerts about one watch or app (subjectId, else watchId), still waiting. */
    countForSubject(workspaceId: string, key: string): Promise<number>
    /** Scheduled: removes and returns every held alert whose quiet hours are over. */
    takeReady(now: number): Promise<HeldAlert[]>
  }
  digests: {
    has(workspaceId: string, week: string): Promise<boolean>
    add(workspaceId: string, week: string): Promise<void>
  }
  shares: {
    /** Public link: the id is the secret. */
    byId(id: string): Promise<ShareLink | null>
    add(share: ShareLink): Promise<void>
  }
  /** Operator data: plans, fingerprints, the block list. Not owned by a workspace. */
  settings: {
    plans(): Promise<PlanRecord[] | null>
    setPlans(plans: PlanRecord[]): Promise<void>
    fingerprints(): Promise<SdkRule[] | null>
    setFingerprints(rules: SdkRule[]): Promise<void>
  }
  blocks: {
    list(): Promise<BlockHost[]>
    put(block: BlockHost): Promise<void>
  }
  blockRequests: {
    list(): Promise<BlockRequest[]>
    countByEmail(email: string): Promise<number>
    add(request: BlockRequest): Promise<void>
  }
  phoneSessions: {
    /** By its id, which only the worker's signed tokens carry: knowing a verified token is the authorisation. */
    byId(id: string): Promise<PhoneSession | null>
    get(workspaceId: string, id: string): Promise<PhoneSession | null>
    /** Sessions opened at or after `since` (the month's meter). */
    listSince(workspaceId: string, since: number): Promise<PhoneSession[]>
    /** Not yet ended. One workspace's, or (scheduled) everyone's. */
    open(workspaceId?: string): Promise<PhoneSession[]>
    /** Slots in use: not released, and either not ended or still inside the lab's token lease. Everyone's. */
    held(now: number): Promise<PhoneSession[]>
    put(session: PhoneSession): Promise<void>
  }
  /** The admin audit log. Append-only: there is no update or delete. */
  adminActions: {
    add(action: AdminAction): Promise<void>
    /** Newest first; one workspace's entries when `workspaceId` is given. */
    list(query: { workspaceId?: string; limit: number }): Promise<AdminAction[]>
  }
  /** Deletes the workspace and every row it owns. */
  eraseWorkspace(workspaceId: string): Promise<void>
}

/** The D1 binding, as far as Drizzle uses it. Typed here so the app's Node typecheck does not need workers-types. */
export interface D1Database {
  prepare(query: string): unknown
  batch(statements: unknown[]): Promise<unknown[]>
}

type Db = DrizzleD1Database<typeof t>
type UserRow = typeof t.users.$inferSelect

function toUser(row: UserRow): User {
  const user: User = {
    id: row.id,
    authUserId: row.authUserId,
    email: row.email,
    name: row.name,
    createdAt: row.createdAt,
    legal: row.legal,
    deletion: row.deletionDueAt !== null ? { requestedAt: row.deletionRequestedAt ?? row.deletionDueAt, dueAt: row.deletionDueAt } : null,
  }
  if (row.legalHistory) user.legalHistory = row.legalHistory
  return user
}

function fromUser(user: User): UserRow {
  return {
    id: user.id,
    authUserId: user.authUserId,
    email: user.email,
    name: user.name,
    createdAt: user.createdAt,
    legal: user.legal,
    legalHistory: user.legalHistory ?? null,
    deletionRequestedAt: user.deletion?.requestedAt ?? null,
    deletionDueAt: user.deletion?.dueAt ?? null,
  }
}

/** D1 and node:sqlite both say "UNIQUE constraint failed", sometimes only on the cause. */
function isUniqueViolation(error: unknown): boolean {
  for (let current = error; current instanceof Error; current = current.cause) {
    if (/UNIQUE constraint failed/i.test(current.message)) return true
  }
  return false
}

/** Drop fields the table does not have, and turn undefined into null, so a put writes exactly the columns. */
function rowFor<T extends SQLiteTable>(table: T, value: object): T['$inferInsert'] {
  const row: Record<string, unknown> = {}
  for (const key of Object.keys(getTableColumns(table))) row[key] = (value as Record<string, unknown>)[key] ?? null
  return row as T['$inferInsert']
}

/** Rows from before severities: no severity reads as normal. */
function toChange(row: typeof t.changeEvents.$inferSelect): ChangeEvent {
  return { ...row, severity: storedSeverity(row.severity) }
}

/** Rules from before routing send every change to every channel. */
function toRule(row: typeof t.alertRules.$inferSelect): AlertRule {
  return { ...row, minSeverity: isSeverity(row.minSeverity) ? row.minSeverity : 'low', channelIds: row.channelIds ?? [], highChannelIds: row.highChannelIds ?? [] }
}

function first<T>(rows: T[]): T | null {
  return rows[0] ?? null
}

export function d1Store(binding: D1Database): Store {
  const db: Db = drizzle(binding as never, { schema: t })

  /** Insert, or replace every column of the row with the same key. The update keeps the row in its workspace. */
  async function upsert<T extends SQLiteTable>(table: T, value: object, target: SQL | unknown, scope?: SQL, keep: string[] = []): Promise<void> {
    const row = rowFor(table, value)
    // `keep`: columns written on insert only, so a stale copy of the row cannot undo a targeted write.
    const update: Record<string, unknown> = { ...row }
    for (const column of keep) delete update[column]
    await db
      .insert(table)
      .values(row)
      .onConflictDoUpdate({ target: target as never, set: update as never, ...(scope ? { setWhere: scope } : {}) })
  }

  return {
    users: {
      byId: async (id) => {
        const row = first(await db.select().from(t.users).where(eq(t.users.id, id)))
        return row ? toUser(row) : null
      },
      byEmail: async (email) => {
        const row = first(await db.select().from(t.users).where(eq(t.users.email, email)))
        return row ? toUser(row) : null
      },
      byAuthUserId: async (authUserId) => {
        const row = first(await db.select().from(t.users).where(eq(t.users.authUserId, authUserId)))
        return row ? toUser(row) : null
      },
      dueForDeletion: async (now) => (await db.select().from(t.users).where(lte(t.users.deletionDueAt, now))).map(toUser),
      put: (user) => upsert(t.users, fromUser(user), t.users.id),
      create: async (user, workspace) => {
        try {
          await db.batch([db.insert(t.users).values(rowFor(t.users, fromUser(user))), db.insert(t.workspaces).values(rowFor(t.workspaces, workspace))])
          return true
        } catch (error) {
          if (isUniqueViolation(error)) return false
          throw error
        }
      },
      remove: async (id) => {
        await db.delete(t.users).where(eq(t.users.id, id))
      },
    },

    workspaces: {
      byId: async (id) => first(await db.select().from(t.workspaces).where(eq(t.workspaces.id, id))),
      byOwner: (userId) => db.select().from(t.workspaces).where(eq(t.workspaces.ownerId, userId)).orderBy(asc(t.workspaces.createdAt)),
      byCustomer: async (customerId) => first(await db.select().from(t.workspaces).where(eq(t.workspaces.customerId, customerId)).limit(1)),
      bySubscription: async (subscriptionId) => first(await db.select().from(t.workspaces).where(eq(t.workspaces.subscriptionId, subscriptionId)).limit(1)),
      all: () => db.select().from(t.workspaces).orderBy(asc(t.workspaces.createdAt)),
      put: (workspace) => upsert(t.workspaces, workspace, t.workspaces.id),
      setBilling: async (id, billing) => {
        await db
          .update(t.workspaces)
          .set({ customerId: billing.customerId, subscriptionId: billing.subscriptionId, appliedPlan: billing.appliedPlan })
          .where(eq(t.workspaces.id, id))
      },
    },

    sessions: {
      byHash: async (tokenHash) => first(await db.select().from(t.sessions).where(eq(t.sessions.tokenHash, tokenHash))),
      put: (session) => upsert(t.sessions, session, t.sessions.id),
      removeForUser: async (userId) => {
        await db.delete(t.sessions).where(eq(t.sessions.userId, userId))
      },
    },

    devices: {
      byHash: async (deviceHash) => first(await db.select().from(t.deviceGrants).where(eq(t.deviceGrants.deviceHash, deviceHash))),
      pendingByCode: async (userCode) =>
        first(await db.select().from(t.deviceGrants).where(and(eq(t.deviceGrants.userCode, userCode), eq(t.deviceGrants.status, 'pending'))).orderBy(asc(t.deviceGrants.createdAt)).limit(1)),
      put: (grant) => upsert(t.deviceGrants, grant, t.deviceGrants.id),
      approve: async (grant) => {
        const { id, status, userId, workspaceId, sessionToken } = grant
        const done = await db
          .update(t.deviceGrants)
          .set({ status, userId, workspaceId, sessionToken })
          .where(and(eq(t.deviceGrants.id, id), eq(t.deviceGrants.status, 'pending')))
          .returning({ id: t.deviceGrants.id })
        return done.length > 0
      },
      takeSession: async (deviceHash, sealed) => {
        const done = await db
          .update(t.deviceGrants)
          .set({ sessionToken: null })
          .where(and(eq(t.deviceGrants.deviceHash, deviceHash), eq(t.deviceGrants.sessionToken, sealed)))
          .returning({ id: t.deviceGrants.id })
        return done.length > 0
      },
    },

    locks: {
      claim: async (name, now, until) => {
        const held = await db
          .insert(t.locks)
          .values({ name, until })
          .onConflictDoUpdate({ target: t.locks.name, set: { until }, setWhere: lte(t.locks.until, now) })
          .returning({ name: t.locks.name })
        return held.length > 0
      },
      release: async (name, until) => {
        await db.delete(t.locks).where(and(eq(t.locks.name, name), eq(t.locks.until, until)))
      },
    },

    tokens: {
      byHash: async (hash) => first(await db.select().from(t.apiTokens).where(eq(t.apiTokens.hash, hash))),
      list: (workspaceId) => db.select().from(t.apiTokens).where(eq(t.apiTokens.workspaceId, workspaceId)).orderBy(asc(t.apiTokens.createdAt), asc(sql`rowid`)),
      get: async (workspaceId, id) => first(await db.select().from(t.apiTokens).where(and(eq(t.apiTokens.workspaceId, workspaceId), eq(t.apiTokens.id, id)))),
      put: (token) => upsert(t.apiTokens, token, t.apiTokens.id, eq(t.apiTokens.workspaceId, token.workspaceId)),
    },

    notices: {
      list: (workspaceId) => db.select().from(t.billingNotices).where(eq(t.billingNotices.workspaceId, workspaceId)).orderBy(asc(sql`rowid`)),
      add: async (notice) =>
        (await db.insert(t.billingNotices).values(rowFor(t.billingNotices, notice)).onConflictDoNothing().returning({ id: t.billingNotices.eventId })).length > 0,
    },

    choices: {
      get: async (workspaceId) => first(await db.select().from(t.capacityChoices).where(eq(t.capacityChoices.workspaceId, workspaceId))),
      put: (choice) => upsert(t.capacityChoices, choice, t.capacityChoices.workspaceId),
    },

    apps: {
      list: (workspaceId) => db.select().from(t.trackedApps).where(eq(t.trackedApps.workspaceId, workspaceId)).orderBy(asc(sql`rowid`)),
      get: async (workspaceId, id) => first(await db.select().from(t.trackedApps).where(and(eq(t.trackedApps.workspaceId, workspaceId), eq(t.trackedApps.id, id)))),
      byPackage: async (workspaceId, packageName) => first(await db.select().from(t.trackedApps).where(and(eq(t.trackedApps.workspaceId, workspaceId), eq(t.trackedApps.packageName, packageName)))),
      all: () => db.select().from(t.trackedApps).orderBy(asc(sql`rowid`)),
      put: (app) => upsert(t.trackedApps, app, t.trackedApps.id, eq(t.trackedApps.workspaceId, app.workspaceId)),
    },

    snapshots: {
      list: (workspaceId, appId) =>
        db
          .select()
          .from(t.snapshots)
          .where(and(eq(t.snapshots.workspaceId, workspaceId), appId ? eq(t.snapshots.appId, appId) : undefined))
          .orderBy(asc(sql`rowid`)),
      latest: async (workspaceId, appId) =>
        first(await db.select().from(t.snapshots).where(and(eq(t.snapshots.workspaceId, workspaceId), eq(t.snapshots.appId, appId))).orderBy(desc(t.snapshots.fetchedAt), desc(sql`rowid`)).limit(1)),
      add: async (snapshot) => {
        await db.insert(t.snapshots).values(rowFor(t.snapshots, snapshot))
      },
    },

    changes: {
      list: (workspaceId, filter = {}) =>
        db
          .select()
          .from(t.changeEvents)
          .where(
            and(
              eq(t.changeEvents.workspaceId, workspaceId),
              filter.subject ? eq(t.changeEvents.subject, filter.subject) : undefined,
              filter.subjectId !== undefined ? eq(t.changeEvents.subjectId, filter.subjectId) : undefined,
              filter.since !== undefined ? gt(t.changeEvents.at, filter.since) : undefined,
              filter.from !== undefined ? gte(t.changeEvents.at, filter.from) : undefined,
              filter.to !== undefined ? lte(t.changeEvents.at, filter.to) : undefined,
              filter.type !== undefined ? eq(t.changeEvents.type, filter.type) : undefined,
            ),
          )
          .orderBy(asc(sql`rowid`))
          .then((rows) => rows.map(toChange)),
      forApp: async (workspaceId, appId, watchIds, filter = {}) => {
        const within = [
          eq(t.changeEvents.workspaceId, workspaceId),
          filter.from !== undefined ? gte(t.changeEvents.at, filter.from) : undefined,
          filter.to !== undefined ? lte(t.changeEvents.at, filter.to) : undefined,
        ]
        const rows = await db.select().from(t.changeEvents).where(and(...within, eq(t.changeEvents.subject, 'app'), eq(t.changeEvents.subjectId, appId)))
        // D1 binds at most 100 values a statement, so the watch ids go 90 at a time.
        for (let i = 0; i < watchIds.length; i += 90) {
          rows.push(...(await db.select().from(t.changeEvents).where(and(...within, eq(t.changeEvents.subject, 'watch'), inArray(t.changeEvents.subjectId, watchIds.slice(i, i + 90))))))
        }
        return rows.sort((a, b) => a.at - b.at).map(toChange)
      },
      byIds: async (workspaceId, ids) => {
        // D1 binds at most 100 parameters a statement: look the ids up in chunks.
        const out: ChangeEvent[] = []
        for (let i = 0; i < ids.length; i += 90) out.push(...(await db.select().from(t.changeEvents).where(and(eq(t.changeEvents.workspaceId, workspaceId), inArray(t.changeEvents.id, ids.slice(i, i + 90))))).map(toChange))
        return out
      },
      add: async (change) => {
        await db.insert(t.changeEvents).values(rowFor(t.changeEvents, change))
      },
    },

    analyses: {
      list: (workspaceId) => db.select().from(t.analyses).where(eq(t.analyses.workspaceId, workspaceId)).orderBy(asc(sql`rowid`)),
      latest: async (workspaceId, packageName) =>
        first(await db.select().from(t.analyses).where(and(eq(t.analyses.workspaceId, workspaceId), eq(t.analyses.packageName, packageName))).orderBy(desc(t.analyses.at), desc(sql`rowid`)).limit(1)),
      add: async (analysis) => {
        await db.insert(t.analyses).values(rowFor(t.analyses, analysis))
      },
    },

    watches: {
      list: (workspaceId) => db.select().from(t.watches).where(eq(t.watches.workspaceId, workspaceId)).orderBy(asc(sql`rowid`)),
      get: async (workspaceId, id) => first(await db.select().from(t.watches).where(and(eq(t.watches.workspaceId, workspaceId), eq(t.watches.id, id)))),
      due: (now, limit) => db.select().from(t.watches).where(and(eq(t.watches.paused, false), lte(t.watches.nextRunAt, now))).orderBy(asc(sql`rowid`)).limit(limit),
      put: (watch) => upsert(t.watches, watch, t.watches.id, eq(t.watches.workspaceId, watch.workspaceId), ['baselineSnapshotId', 'appId']),
      setBaseline: async (workspaceId, id, snapshotId) => {
        await db.update(t.watches).set({ baselineSnapshotId: snapshotId }).where(and(eq(t.watches.workspaceId, workspaceId), eq(t.watches.id, id)))
      },
      setApp: async (workspaceId, id, appId) => {
        await db.update(t.watches).set({ appId }).where(and(eq(t.watches.workspaceId, workspaceId), eq(t.watches.id, id)))
      },
      remove: async (workspaceId, id) => {
        const gone = await db.delete(t.watches).where(and(eq(t.watches.workspaceId, workspaceId), eq(t.watches.id, id))).returning({ id: t.watches.id })
        return gone.length > 0
      },
    },

    runs: {
      list: (workspaceId, filter = {}) =>
        db
          .select()
          .from(t.watchRuns)
          .where(
            and(
              eq(t.watchRuns.workspaceId, workspaceId),
              filter.watchId !== undefined ? eq(t.watchRuns.watchId, filter.watchId) : undefined,
              filter.from !== undefined ? gte(t.watchRuns.at, filter.from) : undefined,
            ),
          )
          .orderBy(asc(sql`rowid`)),
      latest: async (workspaceId, watchId) =>
        first(await db.select().from(t.watchRuns).where(and(eq(t.watchRuns.workspaceId, workspaceId), eq(t.watchRuns.watchId, watchId))).orderBy(desc(t.watchRuns.at), asc(sql`rowid`)).limit(1)),
      snapshotIds: async (workspaceId, watchId) =>
        (await db.selectDistinct({ id: t.watchRuns.snapshotId }).from(t.watchRuns).where(and(eq(t.watchRuns.workspaceId, workspaceId), eq(t.watchRuns.watchId, watchId)))).flatMap((row) => (row.id ? [row.id] : [])),
      add: async (run) => {
        await db.insert(t.watchRuns).values(rowFor(t.watchRuns, run))
      },
      prune: async (workspaceId, before) => {
        await db.delete(t.watchRuns).where(and(eq(t.watchRuns.workspaceId, workspaceId), lt(t.watchRuns.at, before)))
      },
    },

    watchSnapshots: {
      list: (workspaceId, watchId) =>
        db.select().from(t.watchSnapshots).where(and(eq(t.watchSnapshots.workspaceId, workspaceId), eq(t.watchSnapshots.watchId, watchId))).orderBy(asc(t.watchSnapshots.at), asc(sql`rowid`)),
      get: async (workspaceId, watchId, id) =>
        first(await db.select().from(t.watchSnapshots).where(and(eq(t.watchSnapshots.workspaceId, workspaceId), eq(t.watchSnapshots.watchId, watchId), eq(t.watchSnapshots.id, id)))),
      latest: async (workspaceId, watchId) =>
        first(await db.select().from(t.watchSnapshots).where(and(eq(t.watchSnapshots.workspaceId, workspaceId), eq(t.watchSnapshots.watchId, watchId))).orderBy(desc(t.watchSnapshots.at), desc(sql`rowid`)).limit(1)),
      add: async (snapshot) => {
        await db.insert(t.watchSnapshots).values(rowFor(t.watchSnapshots, snapshot))
      },
      remove: async (workspaceId, watchId, ids) => {
        // Chunked: D1 allows 100 bound parameters a statement.
        for (let i = 0; i < ids.length; i += 50) {
          await db.delete(t.watchSnapshots).where(and(eq(t.watchSnapshots.workspaceId, workspaceId), eq(t.watchSnapshots.watchId, watchId), inArray(t.watchSnapshots.id, ids.slice(i, i + 50))))
        }
      },
      olderThan: (workspaceId, before) => db.select().from(t.watchSnapshots).where(and(eq(t.watchSnapshots.workspaceId, workspaceId), lt(t.watchSnapshots.at, before))).orderBy(asc(sql`rowid`)),
      countKey: async (workspaceId, watchId, r2Key) => {
        const [row] = await db.select({ n: sql<number>`count(*)` }).from(t.watchSnapshots).where(and(eq(t.watchSnapshots.workspaceId, workspaceId), eq(t.watchSnapshots.watchId, watchId), eq(t.watchSnapshots.r2Key, r2Key)))
        return Number(row?.n ?? 0)
      },
    },

    flows: {
      list: (workspaceId) => db.select().from(t.flows).where(eq(t.flows.workspaceId, workspaceId)).orderBy(asc(t.flows.name)),
      get: async (workspaceId, id) => first(await db.select().from(t.flows).where(and(eq(t.flows.workspaceId, workspaceId), eq(t.flows.id, id)))),
      put: (flow) => upsert(t.flows, flow, t.flows.id, eq(t.flows.workspaceId, flow.workspaceId)),
      remove: async (workspaceId, id) => {
        await db.delete(t.flowRuns).where(and(eq(t.flowRuns.workspaceId, workspaceId), eq(t.flowRuns.flowId, id)))
        await db.delete(t.flows).where(and(eq(t.flows.workspaceId, workspaceId), eq(t.flows.id, id)))
      },
      due: (now) => db.select().from(t.flows).where(and(eq(t.flows.paused, false), isNotNull(t.flows.nextRunAt), lte(t.flows.nextRunAt, now))).orderBy(asc(t.flows.nextRunAt)),
    },

    flowRuns: {
      get: async (workspaceId, id) => first(await db.select().from(t.flowRuns).where(and(eq(t.flowRuns.workspaceId, workspaceId), eq(t.flowRuns.id, id)))),
      list: (workspaceId, flowId, limit = 50) =>
        db.select().from(t.flowRuns).where(and(eq(t.flowRuns.workspaceId, workspaceId), flowId === undefined ? undefined : eq(t.flowRuns.flowId, flowId))).orderBy(desc(t.flowRuns.queuedAt), desc(sql`rowid`)).limit(limit),
      listSince: (workspaceId, since) => db.select().from(t.flowRuns).where(and(eq(t.flowRuns.workspaceId, workspaceId), gte(t.flowRuns.queuedAt, since))),
      running: () => db.select().from(t.flowRuns).where(eq(t.flowRuns.status, 'running')),
      queued: (limit) => db.select().from(t.flowRuns).where(eq(t.flowRuns.status, 'queued')).orderBy(asc(t.flowRuns.queuedAt), asc(sql`rowid`)).limit(limit),
      move: async (next, from) => {
        const { id, workspaceId, ...rest } = next
        const changed = await db.update(t.flowRuns).set(rest).where(and(eq(t.flowRuns.id, id), eq(t.flowRuns.workspaceId, workspaceId), eq(t.flowRuns.status, from))).returning({ id: t.flowRuns.id })
        return changed.length === 1
      },
      put: (run) => upsert(t.flowRuns, run, t.flowRuns.id, eq(t.flowRuns.workspaceId, run.workspaceId)),
    },

    uiSnapshots: {
      list: (workspaceId, filter = {}) =>
        db.select().from(t.uiSnapshots)
          .where(and(
            eq(t.uiSnapshots.workspaceId, workspaceId),
            filter.packageName === undefined ? undefined : eq(t.uiSnapshots.packageName, filter.packageName),
            filter.flowName === undefined ? undefined : eq(t.uiSnapshots.flowName, filter.flowName),
          ))
          .orderBy(desc(t.uiSnapshots.capturedAt), desc(sql`rowid`)),
      get: async (workspaceId, id) => first(await db.select().from(t.uiSnapshots).where(and(eq(t.uiSnapshots.workspaceId, workspaceId), eq(t.uiSnapshots.id, id)))),
      add: async (row) => {
        await db.insert(t.uiSnapshots).values(rowFor(t.uiSnapshots, row))
      },
      remove: async (workspaceId, ids) => {
        for (let i = 0; i < ids.length; i += 50) {
          await db.delete(t.uiSnapshots).where(and(eq(t.uiSnapshots.workspaceId, workspaceId), inArray(t.uiSnapshots.id, ids.slice(i, i + 50))))
        }
      },
    },

    uiShots: {
      present: async (workspaceId, sha256s) => {
        const found: string[] = []
        for (let i = 0; i < sha256s.length; i += 50) {
          const rows = await db.select({ sha256: t.uiShots.sha256 }).from(t.uiShots).where(and(eq(t.uiShots.workspaceId, workspaceId), inArray(t.uiShots.sha256, sha256s.slice(i, i + 50))))
          found.push(...rows.map((row) => row.sha256))
        }
        return found
      },
      add: async (shot) => {
        await db.insert(t.uiShots).values(shot).onConflictDoNothing()
      },
      get: async (workspaceId, sha256) => first(await db.select({ contentType: t.uiShots.contentType }).from(t.uiShots).where(and(eq(t.uiShots.workspaceId, workspaceId), eq(t.uiShots.sha256, sha256)))),
      remove: async (workspaceId, sha256s) => {
        for (let i = 0; i < sha256s.length; i += 50) {
          await db.delete(t.uiShots).where(and(eq(t.uiShots.workspaceId, workspaceId), inArray(t.uiShots.sha256, sha256s.slice(i, i + 50))))
        }
      },
    },

    hosts: {
      backoff: async (host) => first(await db.select().from(t.hostBackoffs).where(eq(t.hostBackoffs.host, host))),
      putBackoff: (backoff) => upsert(t.hostBackoffs, backoff, t.hostBackoffs.host),
      take: async (host, at, since, cap) => {
        const rows = await db.all(
          sql`INSERT INTO host_hits (host, at) SELECT ${host}, ${at} WHERE (SELECT count(*) FROM host_hits WHERE host = ${host} AND at >= ${since}) < ${cap} RETURNING id`,
        )
        return rows.length > 0
      },
      pruneHits: async (before) => {
        await db.delete(t.hostHits).where(lt(t.hostHits.at, before))
      },
    },

    channels: {
      list: (workspaceId) => db.select().from(t.alertChannels).where(eq(t.alertChannels.workspaceId, workspaceId)).orderBy(asc(sql`rowid`)),
      get: async (workspaceId, id) => first(await db.select().from(t.alertChannels).where(and(eq(t.alertChannels.workspaceId, workspaceId), eq(t.alertChannels.id, id)))),
      put: (channel) => upsert(t.alertChannels, channel, t.alertChannels.id, eq(t.alertChannels.workspaceId, channel.workspaceId)),
      setError: async (workspaceId, id, error, at) => {
        await db.update(t.alertChannels).set({ lastError: error, lastErrorAt: at }).where(and(eq(t.alertChannels.workspaceId, workspaceId), eq(t.alertChannels.id, id)))
      },
      setSecret: async (workspaceId, id, secretCipher) => {
        await db.update(t.alertChannels).set({ secretCipher }).where(and(eq(t.alertChannels.workspaceId, workspaceId), eq(t.alertChannels.id, id)))
      },
      remove: async (workspaceId, id) => {
        const gone = await db.delete(t.alertChannels).where(and(eq(t.alertChannels.workspaceId, workspaceId), eq(t.alertChannels.id, id))).returning({ id: t.alertChannels.id })
        return gone.length > 0
      },
    },

    rules: {
      list: async (workspaceId) => (await db.select().from(t.alertRules).where(eq(t.alertRules.workspaceId, workspaceId)).orderBy(asc(sql`rowid`))).map(toRule),
      put: async (rule) => {
        await db.batch([
          db.delete(t.alertRules).where(and(eq(t.alertRules.workspaceId, rule.workspaceId), eq(t.alertRules.subject, rule.subject), eq(t.alertRules.subjectId, rule.subjectId))),
          db.insert(t.alertRules).values(rowFor(t.alertRules, rule)),
        ])
      },
      remove: async (workspaceId, id) => {
        const gone = await db.delete(t.alertRules).where(and(eq(t.alertRules.workspaceId, workspaceId), eq(t.alertRules.id, id))).returning({ id: t.alertRules.id })
        return gone.length > 0
      },
    },

    alertSends: {
      countForSubject: async (workspaceId, key, since) => {
        const subject = or(eq(t.alertSends.subjectId, key), and(sql`${t.alertSends.subjectId} is null`, eq(t.alertSends.watchId, key)))
        const [row] = await db.select({ n: sql<number>`count(*)` }).from(t.alertSends).where(and(eq(t.alertSends.workspaceId, workspaceId), subject, gt(t.alertSends.at, since)))
        return Number(row?.n ?? 0)
      },
      countForChannel: async (workspaceId, channelId, since) => {
        const [row] = await db.select({ n: sql<number>`count(*)` }).from(t.alertSends).where(and(eq(t.alertSends.workspaceId, workspaceId), eq(t.alertSends.channelId, channelId), gt(t.alertSends.at, since)))
        return Number(row?.n ?? 0)
      },
      list: (workspaceId, filter) =>
        db.select().from(t.alertSends).where(and(eq(t.alertSends.workspaceId, workspaceId), gte(t.alertSends.at, filter.from))).orderBy(desc(t.alertSends.at), desc(sql`rowid`)).limit(filter.limit),
      add: async (send) => {
        await db.insert(t.alertSends).values(rowFor(t.alertSends, send))
      },
    },

    held: {
      add: async (alert) => {
        await db.insert(t.heldAlerts).values(rowFor(t.heldAlerts, alert))
      },
      list: (workspaceId) => db.select().from(t.heldAlerts).where(eq(t.heldAlerts.workspaceId, workspaceId)).orderBy(asc(t.heldAlerts.notBefore), asc(sql`rowid`)),
      countForSubject: async (workspaceId, key) => {
        const subject = or(eq(t.heldAlerts.subjectId, key), and(sql`${t.heldAlerts.subjectId} is null`, eq(t.heldAlerts.watchId, key)))
        const [row] = await db.select({ n: sql<number>`count(*)` }).from(t.heldAlerts).where(and(eq(t.heldAlerts.workspaceId, workspaceId), subject))
        return Number(row?.n ?? 0)
      },
      takeReady: async (now) => db.delete(t.heldAlerts).where(lte(t.heldAlerts.notBefore, now)).returning(),
    },

    digests: {
      has: async (workspaceId, week) =>
        (await db.select({ week: t.digestMarks.week }).from(t.digestMarks).where(and(eq(t.digestMarks.workspaceId, workspaceId), eq(t.digestMarks.week, week)))).length > 0,
      add: async (workspaceId, week) => {
        await db.insert(t.digestMarks).values({ workspaceId, week }).onConflictDoNothing()
      },
    },

    shares: {
      byId: async (id) => first(await db.select().from(t.shareLinks).where(eq(t.shareLinks.id, id))),
      add: async (share) => {
        await db.insert(t.shareLinks).values(rowFor(t.shareLinks, share))
      },
    },

    settings: {
      plans: async () => ((first(await db.select().from(t.settings).where(eq(t.settings.key, 'plans')))?.value as PlanRecord[] | undefined) ?? null),
      setPlans: (plans) => upsert(t.settings, { key: 'plans', value: plans }, t.settings.key),
      fingerprints: async () => ((first(await db.select().from(t.settings).where(eq(t.settings.key, 'fingerprints')))?.value as SdkRule[] | undefined) ?? null),
      setFingerprints: (rules) => upsert(t.settings, { key: 'fingerprints', value: rules }, t.settings.key),
    },

    blocks: {
      list: () => db.select().from(t.blockHosts).orderBy(asc(t.blockHosts.at)),
      put: (block) => upsert(t.blockHosts, block, t.blockHosts.host),
    },

    blockRequests: {
      list: () => db.select().from(t.blockRequests).orderBy(asc(sql`rowid`)),
      countByEmail: async (email) => {
        const [row] = await db.select({ n: sql<number>`count(*)` }).from(t.blockRequests).where(eq(t.blockRequests.email, email))
        return Number(row?.n ?? 0)
      },
      add: async (request) => {
        await db.insert(t.blockRequests).values(rowFor(t.blockRequests, request))
      },
    },

    phoneSessions: {
      byId: async (id) => first(await db.select().from(t.phoneSessions).where(eq(t.phoneSessions.id, id))) ?? null,
      get: async (workspaceId, id) => first(await db.select().from(t.phoneSessions).where(and(eq(t.phoneSessions.workspaceId, workspaceId), eq(t.phoneSessions.id, id)))) ?? null,
      listSince: (workspaceId, since) => db.select().from(t.phoneSessions).where(and(eq(t.phoneSessions.workspaceId, workspaceId), gte(t.phoneSessions.openedAt, since))).orderBy(asc(t.phoneSessions.openedAt)),
      open: (workspaceId) => db.select().from(t.phoneSessions).where(workspaceId === undefined ? isNull(t.phoneSessions.endedAt) : and(eq(t.phoneSessions.workspaceId, workspaceId), isNull(t.phoneSessions.endedAt))),
      held: (now) => db.select().from(t.phoneSessions).where(and(isNull(t.phoneSessions.releasedAt), or(isNull(t.phoneSessions.endedAt), gt(t.phoneSessions.leaseUntil, now)))),
      put: (session) => upsert(t.phoneSessions, session, t.phoneSessions.id, eq(t.phoneSessions.workspaceId, session.workspaceId)),
    },

    adminActions: {
      add: async (action) => {
        await db.insert(t.adminActions).values(rowFor(t.adminActions, action))
      },
      list: ({ workspaceId, limit }) =>
        db.select().from(t.adminActions)
          .where(workspaceId === undefined ? undefined : eq(t.adminActions.workspaceId, workspaceId))
          .orderBy(desc(t.adminActions.at), desc(sql`rowid`))
          .limit(limit),
    },

    eraseWorkspace: async (workspaceId) => {
      await db.batch([
        db.delete(t.apiTokens).where(eq(t.apiTokens.workspaceId, workspaceId)),
        db.delete(t.billingNotices).where(eq(t.billingNotices.workspaceId, workspaceId)),
        db.delete(t.capacityChoices).where(eq(t.capacityChoices.workspaceId, workspaceId)),
        db.delete(t.trackedApps).where(eq(t.trackedApps.workspaceId, workspaceId)),
        db.delete(t.snapshots).where(eq(t.snapshots.workspaceId, workspaceId)),
        db.delete(t.changeEvents).where(eq(t.changeEvents.workspaceId, workspaceId)),
        db.delete(t.analyses).where(eq(t.analyses.workspaceId, workspaceId)),
        db.delete(t.watches).where(eq(t.watches.workspaceId, workspaceId)),
        db.delete(t.watchRuns).where(eq(t.watchRuns.workspaceId, workspaceId)),
        db.delete(t.watchSnapshots).where(eq(t.watchSnapshots.workspaceId, workspaceId)),
        db.delete(t.flowRuns).where(eq(t.flowRuns.workspaceId, workspaceId)),
        db.delete(t.flows).where(eq(t.flows.workspaceId, workspaceId)),
        db.delete(t.uiSnapshots).where(eq(t.uiSnapshots.workspaceId, workspaceId)),
        db.delete(t.uiShots).where(eq(t.uiShots.workspaceId, workspaceId)),
        db.delete(t.alertChannels).where(eq(t.alertChannels.workspaceId, workspaceId)),
        db.delete(t.alertRules).where(eq(t.alertRules.workspaceId, workspaceId)),
        db.delete(t.alertSends).where(eq(t.alertSends.workspaceId, workspaceId)),
        db.delete(t.heldAlerts).where(eq(t.heldAlerts.workspaceId, workspaceId)),
        db.delete(t.digestMarks).where(eq(t.digestMarks.workspaceId, workspaceId)),
        db.delete(t.shareLinks).where(eq(t.shareLinks.workspaceId, workspaceId)),
        db.delete(t.phoneSessions).where(eq(t.phoneSessions.workspaceId, workspaceId)),
        db.delete(t.sessions).where(eq(t.sessions.workspaceId, workspaceId)),
        db.delete(t.workspaces).where(eq(t.workspaces.id, workspaceId)),
      ])
    },
  }
}
