import type { Watch } from './model'
import type { Store } from './store'

/**
 * Each watch runs on its own Durable Object alarm (WatchAlarm, keyed `workspaceId:watchId`).
 * The scheduler sets that alarm to the watch's next run, or clears it when the watch is
 * paused, removed or erased. Cron Triggers stop at one minute; alarms do not.
 */
export interface WatchScheduler {
  /** `at` null clears the alarm and forgets the watch. */
  set(workspaceId: string, watchId: string, at: number | null): Promise<void>
}

/** When the alarm should fire for this watch, or null for no alarm. */
export function alarmFor(watch: Watch, suspended = false): number | null {
  return watch.paused || suspended ? null : watch.nextRunAt
}

export function watchKey(workspaceId: string, watchId: string): string {
  return `${workspaceId}:${watchId}`
}

/**
 * The store with every watch write mirrored to its alarm, so creating, pausing, resuming,
 * deleting, a plan downgrade and an account purge all set or clear it, whichever path wrote it.
 */
export function scheduledStore(store: Store, scheduler: WatchScheduler): Store {
  return {
    ...store,
    watches: {
      ...store.watches,
      async put(watch) {
        await store.watches.put(watch)
        await scheduler.set(watch.workspaceId, watch.id, alarmFor(watch))
      },
      async remove(workspaceId, id) {
        const removed = await store.watches.remove(workspaceId, id)
        await scheduler.set(workspaceId, id, null)
        return removed
      },
    },
    async eraseWorkspace(workspaceId) {
      const watches = await store.watches.list(workspaceId)
      await store.eraseWorkspace(workspaceId)
      for (const watch of watches) await scheduler.set(workspaceId, watch.id, null)
    },
  }
}

// --- the Durable Object ---

/** The parts of the Durable Object runtime WatchAlarm uses. SQLite-backed storage. */
export interface AlarmStorage {
  get<T>(key: string): Promise<T | undefined>
  put(key: string, value: unknown): Promise<void>
  deleteAll(): Promise<void>
  getAlarm(): Promise<number | null>
  setAlarm(at: number): Promise<void>
  deleteAlarm(): Promise<void>
}

export interface DurableObjectStateLike {
  storage: AlarmStorage
}

export interface DurableObjectNamespaceLike {
  idFromName(name: string): unknown
  get(id: unknown): { fetch(input: string, init?: RequestInit): Promise<Response> }
}

/** Runs one watch and says when to fire next (null: no alarm). CloudService.runWatchAlarm. */
export type WatchRunner = (workspaceId: string, watchId: string) => Promise<number | null>

type Target = { workspaceId: string; watchId: string }

/**
 * One per watch. The Worker sets or clears its alarm; the alarm runs the watch through the
 * service (results and diffs go to D1) and sets the next alarm from the watch's new nextRunAt.
 */
export class WatchAlarmCore {
  constructor(
    private readonly storage: AlarmStorage,
    private readonly run: WatchRunner,
    private readonly now: () => number = () => Date.now(),
  ) {}

  async fetch(request: Request): Promise<Response> {
    const { workspaceId, watchId, at } = (await request.json()) as Target & { at: number | null }
    if (at === null) {
      await this.storage.deleteAlarm()
      await this.storage.deleteAll()
    } else {
      await this.storage.put('watch', { workspaceId, watchId })
      await this.storage.setAlarm(Math.max(at, this.now()))
    }
    return new Response(null, { status: 204 })
  }

  async alarm(): Promise<void> {
    const target = await this.storage.get<Target>('watch')
    if (!target) return
    const next = await this.run(target.workspaceId, target.watchId)
    if (next === null) await this.storage.deleteAlarm()
    else await this.storage.setAlarm(Math.max(next, this.now() + 1000))
  }
}

/** The scheduler the Worker uses: one Durable Object per watch. */
export function durableScheduler(namespace: DurableObjectNamespaceLike): WatchScheduler {
  return {
    async set(workspaceId, watchId, at) {
      const stub = namespace.get(namespace.idFromName(watchKey(workspaceId, watchId)))
      const response = await stub.fetch('https://watch-alarm/set', { method: 'POST', body: JSON.stringify({ workspaceId, watchId, at }) })
      if (!response.ok) throw new Error(`Setting the alarm for watch ${watchId} failed with ${response.status}.`)
    },
  }
}
