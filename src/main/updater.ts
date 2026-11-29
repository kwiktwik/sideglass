import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { app, shell } from 'electron'
import type { AppUpdater, ProgressInfo, UpdateInfo } from 'electron-updater'
import {
  CHECK_INTERVAL_MS,
  FIRST_CHECK_DELAY_MS,
  installDecision,
  mayInstall,
  pendingInstallReady,
  releaseNotesText,
  updatesDisabledReason,
  type CaptureActivity,
  type InstallOptions,
  type InstallResult,
  type UpdateState,
} from './update-policy'

export interface UpdaterDeps {
  /** What the phone side is doing now. */
  activity(): CaptureActivity
  /** Stop the phone session cleanly; the app quits right after. */
  prepareForQuit(): Promise<void>
  /** The install failed after prepareForQuit: let a normal quit work again. */
  quitAborted(): void
  send(channel: string, ...args: unknown[]): void
  log(line: string): void
}

const RELEASES = 'https://github.com/kwiktwik/sideglass/releases'
/** How often a pending "restart when the capture stops" looks again. */
const PENDING_POLL_MS = 3_000

/**
 * Auto-update from GitHub Releases (electron-updater). Checks 30 s after launch and every 6 h,
 * downloads in the background, and tells the window. It never restarts the app by itself: only
 * the user's "Restart to update" does, and only when no capture would be cut short (see
 * update-policy.ts). A downloaded update the user never restarts for installs when they quit
 * (autoInstallOnAppQuit), after the session has stopped, so the next launch is the new version.
 */
export class Updater {
  private state: UpdateState
  private updater: AppUpdater | null = null
  private timers: NodeJS.Timeout[] = []
  private pendingTimer: NodeJS.Timeout | null = null
  private installing = false
  readonly handlers: Record<string, (...args: any[]) => unknown>

  constructor(private readonly deps: UpdaterDeps) {
    const disabledReason = updatesDisabledReason({
      isPackaged: app.isPackaged,
      env: process.env,
      hasUpdateConfig: app.isPackaged && existsSync(join(process.resourcesPath, 'app-update.yml')),
    })
    this.state = disabledReason
      ? { status: 'disabled', currentVersion: app.getVersion(), disabledReason }
      : { status: 'idle', currentVersion: app.getVersion() }
    this.handlers = {
      'update:state': () => this.state,
      'update:check': () => this.check(true),
      'update:install': (options?: InstallOptions) => this.install(options ?? {}),
      'update:cancel-install': () => this.cancelPending(),
      'update:notes': () => this.openNotes(),
    }
  }

  start(): void {
    if (this.state.status === 'disabled') {
      this.deps.log(`Updates: ${this.state.disabledReason}`)
      return
    }
    // Required here, not at the top: electron-updater builds its platform updater on first use
    // and reads app-update.yml, which a dev run does not have.
    const { autoUpdater } = require('electron-updater') as typeof import('electron-updater')
    const updater = autoUpdater
    this.updater = updater
    updater.logger = {
      info: (m: unknown) => this.deps.log(`Updates: ${String(m)}`),
      warn: (m: unknown) => this.deps.log(`Updates: ${String(m)}`),
      error: (m: unknown) => this.deps.log(`Updates: ${String(m)}`),
      debug: () => undefined,
    }
    updater.autoDownload = true
    // Installs after the user quits (the session is stopped by then), never during a capture.
    updater.autoInstallOnAppQuit = true
    updater.allowPrerelease = false
    updater.on('checking-for-update', () => this.set({ status: 'checking', error: undefined }))
    updater.on('update-not-available', () => this.set({ status: 'idle', version: undefined, releaseNotes: undefined, checkedAt: Date.now() }))
    updater.on('update-available', (info: UpdateInfo) => this.set({ status: 'available', ...this.describe(info), checkedAt: Date.now() }))
    updater.on('download-progress', (p: ProgressInfo) => this.set({ status: 'downloading', percent: Math.round(p.percent) }))
    updater.on('update-downloaded', (info: UpdateInfo) => this.set({ status: 'ready', percent: 100, ...this.describe(info) }))
    updater.on('error', (error: Error) => {
      if (this.installing) {
        // The restart did not happen (for example macOS refused the new app's signature).
        this.installing = false
        this.deps.quitAborted()
        this.set({ status: 'error', error: `Could not install the update: ${shortError(error)}. Quit and reopen Sideglass to start the phone again.` })
        return
      }
      // A ready update stays ready: a later failed check must not hide it.
      if (this.state.status === 'ready') return
      this.set({ status: 'error', error: shortError(error), checkedAt: Date.now() })
    })
    this.timers.push(setTimeout(() => void this.check(false), FIRST_CHECK_DELAY_MS))
    this.timers.push(setInterval(() => void this.check(false), CHECK_INTERVAL_MS))
  }

  stop(): void {
    for (const timer of this.timers) clearTimeout(timer)
    this.timers = []
    this.cancelPending()
  }

  private describe(info: UpdateInfo): Partial<UpdateState> {
    return { version: info.version, releaseNotes: releaseNotesText(info.releaseNotes) }
  }

  private set(patch: Partial<UpdateState>): void {
    this.state = { ...this.state, ...patch }
    this.deps.send('update-state', this.state)
  }

  async check(byUser: boolean): Promise<UpdateState> {
    const updater = this.updater
    if (!updater) return this.state
    // Mid-download or already downloaded: nothing to look for until the user restarts.
    if (this.state.status === 'checking' || this.state.status === 'downloading' || this.state.status === 'ready') return this.state
    try {
      await updater.checkForUpdates()
    } catch (error) {
      // Background checks fail quietly offline; the 'error' event already recorded it.
      if (byUser) this.set({ status: 'error', error: shortError(error as Error), checkedAt: Date.now() })
    }
    return this.state
  }

  async install(options: InstallOptions): Promise<InstallResult> {
    const decision = installDecision(this.deps.activity())
    if (this.state.status !== 'ready' || !this.updater) return { started: false, decision }
    if (mayInstall(decision, Boolean(options.force))) {
      await this.quitAndInstall()
      return { started: true, decision }
    }
    if (options.whenFree) this.waitUntilFree()
    return { started: false, decision }
  }

  /** The user asked to restart once the recording, setup or install is over. */
  private waitUntilFree(): void {
    if (this.pendingTimer) return
    this.set({ installPending: true })
    this.pendingTimer = setInterval(() => {
      if (pendingInstallReady(installDecision(this.deps.activity()))) void this.quitAndInstall()
    }, PENDING_POLL_MS)
  }

  private cancelPending(): void {
    if (this.pendingTimer) clearInterval(this.pendingTimer)
    this.pendingTimer = null
    if (this.state.installPending) this.set({ installPending: false })
  }

  private async quitAndInstall(): Promise<void> {
    if (this.installing || !this.updater) return
    this.installing = true
    this.cancelPending()
    this.deps.log(`Updates: restarting into ${this.state.version ?? 'the new version'}`)
    try {
      // Hook host, frida-server and the phone's proxy route go down first, as on a normal quit.
      await this.deps.prepareForQuit()
    } catch (error) {
      this.deps.log(`Updates: session did not stop cleanly: ${(error as Error).message}`)
    }
    // isSilent=false: Windows shows the installer's progress. isForceRunAfter=true: reopen after.
    try {
      this.updater.quitAndInstall(false, true)
    } catch (error) {
      this.installing = false
      this.deps.quitAborted()
      this.set({ status: 'error', error: `Could not install the update: ${shortError(error as Error)}` })
    }
  }

  private openNotes(): void {
    const version = this.state.version
    void shell.openExternal(version ? `${RELEASES}/tag/v${encodeURIComponent(version)}` : RELEASES)
  }
}

function shortError(error: Error): string {
  const message = error?.message ?? String(error)
  // electron-updater errors can carry whole HTTP responses; the first line says enough.
  const first = message.split('\n')[0] ?? message
  return first.length > 200 ? `${first.slice(0, 200)}…` : first
}
