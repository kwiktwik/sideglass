import { useEffect, useState } from 'react'
import type { AccountState } from '../../shared'

/** Live sign-in state from the main process. Null while loading. */
function useAccountState(): [AccountState | null, (next: AccountState) => void] {
  const [state, setState] = useState<AccountState | null>(null)
  useEffect(() => {
    let stale = false
    let sawEvent = false
    const stop = window.api.on('account-state', (next) => {
      sawEvent = true
      if (!stale) setState(next)
    })
    void window.api.accountState().then(
      (next) => {
        if (!stale && !sawEvent) setState(next)
      },
      () => setState({ available: false }),
    )
    return () => {
      stale = true
      stop()
    }
  }, [])
  return [state, setState]
}

/**
 * Settings section: Sideglass Cloud sign-in. Hidden in builds with no cloud. Optional: every
 * local feature works signed out.
 */
export function AccountSettings() {
  const [state, setState] = useAccountState()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (!state?.available) return null

  const run = async (action: () => Promise<AccountState>) => {
    setBusy(true)
    setError(null)
    try {
      setState(await action())
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong.')
    } finally {
      setBusy(false)
    }
  }

  const host = new URL(state.cloud).host
  return (
    <>
      <h3>Sideglass Cloud</h3>
      {state.status === 'signed-out' && (
        <>
          <p className="muted">Optional. Everything on this computer works without an account.</p>
          <div className="setup-actions">
            <button disabled={busy} onClick={() => void run(() => window.api.signIn())}>
              Sign in…
            </button>
          </div>
        </>
      )}
      {state.status === 'waiting' && (
        <>
          <p>
            Approve the sign-in in your browser. Check that it shows <b className="user-code">{state.userCode}</b>.
          </p>
          <p className="muted">
            No browser tab? Open {state.verificationUri ?? host} and enter the code.
          </p>
          <div className="setup-actions">
            <button onClick={() => void window.api.openSignIn()}>Open the browser again</button>
            <button onClick={() => void run(() => window.api.cancelSignIn())}>Cancel</button>
          </div>
        </>
      )}
      {state.status === 'signed-in' && (
        <>
          <p>
            Signed in as <b>{state.user?.email}</b>
            {state.workspace ? ` · ${state.workspace.name}` : ''}
          </p>
          {!state.encrypted && <p className="muted">This computer has no keychain, so the sign-in is saved as a file only you can read.</p>}
          <div className="setup-actions">
            <button disabled={busy} onClick={() => void run(() => window.api.signOut())}>
              Sign out
            </button>
          </div>
        </>
      )}
      {(error ?? state.error) && <p className="exit-status error">{error ?? state.error}</p>}
    </>
  )
}
