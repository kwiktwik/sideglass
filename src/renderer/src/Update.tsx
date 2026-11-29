import { useEffect, useState } from 'react'
import type { InstallDecision, UpdateState } from '../../shared'

/** Live auto-update state from the main process. */
export function useUpdateState(): UpdateState | null {
  const [state, setState] = useState<UpdateState | null>(null)
  useEffect(() => {
    let stale = false
    let sawEvent = false
    const stop = window.api.on('update-state', (next) => {
      sawEvent = true
      if (!stale) setState(next)
    })
    void window.api.updateState().then(
      (next) => {
        if (!stale && !sawEvent) setState(next)
      },
      () => undefined,
    )
    return () => {
      stale = true
      stop()
    }
  }, [])
  return state
}

/** One line for Settings: where the updater is. */
export function updateStatusText(state: UpdateState, now = Date.now()): string {
  switch (state.status) {
    case 'disabled':
      return state.disabledReason ?? 'Updates are off.'
    case 'checking':
      return 'Checking for updates…'
    case 'available':
      return `Sideglass ${state.version ?? 'update'} is available. Downloading…`
    case 'downloading':
      return `Downloading Sideglass ${state.version ?? 'update'}… ${state.percent ?? 0}%`
    case 'ready':
      return `Sideglass ${state.version ?? 'update'} is ready. It installs when you quit, or restart now.`
    case 'error':
      return `Could not check for updates: ${state.error ?? 'unknown error'}`
    case 'idle':
      return state.checkedAt ? `Up to date. Checked ${ago(state.checkedAt, now)}.` : 'Up to date.'
  }
}

function ago(at: number, now: number): string {
  const minutes = Math.round((now - at) / 60_000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  return `${hours} h ago`
}

/** Whether the corner toast shows: only for a download in progress or a ready update, once per version. */
export function showUpdateToast(state: UpdateState | null, dismissed: string | null): boolean {
  if (!state || !state.version || state.version === dismissed) return false
  return state.status === 'downloading' || state.status === 'available' || state.status === 'ready'
}

/**
 * "Restart to update", with the capture check: the main process refuses while a capture would be
 * cut short and says why; the user then confirms, or lets it restart once the capture is done.
 */
function RestartControls({ state, onLater }: { state: UpdateState; onLater?: () => void }) {
  const [refused, setRefused] = useState<InstallDecision | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const install = async (options?: { force?: boolean; whenFree?: boolean }) => {
    setBusy(true)
    setError(null)
    try {
      const result = await window.api.installUpdate(options)
      setRefused(result.started || options?.whenFree ? null : result.decision)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not restart.')
    } finally {
      setBusy(false)
    }
  }

  if (state.installPending) {
    return (
      <div className="update-actions">
        <span className="muted">Restarts when the capture is done.</span>
        <button onClick={() => void window.api.cancelUpdateInstall()}>Cancel</button>
      </div>
    )
  }
  if (refused && refused.kind !== 'now') {
    return (
      <div className="update-confirm">
        {refused.reasons.map((reason) => (
          <span key={reason}>{reason}</span>
        ))}
        <div className="update-actions">
          {refused.kind === 'confirm' && (
            <button className="primary" disabled={busy} onClick={() => void install({ force: true })}>
              Restart anyway
            </button>
          )}
          <button disabled={busy} onClick={() => void install({ whenFree: true })}>
            Restart when done
          </button>
          <button
            disabled={busy}
            onClick={() => {
              setRefused(null)
              onLater?.()
            }}
          >
            Later
          </button>
        </div>
      </div>
    )
  }
  return (
    <div className="update-actions">
      <button className="primary" disabled={busy} onClick={() => void install()}>
        Restart to update
      </button>
      {error && <span className="exit-status error">{error}</span>}
    </div>
  )
}

/** Corner toast for a new version. Never restarts by itself. */
export function UpdateToast() {
  const state = useUpdateState()
  const [dismissed, setDismissed] = useState<string | null>(null)
  if (!state || !showUpdateToast(state, dismissed)) return null
  const dismiss = () => setDismissed(state.version ?? null)
  return (
    <div className="update-toast" role="status">
      <div className="update-toast-head">
        <b>{state.status === 'ready' ? `Sideglass ${state.version} is ready` : `Downloading Sideglass ${state.version}`}</b>
        <button className="close" title="Hide" onClick={dismiss}>
          ×
        </button>
      </div>
      {state.status === 'ready' ? (
        <>
          <span className="muted">Installs when you quit. Settings, the certificate and saved sessions are kept.</span>
          <RestartControls state={state} onLater={dismiss} />
          <button className="link" onClick={() => void window.api.openReleaseNotes()}>
            What’s new
          </button>
        </>
      ) : (
        <div className="update-progress">
          <div style={{ width: `${state.percent ?? 0}%` }} />
        </div>
      )}
    </div>
  )
}

/** Settings section: current version, check now, and the restart when an update is ready. */
export function UpdateSettings() {
  const state = useUpdateState()
  if (!state) return null
  const checking = state.status === 'checking' || state.status === 'available' || state.status === 'downloading'
  return (
    <div className="update-settings">
      <p>
        {state.currentVersion ? `Sideglass ${state.currentVersion}` : null}
        <span className="muted">
          {state.currentVersion ? ' · ' : ''}
          {updateStatusText(state)}
        </span>
      </p>
      {state.status !== 'disabled' && (
        <div className="update-actions">
          {state.status !== 'ready' && (
            <button disabled={checking} onClick={() => void window.api.checkForUpdates().catch(() => undefined)}>
              Check for updates
            </button>
          )}
          {state.version && (
            <button onClick={() => void window.api.openReleaseNotes()}>Release notes</button>
          )}
        </div>
      )}
      {state.status === 'ready' && <RestartControls state={state} />}
      {state.releaseNotes && state.version && (
        <details className="update-notes">
          <summary>What’s new in {state.version}</summary>
          <pre>{state.releaseNotes}</pre>
        </details>
      )}
    </div>
  )
}
