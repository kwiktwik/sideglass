import { UI_SNAPSHOT_LIMITS, type UiSnapshot } from './ui-snapshot'
import type { UiNode } from './ui-dump'

/**
 * The pure parts of the UI snapshot runner (scripts/ui-snapshot.mts): the flow file, picking an element, and
 * turning what the phone printed into snapshot fields. Nothing here talks to a device, so it is tested without one.
 */

export interface FlowBy {
  id?: string
  text?: string
  desc?: string
  /** A regular expression matched against the element's text. */
  textMatches?: string
  /** Which one when several match, from 0 in reading order. */
  index?: number
}

export type FlowStep =
  | { do: 'launch' }
  | { do: 'waitFor'; by: FlowBy; timeoutMs?: number }
  | { do: 'tap'; by: FlowBy; at?: FlowPoint; timeoutMs?: number }
  | { do: 'tap'; at: FlowPoint }
  | { do: 'text'; value: string }
  | { do: 'text'; env: string }
  /** Typed at run time from the workspace's stored secret [secret] (P4-15). The flow file never holds the value. */
  | { do: 'text'; secret: string }
  | { do: 'key'; value: string }
  | { do: 'swipe'; dir: 'up' | 'down' | 'left' | 'right' }
  | { do: 'wait'; ms: number }
  | { do: 'capture' }

/** A point on the screen, in pixels of the phone the flow was recorded on. */
export interface FlowPoint {
  x: number
  y: number
}

export interface Flow {
  name: string
  package: string
  steps: FlowStep[]
}

export const DEFAULT_TIMEOUT_MS = 8_000
export const MAX_FLOW_STEPS = 500

const KEYS: Record<string, string> = {
  BACK: 'KEYCODE_BACK',
  HOME: 'KEYCODE_HOME',
  ENTER: 'KEYCODE_ENTER',
  TAB: 'KEYCODE_TAB',
  MENU: 'KEYCODE_MENU',
  DELETE: 'KEYCODE_DEL',
  SEARCH: 'KEYCODE_SEARCH',
  DPAD_UP: 'KEYCODE_DPAD_UP',
  DPAD_DOWN: 'KEYCODE_DPAD_DOWN',
  DPAD_LEFT: 'KEYCODE_DPAD_LEFT',
  DPAD_RIGHT: 'KEYCODE_DPAD_RIGHT',
}

const BY_KEYS = ['id', 'text', 'desc', 'textMatches', 'index'] as const

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

function parseBy(v: unknown, where: string): FlowBy {
  if (!isObject(v)) throw new Error(`${where}: "by" must be an object with id, text, desc or textMatches`)
  for (const k of Object.keys(v)) if (!(BY_KEYS as readonly string[]).includes(k)) throw new Error(`${where}: unknown "by" key "${k}"`)
  const by: FlowBy = {}
  for (const k of ['id', 'text', 'desc', 'textMatches'] as const) {
    if (v[k] === undefined) continue
    if (typeof v[k] !== 'string') throw new Error(`${where}: by.${k} must be a string`)
    by[k] = v[k] as string
  }
  if (v.index !== undefined) {
    if (typeof v.index !== 'number' || !Number.isInteger(v.index) || v.index < 0) throw new Error(`${where}: by.index must be a whole number, 0 or more`)
    by.index = v.index
  }
  if (by.id === undefined && by.text === undefined && by.desc === undefined && by.textMatches === undefined) {
    throw new Error(`${where}: "by" needs one of id, text, desc or textMatches`)
  }
  if (by.textMatches !== undefined) {
    try {
      new RegExp(by.textMatches)
    } catch {
      throw new Error(`${where}: by.textMatches is not a valid regular expression`)
    }
  }
  return by
}

export const SECRET_NAME = /^[A-Za-z0-9_-]{1,40}$/

function parsePoint(v: unknown, where: string): FlowPoint {
  if (!isObject(v) || typeof v.x !== 'number' || typeof v.y !== 'number' || !Number.isFinite(v.x) || !Number.isFinite(v.y) || v.x < 0 || v.y < 0 || v.x > 20_000 || v.y > 20_000) {
    throw new Error(`${where}: "at" must be {x, y} in pixels`)
  }
  return { x: Math.round(v.x), y: Math.round(v.y) }
}

function timeout(v: unknown, where: string): number | undefined {
  if (v === undefined) return undefined
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 300_000) throw new Error(`${where}: timeoutMs must be a number from 0 to 300000`)
  return v
}

/** Check a flow file's JSON, with a message that names the step. */
export function parseFlow(json: string): Flow {
  let raw: unknown
  try {
    raw = JSON.parse(json)
  } catch (e) {
    throw new Error(`The flow file is not valid JSON: ${(e as Error).message}`)
  }
  if (!isObject(raw)) throw new Error('The flow file must be a JSON object with name, package and steps')
  if (typeof raw.name !== 'string' || !raw.name.trim()) throw new Error('The flow needs a "name"')
  if (typeof raw.package !== 'string' || !/^[A-Za-z][\w]*(\.[A-Za-z][\w]*)+$/.test(raw.package)) throw new Error('The flow needs a "package" such as org.example.app')
  if (!Array.isArray(raw.steps) || raw.steps.length === 0) throw new Error('The flow needs a non-empty "steps" list')
  if (raw.steps.length > MAX_FLOW_STEPS) throw new Error(`The flow has ${raw.steps.length} steps, the limit is ${MAX_FLOW_STEPS}`)
  const steps = raw.steps.map((s, i): FlowStep => {
    const where = `Step ${i + 1}`
    if (!isObject(s) || typeof s.do !== 'string') throw new Error(`${where}: needs a "do" such as tap or launch`)
    switch (s.do) {
      case 'launch':
      case 'capture':
        return { do: s.do }
      case 'tap':
      case 'waitFor': {
        if (s.do === 'tap' && s.by === undefined && s.at !== undefined) return { do: 'tap', at: parsePoint(s.at, where) }
        const t = timeout(s.timeoutMs, where)
        const by = parseBy(s.by, where)
        const extra = t === undefined ? {} : { timeoutMs: t }
        if (s.do === 'waitFor') return { do: 'waitFor', by, ...extra }
        return { do: 'tap', by, ...(s.at === undefined ? {} : { at: parsePoint(s.at, where) }), ...extra }
      }
      case 'text':
        if (typeof s.secret === 'string' && s.value === undefined && s.env === undefined) {
          if (!SECRET_NAME.test(s.secret)) throw new Error(`${where}: "secret" must be a name of 1 to 40 letters, digits, dashes or underscores`)
          return { do: 'text', secret: s.secret }
        }
        if (typeof s.env === 'string' && s.value === undefined) {
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(s.env)) throw new Error(`${where}: "env" must be an environment variable name`)
          return { do: 'text', env: s.env }
        }
        if (typeof s.value === 'string' && s.env === undefined) return { do: 'text', value: s.value }
        throw new Error(`${where}: "text" needs one of "value", "env" or "secret"`)
      case 'key':
        if (typeof s.value !== 'string' || !(s.value.toUpperCase() in KEYS)) throw new Error(`${where}: "key" value must be one of ${Object.keys(KEYS).join(', ')}`)
        return { do: 'key', value: s.value.toUpperCase() }
      case 'swipe':
        if (s.dir !== 'up' && s.dir !== 'down' && s.dir !== 'left' && s.dir !== 'right') throw new Error(`${where}: "swipe" dir must be up, down, left or right`)
        return { do: 'swipe', dir: s.dir }
      case 'wait':
        if (typeof s.ms !== 'number' || !Number.isFinite(s.ms) || s.ms < 0 || s.ms > 120_000) throw new Error(`${where}: "wait" ms must be a number from 0 to 120000`)
        return { do: 'wait', ms: s.ms }
      default:
        throw new Error(`${where}: unknown step "${s.do}". Use launch, waitFor, tap, text, key, swipe, wait or capture`)
    }
  })
  return { name: raw.name, package: raw.package, steps }
}

/** The name written to the snapshot's step list. Never the typed value: an env value stays out, and so does a literal one. */
export function stepLabel(step: FlowStep): string {
  switch (step.do) {
    case 'tap':
      return 'by' in step ? `tap ${describeBy(step.by)}` : `tap at ${step.at.x},${step.at.y}`
    case 'waitFor':
      return `${step.do} ${describeBy(step.by)}`
    case 'text':
      return 'env' in step ? `text $${step.env}` : 'secret' in step ? `text secret:${step.secret}` : 'text'
    case 'key':
      return `key ${step.value}`
    case 'swipe':
      return `swipe ${step.dir}`
    case 'wait':
      return `wait ${step.ms}ms`
    default:
      return step.do
  }
}

export function describeBy(by: FlowBy): string {
  const parts = (['id', 'text', 'desc', 'textMatches'] as const).filter((k) => by[k] !== undefined).map((k) => `${k}=${JSON.stringify(by[k])}`)
  if (by.index !== undefined) parts.push(`index=${by.index}`)
  return parts.join(' ')
}

export function keyCode(name: string): string {
  return KEYS[name.toUpperCase()] ?? fail(`Unknown key ${name}`)
}

function fail(message: string): never {
  throw new Error(message)
}

// ---------------------------------------------------------------------------------------------------------------
// Finding an element

/** Every element that matches [by], in reading order (top to bottom, then left to right), skipping empty bounds. */
export function findElements(nodes: readonly UiNode[], by: FlowBy): UiNode[] {
  const re = by.textMatches !== undefined ? new RegExp(by.textMatches) : null
  const hits = nodes.filter((n) => {
    if (n.bounds[2] <= n.bounds[0] || n.bounds[3] <= n.bounds[1]) return false
    if (by.id !== undefined && n.id !== by.id && n.id.split('/').pop() !== by.id) return false
    if (by.text !== undefined && n.text !== by.text) return false
    if (by.desc !== undefined && n.desc !== by.desc) return false
    if (re && !re.test(n.text)) return false
    return true
  })
  return hits.sort((a, b) => a.bounds[1] - b.bounds[1] || a.bounds[0] - b.bounds[0])
}

/** The element a step points at, or null when it is not on screen. */
export function resolveElement(nodes: readonly UiNode[], by: FlowBy): UiNode | null {
  return findElements(nodes, by)[by.index ?? 0] ?? null
}

export function centerOf(node: UiNode): { x: number; y: number } {
  return { x: Math.round((node.bounds[0] + node.bounds[2]) / 2), y: Math.round((node.bounds[1] + node.bounds[3]) / 2) }
}

/** Start and end points of a swipe that scrolls the content in [dir] (up: the finger moves up). */
export function swipePoints(dir: 'up' | 'down' | 'left' | 'right', width: number, height: number): [number, number, number, number] {
  const cx = Math.round(width / 2)
  const cy = Math.round(height / 2)
  const dx = Math.round(width * 0.3)
  const dy = Math.round(height * 0.3)
  switch (dir) {
    case 'up':
      return [cx, cy + dy, cx, cy - dy]
    case 'down':
      return [cx, cy - dy, cx, cy + dy]
    case 'left':
      return [cx + dx, cy, cx - dx, cy]
    case 'right':
      return [cx - dx, cy, cx + dx, cy]
  }
}

/**
 * `input text` turns every `%s` into a space and has no way to escape it, so a literal `%s` is typed as two
 * separate commands, one ending in `%` and the next starting with `s`. Each chunk goes through [inputTextArg].
 */
export function inputTextChunks(value: string): string[] {
  return value.split(/(?<=%)(?=s)/)
}

/** Text for `adb shell input text`: spaces as %s, and everything the shell would reinterpret escaped. */
export function inputTextArg(value: string): string {
  return value.replace(/[^A-Za-z0-9_.,:@/=+-]/g, (c) => (c === ' ' ? '%s' : c === '%' ? '\\%' : `\\${c}`))
}

// ---------------------------------------------------------------------------------------------------------------
// Reading the dump

/** Empty the text of every password field. The dump marks them with password="true". */
export function blankPasswords(xml: string): string {
  return xml.replace(/<node\b[^>]*?\spassword="true"[^>]*>/g, (tag) => tag.replace(/\stext="[^"]*"/, ' text=""'))
}

/** Replace every typed secret in [text] with ***, so a field that echoes what was typed does not leak it. */
export function scrubSecrets(text: string, secrets: readonly string[]): string {
  let out = text
  for (const s of secrets) if (s.length > 0) out = out.split(s).join('***')
  return out
}

/** Indexes of elements whose text or description differs between two looks at the same screen. Elements are paired by position. */
export function volatileIndexes(first: readonly UiNode[], second: readonly UiNode[]): number[] {
  if (first.length !== second.length) {
    // Layout moved between looks: pair by resource id and class, in order, and mark what cannot be paired.
    const out: number[] = []
    const used = new Set<number>()
    first.forEach((a, i) => {
      const j = second.findIndex((b, k) => !used.has(k) && b.id === a.id && b.cls === a.cls && b.text === a.text && b.desc === a.desc)
      if (j >= 0) used.add(j)
      else out.push(i)
    })
    return out
  }
  const out: number[] = []
  first.forEach((a, i) => {
    if (a.text !== second[i].text || a.desc !== second[i].desc) out.push(i)
  })
  return out
}

/** Keep the first [max] elements (and the volatile indexes that still point at one). */
export function capElements(elements: UiNode[], volatile: number[]): { elements: UiNode[]; volatile: number[] } {
  const max = UI_SNAPSHOT_LIMITS.elements
  return { elements: elements.slice(0, max).map(clipNode), volatile: volatile.filter((i) => i < max) }
}

const clip = (s: string) => (s.length > UI_SNAPSHOT_LIMITS.stringLength ? s.slice(0, UI_SNAPSHOT_LIMITS.stringLength) : s)
const clipNode = (n: UiNode): UiNode => ({ ...n, text: clip(n.text), desc: clip(n.desc), id: clip(n.id), cls: clip(n.cls) })

export const clipString = clip

/** Structure lines are capped, and each line clipped. */
export function capStructure(lines: string[]): string[] {
  return lines.slice(0, UI_SNAPSHOT_LIMITS.structureLines).map(clip)
}

/** The foreground package from `dumpsys activity activities` style `package/Activity`. */
export function packageOf(activity: string): string {
  return activity.split('/')[0] ?? ''
}

/** The resumed activity from `dumpsys activity activities`, preferring `topResumedActivity`. */
export function foregroundActivity(dump: string): string {
  for (const key of ['topResumedActivity', 'ResumedActivity']) {
    for (const line of dump.split('\n')) {
      if (!line.includes(key)) continue
      const m = /([A-Za-z][\w.]*)\/([\w.$]+)/.exec(line)
      if (m) return `${m[1]}/${m[2].startsWith('.') ? m[1] + m[2] : m[2]}`
    }
  }
  return ''
}

/** versionName and versionCode from `dumpsys package <pkg>`. */
export function parseVersion(dump: string): { versionName: string; versionCode: number | null } {
  const name = /versionName=(\S+)/.exec(dump)?.[1] ?? ''
  const code = /versionCode=(\d+)/.exec(dump)?.[1]
  return { versionName: name, versionCode: code ? Number(code) : null }
}

/** Model, sdk, density and locale from `getprop` output lines (`[key]: [value]`) plus the screen size. */
export function parseDevice(props: string, size: { width: number; height: number }, densityOut: string): UiSnapshot['device'] {
  const prop = (k: string) => new RegExp(`^\\[${k.replace(/\./g, '\\.')}\\]: \\[(.*)\\]$`, 'm').exec(props)?.[1] ?? ''
  const density = /Override density: (\d+)/.exec(densityOut) ?? /Physical density: (\d+)/.exec(densityOut)
  const locale = prop('persist.sys.locale') || prop('ro.product.locale') || [prop('persist.sys.language'), prop('persist.sys.country')].filter(Boolean).join('-')
  return {
    model: prop('ro.product.model'),
    sdk: Number(prop('ro.build.version.sdk')) || 0,
    width: size.width,
    height: size.height,
    density: density ? Number(density[1]) : 0,
    locale: locale || 'unknown',
  }
}

/** Parse a `settings get` value that is "null" or a number. */
export function settingValue(out: string): string | null {
  const v = out.trim()
  return v === '' || v === 'null' ? null : v
}

/** A copy of [value] with every typed secret replaced in its text strings. Keys, hashes and ids are left alone so the snapshot stays valid. */
const HASH_KEYS = new Set(['shotSha256', 'sha256', 'hash', 'id', 'screenId', 'from', 'to'])

export function deepScrub<T>(value: T, secrets: readonly string[]): T {
  const live = secrets.filter((s) => s.length > 0)
  if (!live.length) return value
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return scrubSecrets(v, live)
    if (Array.isArray(v)) return v.map(walk)
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, HASH_KEYS.has(k) ? x : walk(x)]))
    return v
  }
  return walk(value) as T
}

/** What a dump looks like with every text left out: class, id, clickable and bounds of each element. Equal on two looks means the screen stopped changing. */
export function layoutSignature(nodes: readonly UiNode[]): string {
  return nodes.map((n) => `${n.cls}|${n.id}|${n.clickable ? 1 : 0}|${n.bounds.join(',')}`).join('\n')
}
