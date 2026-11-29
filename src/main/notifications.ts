import { EventEmitter } from 'node:events'
import type { Adb } from './adb'

/** One notification the phone is showing, from `dumpsys notification --noredact`. */
export interface PostedNotification {
  /** Android's notification key: user|package|id|tag|uid. Updates to a notification keep it. */
  key: string
  app: string
  channel?: string
  title?: string
  text?: string
}

/** A posted notification as Sideglass logs it. */
export interface NotificationEntry extends PostedNotification {
  id: string
  /** When Sideglass first saw it. */
  at: number
  /** When its title or text last changed. */
  updatedAt: number
  updates: number
  /** Latest request from this app (or an unattributed one) that started just before it appeared. */
  requestId?: string
  /** Latest capture-phone input just before it appeared. */
  inputId?: string
}

/** How far back a request counts as what woke the app. */
export const WAKE_WINDOW_MS = 30_000

/** Extras print as `String (Hi)`, `CharSequence (Hi)`, a bare `Hi`, or `null`. */
function extra(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  let v = value.trim()
  const wrapped = /^[\w.$]+ \(([\s\S]*)\)$/.exec(v)
  if (wrapped) v = wrapped[1]
  return v === '' || v === 'null' ? undefined : v
}

/** Notifications in the active list of a `dumpsys notification --noredact` dump. */
export function parseNotifications(dump: string): PostedNotification[] {
  const out: PostedNotification[] = []
  const start = dump.indexOf('Notification List:')
  if (start === -1) return out
  const rest = dump.slice(start + 'Notification List:'.length)
  // The list ends at the next section header, which is indented as much as "Notification List:".
  const end = /\n {2}\S/.exec(rest)
  const list = end ? rest.slice(0, end.index) : rest
  for (const block of list.split(/\n(?= {4}NotificationRecord\()/)) {
    const head = /NotificationRecord\(\S+: pkg=(\S+) .*?key=\S+?: Notification\(channel=(\S+)/.exec(block)
    const key = /\n {6}key=(\S+)/.exec(block)?.[1]
    if (!head || !key) continue
    const field = (name: string) => {
      const m = new RegExp(`\\n {16}android\\.${name}=(.*)`).exec(block)
      return m ? extra(m[1]) : undefined
    }
    out.push({
      key,
      app: head[1],
      channel: head[2] === 'null' ? undefined : head[2],
      title: field('title'),
      text: field('bigText') ?? field('text'),
    })
  }
  return out
}

/** The request that most likely woke the app: the latest one that started before [at], within the window. */
export function wakeRequest(
  requests: Iterable<{ id: string; startedAt: number; app?: string }>,
  app: string,
  at: number,
  windowMs = WAKE_WINDOW_MS,
): string | undefined {
  let best: { id: string; startedAt: number } | undefined
  for (const r of requests) {
    if (r.app && r.app !== app) continue
    if (r.startedAt > at || at - r.startedAt > windowMs) continue
    if (!best || r.startedAt >= best.startedAt) best = r
  }
  return best?.id
}

/** What the log needs from the session to link a notification to what came before. */
export interface NotificationLinks {
  requests(): Iterable<{ id: string; startedAt: number; app?: string }>
  input(at: number): string | undefined
}

interface Seen {
  title?: string
  text?: string
  entry?: NotificationEntry
}

/**
 * Polls the phone's notification list every second. What is showing when it starts is the
 * baseline and is not logged. A key seen again with the same title and text is not a new row;
 * with a different title or text it updates the row (or adds one, if the first sighting was the baseline).
 */
export class NotificationLog extends EventEmitter {
  readonly entries: NotificationEntry[] = []
  private seen = new Map<string, Seen>()
  private timer: NodeJS.Timeout | null = null
  private busy = false
  private baseline = true
  private nextId = 0

  constructor(
    private readonly adb: Adb | null,
    private readonly links: NotificationLinks,
    private readonly intervalMs = 1000,
  ) {
    super()
  }

  start(): void {
    void this.poll()
    this.timer = setInterval(() => void this.poll(), this.intervalMs)
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  clear(): void {
    this.entries.length = 0
    for (const s of this.seen.values()) s.entry = undefined
  }

  private async poll(): Promise<void> {
    if (this.busy || !this.adb) return
    this.busy = true
    try {
      const dump = await this.adb.shell('dumpsys notification --noredact', 10_000)
      this.ingest(parseNotifications(dump), Date.now())
    } catch {
      // The phone may be rebooting; try again next tick.
    } finally {
      this.busy = false
    }
  }

  /** Apply one poll's result. */
  ingest(posted: PostedNotification[], now: number): void {
    const live = new Set<string>()
    for (const n of posted) {
      live.add(n.key)
      const prev = this.seen.get(n.key)
      if (!prev) {
        const s: Seen = { title: n.title, text: n.text }
        this.seen.set(n.key, s)
        if (!this.baseline) s.entry = this.add(n, now)
        continue
      }
      if (prev.title === n.title && prev.text === n.text) continue
      prev.title = n.title
      prev.text = n.text
      if (prev.entry) {
        prev.entry.title = n.title
        prev.entry.text = n.text
        prev.entry.updatedAt = now
        prev.entry.updates++
        this.emit('notification', prev.entry)
      } else {
        prev.entry = this.add(n, now)
      }
    }
    // A notification that was removed and posted again under the same key is a new one.
    for (const key of this.seen.keys()) if (!live.has(key)) this.seen.delete(key)
    this.baseline = false
  }

  private add(n: PostedNotification, now: number): NotificationEntry {
    const row: NotificationEntry = {
      ...n,
      id: `n${now.toString(36)}-${this.nextId++}`,
      at: now,
      updatedAt: now,
      updates: 0,
      requestId: wakeRequest(this.links.requests(), n.app, now),
      inputId: this.links.input(now),
    }
    this.entries.push(row)
    if (this.entries.length > 1000) this.entries.shift()
    this.emit('notification', row)
    return row
  }
}
