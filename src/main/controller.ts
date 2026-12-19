import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { copyFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { CloneOptions, CodeSearchOptions, ExchangeSummary, KeyEvent, Settings, Upstream } from '../shared'
import type { ReplayEdit } from './replay'
import type { CaptureActivity } from './update-policy'
import type { ProxyRule } from './rules'
import { fileNames, parseSaveRequest, renderCalls, saveDefaultName, saveExtension, saveFilterName, unusedName } from './export-calls'
import { toHar } from './har'
import { publicExchange } from './proxy'
import { appendLog } from './quiet'
import { Batcher } from './batch'
import { recordingName } from './recorder'
import { Session, type Progress } from './session'
import { loadSettings, saveSettings } from './settings'
import { GEO_COUNTRIES } from '../shared-geo'
import { settingsWithUpstream, UpstreamRoute } from './upstream'
import { findAdbOnly } from './sdk'
import { usbPhones } from './store/usb'
import { virtualPhoneUnsupported } from './emulator'
import { SessionAnalytics, type Analytics } from './analytics'
import { parseWatchOptions, type TokenCipher } from './watcher'
import {
  beginDeviceSignIn,
  chooseActive,
  openWatchesUrl,
  cloudOrigin,
  createCloudWatch,
  createShareLink,
  dismissPrompt,
  openPortal,
  pollDeviceSignIn,
  pushAnalysis,
  saveCloudFlow,
  loadAccount,
  readAccount,
  readCapacity,
  signOutAccount,
  visiblePrompts,
} from './account'
import { extractApkFiles } from './apk-facts'
import { profileApks, profileJson, profileMarkdown, profileName, type AppProfile } from './app-profile'
import { scanApkSecrets } from './apk-secrets'
import { brandingFor, reportMarkdown, reportName, reportPdf, type Branding } from './report-export'
import { privacyReport, securityReport, withSummary, type Report } from './reports'
import { diffVersions, versionDiffJson, versionDiffMarkdown, versionDiffName, type VersionDiff, type VersionInput } from './version-diff'
import { VersionStore } from './versions'
import { enforcePlanLimits } from '../../worker/src/billing-flag'
import { templatePath } from './url-template'
import { timelineToFlow } from './flows'
import { isPackageName } from './store/package-name'
import { parseFlow, type Flow } from './ui-flow'

export interface OpenFileOptions {
  title: string
  filterName: string
  extensions: string[]
}
export interface SaveFileOptions {
  title: string
  defaultName: string
  /** Folder the desktop app suggests, such as Movies for a recording. */
  defaultDir?: string
  filterName?: string
  extensions?: string[]
}
/** One side of a version diff: a saved version, APK files on this machine, or the copy installed on the phone. */
export type VersionPick = { id: string } | { apks: string[] } | { installed: string }

/** The app to profile: an APK set on this computer, or the copy installed on the phone. */
export interface ReportRequest {
  kind: 'privacy' | 'security'
  /** The app's APK set, or the copy installed on the phone. Security reports need one for the manifest and secret checks. */
  apk?: ProfilePick
  firstPartyHosts?: string[]
  /** Written by a model from the findings; never changes one. */
  summary?: string
}

export type ProfilePick = { apks: string[] } | { installed: string }

/** Two versions to diff, and optionally the same flow captured on each (two saved session ids). */
export interface VersionDiffRequest {
  before: VersionPick
  after: VersionPick
  beforeSession?: string
  afterSession?: string
}

export interface SaveFolderOptions {
  title: string
  buttonLabel?: string
  /** Name of the new folder Sideglass creates inside the one picked. */
  name: string
}

/**
 * What differs between the desktop window and the lab server: where files go, how the user
 * picks them, and how events reach the screen. Everything else lives in the Controller.
 */
export interface Host {
  /** Settings, history, CA, logs. One per phone. */
  readonly dataDir: string
  /** Deliver an event to every window or browser showing this phone. */
  send(channel: string, ...args: unknown[]): void
  /**
   * A file to read. The desktop shows a dialog. The server takes `given`, an upload id from the
   * browser, and never a path the client names. Null when nothing was picked.
   */
  openFile(options: OpenFileOptions, given?: unknown): Promise<string | null>
  /** Files dropped on the phone. The server maps upload ids to its own upload folder. */
  resolveFiles(given: unknown): string[]
  /** Choose where to save one file, then `write` it there. Returns where it went (shown to the user). */
  saveFile(options: SaveFileOptions, write: (path: string) => Promise<void> | void): Promise<string | null>
  /** Choose a new folder path (not made yet), `write` creates and fills it. Returns where it went. */
  saveFolder(options: SaveFolderOptions, write: (folder: string) => Promise<void> | void): Promise<string | null>
  copyText(text: string): void
  /** Point at a saved file (Finder or Explorer on the desktop). */
  showItem?(path: string): void
  notify?(title: string, body: string, onClick?: () => void): void
  readonly tokenCipher: TokenCipher
  /** Open a URL in the user's browser. The desktop uses the OS; the lab tells the page. */
  openExternal?(url: string): void
  /**
   * Save a flow to the workspace (P4-11). A cloud phone's lab sends it with the phone's own token; without this the
   * desktop's signed-in account is used.
   */
  saveFlow?(input: { name: string; flow: Flow; secrets: Record<string, string>; confirmedRight?: true }): Promise<{ id: string; name: string }>
  /** Opt-in analytics. The desktop app has it; the lab server does not. */
  readonly analytics?: Pick<Analytics, 'track' | 'trackOnce' | 'hasSent'>
}

type Device = 'capture' | 'play'
type Handler = (...args: any[]) => unknown

/**
 * One phone and everything the UI can ask of it. The desktop app has one; a lab server has one
 * per slot. Handlers are named by the IPC channel the window already uses.
 */
export class Controller {
  session: Session | null = null
  /** Where the phone's traffic exits. Outlives sessions, so a phone change keeps the tunnel. */
  readonly upstream = new UpstreamRoute()
  /** Busy apps make hundreds of requests a second. The window gets them in batches, not one by one. */
  private exchangeBatch: Batcher<ExchangeSummary> | null = null
  private readonly fingers = new Map<string, { x: number; y: number }>()
  private readonly lastScroll = new Map<Device, number>()
  readonly handlers: Record<string, Handler>
  /** Last setup step and the recent setup log, for agents that ask how the phone is doing. */
  progress: Progress | null = null
  /** Every setup step's latest state, so a browser that joins late can draw the setup screen. */
  readonly progressSteps = new Map<string, Progress>()
  readonly setupLog: string[] = []
  /** Cloud phones: the one adb serial this phone may use. Whatever the browser or an agent asks for, it is this one. */
  pinSerial: string | null = null
  /** True while start() runs, from its first line: a second tab or start_phone must not boot another session meanwhile. */
  get starting(): boolean {
    return this.starts > 0
  }
  private starts = 0

  constructor(
    readonly host: Host,
    readonly slot = 0,
  ) {
    this.handlers = this.buildHandlers()
  }

  get settingsFile(): string {
    return join(this.host.dataDir, 'settings.json')
  }
  get logFile(): string {
    return join(this.host.dataDir, 'sideglass.log')
  }

  log(line: string): void {
    appendLog(this.logFile, line)
  }

  /** Start the network exit. */
  init(): void {
    this.upstream.on('state', (state) => this.host.send('upstream-state', state))
    this.upstream.on('log', (line) => this.log(line))
    void this.upstream.apply(loadSettings(this.settingsFile).upstream)
    // Self-hosted watcher settings from before watches moved to Sideglass Cloud. It held a token.
    rmSync(join(this.host.dataDir, 'watcher.json'), { force: true })
  }

  async invoke(channel: string, args: unknown[]): Promise<unknown> {
    const handler = Object.hasOwn(this.handlers, channel) ? this.handlers[channel] : undefined
    if (!handler) throw new Error(`Unknown call: ${channel}`)
    return handler(...args)
  }

  /** What the phone is busy with, so an update restart never cuts a capture short (update-policy.ts). */
  activity(): CaptureActivity {
    const session = this.session
    return {
      starting: this.starting,
      sessionRunning: session !== null,
      recording: session?.recordingState()?.recording ?? false,
      installingApp: session?.installingFromPlay ?? null,
      capturedRequests: session?.proxy.exchanges.size ?? 0,
    }
  }

  requireSession(): Session {
    if (!this.session) throw new Error('Session not started')
    return this.session
  }

  /** Stop the phone and the exit. 8s bounds recording teardown and the emulator. */
  async stop(ms = 8_000): Promise<void> {
    const current = this.session
    this.session = null
    await current?.stop(ms).catch(() => undefined)
    this.upstream.stop()
  }

  async start(): Promise<void> {
    this.starts++
    try {
      await this.boot()
    } finally {
      this.starts--
    }
  }

  /**
   * The saved settings, minus a virtual phone this computer cannot run (no KVM, ARM Linux):
   * the browser then asks for a phone again instead of failing at setup.
   */
  settings(): Settings {
    const saved = loadSettings(this.settingsFile)
    if (this.pinSerial) return { ...saved, phone: 'usb', usbSerial: this.pinSerial }
    return saved.phone === 'virtual' && virtualPhoneUnsupported() ? { ...saved, phone: undefined } : saved
  }

  private async boot(): Promise<void> {
    const { host } = this
    const send = host.send.bind(host)
    // A leftover session (for example its phone died under it) must not swallow the click.
    if (this.session) {
      const stale = this.session
      this.session = null
      await stale.stop().catch(() => undefined)
    }
    const settings = this.settings()
    if (!settings.phone) return
    const current = new Session(join(host.dataDir, 'data'), settings, { slot: this.slot, pinSerial: this.pinSerial ?? undefined })
    this.session = current
    this.progress = null
    this.progressSteps.clear()
    this.setupLog.length = 0
    const tracked = host.analytics ? new SessionAnalytics(host.analytics, settings.phone) : null
    current.on('progress', (p: Progress) => {
      tracked?.progress(p)
      this.progress = p
      this.progressSteps.set(p.step, p)
      send('progress', p)
    })
    current.on('setup-log', (l: string) => {
      this.setupLog.push(l)
      if (this.setupLog.length > 200) this.setupLog.shift()
      send('setup-log', l)
      this.log(l)
    })
    current.on('frame', (png: Buffer) => send('frame', 'capture', new Uint8Array(png)))
    current.on('play-frame', (png: Buffer) => send('frame', 'play', new Uint8Array(png)))
    current.on('video', (packet) => send('video', 'capture', packet))
    current.on('play-video', (packet) => send('video', 'play', packet))
    current.on('screen-mode', (mode) => send('screen-mode', 'capture', mode))
    current.on('play-screen-mode', (mode) => send('screen-mode', 'play', mode))
    current.on('store-log', (l) => send('store-log', l))
    current.on('play-stage', (st) => send('play-stage', st))
    current.on('logcat', (lines) => send('logcat', lines))
    current.on('notification', (n) => send('notification', n))
    current.on('hooks-log', (l) => send('hooks-log', l))
    current.on('hooks-state', (s) => send('hooks-state', s))
    current.on('app-refusal', (r) => send('app-refusal', r))
    current.on('screen-map', (map) => send('screen-map', map))
    current.on('code-progress', (p) => send('code-progress', p))
    this.exchangeBatch?.discard()
    const batch = new Batcher<ExchangeSummary>((items) => send('exchanges', items))
    this.exchangeBatch = batch
    current.proxy.on('exchange', (e: ExchangeSummary) => {
      tracked?.exchange()
      batch.push(e)
    })
    current.proxy.on('tls-failure', (f) => send('tls-failure', f))
    current.proxy.upstream = () => this.upstream.proxyUrl()
    current.proxy.exitUsed = () => this.upstream.exitUsed()
    try {
      await current.start()
    } catch (error) {
      this.setupLog.push(`Setup stopped: ${(error as Error).message}`)
      send('setup-log', `Setup stopped: ${(error as Error).message}`)
      // A settings change may already have replaced this session. Don't drop the new one.
      if (this.session === current) this.session = null
      await current.stop().catch(() => undefined)
    }
  }

  private screenOf(_device: Device) {
    return this.requireSession().screen
  }

  private point(device: Device, x: number, y: number): string {
    const size = this.screenOf(device)?.frames.size ?? { width: 1080, height: 2400 }
    return `${Math.round(x * size.width)},${Math.round(y * size.height)}`
  }

  /** Record one thing the user did on the phone. Returns an id the window can attach a thumbnail to. */
  note(device: Device, kind: 'tap' | 'swipe' | 'scroll' | 'key' | 'text', label: string): string | null {
    if (!this.session) return null
    const input = this.session.timeline.add({ device, kind, label })
    this.host.send('input', input)
    if (device === 'capture') this.session.screenMapSoon()
    return input.id
  }

  /** Stop the recording and hand the video to the host to save. */
  async saveRecording(): Promise<{ path: string } | null> {
    const current = this.requireSession()
    const extension = current.recordingState()?.extension ?? 'webm'
    const file = await current.stopRecording()
    try {
      const saved = await this.host.saveFile(
        {
          title: 'Save the screen recording',
          defaultName: recordingName(new Date(), extension),
          defaultDir: 'videos',
          filterName: extension === 'webm' ? 'WebM video' : 'MP4 video',
          extensions: [extension],
        },
        // copy, not rename: the temporary folder may be on another disk.
        (target) => copyFile(file, target),
      )
      if (!saved) return null
      this.host.showItem?.(saved)
      return { path: saved }
    } finally {
      await rm(file, { force: true }).catch(() => undefined)
    }
  }

  /** Every request of this session as HAR, written through the host. */
  exportHar(): Promise<string | null> {
    const s = this.requireSession()
    return this.host.saveFile({ title: 'Export HAR', defaultName: `capture-${Date.now()}.har`, filterName: 'HAR', extensions: ['har'] }, (path) =>
      writeFileSync(path, JSON.stringify(toHar([...s.proxy.exchanges.values()], s.timeline.inputs), null, 2)),
    )
  }

  private buildHandlers(): Record<string, Handler> {
    const host = this.host
    const req = () => this.requireSession()
    return {
      'session:start': () => this.start(),
      'settings:get': () => this.settings(),
      // Whether the virtual phone can run here. The phone choices only offer what works.
      'phone:virtual': () => virtualPhoneUnsupported() === null,
      // Saving stops the current session; the window then starts a new one with the new choice.
      'settings:save': async (given: Settings) => {
        const settings: Settings = this.pinSerial ? { ...given, phone: 'usb', usbSerial: this.pinSerial } : given
        if (settings?.phone === 'virtual') {
          const why = virtualPhoneUnsupported()
          if (why) throw new Error(why)
        }
        const previous = this.session
        this.session = null
        await previous?.stop().catch(() => undefined)
        // The phone choice screens do not carry the network exit; keep the saved one.
        // Nor the analytics and crash report answers, which only their own toggles change.
        const { upstream: kept, analytics, crashReports } = loadSettings(this.settingsFile)
        return saveSettings(this.settingsFile, { ...settings, upstream: settings.upstream ?? kept, analytics, crashReports })
      },
      'upstream:state': () => this.upstream.state,
      'upstream:countries': () => Object.keys(this.upstream.geoExits).sort().map((country) => ({ country, name: GEO_COUNTRIES[country] ?? country })),
      'upstream:set': async (next: Upstream) => {
        const saved = loadSettings(this.settingsFile)
        const update = settingsWithUpstream(saved, next, this.upstream.geoExits)
        // Keep the previous exit when the form cannot be used. Saving it would fail closed after restart.
        if ('error' in update) return { saved: false, state: { state: 'error' as const, message: update.error } }
        saveSettings(this.settingsFile, update.settings)
        await this.upstream.apply(next)
        return { saved: true, state: this.upstream.state }
      },
      'upstream:check': async () => {
        await this.upstream.check()
        return this.upstream.state
      },
      'cert:open-settings': () => req().openCertificateSettings(),
      'exchange:get': (id: string) => {
        const exchange = req().getExchange(id)
        return exchange ? publicExchange(exchange) : null
      },
      'capture:clear': () => {
        const current = req()
        this.exchangeBatch?.discard()
        current.proxy.clear()
        current.timeline.clear()
        current.notifications?.clear()
      },
      'screen:tap': (device: Device, x: number, y: number) => {
        const id = this.note(device, 'tap', `Tap at ${this.point(device, x, y)}`)
        void this.screenOf(device)?.tap(x, y)
        return id
      },
      'screen:swipe': (device: Device, x1: number, y1: number, x2: number, y2: number, ms: number) => {
        const id = this.note(device, 'swipe', `Swipe from ${this.point(device, x1, y1)} to ${this.point(device, x2, y2)}`)
        void this.screenOf(device)?.swipe(x1, y1, x2, y2, ms)
        return id
      },
      'screen:key': (device: Device, code: 'BACK' | 'HOME' | 'APP_SWITCH' | 'POWER') => {
        const id = this.note(device, 'key', code === 'APP_SWITCH' ? 'Recent apps' : code[0] + code.slice(1).toLowerCase())
        void this.screenOf(device)?.key(code)
        return id
      },
      'screen:text': (device: Device, value: string) => {
        const id = this.note(device, 'text', `Type “${String(value).slice(0, 80)}”`)
        // The label is cut short; a flow saved from this Timeline types the whole text.
        if (id && this.session) this.session.timeline.typed.set(id, String(value).slice(0, 10_000))
        void this.screenOf(device)?.text(value)
        return id
      },
      'screen:touch': (device: Device, action: 'down' | 'move' | 'up' | 'cancel', pointerId: number, x: number, y: number) => {
        const key = `${device}:${pointerId}`
        if (action === 'down') this.fingers.set(key, { x, y })
        if (action === 'cancel') this.fingers.delete(key)
        let id: string | null = null
        if (action === 'up') {
          const start = this.fingers.get(key)
          this.fingers.delete(key)
          // A right-click, or an up whose down was lost, must not steal the next two seconds of requests.
          if (start) {
            const moved = Math.hypot(x - start.x, y - start.y) >= 0.02
            id = this.note(
              device,
              moved ? 'swipe' : 'tap',
              moved
                ? `Swipe from ${this.point(device, start.x, start.y)} to ${this.point(device, x, y)}`
                : `Tap at ${this.point(device, x, y)}`,
            )
          }
        }
        void this.screenOf(device)?.touch(action, pointerId, x, y)
        return id
      },
      'screen:scroll': (device: Device, x: number, y: number, dx: number, dy: number) => {
        const now = Date.now()
        const id = now - (this.lastScroll.get(device) ?? 0) > 400 ? this.note(device, 'scroll', `Scroll at ${this.point(device, x, y)}`) : null
        if (id) this.lastScroll.set(device, now)
        void this.screenOf(device)?.scroll(x, y, dx, dy)
        return id
      },
      'screen:keyevent': (device: Device, event: KeyEvent) => {
        const id =
          event.action === 'down' && !event.repeat ? this.note(device, 'key', event.key.length === 1 ? `Key “${event.key}”` : event.code) : null
        void this.screenOf(device)?.keyEvent(event)
        return id
      },
      'input:shot': (id: string, shot: string) => {
        if (typeof shot !== 'string' || shot.length > 200_000) return
        const input = req().timeline.shot(id, shot)
        if (input) host.send('input', input)
      },
      'screen:refresh': (device: Device) => this.screenOf(device)?.refresh(),
      'screen:frames': (device: Device) => this.screenOf(device)?.useFrames(),
      'screen:state': () => ({ capture: req().screen?.mode ?? 'frames', play: req().screen?.mode ?? 'frames' }),
      'apk:install': (given: unknown) => req().installApk(host.resolveFiles(given)),
      'store:featured': () => req().featuredApps(),
      'store:search': (q: string) => req().searchStore(q),
      'store:install': (pkg: string) => req().installFromStore(pkg),
      'play:install': (link: string) => req().installFromPlay(link),
      'play:cancel': () => req().cancelPlay(),
      // Also used before any session exists (first-run choice, settings), so it only needs the SDK.
      'usb:phones': () => {
        const sdk = findAdbOnly()
        if (!sdk || !existsSync(sdk.adb)) return []
        const pin = this.pinSerial
        return usbPhones(sdk.adb).then((list) => (pin ? list.filter((p) => p.serial === pin) : list))
      },
      'usb:apps': (serial: string) => req().usbApps(serial),
      'usb:install': (serial: string, pkg: string) => req().installFromUsb(serial, pkg),
      'apps:list': () => req().packages(),
      'app:clone': (options: CloneOptions) => req().cloneApp(options),
      'app:launch': (pkg: string, options?: { unpin?: boolean }) => req().launch(pkg, options),
      'hooks:set': (enabled: boolean) => req().setHooksEnabled(Boolean(enabled)),
      'hooks:state': () => req().hooksState(),
      'clipboard:write': (text: string) => {
        if (typeof text !== 'string' || text.length > 1_000_000) throw new Error('Nothing to copy')
        host.copyText(text)
      },
      'request:replay': (id: string, edit?: ReplayEdit) => req().replay(id, edit),
      'rule:list': () => req().listRules(),
      'rule:add': (rule: Omit<ProxyRule, 'id'>) => req().addRule(rule),
      'rule:remove': (id: string) => req().removeRule(id),
      'proto:load': async (given?: unknown) => {
        const file = await host.openFile({ title: 'Load a .proto file', filterName: 'Protocol buffer', extensions: ['proto'] }, given)
        return file ? req().loadProto(file) : []
      },
      'proto:decode': (id: string, side: 'request' | 'response', typeName: string) => req().decodeSchema(id, side, typeName),
      'ws:frames': (id: string, messageType?: string) => req().wsFrames(id, messageType),
      'sdk:events': (session?: unknown) => req().sdkEvents({ session: typeof session === 'string' && session ? session : undefined }),
      'sdk:config': (session?: unknown) => req().remoteConfig({ session: typeof session === 'string' && session ? session : undefined }),
      'history:list': () => req().sessions(),
      'history:search': (query: string) => req().searchSessions(query),
      'history:load': (id: string) => req().loadSession(id),
      'har:open': async (given?: unknown) => {
        const file = await host.openFile({ title: 'Open a HAR file', filterName: 'HAR', extensions: ['har'] }, given)
        return file ? req().openHarText(readFileSync(file, 'utf8')) : null
      },
      'storage:list': (pkg: string) => req().storage(pkg),
      'code:decompile': (pkg: string, force?: boolean) => req().decompile(pkg, force),
      'code:cancel': (pkg: string) => req().cancelDecompile(pkg),
      'code:index': (pkg: string) => req().codeIndex(pkg),
      'code:file': (pkg: string, file: string) => req().codeFile(pkg, String(file)),
      'code:rea': () => req().reaStatus(),
      'code:native': (pkg: string, path: string) => req().nativeView(pkg, String(path)),
      'code:pseudo': (pkg: string, path: string, fn: string) => req().nativePseudocode(pkg, String(path), String(fn)),
      'code:search': (pkg: string, query: string, options?: CodeSearchOptions) =>
        req().searchCode(pkg, String(query), { skipLibraries: Boolean(options?.skipLibraries), matchCase: Boolean(options?.matchCase) }),
      'code:export': async (pkg: string) => {
        const current = req()
        let count = 0
        const path = await host.saveFolder(
          { title: `Export the decompiled code of ${pkg}`, buttonLabel: 'Export here', name: current.codeExportName(pkg) },
          async (folder) => {
            count = await current.exportCode(pkg, folder)
          },
        )
        if (!path) return null
        host.showItem?.(path)
        return { path, count }
      },
      'record:state': () => this.session?.recordingState() ?? null,
      'record:start': () => req().startRecording(),
      'record:stop': () => this.saveRecording(),
      'sms:send': (device: Device, from: string, text: string) => req().sendSms(device, from, text),
      'har:export': () => this.exportHar(),
      'screenmap:get': (sessionId?: string) => req().screenMapData(sessionId),
      'screenmap:node': (id: string, sessionId?: string) => req().screenMapNode(String(id), sessionId),
      'screenmap:sessions': () => req().screenMapSessions(),
      'screenmap:capture': () => req().captureScreen(),
      'screenmap:export-json': (sessionId?: string) => {
        const doc = JSON.stringify(req().exportScreenMap(sessionId), null, 2)
        return host.saveFile({ title: 'Export screen map', defaultName: `screen-map-${Date.now()}.json`, filterName: 'JSON', extensions: ['json'] }, (path) =>
          writeFileSync(path, doc),
        )
      },
      // The window draws the graph, so it sends the PNG bytes and the main process writes them where the user picks.
      'screenmap:save-png': (png: Uint8Array) => {
        if (!(png instanceof Uint8Array) || png.length < 8 || png.length > 50_000_000) throw new Error('That is not a PNG')
        return host.saveFile({ title: 'Export screen map', defaultName: `screen-map-${Date.now()}.png`, filterName: 'PNG', extensions: ['png'] }, (path) =>
          writeFileSync(path, png),
        )
      },
      'calls:save': async (ids: unknown, format: unknown, layout: unknown) => {
        const request = parseSaveRequest(ids, format, layout)
        const current = req()
        // Bodies stay in the main process. The window only says which rows it is showing.
        const exchanges = request.ids.flatMap((id) => {
          const found = current.getExchange(id)
          return found ? [found] : []
        })
        if (exchanges.length === 0) throw new Error('Those requests are no longer in this session')
        // Older live requests drop out of the session. Say how many, so a short file is not a surprise.
        const missing = request.ids.length - exchanges.length
        if (request.layout === 'each') {
          const names = fileNames(exchanges, request.format)
          const path = await host.saveFolder(
            { title: `Save ${exchanges.length} files, one request each`, buttonLabel: 'Save here', name: `sideglass-${exchanges.length}` },
            (folder) => {
              mkdirSync(folder)
              try {
                exchanges.forEach((exchange, index) => writeFileSync(join(folder, names[index]), renderCalls([exchange], request.format)))
              } catch (error) {
                // The folder is new, so removing it leaves nothing half written behind.
                rmSync(folder, { recursive: true, force: true })
                throw error
              }
            },
          )
          return path ? { path, count: exchanges.length, missing } : null
        }
        const path = await host.saveFile(
          {
            title: `Save ${exchanges.length} requests`,
            defaultName: saveDefaultName(request.format, exchanges.length),
            filterName: saveFilterName(request.format),
            extensions: [saveExtension(request.format)],
          },
          (target) => writeFileSync(target, renderCalls(exchanges, request.format)),
        )
        return path ? { path, count: exchanges.length, missing } : null
      },
      'watcher:watch': async (id: unknown, options: unknown) => {
        if (typeof id !== 'string') throw new Error('Pick a request')
        const exchange = req().getExchange(id)
        if (!exchange) throw new Error('That request is no longer in this session')
        return createCloudWatch(this.accountFile, host.tokenCipher, exchange, parseWatchOptions(options))
      },
      'watcher:open': async () => {
        const url = await openWatchesUrl(this.accountFile, host.tokenCipher)
        host.openExternal?.(url)
        return url
      },
      'account:status': () => readAccount(this.accountFile, host.tokenCipher),
      'account:start': async () => {
        const started = await beginDeviceSignIn(cloudOrigin())
        host.openExternal?.(started.verificationUrl)
        return started
      },
      'account:poll': (deviceCode: unknown) => {
        if (typeof deviceCode !== 'string' || !deviceCode) throw new Error('Start sign-in again.')
        return pollDeviceSignIn(this.accountFile, host.tokenCipher, cloudOrigin(), deviceCode)
      },
      'account:sign-out': () => signOutAccount(this.accountFile, host.tokenCipher),
      'account:portal': async () => {
        const url = await openPortal(this.accountFile, host.tokenCipher)
        host.openExternal?.(url)
        return url
      },
      'account:capacity': () => readCapacity(this.accountFile, host.tokenCipher),
      'account:choose-active': (choice: unknown) => {
        const input = choice && typeof choice === 'object' ? (choice as { watchIds?: unknown; appIds?: unknown }) : {}
        const ids = (value: unknown) => (Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [])
        return chooseActive(this.accountFile, host.tokenCipher, { watchIds: ids(input.watchIds), appIds: ids(input.appIds) })
      },
      'account:prompts': async () => {
        const account = await readAccount(this.accountFile, host.tokenCipher, fetch, { refresh: false })
        const billing = account.signedIn ? account.billingEnabled : enforcePlanLimits()
        return visiblePrompts(this.promptsFile, account.signedIn ? account.limits : null, billing)
      },
      'account:dismiss': async (id: unknown) => {
        if (id !== 'watch' && id !== 'phone' && id !== 'share') throw new Error('Unknown prompt.')
        dismissPrompt(this.promptsFile, id)
        const account = await readAccount(this.accountFile, host.tokenCipher, fetch, { refresh: false })
        const billing = account.signedIn ? account.billingEnabled : enforcePlanLimits()
        return visiblePrompts(this.promptsFile, account.signedIn ? account.limits : null, billing)
      },
      'history:compare': (a: unknown, b: unknown) => {
        if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) throw new Error('Pick two saved sessions.')
        if (a === b) throw new Error('Pick two different sessions.')
        return req().compareSessions(a, b)
      },
      'versions:list': (pkg?: unknown) => this.versions.list(typeof pkg === 'string' && pkg ? pkg : undefined),
      'versions:save-installed': async (pkg: unknown) => {
        if (typeof pkg !== 'string' || !pkg) throw new Error('Pick an app.')
        const facts = await extractApkFiles(await req().copyInstalledApks(pkg))
        return this.versions.save(facts, 'installed on the phone')
      },
      'versions:save-apk': async (given?: unknown) => {
        const file = await host.openFile({ title: 'Choose an APK to save as a version', filterName: 'APK', extensions: ['apk'] }, given)
        if (!file) return null
        return this.versions.save(await extractApkFiles([file]), file.split(/[/\\]/).pop() ?? 'app.apk')
      },
      'versions:remove': (id: unknown) => {
        if (typeof id !== 'string') throw new Error('Pick a saved version.')
        this.versions.remove(id)
      },
      'versions:diff': (request: unknown) => this.versionDiff(parseVersionDiffRequest(request)),
      'versions:export': async (request: unknown) => {
        const diff = await this.versionDiff(parseVersionDiffRequest(request))
        const name = versionDiffName(diff)
        const at = new Date()
        const path = await host.saveFolder({ title: 'Export the version diff', buttonLabel: 'Export here', name }, (folder) => {
          mkdirSync(folder, { recursive: true })
          writeFileSync(join(folder, `${name}.json`), versionDiffJson(diff, at))
          writeFileSync(join(folder, `${name}.md`), versionDiffMarkdown(diff, at))
        })
        if (!path) return null
        host.showItem?.(path)
        return { path }
      },
      'profile:installed': async (pkg: unknown) => {
        if (typeof pkg !== 'string' || !pkg) throw new Error('Pick an app.')
        return this.appProfile({ installed: pkg })
      },
      'profile:apk': async (given?: unknown) => {
        const file = await host.openFile({ title: 'Choose an APK to profile', filterName: 'APK', extensions: ['apk'] }, given)
        if (!file) return null
        return this.appProfile({ apks: [file] })
      },
      'profile:export': async (shown: unknown) => {
        // The window sends the profile it shows: an agent or another lab tab may have read a different app since.
        const profile = parseProfile(shown)
        const name = profileName(profile)
        const at = new Date()
        const path = await host.saveFolder({ title: 'Export the app profile', buttonLabel: 'Export here', name }, (folder) => {
          mkdirSync(folder, { recursive: true })
          writeFileSync(join(folder, `${name}.json`), profileJson(profile, at))
          writeFileSync(join(folder, `${name}.md`), profileMarkdown(profile, at))
        })
        if (!path) return null
        host.showItem?.(path)
        return { path }
      },
      'calls:share': async (title: unknown, calls: unknown) => {
        const name = typeof title === 'string' && title.trim() ? title.trim() : 'Capture'
        const rows = Array.isArray(calls) ? calls.flatMap((call) => {
          if (!call || typeof call !== 'object') return []
          const row = call as { method?: unknown; url?: unknown; host?: unknown; path?: unknown }
          if (typeof row.method !== 'string' || typeof row.host !== 'string') return []
          const path = typeof row.path === 'string' ? row.path : typeof row.url === 'string' ? row.url : '/'
          return [{ method: row.method, host: row.host.replace(/:\d+$/, ''), template: templatePath(path) }]
        }) : []
        const url = await createShareLink(this.accountFile, host.tokenCipher, name, rows)
        host.openExternal?.(url)
        return { url }
      },
      'flow:draft': (pkg: unknown) => {
        if (typeof pkg !== 'string' || !isPackageName(pkg)) throw new Error('Open the app the flow is for first.')
        const timeline = req().timeline
        return timelineToFlow(timeline.inputs, { name: pkg, package: pkg, typedText: (input) => timeline.typed.get(input.id) })
      },
      'flow:save': async (input: unknown) => {
        const given = (input ?? {}) as { name?: unknown; flow?: unknown; secrets?: unknown; confirmedRight?: unknown }
        const flow = parseFlow(JSON.stringify(given.flow ?? null))
        const name = typeof given.name === 'string' && given.name.trim() ? given.name.trim().slice(0, 80) : flow.name
        const secrets: Record<string, string> = {}
        if (given.secrets && typeof given.secrets === 'object') {
          for (const [key, value] of Object.entries(given.secrets)) if (typeof value === 'string') secrets[key] = value
        }
        // Asked in Save as flow: a cloud run records the app, so it runs only when the person confirmed they may.
        const body = { name, flow: { ...flow, name }, secrets, ...(given.confirmedRight === true ? { confirmedRight: true as const } : {}) }
        return host.saveFlow ? host.saveFlow(body) : saveCloudFlow(this.accountFile, host.tokenCipher, body)
      },
      'cloud:analyse': async (pkg: unknown, confirmed: unknown) => {
        if (confirmed !== true) throw new Error('Confirm you have the right to analyse this file.')
        if (typeof pkg !== 'string') throw new Error('Pick an app.')
        const paths = await req().copyInstalledApks(pkg)
        // The cloud analysis keeps its own fields. Version-diff extras (every component, full URLs) stay on this computer.
        const { components: _components, screens: _screens, urls: _urls, features: _features, ...facts } = await extractApkFiles(paths)
        const fileNames = paths.map((path) => path.split(/[/\\]/).pop() ?? 'app.apk')
        return pushAnalysis(this.accountFile, host.tokenCipher, { packageName: pkg, fileNames, confirmedRight: true, facts })
      },
    }
  }

  private versionStore: VersionStore | null = null
  /** Saved version facts. Lives outside a session, so APK files can be diffed with no phone running. */
  get versions(): VersionStore {
    return (this.versionStore ??= new VersionStore(join(this.host.dataDir, 'versions')))
  }

  /** Facts for one side of a diff. APK files and an installed copy are saved too, so they can be picked again later. */
  async versionInput(pick: VersionPick): Promise<VersionInput> {
    if ('id' in pick) {
      const stored = this.versions.load(pick.id)
      return { facts: stored.facts, source: `saved ${new Date(stored.meta.savedAt).toISOString().slice(0, 10)} from ${stored.meta.source}` }
    }
    const paths = 'apks' in pick ? pick.apks : await this.requireSession().copyInstalledApks(pick.installed)
    const facts = await extractApkFiles(paths)
    const source = 'apks' in pick ? paths.map((path) => path.split(/[/\\]/).pop() ?? 'app.apk').join(', ') : 'installed on the phone'
    this.versions.save(facts, source)
    return { facts, source }
  }

  /** What changed between two versions, plus the session compare when two sessions are given. */
  async versionDiff(request: VersionDiffRequest): Promise<VersionDiff> {
    const before = await this.versionInput(request.before)
    const after = await this.versionInput(request.after)
    const diff = diffVersions(before, after)
    if (request.beforeSession || request.afterSession) {
      if (!request.beforeSession || !request.afterSession) throw new Error('Pick a saved session for each version, or none.')
      if (request.beforeSession === request.afterSession) throw new Error('Pick two different sessions.')
      const compare = this.requireSession().compareSessions(request.beforeSession, request.afterSession)
      diff.sessions = { ...compare, beforeSession: request.beforeSession, afterSession: request.afterSession }
    }
    return diff
  }

  /** Permissions, components, deep links, SDKs and signing certificate of one app. */
  async appProfile(pick: ProfilePick): Promise<AppProfile> {
    const paths = 'apks' in pick ? pick.apks : await this.requireSession().copyInstalledApks(pick.installed)
    return profileApks(paths, 'installed' in pick ? { source: 'installed on the phone' } : {})
  }

  /** The privacy or security report of this session's capture, plus the APK when one is given. Built from stored evidence only. */
  async report(request: ReportRequest): Promise<Report> {
    const session = this.requireSession()
    const capture = { exchanges: [...session.proxy.exchanges.values()], tlsFailures: [...session.proxy.tlsFailures] }
    let profile: AppProfile | undefined
    let paths: string[] = []
    if (request.apk) {
      paths = 'apks' in request.apk ? request.apk.apks : await session.copyInstalledApks(request.apk.installed)
      profile = await profileApks(paths, 'installed' in request.apk ? { source: 'installed on the phone' } : {})
    }
    const options = { ...(profile ? { profile } : {}), ...(request.firstPartyHosts ? { firstPartyHosts: request.firstPartyHosts } : {}) }
    const report = request.kind === 'privacy' ? privacyReport(capture, options) : securityReport(capture, { ...options, ...(paths.length ? { secrets: await scanApkSecrets(paths) } : {}) })
    return withSummary(report, request.summary)
  }

  /** The Team plan may put its logo and client name on a report; anyone else gets the plain one. */
  async reportBranding(branding: Branding | undefined): Promise<Branding | undefined> {
    if (!branding) return undefined
    const account = await readAccount(this.accountFile, this.host.tokenCipher, fetch, { refresh: false })
    return brandingFor(account.plan, branding)
  }

  private get accountFile(): string {
    return join(this.host.dataDir, 'account.json')
  }

  private get promptsFile(): string {
    return join(this.host.dataDir, 'prompts.json')
  }
}

/** The window sends saved version ids or an installed package. APK paths come only from the MCP tool, which checks them. */
export function parseVersionDiffRequest(input: unknown): VersionDiffRequest {
  const value = (input ?? {}) as Record<string, unknown>
  const pick = (side: unknown): VersionPick => {
    if (typeof side === 'string' && side) return { id: side }
    const row = (side ?? {}) as Record<string, unknown>
    if (typeof row.id === 'string' && row.id) return { id: row.id }
    if (typeof row.installed === 'string' && row.installed) return { installed: row.installed }
    throw new Error('Pick two versions.')
  }
  const before = pick(value.before)
  const after = pick(value.after)
  if ('id' in before && 'id' in after && before.id === after.id) throw new Error('Pick two different versions.')
  const session = (id: unknown) => (typeof id === 'string' && id ? id : undefined)
  return { before, after, beforeSession: session(value.beforeSession), afterSession: session(value.afterSession) }
}

/** The profile the window exports. Only its shape is checked: it is written to a folder the user picks, nothing else reads it. */
export function parseProfile(input: unknown): AppProfile {
  const value = (input ?? {}) as Record<string, unknown>
  const lists = ['files', 'permissions', 'declaredPermissions', 'components', 'deepLinks', 'sdks', 'nativeLibraries', 'splitMismatch']
  const signature = value.signature as Record<string, unknown> | undefined
  if (typeof value.app !== 'string' || typeof value.version !== 'string' || lists.some((key) => !Array.isArray(value[key])) || !signature || !Array.isArray(signature.schemes) || !Array.isArray(signature.signers) || !Array.isArray(signature.lineage) || !Array.isArray(signature.warnings)) {
    throw new Error('Open an app profile first.')
  }
  return value as unknown as AppProfile
}

/** A path for a new folder inside `dir` that does not clash with anything already there. Not created. */
export function unusedFolderIn(dir: string, name: string): string {
  return join(dir, unusedName(name, (candidate) => existsSync(join(dir, candidate))))
}
