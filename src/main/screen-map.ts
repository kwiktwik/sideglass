import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { PhoneInput } from './timeline'
import { parseUiDump, structureHash, type UiNode } from './ui-dump'

/** One time the phone was on a screen: from the tap that brought it there (or first sight) until it moved on. */
export interface ScreenVisit {
  from: number
  to?: number
}

/** A distinct screen: the same activity with the same structure, whatever the text says. */
export interface ScreenNode {
  id: string
  activity: string
  hash: string
  /** Short name shown on the graph: the activity's class name. */
  label: string
  firstAt: number
  lastAt: number
  visits: ScreenVisit[]
  /** The elements on screen the last time it was seen. */
  ui: UiNode[]
  /** Calls this screen made, kept so a saved map still has them after the capture is gone. */
  requestIds: string[]
}

/** One move from a screen to another, in the order it happened. */
export interface ScreenEdge {
  seq: number
  from: string
  to: string
  at: number
  /** The tap (or swipe, key, text) that moved the phone. Empty when it moved by itself. */
  inputId?: string
  label: string
}

export interface ScreenMapData {
  nodes: ScreenNode[]
  edges: ScreenEdge[]
}

/** What one look at the phone returned. */
export interface ScreenSnapshot {
  at: number
  /** `package/Activity` of the foreground window. */
  activity: string
  /** The raw `uiautomator dump`. */
  xml: string
  png?: Buffer
}

/** `com.example/.ui.MainActivity` → `MainActivity`. */
export function activityLabel(activity: string): string {
  const cls = activity.split('/').pop() ?? activity
  return cls.split(/[.$]/).filter(Boolean).pop() ?? activity
}

/** The foreground activity from `dumpsys activity activities`, or '' when it cannot be read. */
export function parseResumedActivity(dump: string): string {
  for (const line of dump.split('\n')) {
    if (!/ResumedActivity/.test(line)) continue
    const m = /([A-Za-z][\w.]*)\/([\w.$]+)/.exec(line)
    if (m) return `${m[1]}/${m[2]}`
  }
  return ''
}

const MAX_NODES = 200
const MAX_EDGES = 2000

/**
 * The screens one session visited. Screens are looked at (`observe`), not guessed: the caller reads the phone
 * after an input and whenever it is asked. A screen seen again is the same node; each move is a new edge.
 */
export class ScreenMap {
  readonly nodes = new Map<string, ScreenNode>()
  readonly edges: ScreenEdge[] = []
  /** Screenshots by node id. They stay out of [nodes] so the list sent to the window stays small. */
  readonly shots = new Map<string, Buffer>()
  private current: string | null = null
  /** Screenshots changed since the last [save]. */
  private readonly dirty = new Set<string>()
  private seq = 0

  /** Ids come from the full activity name and the structure, so the same screen gets the same id in every session and two packages' `MainActivity` stay apart. */
  static nodeId(activity: string, hash: string): string {
    const key = createHash('sha1').update(`${activity}\n${hash}`).digest('hex').slice(0, 12)
    return `${activityLabel(activity)}-${key}`.replace(/[^\w.-]/g, '_')
  }

  get currentId(): string | null {
    return this.current
  }

  /**
   * Record the phone as it is now. Returns the node it is on, and `changed` when this is a new screen or a move.
   * [inputs] are the timeline's inputs, used to name the tap that caused a move.
   */
  observe(snap: ScreenSnapshot, inputs: readonly PhoneInput[] = []): { node: ScreenNode; changed: boolean } | null {
    if (!snap.xml.includes('<hierarchy')) return null
    const hash = structureHash(snap.xml)
    const activity = snap.activity || 'unknown'
    const id = ScreenMap.nodeId(activity, hash)
    let node = this.nodes.get(id)
    const moved = this.current !== id
    if (!node) {
      if (this.nodes.size >= MAX_NODES) return null
      node = { id, activity, hash, label: activityLabel(activity), firstAt: snap.at, lastAt: snap.at, visits: [], ui: [], requestIds: [] }
      this.nodes.set(id, node)
    }
    node.lastAt = snap.at
    node.ui = parseUiDump(snap.xml)
    if (snap.png && snap.png.length > 0) {
      this.shots.set(id, snap.png)
      this.dirty.add(id)
    }
    if (!moved) return { node, changed: false }

    const previous = this.current ? this.nodes.get(this.current) : undefined
    const input = previous ? this.causeOf(inputs, previous, snap.at) : undefined
    const from = input?.at ?? (previous ? snap.at : 0)
    if (previous) {
      const open = previous.visits[previous.visits.length - 1]
      if (open && open.to === undefined) open.to = from
      if (this.edges.length < MAX_EDGES) {
        this.edges.push({ seq: this.seq++, from: previous.id, to: id, at: snap.at, inputId: input?.id, label: input?.label ?? 'No input (it moved by itself)' })
      }
    }
    node.visits.push({ from })
    this.current = id
    return { node, changed: true }
  }

  /** The last input made while the phone was on [previous], the one that most likely moved it. Taps beat keys and typing. */
  private causeOf(inputs: readonly PhoneInput[], previous: ScreenNode, at: number): PhoneInput | undefined {
    const since = previous.visits[previous.visits.length - 1]?.from ?? 0
    // Strictly after the visit opened: the tap that opened this screen did not also leave it.
    const within = inputs.filter((i) => i.device === 'capture' && i.at <= at && i.at > since)
    for (const kinds of [['tap'], ['key'], ['swipe', 'scroll', 'text']]) {
      const hit = within.filter((i) => kinds.includes(i.kind)).pop()
      if (hit) return hit
    }
    return undefined
  }

  /** Window of each visit that is still open ends now. Used when asking which calls a screen made. */
  windows(node: ScreenNode, now = Date.now()): [number, number][] {
    return node.visits.map((v) => [v.from, v.to ?? now])
  }

  /** Request ids whose start falls inside a visit of [node]; also remembered on the node for a saved map. */
  callsOf(node: ScreenNode, requests: Iterable<{ id: string; startedAt: number }>, now = Date.now()): string[] {
    const windows = this.windows(node, now)
    const ids = new Set(node.requestIds)
    for (const r of requests) if (windows.some(([from, to]) => r.startedAt >= from && r.startedAt < to)) ids.add(r.id)
    node.requestIds = [...ids]
    return node.requestIds
  }

  /** Fill in every screen's calls from [requests], so a save keeps them all. */
  refreshCalls(requests: Iterable<{ id: string; startedAt: number }>, now = Date.now()): void {
    const list = [...requests]
    for (const node of this.nodes.values()) this.callsOf(node, list, now)
  }

  data(): ScreenMapData {
    return { nodes: [...this.nodes.values()], edges: [...this.edges] }
  }

  clear(): void {
    this.nodes.clear()
    this.edges.length = 0
    this.shots.clear()
    this.dirty.clear()
    this.current = null
    this.seq = 0
  }

  /** Write `map.json` and one PNG per screen into [dir]. */
  save(dir: string): void {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'map.json'), JSON.stringify({ version: 1, ...this.data() }))
    for (const id of this.dirty) {
      const png = this.shots.get(id)
      if (png) writeFileSync(join(dir, `${id}.png`), png)
    }
    this.dirty.clear()
  }

  /** Read back what [save] wrote. A missing or damaged folder gives an empty map. */
  static load(dir: string): ScreenMap {
    const map = new ScreenMap()
    try {
      const raw = JSON.parse(readFileSync(join(dir, 'map.json'), 'utf8')) as Partial<ScreenMapData>
      for (const n of raw.nodes ?? []) map.nodes.set(n.id, n)
      map.edges.push(...(raw.edges ?? []))
      map.seq = map.edges.reduce((max, e) => Math.max(max, e.seq + 1), 0)
      for (const name of readdirSync(dir)) {
        const id = name.replace(/\.png$/, '')
        if (name.endsWith('.png') && map.nodes.has(id)) map.shots.set(id, readFileSync(join(dir, name)))
      }
    } catch {
      map.clear()
    }
    return map
  }
}

/** One screen per line, and the taps between them in order. What the MCP tool prints. */
export function describeMap(data: ScreenMapData, callCount: (node: ScreenNode) => number): string {
  if (!data.nodes.length) return 'No screens yet. Tap around, or call screen_map with action "capture".'
  const nodes = [...data.nodes].sort((a, b) => a.firstAt - b.firstAt)
  const name = new Map(nodes.map((n) => [n.id, n.label]))
  const lines = [`${nodes.length} screen${nodes.length === 1 ? '' : 's'}, ${data.edges.length} move${data.edges.length === 1 ? '' : 's'}`, '', 'Screens:']
  for (const n of nodes) lines.push(`  ${n.id}  ${n.activity}  ${n.ui.length} elements, ${callCount(n)} calls`)
  lines.push('', 'Moves, in order:')
  for (const e of data.edges) lines.push(`  ${e.seq + 1}. ${name.get(e.from)} → ${name.get(e.to)}  (${e.label})`)
  return lines.join('\n')
}
