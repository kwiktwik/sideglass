// UI snapshots: run an app through a flow on a device and record every screen, or diff two recorded runs.
//   pnpm ui-snapshot run  --serial 127.0.0.1:5555 (--apk app.apk | --package org.example) --flow flow.json --out out/v1 [--keep-data]
//   pnpm ui-snapshot diff out/v1 out/v2 [--md report.md] [--json diff.json]
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { Adb, shellQuote } from '../src/main/adb'
import { parseNotifications } from '../src/main/notifications'
import { findAdbOnly } from '../src/main/sdk'
import { manifestPackage } from '../src/main/clone/axml'
import { readEntry } from '../src/main/clone/zip'
import { installApks } from '../src/main/store/apk'
import { ScreenMap } from '../src/main/screen-map'
import { parseUiDump, structureHash, structureLines } from '../src/main/ui-dump'
import {
  capElements,
  capStructure,
  centerOf,
  clipString,
  DEFAULT_TIMEOUT_MS,
  deepScrub,
  foregroundActivity,
  inputTextArg,
  inputTextChunks,
  layoutSignature,
  keyCode,
  packageOf,
  parseDevice,
  parseFlow,
  parseVersion,
  blankPasswords,
  resolveElement,
  scrubSecrets,
  settingValue,
  stepLabel,
  swipePoints,
  volatileIndexes,
  type Flow,
  type FlowStep,
} from '../src/main/ui-flow'
import {
  diffUiSnapshots,
  renderUiDiff,
  UI_SNAPSHOT_FORMAT,
  UI_SNAPSHOT_LIMITS,
  validateUiSnapshot,
  type UiSnapshot,
  type UiSnapshotScreen,
  type UiSnapshotStep,
} from '../src/main/ui-snapshot'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')

const SETTLE_MS = 6_000
const SETTLE_POLL_MS = 400
const VOLATILE_GAP_MS = 1_000
const ANIMATION_KEYS = ['window_animation_scale', 'transition_animation_scale', 'animator_duration_scale']

/** What the run printed or wrote must not contain a typed secret: every message goes through this. */
let secrets: string[] = []
const say = (line: string) => console.log(scrubSecrets(line, secrets))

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

interface Screens {
  byId: Map<string, UiSnapshotScreen>
}

async function run(values: Record<string, string | boolean | undefined>): Promise<number> {
  const flowPath = values.flow as string | undefined
  const outArg = values.out as string | undefined
  if (!flowPath || !outArg) throw new Error('run needs --flow and --out')
  if (!values.apk && !values.package) throw new Error('run needs --apk or --package')
  const flowText = readFileSync(flowPath, 'utf8')
  const flow: Flow = parseFlow(flowText)
  const pkg = (values.package as string | undefined) ?? flow.package
  if (values.package && values.package !== flow.package) throw new Error(`--package ${values.package} does not match the flow's package ${flow.package}`)
  const secretValues: Record<string, string> = values.secrets ? JSON.parse(readFileSync(resolve(values.secrets as string), 'utf8')) : {}
  secrets = flow.steps.flatMap((s) => (s.do === 'text' && 'env' in s ? [process.env[s.env] ?? ''] : s.do === 'text' && 'secret' in s ? [secretValues[s.secret] ?? ''] : []))
  const out = resolve(outArg)
  mkdirSync(out, { recursive: true })

  const adbPath = (values.adb as string | undefined) ?? findAdbOnly()?.adb
  if (!adbPath) throw new Error('adb not found. Pass --adb or put it on PATH')
  const serial = (values.serial as string | undefined) ?? process.env.ANDROID_SERIAL
  if (!serial) throw new Error('Pass --serial or set ANDROID_SERIAL')
  const adb = new Adb(adbPath, serial)
  const started = Date.now()

  const size = await adb.screenSize()
  const device = parseDevice(
    await adb.shell('getprop'),
    size,
    await adb.shell('wm density'),
  )
  device.locale = clipString(device.locale)
  device.model = clipString(device.model)

  if (values.apk) {
    say(`Installing ${values.apk}`)
    let result = await installApks(adb, [resolve(values.apk as string)]).catch((e: Error) => e.message)
    if (/VERSION_DOWNGRADE/.test(result)) {
      // Only the flow's own app may be removed: an APK of another package that fails this way must not take it away.
      const manifest = readEntry(readFileSync(resolve(values.apk as string)), 'AndroidManifest.xml')
      const apkPackage = manifest ? manifestPackage(manifest) : ''
      if (apkPackage !== pkg) throw new Error(`Install failed: ${result}`)
      // Comparing an older version with a newer one: the app's data is cleared before the flow anyway.
      say('  installed version is newer; uninstalling it first')
      await adb.shell(`pm uninstall ${pkg}`, 60_000)
      result = await installApks(adb, [resolve(values.apk as string)]).catch((e: Error) => e.message)
    }
    if (!/Success/.test(result)) throw new Error(`Install failed: ${result}`)
  }
  if (!(await adb.shell(`pm list packages ${pkg}`)).split('\n').some((l) => l.trim() === `package:${pkg}`)) throw new Error(`${pkg} is not installed on ${serial}`)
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
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)

  const map = new ScreenMap()
  const screens: Screens = { byId: new Map() }
  const shots = new Map<string, Buffer>()
  const edges: UiSnapshot['edges'] = []
  const steps: UiSnapshotStep[] = []
  let complete = true
  let previousId: string | null = null

  /** Look at the phone after step [index] and record the screen. Returns its id. */
  const record = async (index: number, label: string, hideShot = false): Promise<string | undefined> => {
    const xml = await settle(adb)
    if (!xml) return undefined
    const activity = await foreground(adb)
    if (activity && packageOf(activity) !== pkg) {
      say(`  foreground is ${packageOf(activity)}, not recording it; pressing BACK`)
      await adb.shell(`input keyevent ${keyCode('BACK')}`)
      await sleep(800)
      return undefined
    }
    // After a typed secret no picture is taken: the field may show the text, and a screenshot is shown to other members.
    const png = hideShot ? Buffer.alloc(0) : await adb.execBuffer(['exec-out', 'screencap', '-p'], 30_000).catch(() => Buffer.alloc(0))
    const seen = map.observe({ at: Date.now(), activity, xml, png: png.length ? png : undefined })
    if (!seen) return undefined
    const id = seen.node.id
    if (!screens.byId.has(id)) {
      await sleep(VOLATILE_GAP_MS)
      const xml2 = await dump(adb)
      const first = parseUiDump(xml)
      const volatile = xml2 ? volatileIndexes(first, parseUiDump(xml2)) : []
      const capped = capElements(first, volatile)
      let shotSha256: string | null = null
      if (png.length) {
        shotSha256 = sha256(png)
        shots.set(shotSha256, png)
      }
      if (screens.byId.size < UI_SNAPSHOT_LIMITS.screens) {
        screens.byId.set(id, {
          id,
          activity: clipString(activity || 'unknown'),
          label: clipString(seen.node.label),
          hash: seen.node.hash,
          structure: capStructure(structureLines(xml)),
          elements: capped.elements,
          volatile: capped.volatile,
          shotSha256,
          step: index,
          calls: [],
        })
      }
    }
    if (seen.changed && previousId && previousId !== id && edges.length < UI_SNAPSHOT_LIMITS.edges) {
      edges.push({ from: previousId, to: id, step: index, label: clipString(label) })
    }
    previousId = id
    return screens.byId.has(id) ? id : undefined
  }

  const execute = async (step: FlowStep): Promise<void> => {
    switch (step.do) {
      case 'launch':
        // Resolve the launcher activity ourselves: monkey does not start an app whose launcher is an activity-alias.
        const resolved = (await adb.shell(`cmd package resolve-activity --brief -c android.intent.category.LAUNCHER ${pkg}`).catch(() => '')).trim().split('\n').pop() ?? ''
        if (resolved.startsWith(`${pkg}/`)) await adb.shell(`am start -W -n ${shellQuote(resolved)}`, 60_000)
        else await adb.shell(`monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`, 30_000)
        return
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
        const value = 'env' in step ? process.env[step.env] : 'secret' in step ? secretValues[step.secret] : step.value
        if (value === undefined) throw new Error('env' in step ? `environment variable ${step.env} is not set` : `secret ${'secret' in step ? step.secret : ''} was not given to the run`)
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

  try {
    for (const key of ANIMATION_KEYS) await writeSetting(adb, 'global', key, '0')
    await writeSetting(adb, 'system', 'font_scale', '1.0')
    await adb.shell(`am force-stop ${pkg}`)
    if (!values['keep-data']) await adb.shell(`pm clear ${pkg}`, 30_000)

    for (const [index, step] of flow.steps.entries()) {
      const label = clipString(stepLabel(step))
      const row: UiSnapshotStep = { index, do: label, ok: true }
      steps.push(row)
      say(`Step ${index + 1}/${flow.steps.length}: ${label}`)
      try {
        await execute(step)
      } catch (e) {
        row.ok = false
        row.error = clipString(scrubSecrets((e as Error).message, secrets))
        complete = false
      }
      const id = await record(index, label, step.do === 'text' && 'secret' in step).catch(() => undefined)
      if (id) row.screenId = id
      if (!row.ok) {
        say(`  failed: ${row.error}`)
        break
      }
    }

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
        flow: { name: clipString(flow.name), sha256: sha256(flowText), steps: flow.steps.length },
        device,
        capturedAt: started,
        durationMs: Date.now() - started,
        complete,
        steps,
        screens: [...screens.byId.values()],
        edges,
        notifications,
      },
      secrets,
    )
    validateUiSnapshot(snapshot)
    for (const [hash, png] of shots) writeFileSync(join(out, `${hash}.png`), png)
    writeFileSync(join(out, 'snapshot.json'), JSON.stringify(snapshot, null, 2))
    say(`${complete ? 'Done' : 'Stopped early'}: ${snapshot.screens.length} screens, ${snapshot.edges.length} moves -> ${join(out, 'snapshot.json')}`)
  } finally {
    await restore()
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
  }
  return complete ? 0 : 1
}

function diff(positionals: string[], values: Record<string, string | boolean | undefined>): number {
  const [a, b] = positionals
  if (!a || !b) throw new Error('diff needs two output folders: ui-snapshot diff out/v1 out/v2')
  const load = (dir: string) => validateUiSnapshot(JSON.parse(readFileSync(join(dir, 'snapshot.json'), 'utf8')))
  const result = diffUiSnapshots(load(a), load(b))
  const markdown = renderUiDiff(result)
  console.log(markdown)
  if (values.md) writeFileSync(values.md as string, markdown + '\n')
  if (values.json) writeFileSync(values.json as string, JSON.stringify(result, null, 2))
  return result.changed ? 1 : 0
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      serial: { type: 'string' },
      adb: { type: 'string' },
      apk: { type: 'string' },
      package: { type: 'string' },
      flow: { type: 'string' },
      out: { type: 'string' },
      'keep-data': { type: 'boolean' },
      secrets: { type: 'string' },
      md: { type: 'string' },
      json: { type: 'string' },
    },
  })
  const [command, ...rest] = positionals
  if (command === 'run') return run(values)
  if (command === 'diff') return diff(rest, values)
  console.error('Usage: ui-snapshot run --flow f.json --out dir (--apk a.apk | --package p) [--serial s] [--keep-data]\n       ui-snapshot diff dirA dirB [--md report.md] [--json diff.json]')
  return 2
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(scrubSecrets(e instanceof Error ? e.message : String(e), secrets))
    process.exit(2)
  },
)
