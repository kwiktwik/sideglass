import type { UiNode } from './ui-dump'

/**
 * A UI snapshot: every screen an app showed while a flow ran on a device, and the diff of two of them.
 * Pure, with no Node imports, because Sideglass Cloud imports this file on Cloudflare Workers the same way it
 * imports version-diff.ts. Hashing a screenshot happens in the runner, not here.
 */

export const UI_SNAPSHOT_FORMAT = 1

/** Limits the runner truncates to and the validator enforces. */
export const UI_SNAPSHOT_LIMITS = {
  screens: 200,
  elements: 400,
  structureLines: 1000,
  stringLength: 200,
  edges: 2000,
  notifications: 200,
} as const

/** Pairing thresholds (Jaccard similarity of structure lines). */
export const SAME_ACTIVITY_THRESHOLD = 0.5
export const ANY_ACTIVITY_THRESHOLD = 0.8

export interface UiSnapshotCall {
  method: string
  host: string
  template: string
  /** The shape of the response body (field names and types, no values), when the run could see it (P4-14). */
  shape?: string
}

export interface UiSnapshotScreen {
  /** ScreenMap.nodeId(activity, hash) */
  id: string
  /** package/Activity */
  activity: string
  label: string
  /** structureHash */
  hash: string
  /** structureLines */
  structure: string[]
  /** parseUiDump, capped */
  elements: UiNode[]
  /** Indexes into elements whose text changed between two looks. */
  volatile: number[]
  /** Hex sha256 of the PNG file, null when there is no screenshot. */
  shotSha256: string | null
  /** Index of the flow step that first reached the screen. */
  step: number
  /** Empty unless a capture proxy was running. */
  calls: UiSnapshotCall[]
}

export interface UiSnapshotStep {
  index: number
  do: string
  ok: boolean
  error?: string
  screenId?: string
}

export interface UiSnapshot {
  format: 1
  packageName: string
  versionName: string
  versionCode: number | null
  flow: { name: string; sha256: string; steps: number }
  device: { model: string; sdk: number; width: number; height: number; density: number; locale: string }
  capturedAt: number
  durationMs: number
  /** False when a step failed and the run stopped early. */
  complete: boolean
  steps: UiSnapshotStep[]
  screens: UiSnapshotScreen[]
  edges: { from: string; to: string; step: number; label: string }[]
  notifications: { channel: string; title: string; text: string }[]
}

// ---------------------------------------------------------------------------------------------------------------
// Validation

const fail = (path: string, why: string): never => {
  throw new Error(`Invalid UI snapshot: ${path} ${why}`)
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

function obj(v: unknown, path: string): Record<string, unknown> {
  return isObject(v) ? v : fail(path, 'must be an object')
}

function arr(v: unknown, path: string, max: number): unknown[] {
  if (!Array.isArray(v)) return fail(path, 'must be an array')
  if (v.length > max) return fail(path, `has ${v.length} entries, the limit is ${max}`)
  return v
}

function str(v: unknown, path: string): string {
  if (typeof v !== 'string') return fail(path, 'must be a string')
  if (v.length > UI_SNAPSHOT_LIMITS.stringLength) return fail(path, `is ${v.length} characters, the limit is ${UI_SNAPSHOT_LIMITS.stringLength}`)
  return v
}

function num(v: unknown, path: string): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fail(path, 'must be a number')
}

function bool(v: unknown, path: string): boolean {
  return typeof v === 'boolean' ? v : fail(path, 'must be true or false')
}

function validateElement(v: unknown, path: string): void {
  const e = obj(v, path)
  for (const k of ['text', 'desc', 'id', 'cls']) str(e[k], `${path}.${k}`)
  bool(e.clickable, `${path}.clickable`)
  const b = arr(e.bounds, `${path}.bounds`, 4)
  if (b.length !== 4) fail(`${path}.bounds`, 'must have four numbers')
  b.forEach((n, i) => num(n, `${path}.bounds[${i}]`))
}

function validateScreen(v: unknown, path: string): void {
  const s = obj(v, path)
  for (const k of ['id', 'activity', 'label', 'hash']) str(s[k], `${path}.${k}`)
  arr(s.structure, `${path}.structure`, UI_SNAPSHOT_LIMITS.structureLines).forEach((l, i) => str(l, `${path}.structure[${i}]`))
  const elements = arr(s.elements, `${path}.elements`, UI_SNAPSHOT_LIMITS.elements)
  elements.forEach((e, i) => validateElement(e, `${path}.elements[${i}]`))
  arr(s.volatile, `${path}.volatile`, UI_SNAPSHOT_LIMITS.elements).forEach((n, i) => {
    const at = num(n, `${path}.volatile[${i}]`)
    if (!Number.isInteger(at) || at < 0 || at >= elements.length) fail(`${path}.volatile[${i}]`, 'must index into elements')
  })
  if (s.shotSha256 !== null && !(typeof s.shotSha256 === 'string' && /^[0-9a-f]{64}$/.test(s.shotSha256))) {
    fail(`${path}.shotSha256`, 'must be null or 64 hex characters')
  }
  num(s.step, `${path}.step`)
  arr(s.calls, `${path}.calls`, UI_SNAPSHOT_LIMITS.elements).forEach((c, i) => {
    const call = obj(c, `${path}.calls[${i}]`)
    for (const k of ['method', 'host', 'template']) str(call[k], `${path}.calls[${i}].${k}`)
    if (call.shape !== undefined) str(call.shape, `${path}.calls[${i}].shape`)
  })
}

/** Checks a parsed JSON value and returns it typed. Throws an Error that names the first bad field. */
export function validateUiSnapshot(input: unknown): UiSnapshot {
  const s = obj(input, 'snapshot')
  if (s.format !== UI_SNAPSHOT_FORMAT) fail('format', `must be ${UI_SNAPSHOT_FORMAT}`)
  str(s.packageName, 'packageName')
  str(s.versionName, 'versionName')
  if (s.versionCode !== null) num(s.versionCode, 'versionCode')
  const flow = obj(s.flow, 'flow')
  str(flow.name, 'flow.name')
  str(flow.sha256, 'flow.sha256')
  num(flow.steps, 'flow.steps')
  const device = obj(s.device, 'device')
  str(device.model, 'device.model')
  str(device.locale, 'device.locale')
  for (const k of ['sdk', 'width', 'height', 'density']) num(device[k], `device.${k}`)
  num(s.capturedAt, 'capturedAt')
  num(s.durationMs, 'durationMs')
  bool(s.complete, 'complete')
  arr(s.steps, 'steps', UI_SNAPSHOT_LIMITS.screens * 10).forEach((v, i) => {
    const step = obj(v, `steps[${i}]`)
    num(step.index, `steps[${i}].index`)
    str(step.do, `steps[${i}].do`)
    bool(step.ok, `steps[${i}].ok`)
    if (step.error !== undefined) str(step.error, `steps[${i}].error`)
    if (step.screenId !== undefined) str(step.screenId, `steps[${i}].screenId`)
  })
  arr(s.screens, 'screens', UI_SNAPSHOT_LIMITS.screens).forEach((v, i) => validateScreen(v, `screens[${i}]`))
  arr(s.edges, 'edges', UI_SNAPSHOT_LIMITS.edges).forEach((v, i) => {
    const edge = obj(v, `edges[${i}]`)
    str(edge.from, `edges[${i}].from`)
    str(edge.to, `edges[${i}].to`)
    num(edge.step, `edges[${i}].step`)
    str(edge.label, `edges[${i}].label`)
  })
  arr(s.notifications, 'notifications', UI_SNAPSHOT_LIMITS.notifications).forEach((v, i) => {
    const n = obj(v, `notifications[${i}]`)
    for (const k of ['channel', 'title', 'text']) str(n[k], `notifications[${i}].${k}`)
  })
  return input as UiSnapshot
}

// ---------------------------------------------------------------------------------------------------------------
// Diff

export interface ScreenRef {
  id: string
  activity: string
  label: string
  step: number
}

export interface TextChange {
  /** The resource id, or `Class#n` when the element has none. */
  element: string
  before: string
  after: string
}

export interface ScreenChange {
  before: ScreenRef
  after: ScreenRef
  /** Jaccard similarity of the two structures, 1 when the ids match. */
  similarity: number
  structureAdded: string[]
  structureRemoved: string[]
  textChanges: TextChange[]
  /** Text that differs but is marked volatile on either side: never counts as a change. */
  volatileTexts: TextChange[]
  clickableAdded: string[]
  clickableRemoved: string[]
  /** The two screenshots differ. A coarse flag, it does not make a screen changed by itself. */
  shotChanged: boolean
  /** The same structure lines in a different order: widgets moved without being added or removed. */
  orderChanged: boolean
  callsAdded: string[]
  callsRemoved: string[]
  /** Calls both sides make whose response shape differs. Empty when a side did not record shapes. */
  shapesChanged: string[]
}

export interface UiSnapshotDiff {
  /** True when anything is reported as a change. */
  changed: boolean
  incomplete: { before: boolean; after: boolean }
  /** When a side is incomplete: only screens reached at or before this step were compared. */
  comparedUpToStep: number | null
  /** The first failed step on each side, when the flow broke. */
  failedSteps: { before?: UiSnapshotStep; after?: UiSnapshotStep }
  screens: { added: ScreenRef[]; removed: ScreenRef[]; changed: ScreenChange[]; unchanged: number }
  edges: { added: string[]; removed: string[] }
  notifications: { added: string[]; removed: string[] }
  summary: string[]
}

const ref = (s: UiSnapshotScreen): ScreenRef => ({ id: s.id, activity: s.activity, label: s.label, step: s.step })

function jaccard(a: string[], b: string[]): number {
  const x = new Set(a)
  const y = new Set(b)
  if (!x.size && !y.size) return 1
  let both = 0
  for (const v of x) if (y.has(v)) both++
  return both / (x.size + y.size - both)
}

/** Multiset difference: what `a` has more of than `b`. */
function minus(a: string[], b: string[]): string[] {
  const left = new Map<string, number>()
  for (const v of b) left.set(v, (left.get(v) ?? 0) + 1)
  const out: string[] = []
  for (const v of a) {
    const n = left.get(v) ?? 0
    if (n > 0) left.set(v, n - 1)
    else out.push(v)
  }
  return out
}

const elementName = (e: UiNode) => e.id || e.text || e.desc || e.cls
const elementText = (e: UiNode) => e.text || e.desc

/** Pairs elements by resource id first (nth with the same id), then by class and position among the rest. */
function pairElements(a: UiNode[], b: UiNode[]): { name: string; ai: number; bi: number }[] {
  const pairs: { name: string; ai: number; bi: number }[] = []
  const take = (key: (e: UiNode) => string, only: (e: UiNode) => boolean, ai: number[], bi: number[], name: (e: UiNode, n: number) => string) => {
    const bySide = (idx: number[], list: UiNode[]) => {
      const m = new Map<string, number[]>()
      for (const i of idx) {
        if (!only(list[i])) continue
        const k = key(list[i])
        m.set(k, [...(m.get(k) ?? []), i])
      }
      return m
    }
    const ma = bySide(ai, a)
    const mb = bySide(bi, b)
    for (const [k, la] of ma) {
      const lb = mb.get(k) ?? []
      for (let n = 0; n < Math.min(la.length, lb.length); n++) pairs.push({ name: name(a[la[n]], n), ai: la[n], bi: lb[n] })
    }
  }
  const all = (n: number) => Array.from({ length: n }, (_, i) => i)
  take((e) => e.id, (e) => e.id !== '', all(a.length), all(b.length), (e, n) => (n ? `${e.id}#${n}` : e.id))
  const usedA = new Set(pairs.map((p) => p.ai))
  const usedB = new Set(pairs.map((p) => p.bi))
  take((e) => e.cls, () => true, all(a.length).filter((i) => !usedA.has(i)), all(b.length).filter((i) => !usedB.has(i)), (e, n) => `${e.cls}#${n}`)
  return pairs
}

const clickableNames = (s: UiSnapshotScreen) => s.elements.filter((e) => e.clickable).map((e) => e.id || e.text || e.desc || e.cls)
const callKey = (c: UiSnapshotCall) => `${c.method} ${c.host} ${c.template}`

function shapesChanged(before: UiSnapshotCall[], after: UiSnapshotCall[]): string[] {
  const was = new Map(before.filter((c) => c.shape !== undefined).map((c) => [callKey(c), c.shape]))
  return [...new Set(after.filter((c) => c.shape !== undefined && was.has(callKey(c)) && was.get(callKey(c)) !== c.shape).map(callKey))]
}

function compareScreens(before: UiSnapshotScreen, after: UiSnapshotScreen, similarity: number): ScreenChange {
  const volatile = new Set<string>()
  const textChanges: TextChange[] = []
  const volatileTexts: TextChange[] = []
  for (const p of pairElements(before.elements, after.elements)) {
    const x = before.elements[p.ai]
    const y = after.elements[p.bi]
    if (elementText(x) === elementText(y)) continue
    const change = { element: p.name, before: elementText(x), after: elementText(y) }
    if (before.volatile.includes(p.ai) || after.volatile.includes(p.bi)) {
      volatile.add(p.name)
      volatileTexts.push(change)
    } else textChanges.push(change)
  }
  return {
    before: ref(before),
    after: ref(after),
    similarity,
    structureAdded: minus(after.structure, before.structure),
    structureRemoved: minus(before.structure, after.structure),
    textChanges,
    volatileTexts,
    clickableAdded: minus(clickableNames(after), clickableNames(before)),
    clickableRemoved: minus(clickableNames(before), clickableNames(after)),
    shotChanged: before.shotSha256 !== after.shotSha256,
    orderChanged: before.structure.join('\n') !== after.structure.join('\n'),
    callsAdded: minus(after.calls.map(callKey), before.calls.map(callKey)),
    callsRemoved: minus(before.calls.map(callKey), after.calls.map(callKey)),
    shapesChanged: shapesChanged(before.calls, after.calls),
  }
}

const hasChange = (c: ScreenChange) =>
  c.orderChanged ||
  c.structureAdded.length > 0 ||
  c.structureRemoved.length > 0 ||
  c.textChanges.length > 0 ||
  c.clickableAdded.length > 0 ||
  c.clickableRemoved.length > 0 ||
  c.callsAdded.length > 0 ||
  c.callsRemoved.length > 0 ||
  c.shapesChanged.length > 0

/** The last step a side finished: Infinity for a complete run, the step before the failure otherwise. */
function lastFinished(s: UiSnapshot): number {
  if (s.complete) return Infinity
  const failed = s.steps.find((x) => !x.ok)
  return (failed ? failed.index : s.steps.length) - 1
}

/** Pairs unpaired screens greedily by the highest similarity at or above `threshold`. */
function pairGreedy(a: UiSnapshotScreen[], b: UiSnapshotScreen[], threshold: number, sameActivity: boolean): [UiSnapshotScreen, UiSnapshotScreen, number][] {
  const candidates: { x: UiSnapshotScreen; y: UiSnapshotScreen; sim: number; i: number }[] = []
  a.forEach((x, i) =>
    b.forEach((y, j) => {
      if (sameActivity && x.activity !== y.activity) return
      const sim = jaccard(x.structure, y.structure)
      if (sim >= threshold) candidates.push({ x, y, sim, i: i * 100000 + j })
    }),
  )
  candidates.sort((p, q) => q.sim - p.sim || p.i - q.i)
  const usedA = new Set<UiSnapshotScreen>()
  const usedB = new Set<UiSnapshotScreen>()
  const out: [UiSnapshotScreen, UiSnapshotScreen, number][] = []
  for (const c of candidates) {
    if (usedA.has(c.x) || usedB.has(c.y)) continue
    usedA.add(c.x)
    usedB.add(c.y)
    out.push([c.x, c.y, c.sim])
  }
  return out
}

export function diffUiSnapshots(before: UiSnapshot, after: UiSnapshot): UiSnapshotDiff {
  const incomplete = { before: !before.complete, after: !after.complete }
  const limit = Math.min(lastFinished(before), lastFinished(after))
  const limited = incomplete.before || incomplete.after
  const inScope = (s: UiSnapshotScreen) => !limited || s.step <= limit
  const failedSteps = { before: before.steps.find((s) => !s.ok), after: after.steps.find((s) => !s.ok) }

  let left = before.screens.filter(inScope)
  let right = after.screens.filter(inScope)
  const pairs: [UiSnapshotScreen, UiSnapshotScreen, number][] = []
  const drop = (pairsFound: [UiSnapshotScreen, UiSnapshotScreen, number][]) => {
    pairs.push(...pairsFound)
    left = left.filter((s) => !pairsFound.some((p) => p[0] === s))
    right = right.filter((s) => !pairsFound.some((p) => p[1] === s))
  }
  const rightIds = new Map(right.map((s) => [s.id, s]))
  drop(left.filter((s) => rightIds.has(s.id)).map((s) => [s, rightIds.get(s.id) as UiSnapshotScreen, 1]))
  drop(pairGreedy(left, right, SAME_ACTIVITY_THRESHOLD, true))
  drop(pairGreedy(left, right, ANY_ACTIVITY_THRESHOLD, false))

  const changed: ScreenChange[] = []
  let unchanged = 0
  for (const [x, y, sim] of pairs) {
    const c = compareScreens(x, y, sim)
    if (hasChange(c)) changed.push(c)
    else unchanged++
  }
  changed.sort((p, q) => p.before.step - q.before.step)

  // A paired screen keeps one label on both sides, so renaming an activity does not read as new navigation.
  const labelOf = (snap: UiSnapshot, side: 0 | 1) => {
    const m = new Map(snap.screens.map((s) => [s.id, s.label]))
    for (const p of pairs) m.set(p[side].id, p[1].label)
    return (id: string) => m.get(id) ?? id
  }
  const edgeKeys = (snap: UiSnapshot, side: 0 | 1) => {
    const label = labelOf(snap, side)
    return snap.edges.filter((e) => !limited || e.step <= limit).map((e) => `${label(e.from)} -> ${label(e.to)} (${e.label})`)
  }
  const notes = (snap: UiSnapshot) => snap.notifications.map((n) => `${n.channel}: ${n.title}`)

  const diff: UiSnapshotDiff = {
    changed: false,
    incomplete,
    comparedUpToStep: limited ? limit : null,
    failedSteps,
    screens: { added: right.map(ref), removed: left.map(ref), changed, unchanged },
    edges: { added: minus(edgeKeys(after, 1), edgeKeys(before, 0)), removed: minus(edgeKeys(before, 0), edgeKeys(after, 1)) },
    notifications: { added: minus(notes(after), notes(before)), removed: minus(notes(before), notes(after)) },
    summary: [],
  }
  diff.summary = summarize(diff)
  diff.changed =
    changed.length > 0 ||
    right.length > 0 ||
    left.length > 0 ||
    diff.edges.added.length + diff.edges.removed.length + diff.notifications.added.length + diff.notifications.removed.length > 0 ||
    failedSteps.before?.index !== failedSteps.after?.index
  return diff
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

function summarize(d: UiSnapshotDiff): string[] {
  const out: string[] = []
  const { before, after } = d.failedSteps
  if (after && !before) out.push(`The flow broke in the new version at step ${after.index} (${after.do})${after.error ? `: ${after.error}` : ''}.`)
  else if (before && !after) out.push(`The flow broke in the old version at step ${before.index} (${before.do}) but ran to the end in the new one.`)
  else if (before && after) out.push(`The flow broke in both versions, at step ${before.index} in the old and step ${after.index} in the new.`)
  if (d.comparedUpToStep !== null && d.comparedUpToStep < 0) out.push('No step finished in a run that stopped early, so no screens were compared.')
  else if (d.comparedUpToStep !== null) out.push(`Compared only the screens reached up to step ${d.comparedUpToStep}, because a run stopped early.`)
  if (d.screens.removed.length) out.push(`${plural(d.screens.removed.length, 'screen')} removed: ${d.screens.removed.map((s) => s.label).join(', ')}.`)
  if (d.screens.added.length) out.push(`${plural(d.screens.added.length, 'screen')} added: ${d.screens.added.map((s) => s.label).join(', ')}.`)
  for (const c of d.screens.changed) {
    if (c.orderChanged && !c.structureAdded.length && !c.structureRemoved.length) out.push(`${c.after.label} changed layout: the order of its widgets changed.`)
    const layout = c.structureAdded.length + c.structureRemoved.length + c.clickableAdded.length + c.clickableRemoved.length
    if (layout) {
      out.push(`${c.after.label} changed layout: ${c.structureAdded.length} structure lines added, ${c.structureRemoved.length} removed${c.clickableAdded.length || c.clickableRemoved.length ? `; buttons added: ${c.clickableAdded.join(', ') || 'none'}, removed: ${c.clickableRemoved.join(', ') || 'none'}` : ''}.`)
    }
  }
  for (const c of d.screens.changed) {
    for (const t of c.textChanges) out.push(`${c.after.label}: ${t.element} text changed from "${t.before}" to "${t.after}".`)
    for (const call of c.callsAdded) out.push(`${c.after.label} now calls ${call}.`)
    for (const call of c.callsRemoved) out.push(`${c.after.label} no longer calls ${call}.`)
    for (const call of c.shapesChanged) out.push(`${c.after.label}: ${call} changed response shape.`)
  }
  if (d.edges.added.length || d.edges.removed.length) {
    out.push(`Navigation changed: ${plural(d.edges.added.length, 'move')} added, ${plural(d.edges.removed.length, 'move')} removed.`)
  }
  if (d.notifications.added.length) out.push(`New notifications: ${d.notifications.added.join('; ')}.`)
  if (d.notifications.removed.length) out.push(`Notifications gone: ${d.notifications.removed.join('; ')}.`)
  return out
}

const cell = (v: string) => v.replace(/\|/g, '\\|').replace(/\n/g, ' ')

/** The diff as a Markdown report for a person. */
export function renderUiDiff(diff: UiSnapshotDiff): string {
  const lines = ['## UI snapshot diff', '']
  if (!diff.changed && !diff.summary.length) {
    lines.push(`No changes. ${plural(diff.screens.unchanged, 'screen')} compared.`)
    return lines.join('\n') + '\n'
  }
  lines.push(...diff.summary.map((s) => `- ${s}`), '')
  const list = (title: string, items: string[]) => {
    if (items.length) lines.push(`### ${title}`, '', ...items.map((i) => `- ${i}`), '')
  }
  list('Screens removed', diff.screens.removed.map((s) => `${s.label} (${s.activity}, step ${s.step})`))
  list('Screens added', diff.screens.added.map((s) => `${s.label} (${s.activity}, step ${s.step})`))
  for (const c of diff.screens.changed) {
    lines.push(`### ${c.after.label}${c.before.id === c.after.id ? '' : ` (was ${c.before.label})`}`, '', `Similarity ${c.similarity.toFixed(2)}${c.shotChanged ? ', screenshot differs' : ''}${c.orderChanged ? ', structure order changed' : ''}.`, '')
    if (c.textChanges.length) {
      lines.push('| Element | Before | After |', '|---|---|---|', ...c.textChanges.map((t) => `| ${cell(t.element)} | ${cell(t.before)} | ${cell(t.after)} |`), '')
    }
    const bullets = (title: string, items: string[]) => items.length && lines.push(`${title}:`, ...items.map((i) => `- \`${i}\``), '')
    bullets('Structure added', c.structureAdded)
    bullets('Structure removed', c.structureRemoved)
    bullets('Clickable added', c.clickableAdded)
    bullets('Clickable removed', c.clickableRemoved)
    bullets('Calls added', c.callsAdded)
    bullets('Calls removed', c.callsRemoved)
    bullets('Response shape changed', c.shapesChanged)
    if (c.volatileTexts.length) lines.push(`Volatile text, not counted: ${c.volatileTexts.map((t) => t.element).join(', ')}.`, '')
  }
  list('Navigation added', diff.edges.added)
  list('Navigation removed', diff.edges.removed)
  lines.push(`${plural(diff.screens.unchanged, 'screen')} unchanged.`)
  return lines.join('\n') + '\n'
}
