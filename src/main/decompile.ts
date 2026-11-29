import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { cp, readdir, readFile, stat } from 'node:fs/promises'
import { cpus, totalmem } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'
import type { Adb } from './adb'
import { findJava } from './clone/code'
import { openZipFile, readEntry } from './clone/zip'
import { extractFlutter, type FlutterSummary } from './flutter'
import { NativeCode, resetNative, type NativeApp } from './native-code'
import { findNativeTargets, type NativeTarget, type NativeView, type ReaStatus } from './rea'
import { isPackageName, pullApp } from './store/apk'

/** jadx (Apache-2.0), downloaded on first use. Checked against the digest GitHub publishes for the release. */
const JADX_VERSION = '1.5.6'
const JADX_URL = `https://github.com/skylot/jadx/releases/download/v${JADX_VERSION}/jadx-${JADX_VERSION}.zip`
const JADX_SHA256 = '545ea2be9c242511bc145755cf4bda2485ade42966e096f8b4d3da2a230e8974'
const JADX_JAR = `lib/jadx-${JADX_VERSION}-all.jar`

/** Files the search reads. Images, fonts and other binaries in resources/ are skipped. */
const TEXT_EXT = /\.(java|kt|smali|xml|json|txt|properties|pro|js|html|css|proto|yaml|yml|gradle|kts|dart|MF|SF|version)$/i

/** True for source and text resources, including Flutter `.env` and `.dart` files. */
export function isTextFile(path: string): boolean {
  const base = path.split('/').pop() ?? ''
  if (base === '.env' || base.startsWith('.env.')) return true
  return TEXT_EXT.test(path)
}
const MAX_FILE = 4 * 1024 * 1024
const MAX_HITS = 500

/**
 * Well-known libraries. The search can leave them out, so an app's own code is not buried under
 * androidx and Kotlin. Paths are relative to `sources/`.
 */
export const LIBRARY_PREFIXES = [
  'android/', 'androidx/', 'kotlin/', 'kotlinx/', 'j$/', 'java/', 'javax/', 'dalvik/', 'org/intellij/', 'org/jetbrains/',
  'com/google/', 'okhttp3/', 'okio/', 'retrofit2/', 'com/squareup/', 'io/reactivex/', 'io/grpc/', 'dagger/', 'hilt_aggregated_deps/',
  'com/facebook/', 'org/apache/', 'com/fasterxml/', 'com/bumptech/', 'coil/', 'io/coil/', 'io/sentry/', 'timber/', 'org/slf4j/',
  'org/json/', 'org/chromium/', 'com/airbnb/', 'io/ktor/', 'com/github/', 'org/greenrobot/', 'com/jakewharton/', 'org/reactivestreams/',
  'com/firebase/', 'com/crashlytics/', 'com/appsflyer/', 'com/adjust/', 'io/branch/', 'com/onesignal/', 'com/revenuecat/', 'io/flutter/',
  'com/amplitude/', 'com/mixpanel/', 'com/posthog/', 'com/razorpay/', 'com/stripe/', 'org/bouncycastle/', 'org/joda/', 'com/caverock/',
  'net/sqlcipher/', 'io/realm/', 'com/tencent/', 'com/bytedance/', 'com/unity3d/', 'com/applovin/', 'com/ironsource/', 'org/checkerframework/',
]

export function isLibraryPath(path: string, pkg?: string): boolean {
  if (!path.startsWith('sources/')) return false
  const rest = path.slice('sources/'.length)
  // The app's own tree can sit under a prefix such as com/google/ or com/facebook/.
  if (pkg && rest.startsWith(`${pkg.replaceAll('.', '/')}/`)) return false
  return LIBRARY_PREFIXES.some((prefix) => rest.startsWith(prefix))
}

export interface CodeIndex {
  pkg: string
  /** Every file jadx wrote, relative to the output folder ("sources/…" or "resources/…"), sorted. */
  files: string[]
  /** versionName (versionCode) of the copy that was decompiled. */
  version: string
  decompiledAt: number
  /** The app on the phone was updated after this copy was decompiled. */
  stale: boolean
  /** Classes jadx could not fully decompile; their bodies are shown as best-effort code. */
  errors: number
  /** The package contains a Dart snapshot (libapp.so and libflutter.so). */
  flutter: boolean
  /** Web addresses recovered from that snapshot and from bundled Flutter assets. */
  urls: number
  /** API path strings recovered from the same places. */
  apiPaths: number
  /** Credential-shaped strings in assets, string resources, and native libraries. */
  secrets: number
  /** Native libraries, Unity, .NET, Dart and Hermes files REA can read, shown under native/ in the tree. */
  native: NativeTarget[]
  /** False for a copy decompiled before native files were listed: decompile again to see them. */
  nativeListed: boolean
}

export interface CodeHit {
  file: string
  line: number
  text: string
}

export interface CodeSearch {
  hits: CodeHit[]
  /** True when there were more hits than were returned. */
  truncated: boolean
  scanned: number
}

export interface CodeSearchOptions {
  skipLibraries?: boolean
  matchCase?: boolean
}

export interface CodeProgress {
  pkg: string
  message: string
  /** 0–100 while jadx runs; undefined for steps without a measure. */
  percent?: number
  done?: boolean
}

interface Meta {
  key: string
  version: string
  decompiledAt: number
  errors: number
  flutter?: boolean
  urls?: number
  apiPaths?: number
  secrets?: number
  native?: NativeTarget[]
}

/** "INFO  - progress: 2861 of 14417 (19%)" → 19 */
export function parseJadxProgress(line: string): number | null {
  const match = /progress:\s*(\d+)\s+of\s+(\d+)/.exec(line)
  if (!match) return null
  const total = Number(match[2])
  return total ? Math.min(100, Math.floor((Number(match[1]) / total) * 100)) : null
}

/** "ERROR - finished with errors, count: 12" → 12 */
export function parseJadxErrors(text: string): number {
  const match = /finished with errors, count:\s*(\d+)/.exec(text)
  return match ? Number(match[1]) : 0
}

/** What a finished jadx process means. Exit 3 still wrote the classes it could. A signal is a failure unless the user cancelled. */
export function jadxOutcome(input: {
  code: number | null
  signal: NodeJS.Signals | null
  cancelled: boolean
  hasSources: boolean
  errors: number
}): { ok: true; errors: number } | { ok: false; message: string } {
  if (input.cancelled) return { ok: false, message: 'Cancelled' }
  if (input.signal) return { ok: false, message: `jadx was killed (${input.signal})` }
  if (input.hasSources && (input.code === 0 || input.code === 3 || input.errors > 0)) {
    return { ok: true, errors: input.code === 3 ? Math.max(input.errors, 1) : input.errors }
  }
  return { ok: false, message: `jadx exited ${input.code ?? 'without a status'}` }
}

/** versionCode, versionName and install time from `dumpsys package`, to know when a decompiled copy is out of date. */
export function packageVersion(dumpsys: string): { key: string; label: string } {
  const code = /versionCode=(\d+)/.exec(dumpsys)?.[1] ?? '?'
  const name = /versionName=(\S+)/.exec(dumpsys)?.[1] ?? '?'
  const updated = /lastUpdateTime=([^\n]+)/.exec(dumpsys)?.[1]?.trim() ?? ''
  return { key: `${code}|${updated}`, label: `${name} (${code})` }
}

function doneMessage(errors: number, flutter: FlutterSummary): string {
  const head = errors ? `Done. ${errors} classes could not be fully decompiled.` : 'Done.'
  if (!flutter.flutter) return head
  const secrets = flutter.secrets ? `, ${flutter.secrets} possible secret${flutter.secrets === 1 ? '' : 's'}` : ''
  return `${head} Flutter snapshot: ${flutter.apiPaths} API paths, ${flutter.urls} URLs${secrets}.`
}

/** A path inside the output folder, or an error if [rel] tries to leave it. */
export function insideOutput(root: string, rel: string): string {
  const full = resolve(root, rel)
  if (full !== root && !full.startsWith(root + sep)) throw new Error('Path is outside the decompiled app')
  return full
}

/** Find [query] in [text], line by line. */
export function searchText(text: string, query: string, matchCase: boolean, file: string, limit: number): CodeHit[] {
  const hits: CodeHit[] = []
  const haystack = matchCase ? text : text.toLowerCase()
  const needle = matchCase ? query : query.toLowerCase()
  let from = 0
  // Line numbers are counted only up to each hit, so a file without one costs a single indexOf.
  let line = 1
  let counted = 0
  while (hits.length < limit) {
    const at = haystack.indexOf(needle, from)
    if (at < 0) break
    const lineStart = text.lastIndexOf('\n', at - 1) + 1
    let lineEnd = text.indexOf('\n', at)
    if (lineEnd < 0) lineEnd = text.length
    for (let i = text.indexOf('\n', counted); i >= 0 && i < lineStart; i = text.indexOf('\n', i + 1)) line++
    counted = lineStart
    hits.push({ file, line, text: text.slice(lineStart, lineEnd).trim().slice(0, 300) })
    from = lineEnd + 1
  }
  return hits
}

/** Native targets of the pulled APKs. Only the ZIP directories are read. */
async function listNative(apks: string[]): Promise<NativeTarget[]> {
  const names = []
  for (const path of apks) {
    try {
      const zip = await openZipFile(path)
      names.push({ file: path.split(/[\\/]/).pop()!, names: zip.names, size: (name: string) => zip.size(name) })
      await zip.close()
    } catch {
      // A split that is not a ZIP still leaves the rest readable.
    }
  }
  return findNativeTargets(names)
}

async function listFiles(root: string): Promise<string[]> {
  const out: string[] = []
  const walk = async (dir: string) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (entry.isFile()) out.push(relative(root, full).split(sep).join('/'))
    }
  }
  if (existsSync(root)) await walk(root)
  return out.sort()
}

interface ActiveDecompile {
  abort: AbortController
  child: ChildProcess | null
}

/** Decompiles installed apps with jadx and keeps the result per package, so it opens instantly next time. Flutter apps also get snapshot strings. */
export class Decompiler {
  private running = new Map<string, ActiveDecompile>()
  private cancelled = new Set<string>()
  private inflight = new Set<Promise<unknown>>()
  private indexes = new Map<string, string[]>()
  private nativeInstance: NativeCode | null = null
  /** One jadx zip download at a time, so two apps cannot write the same partial jar. */
  private jadxQueue: Promise<void> = Promise.resolve()

  constructor(
    private readonly dataDir: string,
    private readonly progress: (p: CodeProgress) => void,
  ) {}

  private get nativeCode(): NativeCode {
    this.nativeInstance ??= new NativeCode()
    return this.nativeInstance
  }

  private assertPackage(pkg: string): void {
    if (!isPackageName(pkg)) throw new Error(`Invalid package name: ${pkg}`)
  }

  private appDir(pkg: string): string {
    this.assertPackage(pkg)
    return join(this.dataDir, 'code', pkg)
  }

  /** Drop a pull or a half-written tree. A published `out/` is left alone. */
  private removePartial(pkg: string): void {
    if (!isPackageName(pkg)) return
    const dir = join(this.dataDir, 'code', pkg)
    rmSync(join(dir, 'out.part'), { recursive: true, force: true })
    rmSync(join(dir, 'apk'), { recursive: true, force: true })
  }

  private outDir(pkg: string): string {
    return join(this.appDir(pkg), 'out')
  }

  private readMeta(pkg: string): Meta | null {
    try {
      return JSON.parse(readFileSync(join(this.appDir(pkg), 'meta.json'), 'utf8')) as Meta
    } catch {
      return null
    }
  }

  private async files(pkg: string): Promise<string[]> {
    let files = this.indexes.get(pkg)
    if (!files) {
      files = await listFiles(this.outDir(pkg))
      this.indexes.set(pkg, files)
    }
    return files
  }

  isRunning(pkg: string): boolean {
    return this.running.has(pkg)
  }

  /** The decompiled copy of [pkg], if there is one. [adb] is used to tell whether the phone has a newer version. */
  async index(pkg: string, adb: Adb | null): Promise<CodeIndex | null> {
    this.assertPackage(pkg)
    const meta = this.readMeta(pkg)
    if (!meta) return null
    let stale = false
    if (adb) {
      const dumpsys = await adb.shell(`dumpsys package ${pkg}`).catch(() => '')
      if (dumpsys.includes('versionCode=')) stale = packageVersion(dumpsys).key !== meta.key
    }
    return {
      pkg,
      files: await this.files(pkg),
      version: meta.version,
      decompiledAt: meta.decompiledAt,
      stale,
      errors: meta.errors,
      flutter: Boolean(meta.flutter),
      urls: meta.urls ?? 0,
      apiPaths: meta.apiPaths ?? 0,
      secrets: meta.secrets ?? 0,
      native: meta.native ?? [],
      nativeListed: meta.native !== undefined,
    }
  }

  private nativeApp(pkg: string): NativeApp {
    const meta = this.readMeta(pkg)
    if (!meta) throw new Error(`${pkg} has not been decompiled yet`)
    return { pkg, version: meta.version, dir: this.appDir(pkg), targets: meta.native ?? [] }
  }

  /** Whether REA is installed, and which native engines it can drive. */
  reaStatus(): Promise<ReaStatus> {
    return this.nativeCode.status()
  }

  /** A native file of a decompiled app, read by REA: its functions, or IL2CPP/.NET/Dart names as text. */
  nativeView(pkg: string, path: string): Promise<NativeView> {
    this.assertPackage(pkg)
    return this.nativeCode.view(this.nativeApp(pkg), path)
  }

  /** Pseudocode of one function of a native library, by name or address. */
  nativePseudocode(pkg: string, path: string, fn: string): Promise<string> {
    this.assertPackage(pkg)
    if (!fn.trim()) throw new Error('Name a function')
    return this.nativeCode.pseudocode(this.nativeApp(pkg), path, fn.trim())
  }

  cancel(pkg: string): void {
    const active = this.running.get(pkg)
    if (!active) return
    this.cancelled.add(pkg)
    active.abort.abort()
    active.child?.kill()
  }

  /** Stop every decompile and wait until none of them can still publish a tree. */
  async dispose(): Promise<void> {
    for (const pkg of [...this.running.keys()]) this.cancel(pkg)
    await Promise.allSettled([...this.inflight])
    await this.nativeInstance?.dispose()
  }

  /** Pull [pkg] from the phone and decompile it. Reuses the last result unless the app changed or [force] is set. */
  async decompile(adb: Adb, pkg: string, force = false): Promise<CodeIndex> {
    this.assertPackage(pkg)
    if (this.running.has(pkg)) throw new Error(`${pkg} is already being decompiled`)
    const active: ActiveDecompile = { abort: new AbortController(), child: null }
    this.running.set(pkg, active)
    this.cancelled.delete(pkg)
    const task = this.finishDecompile(adb, pkg, force, active)
    this.inflight.add(task)
    try {
      return await task
    } finally {
      this.inflight.delete(task)
    }
  }

  private async finishDecompile(adb: Adb, pkg: string, force: boolean, active: ActiveDecompile): Promise<CodeIndex> {
    let published = false
    try {
      const signal = active.abort.signal
      const dumpsys = await adb.shell(`dumpsys package ${pkg}`, undefined, signal)
      if (!dumpsys.includes('versionCode=')) throw new Error(`${pkg} is not installed on the phone`)
      const version = packageVersion(dumpsys)
      const meta = this.readMeta(pkg)
      if (!force && meta?.key === version.key && existsSync(join(this.outDir(pkg), 'sources'))) {
        this.progress({ pkg, message: 'Already decompiled', percent: 100, done: true })
        return (await this.index(pkg, null))!
      }

      const dir = this.appDir(pkg)
      this.progress({ pkg, message: `Copying ${pkg} from the phone…` })
      const apks = await pullApp(adb, pkg, join(dir, 'apk'), signal)
      this.checkCancelled(pkg)
      const jar = await this.jadx(pkg, signal)
      this.checkCancelled(pkg)

      const work = join(dir, 'out.part')
      rmSync(work, { recursive: true, force: true })
      // jadx reads the base APK. A Flutter snapshot and its .env files often live in other splits.
      const base = apks.find((p) => /-base\.apk$/.test(p)) ?? apks[0]
      const errors = await this.runJadx(pkg, jar, base, work, active)
      this.checkCancelled(pkg)
      if (!existsSync(join(work, 'sources'))) throw new Error('jadx wrote no source files')

      this.progress({ pkg, message: 'Checking for Flutter code…' })
      const flutter = await extractFlutter(apks, work, signal)
      this.checkCancelled(pkg)
      const native = await listNative(apks)
      this.checkCancelled(pkg)

      const out = this.outDir(pkg)
      rmSync(out, { recursive: true, force: true })
      renameSync(work, out)
      published = true
      // The APKs stay, so REA can read native files from them later. What it read of the old copy goes.
      resetNative(dir)
      renameSync(join(dir, 'apk', pkg), join(dir, 'apks'))
      rmSync(join(dir, 'apk'), { recursive: true, force: true })
      writeFileSync(join(dir, 'meta.json'), JSON.stringify({
        key: version.key,
        version: version.label,
        decompiledAt: Date.now(),
        errors,
        flutter: flutter.flutter,
        urls: flutter.urls,
        apiPaths: flutter.apiPaths,
        secrets: flutter.secrets,
        native,
      } satisfies Meta))
      this.indexes.delete(pkg)
      this.progress({ pkg, message: doneMessage(errors, flutter), percent: 100, done: true })
      return (await this.index(pkg, null))!
    } catch (error) {
      if (!published) this.removePartial(pkg)
      const message = this.cancelled.has(pkg) ? 'Cancelled' : (error as Error).message
      this.progress({ pkg, message, done: true })
      throw new Error(message)
    } finally {
      this.running.delete(pkg)
      this.cancelled.delete(pkg)
    }
  }

  private checkCancelled(pkg: string): void {
    if (this.cancelled.has(pkg)) throw new Error('Cancelled')
  }

  private jadx(pkg: string, signal: AbortSignal): Promise<string> {
    const run = this.jadxQueue.then(() => this.downloadJadx(pkg, signal))
    this.jadxQueue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private async downloadJadx(pkg: string, signal: AbortSignal): Promise<string> {
    const dir = join(this.dataDir, 'jadx')
    const jar = join(dir, `jadx-${JADX_VERSION}-all.jar`)
    if (existsSync(jar)) return jar
    if (signal.aborted || this.cancelled.has(pkg)) throw new Error('Cancelled')
    this.progress({ pkg, message: `Downloading jadx ${JADX_VERSION} (first time only, about 70 MB)…` })
    const response = await fetch(JADX_URL, { signal })
    if (!response.ok) throw new Error(`jadx download failed: HTTP ${response.status}`)
    const zip = Buffer.from(await response.arrayBuffer())
    if (signal.aborted || this.cancelled.has(pkg)) throw new Error('Cancelled')
    if (createHash('sha256').update(zip).digest('hex') !== JADX_SHA256) throw new Error('jadx download did not match its checksum')
    const bytes = readEntry(zip, JADX_JAR)
    if (!bytes) throw new Error(`jadx download has no ${JADX_JAR}`)
    mkdirSync(dir, { recursive: true })
    const part = `${jar}.part`
    try {
      writeFileSync(part, bytes)
      renameSync(part, jar)
    } catch (error) {
      rmSync(part, { force: true })
      throw error
    }
    return jar
  }

  private runJadx(pkg: string, jar: string, apk: string, out: string, active: ActiveDecompile): Promise<number> {
    // jadx keeps the whole app in memory. Give it half the computer, between 1 and 6 GB.
    const heapMb = Math.max(1024, Math.min(6144, Math.floor(totalmem() / 1024 / 1024 / 2)))
    const threads = Math.max(2, Math.min(8, cpus().length - 1))
    const args = [`-Xmx${heapMb}m`, '-cp', jar, 'jadx.cli.JadxCLI', '-d', out, '-j', String(threads), '--show-bad-code', '--log-level', 'progress', apk]
    this.progress({ pkg, message: 'Decompiling…', percent: 0 })
    return new Promise((resolvePromise, reject) => {
      let settled = false
      const finish = (fn: () => void) => {
        if (settled) return
        settled = true
        fn()
      }
      let child: ChildProcess
      try {
        child = spawn(findJava(), args, { stdio: ['ignore', 'pipe', 'pipe'], signal: active.abort.signal })
      } catch (error) {
        finish(() => reject(error instanceof Error ? error : new Error(String(error))))
        return
      }
      active.child = child
      let tail = ''
      let last = -1
      const onData = (chunk: Buffer) => {
        const text = chunk.toString()
        // Keep the tail across chunks so the final "count:" line is still here when close fires.
        tail = (tail + text).slice(-8000)
        for (const line of text.split(/[\r\n]+/)) {
          const percent = parseJadxProgress(line)
          if (percent !== null && percent !== last) {
            last = percent
            this.progress({ pkg, message: 'Decompiling…', percent })
          }
        }
      }
      child.stdout?.on('data', onData)
      child.stderr?.on('data', onData)
      child.on('error', (error) => {
        const code = (error as NodeJS.ErrnoException).code
        if (this.cancelled.has(pkg) || code === 'ABORT_ERR') {
          finish(() => reject(new Error('Cancelled')))
          return
        }
        const missing = code === 'ENOENT'
        finish(() => reject(missing ? new Error('Java was not found. Install Android Studio or a JDK 11+ and set JAVA_HOME.') : error))
      })
      // close waits until stdout and stderr end, so the error count is not lost to the exit race.
      child.on('close', (code, signal) => {
        const outcome = jadxOutcome({
          code,
          signal,
          cancelled: this.cancelled.has(pkg),
          hasSources: existsSync(join(out, 'sources')),
          errors: parseJadxErrors(tail),
        })
        if (outcome.ok) {
          finish(() => resolvePromise(outcome.errors))
          return
        }
        const detail = tail.trim().split('\n').filter(Boolean).pop()
        const message = !detail || outcome.message === 'Cancelled' || outcome.message.includes(detail) ? outcome.message : `${outcome.message}: ${detail}`
        finish(() => reject(new Error(message)))
      })
    })
  }

  /** A folder name for an export, e.g. "org.tasks-14.2.1-decompiled". */
  exportName(pkg: string): string {
    this.assertPackage(pkg)
    const version = /^(\S+)/.exec(this.readMeta(pkg)?.version ?? '')?.[1]
    return `${pkg}${version && version !== '?' ? `-${version.replace(/[^\w.-]/g, '_')}` : ''}-decompiled`
  }

  /** Copy the decompiled sources and resources into [target], a folder that must not exist yet. */
  async export(pkg: string, target: string): Promise<number> {
    this.assertPackage(pkg)
    const out = this.outDir(pkg)
    if (!existsSync(join(out, 'sources'))) throw new Error(`${pkg} has not been decompiled yet`)
    if (existsSync(target)) throw new Error(`${target} already exists`)
    try {
      await cp(out, target, { recursive: true, errorOnExist: true })
    } catch (error) {
      rmSync(target, { recursive: true, force: true })
      throw error
    }
    return (await this.files(pkg)).length
  }

  async read(pkg: string, file: string): Promise<string> {
    this.assertPackage(pkg)
    const full = insideOutput(this.outDir(pkg), file)
    const info = await stat(full)
    if (info.size > MAX_FILE) return `// ${file} is ${(info.size / 1024 / 1024).toFixed(1)} MB, too large to show here.`
    const bytes = await readFile(full)
    if (bytes.subarray(0, 8000).includes(0)) return `// ${file} is a binary file (${info.size} bytes).`
    return bytes.toString('utf8')
  }

  async search(pkg: string, query: string, options: CodeSearchOptions = {}): Promise<CodeSearch> {
    this.assertPackage(pkg)
    const q = query.trim()
    if (q.length < 2) return { hits: [], truncated: false, scanned: 0 }
    const root = this.outDir(pkg)
    const wanted = (await this.files(pkg)).filter((f) => isTextFile(f) && !(options.skipLibraries && isLibraryPath(f, pkg)))
    // The app's Java first, then recovered Flutter strings, then resources.
    const rank = (file: string) => (file.startsWith('sources/') ? 0 : file.startsWith('flutter/') ? 1 : 2)
    const files = wanted.slice().sort((a, b) => rank(a) - rank(b))
    const hits: CodeHit[] = []
    let scanned = 0
    let truncated = false
    // Read a few files at a time; the order of hits still follows the file list.
    const BATCH = 64
    for (let i = 0; i < files.length && !truncated; i += BATCH) {
      const chunk = files.slice(i, i + BATCH)
      const texts = await Promise.all(chunk.map((f) => readFile(join(root, f), 'utf8').catch(() => '')))
      for (let j = 0; j < chunk.length; j++) {
        scanned++
        if (texts[j].length > MAX_FILE) continue
        const found = searchText(texts[j], q, Boolean(options.matchCase), chunk[j], MAX_HITS - hits.length + 1)
        hits.push(...found)
        if (hits.length > MAX_HITS) {
          truncated = true
          hits.length = MAX_HITS
          break
        }
      }
    }
    return { hits, truncated, scanned }
  }
}
