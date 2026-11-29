/**
 * Pure rules for auto-update: when the updater runs at all, and whether "Restart to update" may
 * restart the app right now. No Electron here, so it runs under `pnpm test`.
 *
 * What an update keeps: everything the user owns lives in Electron's userData folder
 * (macOS ~/Library/Application Support/Sideglass, Windows %APPDATA%\Sideglass, Linux
 * ~/.config/Sideglass), never inside the app bundle:
 *   settings.json, account.json, mcp-token, sideglass.log    (Controller / mcp.ts)
 *   data/ca/                    the local CA the phone trusts   (session.ts, certificate.ts)
 *   data/history.sqlite         saved sessions, written as requests arrive (history.ts)
 *   data/apks, data/code, data/jadx, data/frida, data/magisk, data/scrcpy, data/emulator.json
 * An update (Squirrel.Mac swap of Sideglass.app, NSIS reinstall, AppImage replace) only replaces the
 * app itself, so these survive. The bundle's resources hold only code (out/**, hooks-host.mjs,
 * parent-gone.mjs, app-update.yml), nothing the app writes. The NSIS uninstaller keeps userData
 * unless electron-builder's `nsis.deleteAppDataOnUninstall` is turned on (it is off by default).
 */

export type UpdateStatus = 'disabled' | 'idle' | 'checking' | 'available' | 'downloading' | 'ready' | 'error'

export interface UpdateState {
  status: UpdateStatus
  /** The version running now. */
  currentVersion: string
  /** The newer version found, while one is available, downloading or ready. */
  version?: string
  /** Release notes of `version` as plain text (GitHub gives HTML). */
  releaseNotes?: string
  /** Download progress, 0-100, while downloading. */
  percent?: number
  /** Why the last check or download failed. */
  error?: string
  /** Why updates are off (dev build, env var, no update config). */
  disabledReason?: string
  /** When the last check finished (ms since epoch). */
  checkedAt?: number
  /** The user chose "restart when the capture stops"; the updater restarts once nothing blocks it. */
  installPending?: boolean
}

/** What the phone side of Sideglass is doing, for the restart decision. */
export interface CaptureActivity {
  /** The phone is being set up. */
  starting: boolean
  /** A phone session is up: the proxy is capturing and the phone is attached. */
  sessionRunning: boolean
  /** The phone's screen is being recorded. A restart would drop the video. */
  recording: boolean
  /** Package being fetched from the Play Store on the phone, if any. */
  installingApp: string | null
  /** Requests captured in this session. They are already in History. */
  capturedRequests: number
}

/**
 * - now: nothing is running, restart at once.
 * - confirm: a capture is running; restart only after the user says so. Nothing is lost
 *   (requests are already in History) but the phone session stops.
 * - wait: something would be lost or broken (a recording, setup, an install). Never restart; the
 *   user can ask to restart once it is over.
 */
export type InstallDecision =
  | { kind: 'now' }
  | { kind: 'confirm'; reasons: string[] }
  | { kind: 'wait'; reasons: string[] }

export function installDecision(activity: CaptureActivity): InstallDecision {
  const wait: string[] = []
  if (activity.recording) wait.push('A screen recording is running. Stop and save it first.')
  if (activity.starting) wait.push('The phone is still being set up.')
  if (activity.installingApp) wait.push(`Sideglass is getting ${activity.installingApp} from the Play Store.`)
  if (wait.length) return { kind: 'wait', reasons: wait }
  if (activity.sessionRunning) {
    const n = activity.capturedRequests
    const kept = n > 0 ? ` The ${n} request${n === 1 ? '' : 's'} captured so far stay in History.` : ''
    return { kind: 'confirm', reasons: [`Restarting stops the capture and the phone session.${kept}`] }
  }
  return { kind: 'now' }
}

export interface InstallOptions {
  /** The user confirmed restarting over a running capture. */
  force?: boolean
  /** Restart by itself as soon as nothing blocks it (recording, setup, an install). */
  whenFree?: boolean
}

export interface InstallResult {
  /** The app is quitting to install. */
  started: boolean
  decision: InstallDecision
}

/** Whether a restart may go ahead: `force` is the user confirming a running capture. */
export function mayInstall(decision: InstallDecision, force: boolean): boolean {
  return decision.kind === 'now' || (decision.kind === 'confirm' && force)
}

/**
 * A pending "restart when the capture is done" fires only once nothing runs at all: no recording,
 * setup or install, and no phone session. A running capture keeps it waiting; only "Restart anyway"
 * stops a capture.
 */
export function pendingInstallReady(decision: InstallDecision): boolean {
  return decision.kind === 'now'
}

export interface UpdateEnvironment {
  isPackaged: boolean
  env: Record<string, string | undefined>
  /** Whether resources/app-update.yml exists (electron-builder writes it when `publish` is set). */
  hasUpdateConfig: boolean
}

/** Null when the updater should run, else why not. */
export function updatesDisabledReason(environment: UpdateEnvironment): string | null {
  const flag = environment.env.SIDEGLASS_DISABLE_UPDATES
  if (flag && flag !== '0' && flag.toLowerCase() !== 'false') return 'Updates are turned off (SIDEGLASS_DISABLE_UPDATES).'
  if (!environment.isPackaged) return 'Updates run only in the installed app, not in development.'
  if (!environment.hasUpdateConfig) return 'This build was made without an update feed.'
  return null
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" }

/**
 * Release notes as plain text. GitHub hands electron-updater the release body as HTML, and the
 * window must not render HTML from the network. Accepts electron-updater's string or per-version list.
 */
export function releaseNotesText(notes: unknown): string | undefined {
  if (Array.isArray(notes)) {
    const parts = notes
      .map((n) => (n && typeof n === 'object' ? releaseNotesText((n as { note?: unknown }).note) : undefined))
      .filter((s): s is string => Boolean(s))
    return parts.length ? parts.join('\n\n') : undefined
  }
  if (typeof notes !== 'string') return undefined
  const text = notes
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\s*li[^>]*>/gi, '• ')
    .replace(/<\/\s*(p|div|li|h[1-6]|ul|ol|pre)\s*>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&(#39|[a-z]+);/gi, (whole, name: string) => ENTITIES[name.toLowerCase()] ?? whole)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return text || undefined
}

/** First launch check waits a little so it never competes with phone setup. */
export const FIRST_CHECK_DELAY_MS = 30_000
/** Then every 6 hours, well inside the "offers N+1 within 24 hours" promise. */
export const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000
