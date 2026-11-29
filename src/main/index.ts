import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { app, BrowserWindow, clipboard, crashReporter, dialog, ipcMain, nativeTheme, Notification, safeStorage, shell } from 'electron'
import { Controller, unusedFolderIn, type Host } from './controller'
import { Analytics, buildConfig, errorAreaForChannel, featureForChannel, featuresForMcpTool } from './analytics'
import { classifyError, FEATURES } from './analytics-schema'
import { CrashReports } from './crash-reports'
import { startMcpHttp } from './mcp'
import { appendLog, installQuietLog } from './quiet'
import { Updater } from './updater'
import type { TokenCipher } from './watcher'

let window: BrowserWindow | null = null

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
  // Only this window's renderer is ours; the API Watcher dashboard is someone else's page.
  window.webContents.on('render-process-gone', (_event, details) => crashReports.reportGone('renderer', details.reason))
  if (process.env.ELECTRON_RENDERER_URL) void window.loadURL(process.env.ELECTRON_RENDERER_URL)
  else void window.loadFile(join(__dirname, '../renderer/index.html'))
}

const tokenCipher: TokenCipher = {
  available: () => safeStorage.isEncryptionAvailable(),
  encrypt: (text) => safeStorage.encryptString(text).toString('base64'),
  decrypt: (stored) => safeStorage.decryptString(Buffer.from(stored, 'base64')),
}

let dashboard: BrowserWindow | null = null
let dashboardOrigin = ''

/** The dashboard is the worker's own web page, in its own window, with no access to Sideglass. */
function openDashboard(target: string, origin: string): void {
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

// The analytics endpoint, set at build time. Crash reports use it too.
const analyticsConfig = buildConfig(
  typeof __SIDEGLASS_ANALYTICS_HOST__ === 'string' ? __SIDEGLASS_ANALYTICS_HOST__ : undefined,
  typeof __SIDEGLASS_ANALYTICS_KEY__ === 'string' ? __SIDEGLASS_ANALYTICS_KEY__ : undefined,
)
// Opt-in analytics. No host or key at build time: `available` is false and nothing is ever sent.
const analytics = new Analytics({
  config: analyticsConfig,
  dataDir: app.getPath('userData'),
  appVersion: app.getVersion(),
  log: (line) => controller.log(line),
})

// Opt-in crash reports: same endpoint and build switch as analytics, its own answer (crash-reports.ts).
const crashReports = new CrashReports({
  config: analyticsConfig,
  dataDir: app.getPath('userData'),
  appRoots: [app.getAppPath(), `${app.getAppPath()}.unpacked`],
  appVersion: app.getVersion(),
  log: (line) => controller.log(line),
})
// Native crashes write a minidump on this computer only; it is never uploaded. Not started when
// the user said no (or the build has no endpoint), so no dumps are made for nothing.
if (crashReports.consent() !== 'off') crashReporter.start({ uploadToServer: false })
// Monitor, not a handler: Electron's own "A JavaScript error occurred" behaviour stays as it was.
process.on('uncaughtExceptionMonitor', (error) => crashReports.reportMain(error, 'uncaught_exception'))
process.on('unhandledRejection', (reason) => {
  crashReports.reportMain(reason, 'unhandled_rejection')
  console.error('Unhandled rejection in the main process:', reason)
})
app.on('child-process-gone', (_event, details) => {
  const kind = details.type === 'GPU' ? 'gpu' : details.type === 'Utility' ? 'utility' : 'other'
  crashReports.reportGone(kind, details.reason)
})

const desktopHost: Host = {
  get dataDir() {
    return app.getPath('userData')
  },
  send,
  async openFile(options) {
    const picked = await dialog.showOpenDialog({
      title: options.title,
      filters: [{ name: options.filterName, extensions: options.extensions }],
      properties: ['openFile'],
    })
    return picked.canceled || !picked.filePaths[0] ? null : picked.filePaths[0]
  },
  // The preload turns dropped files into real paths (webUtils.getPathForFile).
  resolveFiles: (given) => (Array.isArray(given) ? given.filter((p): p is string => typeof p === 'string') : []),
  async saveFile(options, write) {
    const target = await dialog.showSaveDialog({
      title: options.title,
      defaultPath: options.defaultDir === 'videos' ? join(app.getPath('videos'), options.defaultName) : options.defaultName,
      filters: options.extensions ? [{ name: options.filterName ?? options.extensions[0], extensions: options.extensions }] : undefined,
    })
    if (target.canceled || !target.filePath) return null
    await write(target.filePath)
    return target.filePath
  },
  async saveFolder(options, write) {
    const picked = await dialog.showOpenDialog({
      title: options.title,
      buttonLabel: options.buttonLabel,
      properties: ['openDirectory', 'createDirectory'],
    })
    if (picked.canceled || !picked.filePaths[0]) return null
    // A new folder, so a save never mixes with files the user already has.
    const folder = unusedFolderIn(picked.filePaths[0], options.name)
    await write(folder)
    return folder
  },
  copyText: (text) => clipboard.writeText(text),
  showItem: (path) => shell.showItemInFolder(path),
  notify(title, body, onClick) {
    if (!Notification.isSupported()) return
    const notification = new Notification({ title, body })
    if (onClick) notification.on('click', onClick)
    notification.show()
  },
  openDashboard,
  openExternal: (url) => {
    // The cloud names this URL. Only a web page may open: never file:, smb:, or an app scheme.
    try {
      const target = new URL(url)
      if (target.protocol === 'http:' || target.protocol === 'https:') void shell.openExternal(target.toString())
    } catch {
      // Not a URL: nothing to open.
    }
  },
  tokenCipher,
  analytics,
}

const controller = new Controller(desktopHost)
for (const [channel, handler] of Object.entries(controller.handlers)) {
  ipcMain.handle(channel, async (_, ...args: unknown[]) => {
    const feature = featureForChannel(channel, args)
    if (feature) analytics.featureUsed(feature)
    try {
      return await handler(...args)
    } catch (error) {
      // Only the area and the error's class are recorded; the message goes back to the window as before.
      const area = errorAreaForChannel(channel)
      if (area) analytics.track({ event: 'error', properties: { area, error_class: classifyError(error) } })
      throw error
    }
  })
}
ipcMain.handle('analytics:state', () => analytics.snapshot())
ipcMain.handle('analytics:set', (_, consent: unknown) =>
  analytics.setConsent(consent === 'on' ? 'on' : consent === 'off' ? 'off' : 'undecided'),
)
ipcMain.handle('crash:set', (_, consent: unknown) => {
  crashReports.setConsent(consent === 'on' ? 'on' : consent === 'off' ? 'off' : 'undecided')
  return analytics.snapshot()
})
ipcMain.handle('crash:report', (event, crash: unknown) => {
  // Only the Sideglass window reports; the dashboard window has no preload anyway.
  if (window && !window.isDestroyed() && event.sender === window.webContents) crashReports.reportRenderer(crash)
})
ipcMain.handle('crash:forced', () => {
  const kind = process.env.SIDEGLASS_FORCE_CRASH
  return kind === 'renderer' || kind === 'renderer-rejection' ? kind : null
})
ipcMain.handle('analytics:feature', (_, feature: unknown) => {
  // Only the fixed list; anything else from the window is ignored.
  if ((FEATURES as readonly unknown[]).includes(feature)) analytics.featureUsed(feature as (typeof FEATURES)[number])
})

// Auto-update (desktop only; the lab server has none). Restarts only on the user's say-so.
const updater = new Updater({
  activity: () => controller.activity(),
  prepareForQuit: () => stopSessionForUpdate(),
  quitAborted: () => {
    stopped = false
    stopping = null
  },
  send,
  log: (line) => controller.log(line),
})
for (const [channel, handler] of Object.entries(updater.handlers)) {
  ipcMain.handle(channel, (_, ...args: unknown[]) => handler(...args))
}

app.whenReady().then(() => {
  const logFile = controller.logFile
  installQuietLog(logFile)
  appendLog(logFile, `Sideglass ${new Date().toISOString()}`)
  controller.init()
  analytics.track({ event: 'app_opened' })
  crashReports.checkLastRun(app.getPath('crashDumps'))
  createWindow()
  forceCrashForTesting()
  updater.start()
  // MCP for agents (Claude Code, Cursor...), on this computer only. SIDEGLASS_MCP=0 turns it off.
  if (process.env.SIDEGLASS_MCP !== '0') {
    startMcpHttp(controller, {
      dataDir: app.getPath('userData'),
      log: (line) => controller.log(line),
      // Tools an agent uses count as features too (name only; arguments never leave).
      onToolCall: (tool, args) => featuresForMcpTool(tool, args).forEach((feature) => analytics.featureUsed(feature)),
    }).catch((error: Error) =>
      controller.log(`MCP did not start: ${error.message}`),
    )
  }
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
/**
 * Hidden acceptance check for crash reports: SIDEGLASS_FORCE_CRASH=main | main-rejection |
 * main-native | renderer | renderer-rejection | renderer-native crashes that process 5 s after start.
 * (renderer and renderer-rejection are thrown by the window itself; see renderer/src/crash.ts.)
 */
class ForcedCrashError extends Error {
  override name = 'ForcedCrashError'
}
function forceCrashForTesting(): void {
  const kind = process.env.SIDEGLASS_FORCE_CRASH
  if (!kind) return
  controller.log(`SIDEGLASS_FORCE_CRASH=${kind}: crashing on purpose in 5 s`)
  setTimeout(() => {
    if (kind === 'main') throw new ForcedCrashError('Forced crash in the main process')
    if (kind === 'main-rejection') void Promise.reject(new ForcedCrashError('Forced rejection in the main process'))
    if (kind === 'main-native') process.crash()
    if (kind === 'renderer-native' && window && !window.isDestroyed()) window.webContents.forcefullyCrashRenderer()
  }, 5_000)
}

// Stop the session (hook host, frida-server, proxy routing) before the process exits, however
// the app is quit. Cmd+Q and app.quit() skip 'window-all-closed', so 'before-quit' holds the
// quit until the session is down, then lets it through.
let stopped = false
let stopping: Promise<void> | null = null
function stopSessionThenQuit(): Promise<void> {
  stopping ??= (async () => {
    // 8s bounds recording teardown and the emulator. stop() releases the hook
    // host and the proxy route before that clock starts.
    await controller.stop(8_000)
    // Send what is queued, if analytics is on. Never holds the quit for long.
    await Promise.race([Promise.all([analytics.flush(), crashReports.flush()]), new Promise((r) => setTimeout(r, 2_000))])
    crashReports.endedCleanly()
    stopped = true
    app.quit()
  })()
  return stopping
}
/**
 * "Restart to update": stop the session the same way, but let electron-updater do the quitting.
 * With `stopped` set, neither handler below holds or re-issues the quit it starts.
 */
async function stopSessionForUpdate(): Promise<void> {
  updater.stop()
  await controller.stop(8_000)
  crashReports.endedCleanly()
  stopped = true
}
app.on('window-all-closed', () => {
  // The update's own quit closes the windows first (Squirrel.Mac); it finishes the quit itself.
  if (stopped) return
  void stopSessionThenQuit()
})
app.on('before-quit', (event) => {
  if (stopped) return
  event.preventDefault()
  void stopSessionThenQuit()
})
// Ctrl+C on `pnpm dev`, or a plain `kill`: quit the normal way so the session cleans up.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => app.quit())
