import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { copyFile, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { app, BrowserWindow, clipboard, dialog, ipcMain, nativeTheme, Notification, safeStorage, shell } from 'electron'
import type { ExchangeSummary, KeyEvent, Settings, Upstream } from '../shared'
import type { ReplayEdit } from './replay'
import type { ProxyRule } from './rules'
import { fileNames, parseSaveRequest, renderCalls, saveExtension, saveFilterName, unusedName } from './export-calls'
import { toHar } from './har'
import { publicExchange } from './proxy'
import { appendLog, installQuietLog } from './quiet'
import { Batcher } from './batch'
import { recordingName } from './recorder'
import { Session } from './session'
import { loadSettings, saveSettings } from './settings'
import { settingsWithUpstream, UpstreamRoute } from './upstream'
import { findSdk, sdkAt } from './sdk'
import { usbPhones } from './store/usb'
import {
  ChangePoller,
  changeMessage,
  checkWatcher,
  createWatch,
  dashboardUrl,
  loadWatcherConfig,
  normalizeWatcherUrl,
  parseWatchOptions,
  saveWatcherConfig,
  type TokenCipher,
  type WatcherConfig,
  type WatcherStatus,
} from './watcher'
import type { CloneOptions, CodeSearchOptions } from '../shared'

let session: Session | null = null
let window: BrowserWindow | null = null
/** Busy apps make hundreds of requests a second. The window gets them in batches, not one by one. */
let exchangeBatch: Batcher<ExchangeSummary> | null = null
/** Where the phone's traffic exits. Outlives sessions, so a phone change keeps the tunnel. */
const upstream = new UpstreamRoute()

function send(channel: string, ...args: unknown[]): void {
  if (window && !window.isDestroyed()) window.webContents.send(channel, ...args)
}

const windowColor = () => (nativeTheme.shouldUseDarkColors ? '#0f1115' : '#f4f5f7')

function createWindow(): void {
  window = new BrowserWindow({
    width: 1500,
    height: 940,
    minWidth: 1000,
    minHeight: 640,
    title: 'Sideglass',
    backgroundColor: windowColor(),
    webPreferences: { preload: join(__dirname, '../preload/index.js'), sandbox: false, contextIsolation: true },
  })
  if (process.env.ELECTRON_RENDERER_URL) void window.loadURL(process.env.ELECTRON_RENDERER_URL)
  else void window.loadFile(join(__dirname, '../renderer/index.html'))
}

const settingsFile = () => join(app.getPath('userData'), 'settings.json')

function requireSession(): Session {
  if (!session) throw new Error('Session not started')
  return session
}

ipcMain.handle('session:start', async () => {
  // A leftover session (for example its phone died under it) must not swallow the click.
  if (session) {
    const stale = session
    session = null
    await stale.stop().catch(() => undefined)
  }
  const settings = loadSettings(settingsFile())
  if (!settings.phone) return
  const current = new Session(join(app.getPath('userData'), 'data'), settings)
  session = current
  current.on('progress', (p) => send('progress', p))
  current.on('setup-log', (l) => {
    send('setup-log', l)
    appendLog(join(app.getPath('userData'), 'sideglass.log'), l)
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
  current.on('hooks-log', (l) => send('hooks-log', l))
  current.on('hooks-state', (s) => send('hooks-state', s))
  current.on('app-refusal', (r) => send('app-refusal', r))
  current.on('code-progress', (p) => send('code-progress', p))
  exchangeBatch?.discard()
  const batch = new Batcher<ExchangeSummary>((items) => send('exchanges', items))
  exchangeBatch = batch
  current.proxy.on('exchange', (e: ExchangeSummary) => batch.push(e))
  current.proxy.on('tls-failure', (f) => send('tls-failure', f))
  current.proxy.upstream = () => upstream.proxyUrl()
  try {
    await current.start()
  } catch (error) {
    send('setup-log', `Setup stopped: ${(error as Error).message}`)
    // A settings change may already have replaced this session. Don't drop the new one.
    if (session === current) session = null
    await current.stop().catch(() => undefined)
  }
})
ipcMain.handle('settings:get', () => loadSettings(settingsFile()))
// Saving stops the current session; the window then starts a new one with the new choice.
ipcMain.handle('settings:save', async (_, settings: Settings) => {
  const previous = session
  session = null
  await previous?.stop().catch(() => undefined)
  // The phone choice screens do not carry the network exit; keep the saved one.
  const { upstream: kept } = loadSettings(settingsFile())
  return saveSettings(settingsFile(), { ...settings, upstream: settings.upstream ?? kept })
})
ipcMain.handle('upstream:state', () => upstream.state)
ipcMain.handle('upstream:set', async (_, next: Upstream) => {
  const saved = loadSettings(settingsFile())
  const update = settingsWithUpstream(saved, next)
  // Keep the previous exit when the form cannot be used. Saving it would fail closed after restart.
  if ('error' in update) return { saved: false, state: { state: 'error' as const, message: update.error } }
  saveSettings(settingsFile(), update.settings)
  await upstream.apply(next)
  return { saved: true, state: upstream.state }
})
ipcMain.handle('upstream:check', async () => {
  await upstream.check()
  return upstream.state
})
ipcMain.handle('cert:open-settings', () => requireSession().openCertificateSettings())
ipcMain.handle('exchange:get', (_, id: string) => {
  const exchange = requireSession().getExchange(id)
  return exchange ? publicExchange(exchange) : null
})
ipcMain.handle('capture:clear', () => {
  const current = requireSession()
  exchangeBatch?.discard()
  current.proxy.clear()
  current.timeline.clear()
})
type Device = 'capture' | 'play'
const screenOf = (_device: Device) => requireSession().screen
const point = (device: Device, x: number, y: number) => {
  const size = screenOf(device)?.frames.size ?? { width: 1080, height: 2400 }
  return `${Math.round(x * size.width)},${Math.round(y * size.height)}`
}
/** Record one thing the user did on the phone. Returns an id the window can attach a thumbnail to. */
function note(device: Device, kind: 'tap' | 'swipe' | 'scroll' | 'key' | 'text', label: string): string | null {
  if (!session) return null
  const input = session.timeline.add({ device, kind, label })
  send('input', input)
  return input.id
}
const fingers = new Map<string, { x: number; y: number }>()
const lastScroll = new Map<Device, number>()
ipcMain.handle('screen:tap', (_, device: Device, x: number, y: number) => {
  const id = note(device, 'tap', `Tap at ${point(device, x, y)}`)
  void screenOf(device)?.tap(x, y)
  return id
})
ipcMain.handle('screen:swipe', (_, device: Device, x1: number, y1: number, x2: number, y2: number, ms: number) => {
  const id = note(device, 'swipe', `Swipe from ${point(device, x1, y1)} to ${point(device, x2, y2)}`)
  void screenOf(device)?.swipe(x1, y1, x2, y2, ms)
  return id
})
ipcMain.handle('screen:key', (_, device: Device, code: 'BACK' | 'HOME' | 'APP_SWITCH' | 'POWER') => {
  const id = note(device, 'key', code === 'APP_SWITCH' ? 'Recent apps' : code[0] + code.slice(1).toLowerCase())
  void screenOf(device)?.key(code)
  return id
})
ipcMain.handle('screen:text', (_, device: Device, value: string) => {
  const id = note(device, 'text', `Type “${value.slice(0, 80)}”`)
  void screenOf(device)?.text(value)
  return id
})
ipcMain.handle('screen:touch', (_, device: Device, action: 'down' | 'move' | 'up' | 'cancel', pointerId: number, x: number, y: number) => {
  const key = `${device}:${pointerId}`
  if (action === 'down') fingers.set(key, { x, y })
  if (action === 'cancel') fingers.delete(key)
  let id: string | null = null
  if (action === 'up') {
    const start = fingers.get(key)
    fingers.delete(key)
    // A right-click, or an up whose down was lost, must not steal the next two seconds of requests.
    if (start) {
      const moved = Math.hypot(x - start.x, y - start.y) >= 0.02
      id = note(
        device,
        moved ? 'swipe' : 'tap',
        moved ? `Swipe from ${point(device, start.x, start.y)} to ${point(device, x, y)}` : `Tap at ${point(device, x, y)}`,
      )
    }
  }
  void screenOf(device)?.touch(action, pointerId, x, y)
  return id
})
ipcMain.handle('screen:scroll', (_, device: Device, x: number, y: number, dx: number, dy: number) => {
  const now = Date.now()
  const id = now - (lastScroll.get(device) ?? 0) > 400 ? note(device, 'scroll', `Scroll at ${point(device, x, y)}`) : null
  if (id) lastScroll.set(device, now)
  void screenOf(device)?.scroll(x, y, dx, dy)
  return id
})
ipcMain.handle('screen:keyevent', (_, device: Device, event: KeyEvent) => {
  const id = event.action === 'down' && !event.repeat ? note(device, 'key', event.key.length === 1 ? `Key “${event.key}”` : event.code) : null
  void screenOf(device)?.keyEvent(event)
  return id
})
ipcMain.handle('input:shot', (_, id: string, shot: string) => {
  if (typeof shot !== 'string' || shot.length > 200_000) return
  const input = requireSession().timeline.shot(id, shot)
  if (input) send('input', input)
})
ipcMain.handle('screen:refresh', (_, device: Device) => screenOf(device)?.refresh())
ipcMain.handle('screen:frames', (_, device: Device) => screenOf(device)?.useFrames())
ipcMain.handle('screen:state', () => ({
  capture: requireSession().screen?.mode ?? 'frames',
  play: requireSession().screen?.mode ?? 'frames',
}))
ipcMain.handle('apk:install', (_, paths: string[]) => requireSession().installApk(paths))
ipcMain.handle('store:featured', () => requireSession().featuredApps())
ipcMain.handle('store:search', (_, q: string) => requireSession().searchStore(q))
ipcMain.handle('store:install', (_, pkg: string) => requireSession().installFromStore(pkg))
ipcMain.handle('play:install', (_, link: string) => requireSession().installFromPlay(link))
ipcMain.handle('play:cancel', () => requireSession().cancelPlay())
// Also used before any session exists (first-run choice, settings), so it only needs the SDK.
ipcMain.handle('usb:phones', () => {
  const sdk = findSdk() ?? sdkAt(join(homedir(), '.sideglass', 'android-sdk'))
  return sdk && existsSync(sdk.adb) ? usbPhones(sdk.adb) : []
})
ipcMain.handle('usb:apps', (_, serial: string) => requireSession().usbApps(serial))
ipcMain.handle('usb:install', (_, serial: string, pkg: string) => requireSession().installFromUsb(serial, pkg))
ipcMain.handle('apps:list', () => requireSession().packages())
ipcMain.handle('app:clone', (_, options: CloneOptions) => requireSession().cloneApp(options))
ipcMain.handle('app:launch', (_, pkg: string, options?: { unpin?: boolean }) => requireSession().launch(pkg, options))
ipcMain.handle('hooks:set', (_, enabled: boolean) => requireSession().setHooksEnabled(Boolean(enabled)))
ipcMain.handle('hooks:state', () => requireSession().hooksState())
ipcMain.handle('clipboard:write', (_, text: string) => {
  if (typeof text !== 'string' || text.length > 1_000_000) throw new Error('Nothing to copy')
  clipboard.writeText(text)
})
ipcMain.handle('request:replay', (_, id: string, edit?: ReplayEdit) => requireSession().replay(id, edit))
ipcMain.handle('rule:list', () => requireSession().listRules())
ipcMain.handle('rule:add', (_, rule: Omit<ProxyRule, 'id'>) => requireSession().addRule(rule))
ipcMain.handle('rule:remove', (_, id: string) => requireSession().removeRule(id))
ipcMain.handle('proto:load', async () => {
  const picked = await dialog.showOpenDialog({
    title: 'Load a .proto file',
    filters: [{ name: 'Protocol buffer', extensions: ['proto'] }],
    properties: ['openFile'],
  })
  if (picked.canceled || !picked.filePaths[0]) return []
  return requireSession().loadProto(picked.filePaths[0])
})
ipcMain.handle('proto:decode', (_, id: string, side: 'request' | 'response', typeName: string) => requireSession().decodeSchema(id, side, typeName))
ipcMain.handle('history:list', () => requireSession().sessions())
ipcMain.handle('history:search', (_, query: string) => requireSession().searchSessions(query))
ipcMain.handle('history:load', (_, id: string) => requireSession().loadSession(id))
ipcMain.handle('har:open', async () => {
  const picked = await dialog.showOpenDialog({
    title: 'Open a HAR file',
    filters: [{ name: 'HAR', extensions: ['har'] }],
    properties: ['openFile'],
  })
  if (picked.canceled || !picked.filePaths[0]) return null
  return requireSession().openHarText(readFileSync(picked.filePaths[0], 'utf8'))
})
ipcMain.handle('storage:list', (_, pkg: string) => requireSession().storage(pkg))
ipcMain.handle('code:decompile', (_, pkg: string, force?: boolean) => requireSession().decompile(pkg, force))
ipcMain.handle('code:cancel', (_, pkg: string) => requireSession().cancelDecompile(pkg))
ipcMain.handle('code:index', (_, pkg: string) => requireSession().codeIndex(pkg))
ipcMain.handle('code:file', (_, pkg: string, file: string) => requireSession().codeFile(pkg, String(file)))
ipcMain.handle('code:search', (_, pkg: string, query: string, options?: CodeSearchOptions) =>
  requireSession().searchCode(pkg, String(query), { skipLibraries: Boolean(options?.skipLibraries), matchCase: Boolean(options?.matchCase) }),
)
ipcMain.handle('code:export', async (_, pkg: string) => {
  const current = requireSession()
  const exportName = current.codeExportName(pkg)
  const picked = await dialog.showOpenDialog({
    title: `Export the decompiled code of ${pkg}`,
    buttonLabel: 'Export here',
    properties: ['openDirectory', 'createDirectory'],
  })
  if (picked.canceled || !picked.filePaths[0]) return null
  const dir = picked.filePaths[0]
  // A new folder, so an export never mixes with files already there.
  const folder = join(dir, unusedName(exportName, (name) => existsSync(join(dir, name))))
  const count = await current.exportCode(pkg, folder)
  shell.showItemInFolder(folder)
  return { path: folder, count }
})
ipcMain.handle('record:state', () => session?.recordingState() ?? null)
ipcMain.handle('record:start', () => requireSession().startRecording())
ipcMain.handle('record:stop', async () => {
  const current = requireSession()
  const extension = current.recordingState()?.extension ?? 'webm'
  const file = await current.stopRecording()
  try {
    const target = await dialog.showSaveDialog({
      title: 'Save the screen recording',
      defaultPath: join(app.getPath('videos'), recordingName(new Date(), extension)),
      filters: [{ name: extension === 'webm' ? 'WebM video' : 'MP4 video', extensions: [extension] }],
    })
    if (target.canceled || !target.filePath) return null
    // copy, not rename: the temporary folder may be on another disk.
    await copyFile(file, target.filePath)
    shell.showItemInFolder(target.filePath)
    return { path: target.filePath }
  } finally {
    await rm(file, { force: true }).catch(() => undefined)
  }
})
ipcMain.handle('sms:send', (_, device: Device, from: string, text: string) => requireSession().sendSms(device, from, text))
ipcMain.handle('har:export', async () => {
  const s = requireSession()
  const target = await dialog.showSaveDialog({ defaultPath: `capture-${Date.now()}.har` })
  if (target.canceled || !target.filePath) return null
  writeFileSync(target.filePath, JSON.stringify(toHar([...s.proxy.exchanges.values()], s.timeline.inputs), null, 2))
  return target.filePath
})
ipcMain.handle('calls:save', async (_, ids: unknown, format: unknown, layout: unknown) => {
  const request = parseSaveRequest(ids, format, layout)
  const current = requireSession()
  // Bodies stay in the main process. The window only says which rows it is showing.
  const exchanges = request.ids.flatMap((id) => {
    const found = current.getExchange(id)
    return found ? [found] : []
  })
  if (exchanges.length === 0) throw new Error('Those requests are no longer in this session')
  // Older live requests drop out of the session. Say how many, so a short file is not a surprise.
  const missing = request.ids.length - exchanges.length
  if (request.layout === 'each') {
    const picked = await dialog.showOpenDialog({
      title: `Save ${exchanges.length} files, one request each`,
      buttonLabel: 'Save here',
      properties: ['openDirectory', 'createDirectory'],
    })
    if (picked.canceled || !picked.filePaths[0]) return null
    const dir = picked.filePaths[0]
    // A new folder, so a second save does not mix with files the user already has.
    const folder = join(dir, unusedName(`sideglass-${exchanges.length}`, (name) => existsSync(join(dir, name))))
    mkdirSync(folder)
    const names = fileNames(exchanges, request.format)
    try {
      exchanges.forEach((exchange, index) => writeFileSync(join(folder, names[index]), renderCalls([exchange], request.format)))
    } catch (error) {
      // The folder is new, so removing it leaves nothing half written behind.
      rmSync(folder, { recursive: true, force: true })
      throw error
    }
    return { path: folder, count: exchanges.length, missing }
  }
  const target = await dialog.showSaveDialog({
    title: `Save ${exchanges.length} requests`,
    defaultPath: `sideglass-${exchanges.length}.${saveExtension(request.format)}`,
    filters: [{ name: saveFilterName(request.format), extensions: [saveExtension(request.format)] }],
  })
  if (target.canceled || !target.filePath) return null
  writeFileSync(target.filePath, renderCalls(exchanges, request.format))
  return { path: target.filePath, count: exchanges.length, missing }
})

// API Watcher: a separate Cloudflare Worker that re-sends a request on an interval and diffs the responses.
const watcherFile = () => join(app.getPath('userData'), 'watcher.json')
const tokenCipher: TokenCipher = {
  available: () => safeStorage.isEncryptionAvailable(),
  encrypt: (text) => safeStorage.encryptString(text).toString('base64'),
  decrypt: (stored) => safeStorage.decryptString(Buffer.from(stored, 'base64')),
}
let watcherConfig: WatcherConfig | null | undefined
const currentWatcher = (): WatcherConfig | null => {
  if (watcherConfig === undefined) watcherConfig = loadWatcherConfig(watcherFile(), tokenCipher)
  return watcherConfig
}
const requireWatcher = (): WatcherConfig => {
  const config = currentWatcher()
  if (!config) throw new Error('Set up the watcher first: its URL and token')
  return config
}
const watcherStatus = (): WatcherStatus => {
  const config = currentWatcher()
  return { url: config?.url ?? '', hasToken: Boolean(config?.token), encrypted: tokenCipher.available() }
}
let dashboard: BrowserWindow | null = null
let dashboardOrigin = ''

/** The dashboard is the worker's own web page, in its own window, with no access to Sideglass. */
function openDashboard(watchId?: string): void {
  const config = requireWatcher()
  const target = dashboardUrl(config, watchId)
  const origin = new URL(config.url).origin
  // The navigation guard holds the origin it was made for. A new watcher URL gets a new window.
  if (dashboard && !dashboard.isDestroyed() && dashboardOrigin !== origin) {
    dashboard.destroy()
    dashboard = null
  }
  if (dashboard && !dashboard.isDestroyed()) {
    // A failed load would log the URL, and the URL carries the token in its fragment.
    dashboard.loadURL(target).catch(() => undefined)
    dashboard.show()
    dashboard.focus()
    return
  }
  const opened = new BrowserWindow({
    width: 1200,
    height: 820,
    minWidth: 640,
    minHeight: 480,
    title: 'API Watcher',
    backgroundColor: windowColor(),
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  })
  dashboard = opened
  dashboardOrigin = origin
  // The page holds the token, so it may only ever show the watcher's own origin: every
  // navigation, redirect and frame navigation is checked, and a bad URL counts as foreign.
  const sameOrigin = (url: string) => {
    try {
      return new URL(url).origin === origin
    } catch {
      return false
    }
  }
  const guard = (event: { preventDefault(): void }, url: string) => {
    if (!sameOrigin(url)) event.preventDefault()
  }
  opened.webContents.on('will-navigate', (event, url) => guard(event, url))
  opened.webContents.on('will-redirect', (event, url) => guard(event, url))
  opened.webContents.on('will-frame-navigate', (event) => guard(event, event.url))
  // loadURL fires none of the above; if anything still lands elsewhere, close the window.
  const leftOrigin = () => {
    if (!opened.isDestroyed() && !sameOrigin(opened.webContents.getURL())) opened.destroy()
  }
  opened.webContents.on('did-navigate', leftOrigin)
  opened.webContents.on('did-redirect-navigation', (_event, url) => {
    if (!sameOrigin(url)) opened.destroy()
  })
  opened.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const external = new URL(url)
      if (external.protocol === 'http:' || external.protocol === 'https:') {
        // Never hand the token on: drop a fragment that carries it.
        if (external.hash.includes('token')) external.hash = ''
        void shell.openExternal(external.toString())
      }
    } catch {
      // Not a URL: nothing to open.
    }
    return { action: 'deny' }
  })
  opened.on('closed', () => {
    if (dashboard === opened) dashboard = null
  })
  opened.loadURL(target).catch(() => undefined)
}

const changePoller = new ChangePoller(currentWatcher, (change) => {
  if (!Notification.isSupported()) return
  const notification = new Notification({ title: `Changed: ${change.name}`, body: changeMessage(change) })
  // The change belongs to the watcher configured now; a click after the URL changed must not
  // open the new watcher at an old watch id.
  const origin = currentWatcher()?.url
  notification.on('click', () => {
    if (!origin || currentWatcher()?.url !== origin) return
    try {
      openDashboard(change.watchId)
    } catch {
      // Watcher settings were removed since.
    }
  })
  notification.show()
})

ipcMain.handle('watcher:status', () => watcherStatus())
ipcMain.handle('watcher:configure', async (_, url: unknown, token: unknown) => {
  if (typeof url !== 'string') throw new Error('Missing watcher URL')
  const given = typeof token === 'string' ? token.trim() : ''
  const nextUrl = normalizeWatcherUrl(url)
  const saved = currentWatcher()
  // An empty token field keeps the saved one, so the window never has to hold it. Only for the
  // same watcher: the saved token must never be sent to a URL it was not saved for.
  const kept = saved && saved.url === nextUrl ? saved.token : ''
  const next: WatcherConfig = { url: nextUrl, token: given || kept }
  if (!next.token) throw new Error(saved && saved.url !== nextUrl ? 'Paste the token for this watcher URL' : 'Paste the watcher token')
  await checkWatcher(next)
  saveWatcherConfig(watcherFile(), tokenCipher, next)
  watcherConfig = next
  changePoller.reset()
  return watcherStatus()
})
ipcMain.handle('watcher:watch', async (_, id: unknown, options: unknown) => {
  if (typeof id !== 'string') throw new Error('Pick a request')
  const exchange = requireSession().getExchange(id)
  if (!exchange) throw new Error('That request is no longer in this session')
  return createWatch(requireWatcher(), exchange, parseWatchOptions(options))
})
ipcMain.handle('watcher:open', (_, watchId?: unknown) => openDashboard(typeof watchId === 'string' ? watchId : undefined))

app.whenReady().then(() => {
  upstream.on('state', (state) => send('upstream-state', state))
  upstream.on('log', (line) => appendLog(join(app.getPath('userData'), 'sideglass.log'), line))
  void upstream.apply(loadSettings(settingsFile()).upstream)
  const logFile = join(app.getPath('userData'), 'sideglass.log')
  installQuietLog(logFile)
  appendLog(logFile, `Sideglass ${new Date().toISOString()}`)
  createWindow()
  changePoller.start()
  nativeTheme.on('updated', () => {
    if (window && !window.isDestroyed()) window.setBackgroundColor(windowColor())
  })
  // Debug aid: SIDEGLASS_SNAPSHOT=/path/file.png saves the window every 3 s (for screenshots in tests and docs).
  const snapshot = process.env.SIDEGLASS_SNAPSHOT
  if (snapshot) {
    setInterval(async () => {
      if (!window || window.isDestroyed()) return
      const image = await window.webContents.capturePage()
      writeFileSync(snapshot, image.toPNG())
    }, 3000)
  }
})
// Stop the session (hook host, frida-server, proxy routing) before the process exits, however
// the app is quit. Cmd+Q and app.quit() skip 'window-all-closed', so 'before-quit' holds the
// quit until the session is down, then lets it through.
let stopped = false
let stopping: Promise<void> | null = null
function stopSessionThenQuit(): Promise<void> {
  stopping ??= (async () => {
    const current = session
    session = null
    // 8s bounds recording teardown and the emulator. stop() releases the hook
    // host and the proxy route before that clock starts.
    await current?.stop(8_000).catch(() => undefined)
    upstream.stop()
    stopped = true
    app.quit()
  })()
  return stopping
}
app.on('window-all-closed', () => {
  void stopSessionThenQuit()
})
app.on('before-quit', (event) => {
  if (stopped) return
  event.preventDefault()
  void stopSessionThenQuit()
})
// Ctrl+C on `pnpm dev`, or a plain `kill`: quit the normal way so the session cleans up.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => app.quit())
