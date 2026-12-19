import type { LogLine } from './main/logcat'
import type { PhoneInput } from './main/timeline'
import type { WsFrame } from './main/ws-frames'
import type { ConfigView, SdkEvent } from './main/sdk-events'
import type { ScreenMapData, ScreenNode } from './main/screen-map'
import type { NotificationEntry } from './main/notifications'
import type { ExchangeSummary, Exchange, TlsFailure } from './main/proxy'
import type { ProxyRule } from './main/rules'
import type { ReplayEdit } from './main/replay'
import type { Progress } from './main/session'
import type { StorageEntry } from './main/storage'
import type { CodeHit, CodeIndex, CodeProgress, CodeSearch, CodeSearchOptions } from './main/decompile'
import type { NativeView, ReaStatus } from './main/rea'
import type { Refusal, RefusalKind } from './main/refusal'
import type { HooksSnapshot } from './main/hooks'
import type { StoreApp } from './main/store/fdroid'
import type { UsbPhone } from './main/store/usb'
import type { CloneOptions, CloneResult } from './main/clone'
import type { SaveFormat, SaveLayout } from './main/export-calls'
import type { AccountCapacity, AccountSnapshot, DeviceSignIn } from './main/account'
import type { SessionCompare } from './main/compare-sessions'
import type { VersionDiff } from './main/version-diff'
import type { AppProfile } from './main/app-profile'
import type { SavedVersion } from './main/versions'
import type { UpgradePromptId } from './main/prompts'
import type { IntervalUnit, WatchCreated, WatchOptions } from './main/watcher'
import type { RecordingState } from './main/recorder'
import type { CaptureActivity, InstallDecision, InstallOptions, InstallResult, UpdateState, UpdateStatus } from './main/update-policy'
import type { Feature } from './main/analytics-schema'

export type { AccountCapacity, AccountSnapshot, DeviceSignIn, SessionCompare, UpgradePromptId }
export type { AppProfile, SavedVersion, VersionDiff }
export type { ConfigView, SdkEvent }

/** Two saved versions to diff, by id, and optionally the same flow captured on each (two saved session ids). */
export interface VersionDiffPick {
  before: string
  after: string
  beforeSession?: string
  afterSession?: string
}
export type { IntervalUnit, WatchCreated, WatchOptions }
export type { RecordingState }
export type { CaptureActivity, InstallDecision, InstallOptions, InstallResult, UpdateState, UpdateStatus }
export type { CodeHit, CodeIndex, CodeProgress, CodeSearch, CodeSearchOptions }
export type { NativeFunction, NativeTarget, NativeView, ReaStatus } from './main/rea'
export type WsFrameView = Omit<WsFrame, 'bytes'>
export type { ScreenMapData, ScreenNode }
export type { CloneOptions, CloneResult, LogLine, ExchangeSummary, Exchange, TlsFailure, Progress, StoreApp, UsbPhone, PhoneInput, NotificationEntry, ProxyRule, ReplayEdit, StorageEntry, Refusal, RefusalKind, HooksSnapshot, SaveFormat, SaveLayout }
/** Where a save wrote, and how many requests made it into the file or folder. */
export interface SaveResult {
  path: string
  count: number
  /** Requests the window asked for that were no longer in the session. */
  missing: number
}
export type Device = 'capture' | 'play'
/** Which phone Sideglass captures: its own rooted emulator, or the user's phone over USB. */
/**
 * virtual: Sideglass's own emulator. usb: any device adb can see (USB, network, Redroid, another
 * emulator). A device with root (adb root or su) is detected on start and gets full capture.
 */
export type PhoneMode = 'virtual' | 'usb'
export interface Settings {
  phone?: PhoneMode
  /** For USB mode: the adb serial to use (host:port for a network phone, connected on start). */
  usbSerial?: string
  /** Where the phone's traffic leaves this computer. Missing means direct. */
  upstream?: Upstream
  /** Opt-in analytics. Missing means the user has not been asked yet: nothing is sent. */
  analytics?: 'on' | 'off'
  /** Opt-in crash reports, asked beside analytics. Missing means not asked yet: nothing is sent. */
  crashReports?: 'on' | 'off'
}
export type { Feature }
export type AnalyticsConsent = 'undecided' | 'on' | 'off'
export interface AnalyticsState {
  /** False when this build has no analytics endpoint (or in a lab browser): never ask. */
  available: boolean
  consent: AnalyticsConsent
  /** The crash report answer (docs/analytics.md, "Crash reports"). Same endpoint, its own switch. */
  crashReports: AnalyticsConsent
}
/** An uncaught error or unhandled rejection in the window. Main scrubs it; the message never leaves. */
export interface RendererCrash {
  kind: 'error' | 'rejection'
  name?: string
  message?: string
  stack?: string
  /** The window's `_posthogChunkIds` (stack → chunk id), for symbolication. */
  chunkIds?: Record<string, string>
}
/**
 * Network exit for captured traffic. `ssh` keeps a SOCKS tunnel open to another machine
 * (user@host[:port] or a ~/.ssh/config alias, so Cloudflare ProxyCommand setups work too).
 */
export type Upstream =
  | { kind: 'direct' }
  | { kind: 'ssh'; target: string }
  | { kind: 'proxy'; url: string }
  /** A managed exit chosen by country (ISO code). The lab maps it to a proxy from SIDEGLASS_GEO_EXITS. */
  | { kind: 'geo'; country: string }
export interface UpstreamExit {
  ip: string
  /** Two-letter country code, as ipinfo.io reports it. */
  country: string
  city: string
  org: string
}
export interface UpstreamState {
  state: 'off' | 'connecting' | 'up' | 'error'
  message?: string
  exit?: UpstreamExit
}
/** `saved` is false when the form was rejected. The running exit is left as it was. */
export interface UpstreamSetResult {
  saved: boolean
  state: UpstreamState
}
export interface LaunchResult {
  device: Device
  pid: number | null
  /** Something the user has to do, shown instead of the usual status. */
  message?: string
  /** True only when this start injected the Frida agent. */
  hooked?: boolean
}
export interface LaunchOptions {
  /** Spawn the app with Frida so certificate checks do not reject the capture proxy. */
  unpin?: boolean
}
export interface SavedSession {
  id: string
  startedAt: number
  count: number
}
export type ScreenMode = 'video' | 'frames'

/** One scrcpy video packet. `pts` is microseconds, as a number so it can cross IPC. */
export interface VideoPacket {
  type: 'configuration' | 'data'
  data: Uint8Array
  keyframe?: boolean
  pts?: number
  width: number
  height: number
}

/** A key from the desktop keyboard, while the phone picture has focus. */
export interface KeyEvent {
  action: 'down' | 'up'
  code: string
  key: string
  repeat: boolean
  alt: boolean
  shift: boolean
  ctrl: boolean
  meta: boolean
}

/** What the window can ask the main process to do. */
export interface Api {
  start(): Promise<void>
  settings(): Promise<Settings>
  /** Saves and stops the current session; call start() afterwards. */
  saveSettings(settings: Settings): Promise<Settings>
  openCertificateSettings(): Promise<void>
  analyticsState(): Promise<AnalyticsState>
  /** Save the user's analytics answer. Does not restart the session. */
  setAnalytics(consent: AnalyticsConsent): Promise<AnalyticsState>
  /** Note that a tab was opened, for feature_first_used. Sent once per feature, only when analytics is on. */
  analyticsFeature(feature: Feature): Promise<void>
  /** Save the user's crash report answer. */
  setCrashReports(consent: AnalyticsConsent): Promise<AnalyticsState>
  /** Report an uncaught error in the window. Sent only when crash reports are on. */
  reportCrash(crash: RendererCrash): Promise<void>
  /** Which forced crash the window should cause (SIDEGLASS_FORCE_CRASH), for the acceptance check. Null normally. */
  forcedCrash(): Promise<'renderer' | 'renderer-rejection' | null>
  /** Saves and applies the network exit at once, without restarting the session. */
  setUpstream(upstream: Upstream): Promise<UpstreamSetResult>
  upstreamState(): Promise<UpstreamState>
  /** Looks up the exit IP and country again. */
  checkUpstream(): Promise<UpstreamState>
  /** Countries this computer has a managed exit for, to pick from. */
  upstreamCountries(): Promise<{ country: string; name: string }[]>
  getExchange(id: string): Promise<Exchange | null>
  clear(): Promise<void>
  tap(device: Device, x: number, y: number): Promise<string | null>
  swipe(device: Device, x1: number, y1: number, x2: number, y2: number, ms: number): Promise<string | null>
  key(device: Device, code: 'BACK' | 'HOME' | 'APP_SWITCH' | 'POWER'): Promise<string | null>
  text(device: Device, value: string): Promise<string | null>
  touch(device: Device, action: 'down' | 'move' | 'up' | 'cancel', pointerId: number, x: number, y: number): Promise<string | null>
  scroll(device: Device, x: number, y: number, dx: number, dy: number): Promise<string | null>
  keyEvent(device: Device, event: KeyEvent): Promise<string | null>
  inputShot(id: string, jpeg: string): Promise<void>
  refreshVideo(device: Device): Promise<void>
  useFrames(device: Device): Promise<void>
  screenState(): Promise<Record<Device, ScreenMode>>
  installApk(paths: string[]): Promise<string>
  featured(): Promise<StoreApp[]>
  searchStore(query: string): Promise<StoreApp[]>
  installFromStore(pkg: string): Promise<string>
  installFromPlay(link: string): Promise<string>
  cancelPlay(): Promise<void>
  usbPhones(): Promise<UsbPhone[]>
  /** Whether this computer can run the virtual phone (not on ARM Linux or without KVM). */
  virtualPhone(): Promise<boolean>
  usbApps(serial: string): Promise<string[]>
  installFromUsb(serial: string, pkg: string): Promise<string>
  pathForFile(file: File): string
  apps(): Promise<string[]>
  launch(pkg: string, options?: LaunchOptions): Promise<LaunchResult>
  setHooks(enabled: boolean): Promise<HooksSnapshot>
  hooksState(): Promise<HooksSnapshot>
  /** Install a renamed, re-signed copy of an installed app next to the original. */
  cloneApp(options: CloneOptions): Promise<CloneResult>
  copyText(text: string): Promise<void>
  replay(id: string, edit?: ReplayEdit): Promise<void>
  rules(): Promise<ProxyRule[]>
  addRule(rule: Omit<ProxyRule, 'id'>): Promise<ProxyRule[]>
  removeRule(id: string): Promise<ProxyRule[]>
  loadProto(): Promise<string[]>
  decodeSchema(id: string, side: 'request' | 'response', typeName: string): Promise<string>
  wsFrames(id: string, messageType?: string): Promise<WsFrameView[]>
  /** Analytics events decoded from this session's calls, or a saved session's. */
  sdkEvents(session?: string): Promise<SdkEvent[]>
  /** Remote-config values and experiments decoded from this session's calls, or a saved session's. */
  remoteConfig(session?: string): Promise<ConfigView>
  sessions(): Promise<SavedSession[]>
  searchSessions(query: string): Promise<ExchangeSummary[]>
  loadSession(id: string): Promise<ExchangeSummary[]>
  openHar(): Promise<ExchangeSummary[] | null>
  storage(pkg: string): Promise<StorageEntry[]>
  /** Pull an installed app and decompile it with jadx. Reuses the last copy of the same version unless `force`. */
  decompile(pkg: string, force?: boolean): Promise<CodeIndex>
  cancelDecompile(pkg: string): Promise<void>
  /** The decompiled copy of an app, or null if it was never decompiled. */
  codeIndex(pkg: string): Promise<CodeIndex | null>
  codeFile(pkg: string, file: string): Promise<string>
  /** Whether REA (reverse-engineering MCP, optional install) is there for native code, and its engines. */
  reaStatus(): Promise<ReaStatus>
  /** A native file under native/ in the tree, read by REA: its functions, or names as text. */
  nativeView(pkg: string, path: string): Promise<NativeView>
  /** Pseudocode of one function of a native library (needs an engine in REA). */
  nativePseudocode(pkg: string, path: string, fn: string): Promise<string>
  searchCode(pkg: string, query: string, options?: CodeSearchOptions): Promise<CodeSearch>
  /** Copy the decompiled code into a new folder the user picks. Null when the dialog is cancelled. */
  exportCode(pkg: string): Promise<{ path: string; count: number } | null>
  sendSms(device: Device, from: string, text: string): Promise<void>
  exportHar(): Promise<string | null>
  /** The screens this session visited (or a saved session's), and the taps between them. */
  screenMap(sessionId?: string): Promise<ScreenMapData>
  /** One screen: its screenshot (base64 PNG), the elements it had and the calls it made. */
  screenMapNode(id: string, sessionId?: string): Promise<{ node: ScreenNode; shot: string | null; requests: ExchangeSummary[] } | null>
  /** Sessions with a saved screen map, newest first. */
  screenMapSessions(): Promise<string[]>
  /** Look at the phone now and add the screen to the map. */
  captureScreenMap(): Promise<{ changed: boolean; node: string | null }>
  exportScreenMapJson(sessionId?: string): Promise<string | null>
  /** Save a PNG the window drew of the map. */
  saveScreenMapPng(png: Uint8Array): Promise<string | null>
  /**
   * Write the given requests to a file the user picks.
   * `each` asks for a folder and writes one file per request. Cancelled dialogs return null.
   */
  saveCalls(ids: string[], format: SaveFormat, layout: SaveLayout): Promise<SaveResult | null>
  /** Hand a captured request to Sideglass Cloud, to re-send on an interval and diff the responses. Needs sign-in. */
  watch(id: string, options: WatchOptions): Promise<WatchCreated>
  /** Open the Sideglass Cloud dashboard in the browser. Returns its URL. */
  openWatcher(): Promise<string>
  /** Sideglass Cloud account. Signed out, this does not use the network. Offline, it is the last entitlements and when they were fetched. */
  accountStatus(): Promise<AccountSnapshot>
  /** Start a device-code sign-in and open the browser. */
  accountStart(): Promise<DeviceSignIn>
  /** One poll of a device-code sign-in. Pending until the browser approves it. */
  accountPoll(deviceCode: string): Promise<AccountSnapshot | { pending: true }>
  /** Delete the local token and revoke it on the server. Offline still deletes the local token. */
  accountSignOut(): Promise<{ revoked: boolean }>
  /** Open the billing provider's page for plan, cancel, invoices, and payment method. */
  accountPortal(): Promise<string>
  /** Every cloud watch and tracked app, paused or not, and how many the plan keeps active. */
  accountCapacity(): Promise<AccountCapacity>
  /** Keep these watches and apps active and pause the rest. Refused over the plan's limits; nothing is deleted. */
  accountChooseActive(choice: { watchIds: string[]; appIds: string[] }): Promise<AccountCapacity>
  /** Upgrade prompts still showing. Each sentence is the paid benefit. */
  accountPrompts(): Promise<{ id: UpgradePromptId; sentence: string }[]>
  /** Hide one upgrade prompt on this computer. */
  accountDismiss(id: UpgradePromptId): Promise<{ id: UpgradePromptId; sentence: string }[]>
  /** Added, removed, and changed calls between two saved sessions. Local history only. */
  compareSessions(a: string, b: string): Promise<SessionCompare>
  /** Saved app versions, newest first. Only [pkg]'s when given. */
  versions(pkg?: string): Promise<SavedVersion[]>
  /** Read the app installed on the phone and save its facts as a version. */
  saveInstalledVersion(pkg: string): Promise<SavedVersion>
  /** Pick an APK file and save its facts as a version. Null when the dialog is cancelled. */
  saveApkVersion(given?: unknown): Promise<SavedVersion | null>
  removeVersion(id: string): Promise<void>
  /** Endpoints, strings, permissions, SDKs, components and screens added or removed between two saved versions. */
  diffVersions(pick: VersionDiffPick): Promise<VersionDiff>
  /** Save the diff as JSON and Markdown in a new folder. Null when the dialog is cancelled. */
  exportVersionDiff(pick: VersionDiffPick): Promise<{ path: string } | null>
  /** Permissions, components, deep links, SDKs and signing certificate of the app installed on the phone. */
  profileInstalled(pkg: string): Promise<AppProfile>
  /** Pick an APK file and profile it. Null when the dialog is cancelled. */
  profileApk(given?: unknown): Promise<AppProfile | null>
  /** Save this profile (the one the window shows) as JSON and Markdown in a new folder. Null when the dialog is cancelled. */
  exportProfile(profile: AppProfile): Promise<{ path: string } | null>
  /** A cloud share link for these calls. The server refuses it when the plan does not include one. */
  shareCalls(title: string, calls: { method: string; host: string; path: string }[]): Promise<{ url: string }>
  /** The Timeline of this phone as a flow for [pkg], to edit before saving (P4-11). Typed text is kept in full. */
  flowDraft(pkg: string): Promise<import('./main/ui-flow').Flow>
  /** Save a flow to the workspace, with the values of the secrets it types (sealed there, never shown again). */
  saveFlow(input: { name: string; flow: import('./main/ui-flow').Flow; secrets: Record<string, string>; confirmedRight: boolean }): Promise<{ id: string; name: string }>
  /** Extract an installed app and send the facts to Sideglass Cloud. confirmed must be true. */
  analyseApp(pkg: string, confirmed: boolean): Promise<{ id: string }>
  /** Whether the phone's screen is being recorded. Null before the phone is up. */
  recordingState(): Promise<RecordingState | null>
  startRecording(): Promise<RecordingState>
  /** Stop, then ask where to save the video. Null when the save dialog is cancelled (the video is dropped). */
  stopRecording(): Promise<{ path: string } | null>
  /** Auto-update: the running version and whether a newer one is found, downloading or ready. */
  updateState(): Promise<UpdateState>
  /** Look for a new version now. */
  checkForUpdates(): Promise<UpdateState>
  /**
   * Restart into the downloaded update. Refused while a capture would be cut short: `force`
   * confirms stopping a running capture, `whenFree` restarts by itself once a recording, setup
   * or install is over.
   */
  installUpdate(options?: InstallOptions): Promise<InstallResult>
  /** Drop a pending `whenFree` restart. */
  cancelUpdateInstall(): Promise<void>
  /** Open the new version's release page in the browser. */
  openReleaseNotes(): Promise<void>
  on(channel: 'progress', cb: (p: Progress) => void): () => void
  on(channel: 'setup-log', cb: (line: string) => void): () => void
  on(channel: 'exchanges', cb: (batch: ExchangeSummary[]) => void): () => void
  on(channel: 'tls-failure', cb: (f: TlsFailure) => void): () => void
  on(channel: 'upstream-state', cb: (state: UpstreamState) => void): () => void
  on(channel: 'frame', cb: (device: Device, png: Uint8Array) => void): () => void
  on(channel: 'video', cb: (device: Device, packet: VideoPacket) => void): () => void
  on(channel: 'screen-mode', cb: (device: Device, mode: ScreenMode) => void): () => void
  on(channel: 'store-log', cb: (line: string) => void): () => void
  on(channel: 'play-stage', cb: (stage: { stage: 'needs-user' | 'installing' | 'copying' | 'done'; message: string }) => void): () => void
  on(channel: 'logcat', cb: (lines: LogLine[]) => void): () => void
  on(channel: 'input', cb: (input: PhoneInput) => void): () => void
  on(channel: 'screen-map', cb: (map: ScreenMapData) => void): () => void
  on(channel: 'notification', cb: (n: NotificationEntry) => void): () => void
  on(channel: 'hooks-log', cb: (line: string) => void): () => void
  on(channel: 'hooks-state', cb: (snapshot: HooksSnapshot) => void): () => void
  on(channel: 'app-refusal', cb: (refusal: Refusal) => void): () => void
  on(channel: 'code-progress', cb: (progress: CodeProgress) => void): () => void
  on(channel: 'update-state', cb: (state: UpdateState) => void): () => void
}

declare global {
  interface Window {
    api: Api
  }
}
