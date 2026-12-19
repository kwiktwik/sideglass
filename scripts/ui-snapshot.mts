// UI snapshots: run an app through a flow on a device and record every screen, or diff two recorded runs.
//   pnpm ui-snapshot run  --serial 127.0.0.1:5555 (--apk app.apk | --package org.example) --flow flow.json --out out/v1 [--keep-data] [--secrets secrets.json]
//   pnpm ui-snapshot diff out/v1 out/v2 [--md report.md] [--json diff.json]
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { Adb } from '../src/main/adb'
import { playFlow } from '../src/main/flow-run'
import { findAdbOnly } from '../src/main/sdk'
import { manifestPackage } from '../src/main/clone/axml'
import { readEntry } from '../src/main/clone/zip'
import { installApks } from '../src/main/store/apk'
import { parseFlow, scrubSecrets, type Flow } from '../src/main/ui-flow'
import { diffUiSnapshots, renderUiDiff, validateUiSnapshot } from '../src/main/ui-snapshot'

/** What the run printed or wrote must not contain a typed secret: every message goes through this. */
let secrets: string[] = []
const say = (line: string) => console.log(scrubSecrets(line, secrets))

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
  secrets = Object.values(secretValues).concat(flow.steps.flatMap((s) => (s.do === 'text' && 'env' in s ? [process.env[s.env] ?? ''] : [])))
  const out = resolve(outArg)
  mkdirSync(out, { recursive: true })

  const adbPath = (values.adb as string | undefined) ?? findAdbOnly()?.adb
  if (!adbPath) throw new Error('adb not found. Pass --adb or put it on PATH')
  const serial = (values.serial as string | undefined) ?? process.env.ANDROID_SERIAL
  if (!serial) throw new Error('Pass --serial or set ANDROID_SERIAL')
  const adb = new Adb(adbPath, serial)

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

  const result = await playFlow(adb, flow, { flowText, secretValues, env: process.env, keepData: Boolean(values['keep-data']), say: (line) => console.log(line), exitOnSignal: true })
  for (const [hash, png] of result.shots) writeFileSync(join(out, `${hash}.png`), png)
  writeFileSync(join(out, 'snapshot.json'), JSON.stringify(result.snapshot, null, 2))
  say(`Snapshot: ${join(out, 'snapshot.json')}`)
  return result.complete ? 0 : 1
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
