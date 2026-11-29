/**
 * Opt-in crash reports (PRD P1-07). Same rules as analytics.ts; see docs/analytics.md, "Crash reports".
 *
 * - Same build switch and endpoint as analytics: no host or key at build time, nothing can be sent.
 * - Its own answer in settings.json (`crashReports`): missing = not asked yet, 'on', or 'off'. Not
 *   asked: a few crashes wait in memory and go out only if the user says yes in this run. Off:
 *   nothing is kept and fetch is never called.
 * - A crash is PostHog's `$exception` event. Before it is queued the message is replaced by its
 *   class, function names are dropped, and every file in the stack becomes app-relative
 *   (`app:///out/main/index.js`) or `<external>`. The result must match crash-schema.ts or it is dropped.
 * - Native crashes: Electron's crashReporter keeps minidumps on this computer and they are never
 *   uploaded (a minidump holds memory, so it can hold captured traffic). A main-process crash is
 *   noticed on the next start (the run did not end cleanly and a new minidump exists) and sent
 *   as a `NativeCrash` with no stack; a window or helper process crash is sent when Electron reports it.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { AnalyticsConsent, RendererCrash } from '../shared'
import { postBatch, type AnalyticsConfig } from './analytics'
import { AppVersion, ARCHS, classifyError, PLATFORMS } from './analytics-schema'
import { ChunkId, CrashWireEvent, ErrorType, FrameFile, NATIVE_REASONS, type CrashProcess, type Frame, type Mechanism, type NativeReason } from './crash-schema'
import { loadSettings, saveSettings } from './settings'

export interface CrashReportsOptions {
  /** Null when the build has no analytics host or key: everything is a no-op. */
  config: AnalyticsConfig | null
  /** The app's data folder (settings.json and the run marker live here). */
  dataDir: string
  /** Folders whose files count as the app's own (app.getAppPath(), and its .unpacked twin). */
  appRoots: string[]
  appVersion: string
  platform?: string
  arch?: string
  /** Replaces global fetch. Tests count calls with it. */
  fetch?: typeof fetch
  log?: (line: string) => void
}

/** Crashes held while the user has not answered yet. */
const PENDING_LIMIT = 10
/** Crashes sent in one run, so a crash loop cannot flood the server. */
const RUN_LIMIT = 20
const FRAME_LIMIT = 50
/** Longest stack read; the rest is ignored. */
const STACK_CHARS = 50_000

interface RawFrame {
  file: string
  line?: number
  col?: number
}

/** One V8 stack line (`    at fn (file:1:2)` or `    at file:1:2`), or null when it is not a frame. */
function parseFrameLine(line: string): RawFrame | null {
  const text = line.trim()
  if (!text.startsWith('at ')) return null
  let location = text.slice(3)
  if (location.endsWith(')') && location.includes('(')) location = location.slice(location.lastIndexOf('(') + 1, -1)
  const match = /^(.*?):(\d+):(\d+)$/.exec(location)
  return match ? { file: match[1], line: Number(match[2]), col: Number(match[3]) } : { file: location }
}

/**
 * The frames of a V8 stack, innermost first. The `Name: message` head is cut off first when it
 * matches, so a message that looks like a frame is not read as one (and its file would be scrubbed anyway).
 */
export function parseStack(stack: string, head?: string): RawFrame[] {
  let text = stack.slice(0, STACK_CHARS)
  if (head && text.startsWith(head)) text = text.slice(head.length)
  const frames: RawFrame[] = []
  for (const line of text.split('\n')) {
    const frame = parseFrameLine(line)
    if (frame) frames.push(frame)
    if (frames.length >= FRAME_LIMIT) break
  }
  return frames
}

/** A frame's file as it may leave this computer: app-relative, a Node built-in, or `<external>`. */
export function scrubFile(raw: string, roots: string[]): string {
  if (raw === '<anonymous>' || raw === 'native') return raw
  if (/^node:[a-z_/]{1,70}$/.test(raw)) return raw
  let path = raw
  if (path.startsWith('file://')) {
    try {
      path = decodeURIComponent(path.slice('file://'.length))
    } catch {
      return '<external>'
    }
  }
  path = path.replace(/\\/g, '/')
  if (/^\/[A-Za-z]:\//.test(path)) path = path.slice(1)
  // Longest root first, so app.asar.unpacked is not read as app.asar plus ".unpacked/...".
  const sorted = roots.map((r) => r.replace(/\\/g, '/').replace(/\/+$/, '')).filter(Boolean).sort((a, b) => b.length - a.length)
  for (const root of sorted) {
    if (path.toLowerCase().startsWith(`${root.toLowerCase()}/`)) {
      const relative = `app:///${path.slice(root.length + 1)}`
      return FrameFile.safeParse(relative).success ? relative : '<external>'
    }
  }
  return '<external>'
}

/**
 * posthog-cli injects into each bundled file a line that stores `new Error().stack → chunk id` in
 * `globalThis._posthogChunkIds`. The stack's first frame is that file, so this maps raw file → chunk id.
 */
export function chunkIdsByFile(map: unknown): Map<string, string> {
  const out = new Map<string, string>()
  if (!map || typeof map !== 'object') return out
  for (const [stack, id] of Object.entries(map as Record<string, unknown>).slice(0, 200)) {
    if (typeof id !== 'string' || !ChunkId.safeParse(id).success) continue
    const top = parseStack(stack)[0]
    if (top) out.set(top.file, id)
  }
  return out
}

export interface CrashInput {
  process: CrashProcess
  mechanism: Mechanism
  /** The thrown value: an Error, or anything else (a rejection with a string, say). */
  name?: unknown
  message?: unknown
  stack?: unknown
  chunkIds?: Map<string, string>
  /** For a native crash: why the process died. No stack is sent. */
  native?: NativeReason
}

/** Turn a crash into frames that may leave this computer. Innermost frame last, as PostHog expects. */
export function scrubFrames(input: CrashInput, roots: string[]): Frame[] {
  if (typeof input.stack !== 'string' || !input.stack) return []
  const name = typeof input.name === 'string' ? input.name : 'Error'
  const message = typeof input.message === 'string' ? input.message : ''
  const head = message ? `${name}: ${message}` : name
  const platform = input.process === 'renderer' ? 'web:javascript' : 'node:javascript'
  return parseStack(input.stack, head)
    .map((raw): Frame => {
      const filename = scrubFile(raw.file, roots)
      const chunk = input.chunkIds?.get(raw.file)
      return {
        platform,
        filename,
        function: '?',
        ...(raw.line !== undefined && raw.line <= 10_000_000 ? { lineno: raw.line } : {}),
        ...(raw.col !== undefined && raw.col <= 10_000_000 ? { colno: raw.col } : {}),
        in_app: filename.startsWith('app:///out/'),
        ...(chunk && filename.startsWith('app:///') ? { chunk_id: chunk } : {}),
      }
    })
    .reverse()
}

export class CrashReports {
  private readonly config: AnalyticsConfig | null
  private readonly dataDir: string
  private readonly roots: string[]
  private readonly fetcher: typeof fetch | undefined
  private readonly log: (line: string) => void
  private readonly common: { app_version: string; os: (typeof PLATFORMS)[number]; arch: (typeof ARCHS)[number] }
  /** Random per run, never saved: crashes from one run group together, runs do not link up. */
  private readonly runId = randomUUID()
  private queue: CrashWireEvent[] = []
  private sentThisRun = 0
  private readonly seen = new Set<string>()
  private sending: Promise<void> | null = null

  constructor(options: CrashReportsOptions) {
    this.config = options.config
    this.dataDir = options.dataDir
    this.roots = options.appRoots
    this.fetcher = options.fetch
    this.log = options.log ?? (() => undefined)
    const platform = options.platform ?? process.platform
    const arch = options.arch ?? process.arch
    const version = AppVersion.safeParse(options.appVersion)
    this.common = {
      app_version: version.success ? version.data : '0.0.0',
      os: (PLATFORMS as readonly string[]).includes(platform) ? (platform as (typeof PLATFORMS)[number]) : 'other',
      arch: (ARCHS as readonly string[]).includes(arch) ? (arch as (typeof ARCHS)[number]) : 'other',
    }
  }

  get available(): boolean {
    return this.config !== null
  }

  private get settingsFile(): string {
    return join(this.dataDir, 'settings.json')
  }
  private get markerFile(): string {
    return join(this.dataDir, 'crash-marker.json')
  }

  consent(): AnalyticsConsent {
    if (!this.available) return 'off'
    return loadSettings(this.settingsFile).crashReports ?? 'undecided'
  }

  /** Save the user's answer. Yes sends what waited; off drops it. */
  setConsent(next: AnalyticsConsent): void {
    if (!this.available) return
    const value = next === 'on' ? 'on' : next === 'off' ? 'off' : undefined
    saveSettings(this.settingsFile, { ...loadSettings(this.settingsFile), crashReports: value })
    if (value === 'off') this.queue = []
    if (value === 'on') void this.flush()
  }

  /** Record one crash. Returns true if it was queued (and, with consent on, is being sent). */
  report(input: CrashInput): boolean {
    if (!this.available) return false
    const consent = this.consent()
    if (consent === 'off') return false
    if (this.sentThisRun >= RUN_LIMIT) return false
    if (consent === 'undecided' && this.queue.length >= PENDING_LIMIT) return false
    const event = this.build(input)
    if (!event) {
      this.log('Crash reports: dropped a report that does not match the schema')
      return false
    }
    const exception = event.properties.$exception_list[0]
    const key = JSON.stringify([event.properties.process, exception.type, exception.value, exception.stacktrace?.frames])
    if (this.seen.has(key)) return false
    this.seen.add(key)
    this.sentThisRun++
    this.queue.push(event)
    if (consent === 'on') void this.flush()
    return true
  }

  /** A crash the window sent over IPC. Only the expected shapes are read; everything else is ignored. */
  reportRenderer(given: unknown): boolean {
    if (!given || typeof given !== 'object') return false
    const crash = given as Partial<RendererCrash>
    return this.report({
      process: 'renderer',
      mechanism: crash.kind === 'rejection' ? 'window_rejection' : 'window_error',
      name: crash.name,
      message: crash.message,
      stack: crash.stack,
      chunkIds: chunkIdsByFile(crash.chunkIds),
    })
  }

  /** An Error (or anything thrown) in the main process. */
  reportMain(error: unknown, mechanism: 'uncaught_exception' | 'unhandled_rejection'): boolean {
    const e = error instanceof Error ? error : null
    return this.report({
      process: 'main',
      mechanism,
      name: e?.name,
      message: e ? e.message : typeof error === 'string' ? error : undefined,
      stack: e?.stack,
      chunkIds: chunkIdsByFile((globalThis as { _posthogChunkIds?: unknown })._posthogChunkIds),
    })
  }

  /** Electron says a process died. Only real crashes count; a clean exit or a kill does not. */
  reportGone(process: CrashProcess, reason: string): boolean {
    if (!(NATIVE_REASONS as readonly string[]).includes(reason) || reason === 'minidump') return false
    return this.report({ process, mechanism: 'process_gone', native: reason as NativeReason })
  }

  /**
   * Call once at start. If the last run did not end cleanly and left a new minidump, the main
   * process crashed natively: report that (no stack, the dump stays here). Then mark this run.
   */
  checkLastRun(dumpDir: string): boolean {
    if (!this.available) return false
    let reported = false
    if (existsSync(this.markerFile)) {
      try {
        const marker = JSON.parse(readFileSync(this.markerFile, 'utf8')) as { startedAt?: unknown }
        const since = typeof marker.startedAt === 'number' ? marker.startedAt : Infinity
        if (newestDump(dumpDir) >= since) reported = this.report({ process: 'main', mechanism: 'minidump', native: 'minidump' })
      } catch {
        // Unreadable marker: nothing to report.
      }
    }
    mkdirSync(dirname(this.markerFile), { recursive: true })
    writeFileSync(this.markerFile, JSON.stringify({ startedAt: Date.now() }))
    return reported
  }

  /** Call when the app quits normally: the next start then knows this run did not crash. */
  endedCleanly(): void {
    rmSync(this.markerFile, { force: true })
  }

  /** Send what is queued. Does nothing (and calls nothing) unless crash reports are on. */
  async flush(): Promise<void> {
    if (!this.config || this.consent() !== 'on') {
      if (this.consent() === 'off') this.queue = []
      return
    }
    // One send at a time; a crash during a send goes out right after it.
    while (this.sending) await this.sending
    if (!this.queue.length) return
    const batch = this.queue.splice(0, this.queue.length)
    this.sending = postBatch(this.config, batch, this.fetcher, this.log, 'Crash reports').finally(() => {
      this.sending = null
    })
    await this.sending
  }

  private build(input: CrashInput): CrashWireEvent | null {
    const native = input.native
    const frames = native ? [] : scrubFrames(input, this.roots)
    const type = native ? 'NativeCrash' : ErrorType.safeParse(input.name).success ? (input.name as string) : 'Error'
    const parsed = CrashWireEvent.safeParse({
      event: '$exception',
      distinct_id: this.runId,
      timestamp: new Date().toISOString(),
      properties: {
        ...this.common,
        process: input.process,
        $exception_list: [
          {
            type,
            value: native ?? classifyError(typeof input.message === 'string' ? input.message : ''),
            mechanism: { type: input.mechanism, handled: false, synthetic: !native && typeof input.stack !== 'string' },
            ...(frames.length ? { stacktrace: { type: 'raw', frames } } : {}),
          },
        ],
        $exception_level: native ? 'fatal' : 'error',
        $process_person_profile: false,
        $geoip_disable: true,
      },
    })
    return parsed.success ? parsed.data : null
  }
}

/** The newest minidump's modification time under `dir` (Crashpad keeps them in subfolders), or 0. */
function newestDump(dir: string, depth = 0): number {
  let newest = 0
  if (depth > 3) return newest
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return newest
  }
  for (const name of entries) {
    const path = join(dir, name)
    try {
      const stat = statSync(path)
      if (stat.isDirectory()) newest = Math.max(newest, newestDump(path, depth + 1))
      else if (name.endsWith('.dmp')) newest = Math.max(newest, stat.mtimeMs)
    } catch {
      // Gone or unreadable: skip it.
    }
  }
  return newest
}
