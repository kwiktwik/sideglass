import { useEffect, useState } from 'react'
import type { AccountState, PlanUsage } from '../../shared'
import { checkedWhen, planNote, STATUS_WORDS } from './plan'

type SignedIn = Extract<AccountState, { available: true }>

function UsageBar({ item }: { item: PlanUsage }) {
  const over = item.limit !== null && item.used > item.limit
  const share = item.limit ? Math.min(1, item.used / item.limit) : item.limit === 0 ? 1 : 0
  return (
    <div className="usage">
      <div className="usage-label">
        <span>{item.label}</span>
        <span className={over ? 'usage-over' : 'muted'}>{item.limit === null ? `${item.used} · no limit` : `${item.used} of ${item.limit}`}</span>
      </div>
      {item.limit !== null && (
        <div className={`usage-bar${over ? ' over' : share >= 0.9 ? ' near' : ''}`} role="meter" aria-label={item.label} aria-valuemin={0} aria-valuemax={item.limit} aria-valuenow={item.used}>
          <div style={{ width: `${share * 100}%` }} />
        </div>
      )}
    </div>
  )
}

/** Plan, usage bars and Manage plan. Offline, the last plan Sideglass read, with its time. */
function PlanPanel({ state, onRefresh }: { state: SignedIn; onRefresh: () => void }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(timer)
  }, [])
  const ent = state.entitlements
  if (!ent) {
    return (
      <p className="muted">
        {state.refreshing ? 'Reading your plan…' : state.entitlementsError ? `Could not read your plan. ${state.entitlementsError}` : null}
      </p>
    )
  }
  const status = ent.plan.status ? STATUS_WORDS[ent.plan.status] : ''
  const note = planNote(ent.plan)
  const when = state.checkedAt !== undefined ? checkedWhen(state.checkedAt, now) : null
  return (
    <div className="plan">
      <p>
        Plan: <b>{ent.plan.name}</b>
        {status && <span className={ent.plan.status === 'past_due' ? 'usage-over' : 'muted'}> · {status}</span>}
      </p>
      {note && <p className="muted">{note}</p>}
      {ent.usage.map((item) => (
        <UsageBar key={item.key} item={item} />
      ))}
      <p className="muted plan-checked">
        {state.entitlementsError
          ? `Offline: showing your plan as of ${when ?? 'earlier'}. ${state.entitlementsError}`
          : state.refreshing
            ? 'Checking…'
            : when && `Checked ${when}.`}{' '}
        <button className="link" disabled={state.refreshing} onClick={onRefresh}>
          Refresh
        </button>
      </p>
    </div>
  )
}

/** Live sign-in state from the main process. Null while loading. */
export function useAccountState(): [AccountState | null, (next: AccountState) => void] {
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
  const signedIn = state?.available === true && state.status === 'signed-in'
  // Opening Settings reads the plan again (the main process skips it if it is fresh).
  useEffect(() => {
    if (signedIn) void window.api.refreshAccount().then(setState, () => undefined)
  }, [signedIn, setState])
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
          <PlanPanel state={state} onRefresh={() => void window.api.refreshAccount(true).then(setState, () => undefined)} />
          {!state.encrypted && <p className="muted">This computer has no keychain, so the sign-in is saved as a file only you can read.</p>}
          <div className="setup-actions">
            <button onClick={() => void window.api.openManagePlan()}>Manage plan</button>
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
