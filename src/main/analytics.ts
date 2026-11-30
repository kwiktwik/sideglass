/**
 * Opt-in product analytics (PRD P1-06). Off unless the user says yes; see docs/analytics.md.
 *
 * - The build decides whether analytics exists at all: no host or key at build time means
 *   `available` is false and nothing can ever be sent.
 * - Consent lives in settings.json (`analytics`): missing = not asked yet, 'on', or 'off'.
 *   Not asked: events wait in memory (a few dozen at most) and go out only if the user says yes
 *   in this run. Off: nothing is kept and the sender is never called.
 * - Every event is checked against analytics-schema.ts. One that does not match is dropped.
 * - The sender posts PostHog's /batch/ format with fetch. No SDK.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { AnalyticsConsent, AnalyticsState } from '../shared'
import {
  AppVersion,
  ARCHS,
  CommonProperties,
  InstallId,
  PLATFORMS,
  TrackInput,
  WireEvent,
  classifyError,
  setupStepOf,
  type ErrorArea,
  type ErrorClass,
  type Feature,
} from './analytics-schema'
import { loadSettings, saveSettings } from './settings'

export interface AnalyticsConfig {
  /** PostHog-compatible host, such as https://us.i.posthog.com. */
  host: string
  /** Project API key (public, write-only). */
  key: string
}

export interface AnalyticsOptions {
  /** Null when the build has no analytics host or key: everything is a no-op. */
  config: AnalyticsConfig | null
  /** The app's data folder (settings.json and analytics.json live here). */
  dataDir: string
  appVersion: string
  platform?: string
  arch?: string
  /** Replaces global fetch. Tests count calls with it. */
  fetch?: typeof fetch
  /** Wait this long after an event before sending, to batch a burst. */
  flushDelayMs?: number
  log?: (line: string) => void
}

/** Events held while the user has not answered yet. */
const PENDING_LIMIT = 50
/** Events sent in one request. */
const BATCH_LIMIT = 50

interface InstallState {
  installId: string
  /** Once-only keys already sent: `feature:<name>`, `first_request`. */
  sent: string[]
}

/** Read a build-time constant from electron-vite's `define`. Undefined under tsx and in tests. */
export function buildConfig(host: string | undefined, key: string | undefined): AnalyticsConfig | null {
  const h = (host ?? '').trim().replace(/\/+$/, '')
  const k = (key ?? '').trim()
  if (!h || !k || !/^https:\/\//.test(h)) return null
  return { host: h, key: k }
}

export class Analytics {
  private readonly config: AnalyticsConfig | null
  private readonly dataDir: string
  private readonly common: CommonProperties
  private readonly fetcher: typeof fetch | undefined
  private readonly flushDelayMs: number
  private readonly log: (line: string) => void
  private queue: WireEvent[] = []
  private timer: NodeJS.Timeout | null = null
  private state: InstallState | null = null
  /** Once-only keys seen in this run while the user had not answered (not written to disk). */
  private readonly pendingOnce = new Set<string>()

  constructor(options: AnalyticsOptions) {
    this.config = options.config
    this.dataDir = options.dataDir
    this.fetcher = options.fetch
    this.flushDelayMs = options.flushDelayMs ?? 5_000
    this.log = options.log ?? (() => undefined)
    const platform = options.platform ?? process.platform
    const arch = options.arch ?? process.arch
    const version = AppVersion.safeParse(options.appVersion)
    this.common = {
      app_version: version.success ? version.data : '0.0.0',
      os: (PLATFORMS as readonly string[]).includes(platform) ? (platform as CommonProperties['os']) : 'other',
      arch: (ARCHS as readonly string[]).includes(arch) ? (arch as CommonProperties['arch']) : 'other',
      $process_person_profile: false,
      $geoip_disable: true,
    }
  }

  /** False when this build has no analytics endpoint. The window then never asks. */
  get available(): boolean {
    return this.config !== null
  }

  private get settingsFile(): string {
    return join(this.dataDir, 'settings.json')
  }
  private get stateFile(): string {
    return join(this.dataDir, 'analytics.json')
  }

  consent(): AnalyticsConsent {
    if (!this.available) return 'off'
    return loadSettings(this.settingsFile).analytics ?? 'undecided'
  }

  snapshot(): AnalyticsState {
    const crashReports = this.available ? (loadSettings(this.settingsFile).crashReports ?? 'undecided') : 'off'
    return { available: this.available, consent: this.consent(), crashReports }
  }

  /** Save the user's answer. Off drops anything waiting and forgets the install id. */
  setConsent(next: AnalyticsConsent): AnalyticsState {
    if (!this.available) return this.snapshot()
    const value = next === 'on' ? 'on' : next === 'off' ? 'off' : undefined
    const saved = loadSettings(this.settingsFile)
    saveSettings(this.settingsFile, { ...saved, analytics: value })
    if (value === 'off') {
      this.queue = []
      this.pendingOnce.clear()
      this.cancelTimer()
      this.state = null
      rmSync(this.stateFile, { force: true })
    } else if (value === 'on') {
      // Events from before the answer, now with the real install id, and their once-keys recorded.
      const state = this.install()
      for (const key of this.pendingOnce) if (!state.sent.includes(key)) state.sent.push(key)
      this.pendingOnce.clear()
      this.saveState()
      this.queue = this.queue.map((e) => ({ ...e, distinct_id: state.installId }))
      this.schedule()
    }
    return this.snapshot()
  }

  /**
   * Record one event. Returns true if it was accepted (queued or held). Anything that does not
   * match the schema, including any unknown key, is dropped whole.
   */
  track(input: unknown): boolean {
    if (!this.available) return false
    const consent = this.consent()
    if (consent === 'off') return false
    const parsed = TrackInput.safeParse(input)
    if (!parsed.success) {
      this.log(`Analytics: dropped an event that does not match the schema`)
      return false
    }
    if (consent === 'undecided' && this.queue.length >= PENDING_LIMIT) return false
    const event = WireEvent.safeParse({
      event: parsed.data.event,
      // Before consent there is no id on disk; a stand-in is swapped for the real one on "yes".
      distinct_id: consent === 'on' ? this.install().installId : randomUUID(),
      timestamp: new Date().toISOString(),
      properties: { ...this.common, ...(parsed.data.properties ?? {}) },
    })
    if (!event.success) return false
    this.queue.push(event.data)
    if (consent === 'on') this.schedule()
    return true
  }

  /** Track an event only the first time `key` is seen for this install. */
  trackOnce(key: string, input: unknown): boolean {
    if (!this.available) return false
    const consent = this.consent()
    if (consent === 'off') return false
    if (this.hasSent(key)) return false
    if (!this.track(input)) return false
    if (consent === 'on') {
      this.install().sent.push(key)
      this.saveState()
    } else {
      this.pendingOnce.add(key)
    }
    return true
  }

  /** Whether a once-only key was already sent (or is waiting) for this install. */
  hasSent(key: string): boolean {
    if (this.pendingOnce.has(key)) return true
    if (this.consent() !== 'on') return false
    return this.install().sent.includes(key)
  }

  featureUsed(feature: Feature): void {
    this.trackOnce(`feature:${feature}`, { event: 'feature_first_used', properties: { feature } })
  }

  /** Send what is queued. Does nothing (and calls nothing) unless analytics is on. */
  async flush(): Promise<void> {
    this.cancelTimer()
    if (!this.config || this.consent() !== 'on') {
      if (this.consent() === 'off') this.queue = []
      return
    }
    while (this.queue.length) await postBatch(this.config, this.queue.splice(0, BATCH_LIMIT), this.fetcher, this.log, 'Analytics')
  }

  private schedule(): void {
    if (this.timer || !this.queue.length) return
    this.timer = setTimeout(() => {
      this.timer = null
      void this.flush()
    }, this.flushDelayMs)
    this.timer.unref?.()
  }

  private cancelTimer(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  private install(): InstallState {
    if (this.state) return this.state
    let loaded: InstallState | null = null
    if (existsSync(this.stateFile)) {
      try {
        const raw = JSON.parse(readFileSync(this.stateFile, 'utf8')) as Partial<InstallState>
        const id = InstallId.safeParse(raw.installId)
        if (id.success) {
          loaded = { installId: id.data, sent: Array.isArray(raw.sent) ? raw.sent.filter((s): s is string => typeof s === 'string') : [] }
        }
      } catch {
        // Unreadable: start again with a new id.
      }
    }
    this.state = loaded ?? { installId: randomUUID(), sent: [] }
    if (!loaded) this.saveState()
    return this.state
  }

  private saveState(): void {
    if (!this.state) return
    mkdirSync(dirname(this.stateFile), { recursive: true })
    writeFileSync(this.stateFile, JSON.stringify(this.state, null, 2))
  }
}

/** Post events in PostHog's /batch/ format. Failures are logged and dropped, never retried or written to disk. */
export async function postBatch(
  config: AnalyticsConfig,
  batch: unknown[],
  fetcher: typeof fetch | undefined,
  log: (line: string) => void,
  label: string,
): Promise<void> {
  const send = fetcher ?? globalThis.fetch
  try {
    const response = await send(`${config.host}/batch/`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ api_key: config.key, batch }),
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) log(`${label}: the server answered ${response.status}`)
  } catch {
    // Offline or blocked: the events are dropped.
    log(`${label}: could not send`)
  }
}

/** IPC channels that mean a feature was used, for feature_first_used. */
export function featureForChannel(channel: string, args: unknown[]): Feature | null {
  switch (channel) {
    case 'request:replay':
      return 'replay'
    case 'rule:add':
      return 'rules'
    case 'har:export':
      return 'har_export'
    case 'har:open':
      return 'har_open'
    case 'calls:save':
      return 'save_calls'
    case 'history:load':
    case 'history:search':
      return 'history'
    case 'proto:load':
      return 'proto'
    case 'code:decompile':
      return 'decompile'
    case 'code:search':
      return 'code_search'
    case 'code:export':
      return 'code_export'
    case 'versions:diff':
    case 'versions:export':
      return 'version_diff'
    case 'profile:installed':
    case 'profile:apk':
    case 'profile:export':
      return 'app_profile'
    case 'watcher:watch':
      return 'watcher'
    case 'record:start':
      return 'recording'
    case 'app:clone':
      return 'clone'
    case 'apk:install':
      return 'apk_install'
    case 'store:install':
      return 'fdroid_install'
    case 'play:install':
      return 'play_install'
    case 'usb:install':
      return 'usb_install'
    case 'app:launch': {
      const options = args[1] as { unpin?: unknown } | undefined
      return options?.unpin === true ? 'unpin' : null
    }
    case 'hooks:set':
      return args[0] === true ? 'hooks' : null
    case 'upstream:set': {
      const next = args[0] as { kind?: unknown } | undefined
      return next?.kind === 'ssh' || next?.kind === 'proxy' ? 'network_exit' : null
    }
    case 'sms:send':
      return 'sms'
    default:
      return null
  }
}

/** MCP tools that are the same feature as a window action. Unlisted tools count only as `mcp`. */
const MCP_TOOL_FEATURES: Record<string, Feature> = {
  replay_request: 'replay',
  rules: 'rules',
  export_har: 'har_export',
  search_history: 'history',
  load_session: 'history',
  list_sessions: 'history',
  load_proto: 'proto',
  decompile: 'decompile',
  search_code: 'code_search',
  export_code: 'code_export',
  diff_versions: 'version_diff',
  app_profile: 'app_profile',
  report: 'report',
  analytics_events: 'sdk_events',
  remote_config: 'remote_config',
  watch_request: 'watcher',
  start_recording: 'recording',
  clone_app: 'clone',
  install_apk: 'apk_install',
  install_from_device: 'apk_install',
  send_sms: 'sms',
  ui_tree: 'agent_control',
  screenshot: 'agent_control',
  tap: 'agent_control',
  swipe: 'agent_control',
  type_text: 'agent_control',
  press_key: 'agent_control',
}

/**
 * Features an MCP tool call counts as, for feature_first_used: always `mcp`, plus the matching
 * feature. Only the tool's name and a few enum or boolean arguments are looked at; nothing is sent from them.
 */
export function featuresForMcpTool(tool: string, args: unknown): Feature[] {
  const a = (args ?? {}) as Record<string, unknown>
  const features: Feature[] = ['mcp']
  const mapped = MCP_TOOL_FEATURES[tool]
  if (mapped) features.push(mapped)
  else if (tool === 'set_hooks' && a.enabled === true) features.push('hooks')
  else if (tool === 'set_network_exit' && a.kind !== undefined && a.kind !== 'off') features.push('network_exit')
  else if (tool === 'launch_app' && a.unpin === true) features.push('unpin')
  else if (tool === 'install_app') features.push(a.source === 'play' ? 'play_install' : 'fdroid_install')
  return features
}

/** IPC channels whose failures are reported as an `error` event (class only, never the message). */
export function errorAreaForChannel(channel: string): ErrorArea | null {
  if (channel === 'app:launch') return 'launch'
  if (['apk:install', 'store:install', 'play:install', 'usb:install'].includes(channel)) return 'install'
  if (channel === 'code:decompile') return 'decompile'
  if (channel === 'app:clone') return 'clone'
  if (channel === 'record:start' || channel === 'record:stop') return 'recording'
  if (channel === 'upstream:set') return 'network_exit'
  return null
}

/** What a session reports: progress steps and when requests arrive. */
interface StepProgress {
  step: string
  state: 'running' | 'done' | 'failed'
  message: string
  /** Set by the session for a failure it explained; used as is so the window and the event agree. */
  errorClass?: ErrorClass
}

/**
 * One capture session's analytics: each setup step reached or failed once, and the first
 * request. Only enums leave; the failure message is classified here and dropped.
 */
export class SessionAnalytics {
  private readonly reached = new Set<string>()
  private readonly failed = new Set<string>()
  private readonly labels = new Map<string, string>()
  private readyAt: number | null = null
  private captured = false

  constructor(
    private readonly analytics: Pick<Analytics, 'track' | 'trackOnce' | 'hasSent'>,
    private readonly phoneMode: 'virtual' | 'usb',
    private readonly now: () => number = Date.now,
  ) {}

  progress(p: StepProgress): void {
    const step = setupStepOf(p.step)
    if (!step) return
    if (p.state === 'running') this.labels.set(p.step, p.message)
    if ((p.state === 'running' || (p.state === 'done' && step === 'ready')) && !this.reached.has(step)) {
      this.reached.add(step)
      this.analytics.track({ event: 'setup_step_reached', properties: { step, phone_mode: this.phoneMode } })
    }
    if (step === 'ready' && p.state === 'done') this.readyAt = this.now()
    if (p.state === 'failed' && !this.failed.has(step)) {
      this.failed.add(step)
      // The message is "<label>: <error>". Classify the error, not the step's own label.
      const label = this.labels.get(p.step)
      const reason = label && p.message.startsWith(`${label}: `) ? p.message.slice(label.length + 2) : p.message
      this.analytics.track({
        event: 'setup_step_failed',
        properties: { step, phone_mode: this.phoneMode, error_class: p.errorClass ?? classifyError(reason) },
      })
    }
  }

  /** Call for each captured request; only the first one in the session is reported. */
  exchange(): void {
    if (this.captured) return
    this.captured = true
    const firstEver = !this.analytics.hasSent('first_request')
    const seconds = this.readyAt === null ? 0 : Math.min(86_400, Math.max(0, Math.round((this.now() - this.readyAt) / 1000)))
    const input = {
      event: 'first_request_captured',
      properties: { phone_mode: this.phoneMode, first_ever: firstEver, seconds_after_ready: seconds },
    } as const
    if (firstEver) this.analytics.trackOnce('first_request', input)
    else this.analytics.track(input)
  }
}
