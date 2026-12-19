import { createHash } from 'node:crypto'
import { shellQuote, type Adb } from './adb'
import { parseNotifications } from './notifications'
import { ScreenMap } from './screen-map'
import { parseUiDump, structureHash, structureLines } from './ui-dump'
import {
  blankPasswords,
  capElements,
  capStructure,
  centerOf,
  clipString,
  DEFAULT_TIMEOUT_MS,
  deepScrub,
  foregroundActivity,
  inputTextArg,
  inputTextChunks,
  keyCode,
  layoutSignature,
  packageOf,
  parseDevice,
  parseVersion,
  resolveElement,
  scrubSecrets,
  settingValue,
  stepLabel,
  swipePoints,
  volatileIndexes,
  type Flow,
  type FlowStep,
} from './ui-flow'
import { UI_SNAPSHOT_FORMAT, UI_SNAPSHOT_LIMITS, validateUiSnapshot, type UiSnapshot, type UiSnapshotCall, type UiSnapshotScreen, type UiSnapshotStep } from './ui-snapshot'
import { templatePath } from './url-template'

/**
 * Plays a flow on one phone and records every screen (scripts/ui-snapshot.mts on a desktop, the lab's flow runner on a
 * cloud phone, P4-12 to P4-14). With [callsBetween] each screen also lists the API calls its step made, with the shape
 * of each response: field names and types, never values.
 */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')

const SETTLE_MS = 6_000
const SETTLE_POLL_MS = 400
const VOLATILE_GAP_MS = 1_000
/** Calls that start this long after a step's screen settled still belong to it: an app often fetches as it draws. */
const CALL_TAIL_MS = 1_500
const ANIMATION_KEYS = ['window_animation_scale', 'transition_animation_scale', 'animator_duration_scale']
const SHAPE_DEPTH = 6
const SHAPE_KEYS = 60
const SHAPE_MAX = 2_000

/** One captured exchange, as much of it as a shape needs. */
export interface CallSeen {
  startedAt: number
  method: string
  host: string
  path: string
  status?: number
  contentType?: string
  responseBody?: string
  app?: string
}

/**
 * The shape of a JSON body: `{id:number,items:[{name:string}]}`. Keys are sorted, an array shows its first item, and
 * nothing of a value is kept. Undefined for a body that is not JSON.
 */
export function responseShape(body: string | undefined, contentType?: string): string | undefined {
  if (!body || (contentType && !/json/i.test(contentType))) return undefined
  let value: unknown
  try {
    value = JSON.parse(body)
  } catch {
    return undefined
  }
  const walk = (v: unknown, depth: number): string => {
    if (v === null) return 'null'
    if (Array.isArray(v)) return depth >= SHAPE_DEPTH ? '[…]' : `[${v.length ? walk(v[0], depth + 1) : ''}]`
    if (typeof v === 'object') {
      if (depth >= SHAPE_DEPTH) return '{…}'
      const keys = Object.keys(v as object).sort()
      const shown = keys.slice(0, SHAPE_KEYS).map((k) => `${/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k)}:${walk((v as Record<string, unknown>)[k], depth + 1)}`)
      return `{${shown.join(',')}${keys.length > SHAPE_KEYS ? ',…' : ''}}`
    }
    return typeof v
  }
  const shape = walk(value, 0)
  return shape.length > SHAPE_MAX ? `${shape.slice(0, SHAPE_MAX)}…` : shape
}

/** The calls [pkg] started in [from, to), once each by method, host and path template, oldest first. */
export function callsFrom(seen: Iterable<CallSeen>, pkg: string, from: number, to: number): UiSnapshotCall[] {
  const out = new Map<string, UiSnapshotCall>()
  const sorted = [...seen].filter((c) => c.startedAt >= from && c.startedAt < to && (!c.app || c.app === pkg)).sort((a, b) => a.startedAt - b.startedAt)
  for (const c of sorted) {
    const call: UiSnapshotCall = { method: clipString(c.method), host: clipString(c.host), template: clipString(templatePath(c.path)) }
    const key = `${call.method} ${call.host} ${call.template}`
    const shape = c.status !== undefined && c.status >= 200 && c.status < 300 ? responseShape(c.responseBody, c.contentType) : undefined
    const known = out.get(key)
    if (known) {
      if (!known.shape && shape) known.shape = shape
      continue
    }
    if (out.size >= UI_SNAPSHOT_LIMITS.elements) break
    out.set(key, shape ? { ...call, shape } : call)
  }
  return [...out.values()]
}

const xmlEscape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')

/**
 * True when a secret already typed may still be on screen: its text is in the dump, or a password field is (the dump
 * blanks password text, but the pixels can still show the dots' last letter or a revealed password). The screen is not
 * photographed then. [typed] holds only secrets typed so far in this run.
 */
export function showsSecret(xml: string, typed: readonly string[]): boolean {
  const live = typed.filter((s) => s.length > 0)
  if (!live.length) return false
  return /\bpassword="true"/.test(xml) || live.some((s) => xml.includes(s) || xml.includes(xmlEscape(s)))
}

async function dump(adb: Adb): Promise<string> {
  const out = await adb.shell('uiautomator dump /sdcard/sg-flow.xml >/dev/null 2>&1; cat /sdcard/sg-flow.xml; rm -f /sdcard/sg-flow.xml', 30_000).catch(() => '')
  return out.includes('<hierarchy') ? blankPasswords(out) : ''
}

/** Dump until two dumps in a row have the same structure, at most SETTLE_MS. Returns the last one ('' when nothing could be read). */
async function settle(adb: Adb): Promise<string> {
  const deadline = Date.now() + SETTLE_MS
  let last = ''
  let lastHash = ''
  for (;;) {
    const xml = await dump(adb)
    if (xml) {
      // The same structure is not enough: a popup list can show its rows as clickable on one dump and not on the next.
      const hash = `${structureHash(xml)}|${layoutSignature(parseUiDump(xml))}`
      if (hash === lastHash) return xml
      last = xml
      lastHash = hash
    }
    if (Date.now() >= deadline) return last
    await sleep(SETTLE_POLL_MS)
  }
}

async function foreground(adb: Adb): Promise<string> {
  return foregroundActivity(await adb.shell('dumpsys activity activities', 20_000).catch(() => ''))
}

async function readSetting(adb: Adb, ns: 'global' | 'system', key: string): Promise<string | null> {
  return settingValue(await adb.shell(`settings get ${ns} ${key}`).catch(() => ''))
}

async function writeSetting(adb: Adb, ns: 'global' | 'system', key: string, value: string | null): Promise<void> {
  await adb.shell(value === null ? `settings delete ${ns} ${key}` : `settings put ${ns} ${key} ${value}`).catch(() => undefined)
}

export interface PlayOptions {
  /** The flow file's text, hashed into the snapshot so two runs of different flows are never compared. */
  flowText: string
  /** Values of the flow's `secret` steps, by name. */
  secretValues?: Record<string, string>
  /** Values of the flow's `env` steps; process.env on a desktop. */
  env?: Record<string, string | undefined>
  keepData?: boolean
  say?: (line: string) => void
  /** Captured calls in [from, to), when the phone's traffic goes through Sideglass (the lab). */
  callsBetween?: (from: number, to: number) => UiSnapshotCall[]
  /** Put the phone's settings back on SIGINT/SIGTERM and exit: for the command line only. */
  exitOnSignal?: boolean
}

export interface PlayResult {
  snapshot: UiSnapshot
  /** Screenshots by sha256. */
  shots: Map<string, Buffer>
  complete: boolean
  /** The step that failed, its scrubbed error and its screenshot, when the run stopped early. */
  failed?: { index: number; error: string; shotSha256: string | null }
  /** Every secret value the run typed, for the caller to scrub anything it prints. */
  secrets: string[]
}

/** Plays [flow] on [adb]'s phone, whose app [flow.package] is installed. Puts the phone's settings back afterwards. */
export async function playFlow(adb: Adb, flow: Flow, options: PlayOptions): Promise<PlayResult> {
  const pkg = flow.package
  const env = options.env ?? {}
  const secretValues = options.secretValues ?? {}
  const secrets = flow.steps.flatMap((s) => (s.do === 'text' && 'env' in s ? [env[s.env] ?? ''] : s.do === 'text' && 'secret' in s ? [secretValues[s.secret] ?? ''] : []))
  const say = (line: string) => options.say?.(scrubSecrets(line, secrets))
  /** Secret values typed so far: after one, a screen that may still show it is not photographed. */
  const typedSecrets: string[] = []
  const started = Date.now()

  const size = await adb.screenSize()
  const device = parseDevice(await adb.shell('getprop'), size, await adb.shell('wm density'))
  device.locale = clipString(device.locale)
  device.model = clipString(device.model)

  if (!(await adb.shell(`pm list packages ${pkg}`)).split('\n').some((l) => l.trim() === `package:${pkg}`)) throw new Error(`${pkg} is not installed on the phone`)
  const version = parseVersion(await adb.shell(`dumpsys package ${pkg}`, 30_000))

  // Remember the phone's own settings and put them back whatever happens.
  const saved = {
    animations: await Promise.all(ANIMATION_KEYS.map((k) => readSetting(adb, 'global', k))),
    font: await readSetting(adb, 'system', 'font_scale'),
  }
  const restore = async () => {
    await Promise.all(ANIMATION_KEYS.map((k, i) => writeSetting(adb, 'global', k, saved.animations[i])))
    await writeSetting(adb, 'system', 'font_scale', saved.font)
  }
  const onSignal = () => void restore().finally(() => process.exit(130))
  if (options.exitOnSignal) {
    process.once('SIGINT', onSignal)
    process.once('SIGTERM', onSignal)
  }

  const map = new ScreenMap()
  const screens = new Map<string, UiSnapshotScreen>()
  const shots = new Map<string, Buffer>()
  const edges: UiSnapshot['edges'] = []
  const steps: UiSnapshotStep[] = []
  let complete = true
  let failed: PlayResult['failed']
  let previousId: string | null = null

  /** Look at the phone after step [index] and record the screen. Returns its id and its screenshot's hash. */
  const record = async (index: number, label: string, typedSecret: boolean): Promise<{ id?: string; shot: string | null }> => {
    const xml = await settle(adb)
    if (!xml) return { shot: null }
    const activity = await foreground(adb)
    if (activity && packageOf(activity) !== pkg) {
      say(`  foreground is ${packageOf(activity)}, not recording it; pressing BACK`)
      await adb.shell(`input keyevent ${keyCode('BACK')}`)
      await sleep(800)
      return { shot: null }
    }
    // No picture right after a typed secret, nor while the screen still shows one: a screenshot is shown to other members.
    const hide = typedSecret || showsSecret(xml, typedSecrets)
    const png = hide ? Buffer.alloc(0) : await adb.execBuffer(['exec-out', 'screencap', '-p'], 30_000).catch(() => Buffer.alloc(0))
    const shot = png.length ? sha256(png) : null
    if (shot) shots.set(shot, png)
    const seen = map.observe({ at: Date.now(), activity, xml, png: png.length ? png : undefined })
    if (!seen) return { shot }
    const id = seen.node.id
    if (!screens.has(id)) {
      await sleep(VOLATILE_GAP_MS)
      const xml2 = await dump(adb)
      const first = parseUiDump(xml)
      const volatile = xml2 ? volatileIndexes(first, parseUiDump(xml2)) : []
      const capped = capElements(first, volatile)
      if (screens.size < UI_SNAPSHOT_LIMITS.screens) {
        screens.set(id, {
          id,
          activity: clipString(activity || 'unknown'),
          label: clipString(seen.node.label),
          hash: seen.node.hash,
          structure: capStructure(structureLines(xml)),
          elements: capped.elements,
          volatile: capped.volatile,
          shotSha256: shot,
          step: index,
          calls: [],
        })
      }
    }
    if (seen.changed && previousId && previousId !== id && edges.length < UI_SNAPSHOT_LIMITS.edges) {
      edges.push({ from: previousId, to: id, step: index, label: clipString(label) })
    }
    previousId = id
    return { id: screens.has(id) ? id : undefined, shot }
  }

  const execute = async (step: FlowStep): Promise<void> => {
    switch (step.do) {
      case 'launch': {
        // Resolve the launcher activity ourselves: monkey does not start an app whose launcher is an activity-alias.
        const resolved = (await adb.shell(`cmd package resolve-activity --brief -c android.intent.category.LAUNCHER ${pkg}`).catch(() => '')).trim().split('\n').pop() ?? ''
        if (resolved.startsWith(`${pkg}/`)) await adb.shell(`am start -W -n ${shellQuote(resolved)}`, 60_000)
        else await adb.shell(`monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`, 30_000)
        return
      }
      case 'waitFor':
      case 'tap': {
        // A tap that only knows a point has no target to look for.
        if (step.do === 'tap' && !('by' in step)) {
          await adb.shell(`input tap ${step.at.x} ${step.at.y}`)
          return
        }
        const deadline = Date.now() + (step.timeoutMs ?? DEFAULT_TIMEOUT_MS)
        for (;;) {
          const xml = await dump(adb)
          const el = xml ? resolveElement(parseUiDump(xml), step.by) : null
          if (el) {
            if (step.do === 'tap') {
              const { x, y } = centerOf(el)
              await adb.shell(`input tap ${x} ${y}`)
            }
            return
          }
          if (Date.now() >= deadline) throw new Error('element not on screen before the timeout')
          await sleep(500)
        }
      }
      case 'text': {
        const value = 'env' in step ? env[step.env] : 'secret' in step ? secretValues[step.secret] : step.value
        if (value === undefined) throw new Error('env' in step ? `environment variable ${step.env} is not set` : `secret ${'secret' in step ? step.secret : ''} was not given to the run`)
        if (!('value' in step)) typedSecrets.push(value)
        for (const chunk of inputTextChunks(value)) await adb.shell(`input text ${inputTextArg(chunk)}`)
        return
      }
      case 'key':
        await adb.shell(`input keyevent ${keyCode(step.value)}`)
        return
      case 'swipe': {
        const [x1, y1, x2, y2] = swipePoints(step.dir, size.width, size.height)
        await adb.shell(`input swipe ${x1} ${y1} ${x2} ${y2} 300`)
        return
      }
      case 'wait':
        await sleep(step.ms)
        return
      case 'capture':
        return
    }
  }

  /** The calls step [index] made go on the screen it ended on, merged with what that screen made before. */
  const addCalls = (screenId: string | undefined, from: number, to: number) => {
    const screen = screenId ? screens.get(screenId) : undefined
    if (!screen || !options.callsBetween) return
    for (const call of options.callsBetween(from, to)) {
      const key = `${call.method} ${call.host} ${call.template}`
      const known = screen.calls.find((c) => `${c.method} ${c.host} ${c.template}` === key)
      if (known) {
        if (!known.shape && call.shape) known.shape = call.shape
      } else if (screen.calls.length < UI_SNAPSHOT_LIMITS.elements) screen.calls.push(call)
    }
  }

  try {
    for (const key of ANIMATION_KEYS) await writeSetting(adb, 'global', key, '0')
    await writeSetting(adb, 'system', 'font_scale', '1.0')
    await adb.shell(`am force-stop ${pkg}`)
    if (!options.keepData) await adb.shell(`pm clear ${pkg}`, 30_000)

    let lastScreen: string | undefined
    let stepStart = Date.now()
    for (const [index, step] of flow.steps.entries()) {
      const label = clipString(stepLabel(step))
      const row: UiSnapshotStep = { index, do: label, ok: true }
      steps.push(row)
      say(`Step ${index + 1}/${flow.steps.length}: ${label}`)
      // A step's calls run from when it starts until the next step starts: a screen keeps loading after it settles.
      if (index > 0) addCalls(lastScreen, stepStart, Date.now())
      stepStart = Date.now()
      try {
        await execute(step)
      } catch (e) {
        row.ok = false
        row.error = clipString(scrubSecrets((e as Error).message, secrets))
        complete = false
      }
      const seen = await record(index, label, step.do === 'text' && 'secret' in step).catch(() => ({ id: undefined, shot: null }))
      if (seen.id) row.screenId = seen.id
      lastScreen = seen.id ?? lastScreen
      if (!row.ok) {
        failed = { index, error: row.error ?? 'failed', shotSha256: seen.shot }
        say(`  failed: ${row.error}`)
        break
      }
    }
    await sleep(options.callsBetween ? CALL_TAIL_MS : 0)
    addCalls(lastScreen, stepStart, Date.now())

    const notifications = parseNotifications(await adb.shell('dumpsys notification --noredact', 20_000).catch(() => ''))
      .filter((n) => n.app === pkg)
      .slice(0, UI_SNAPSHOT_LIMITS.notifications)
      .map((n) => ({ channel: clipString(n.channel ?? ''), title: clipString(n.title ?? ''), text: clipString(n.text ?? '') }))

    const snapshot: UiSnapshot = deepScrub(
      {
        format: UI_SNAPSHOT_FORMAT,
        packageName: clipString(pkg),
        versionName: clipString(version.versionName),
        versionCode: version.versionCode,
        flow: { name: clipString(flow.name), sha256: sha256(options.flowText), steps: flow.steps.length },
        device,
        capturedAt: started,
        durationMs: Date.now() - started,
        complete,
        steps,
        screens: [...screens.values()],
        edges,
        notifications,
      },
      secrets,
    )
    validateUiSnapshot(snapshot)
    // Only pictures a screen kept, plus the one where the run failed.
    const kept = new Set([...screens.values()].map((s) => s.shotSha256).filter((s): s is string => !!s))
    if (failed?.shotSha256) kept.add(failed.shotSha256)
    for (const hash of [...shots.keys()]) if (!kept.has(hash)) shots.delete(hash)
    say(`${complete ? 'Done' : 'Stopped early'}: ${snapshot.screens.length} screens, ${snapshot.edges.length} moves`)
    return { snapshot, shots, complete, failed, secrets }
  } finally {
    await restore()
    if (options.exitOnSignal) {
      process.off('SIGINT', onSignal)
      process.off('SIGTERM', onSignal)
    }
  }
}
