import { useEffect, useState } from 'react'
import type { AccountSnapshot, UpgradePromptId } from '../../shared'

function when(at: number | null): string {
  if (!at) return ''
  return new Date(at).toLocaleString()
}

function Bar({ label, used, limit }: { label: string; used: number; limit: number }) {
  const width = Math.min(100, Math.round((used / Math.max(limit, 1)) * 100))
  return (
    <div className="usage">
      <span>
        {label} {used} / {limit}
      </span>
      <div className="usage-track">
        <div className="usage-fill" style={{ width: `${width}%` }} />
      </div>
    </div>
  )
}

/** Settings: who is signed in, the plan, and usage. Offline shows the last fetch. */
export function AccountSettings() {
  const [account, setAccount] = useState<AccountSnapshot | null>(null)
  const [device, setDevice] = useState<{ userCode: string; deviceCode: string; interval: number } | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const refresh = () => {
    void window.api.accountStatus().then(setAccount, (reason: Error) => setError(reason.message))
  }
  useEffect(refresh, [])

  useEffect(() => {
    if (!device) return
    const timer = setInterval(() => {
      void window.api.accountPoll(device.deviceCode).then((result) => {
        if ('pending' in result) return
        setDevice(null)
        setAccount(result)
      }, (reason: Error) => setError(reason.message))
    }, Math.max(device.interval, 2) * 1000)
    return () => clearInterval(timer)
  }, [device])

  const signIn = async () => {
    setBusy(true)
    setError('')
    try {
      const started = await window.api.accountStart()
      setDevice({ userCode: started.userCode, deviceCode: started.deviceCode, interval: started.interval })
    } catch (reason) {
      setError((reason as Error).message)
    } finally {
      setBusy(false)
    }
  }

  if (!account) return null
  return (
    <>
      <h3>Sideglass Cloud</h3>
      {!account.signedIn && (
        <div className="account">
          <p className="muted">The app keeps working with no account. Sign in to use Sideglass Cloud watches, tracked apps, and share links.</p>
          {!account.billingEnabled && <p className="muted">Every Sideglass Cloud feature is included for now.</p>}
          {device ? (
            <p>
              Approve <b>{device.userCode}</b> in the browser. This page updates when you do.
            </p>
          ) : (
            <button type="button" className="primary" disabled={busy} onClick={() => void signIn()}>
              {busy ? 'Opening…' : 'Sign in'}
            </button>
          )}
        </div>
      )}
      {account.signedIn && (
        <div className="account">
          <p>
            <b>{account.email}</b> · {account.planName}
            {account.billingStatus && account.billingStatus !== 'active' ? ` (${account.billingStatus})` : ''}
          </p>
          {!account.billingEnabled && <p className="muted">Every Sideglass Cloud feature is included for now.</p>}
          <Bar label="Watches" used={account.usage.watches} limit={account.limits.watches} />
          <Bar label="Tracked apps" used={account.usage.trackedApps} limit={account.limits.trackedApps} />
          {account.offline && <p className="muted">Offline. Last updated {when(account.fetchedAt)}.</p>}
          {!account.encrypted && <p className="muted">This system has no keychain, so the sign-in token is saved as plain text readable only by your user.</p>}
          {(account.pausedWatches.length > 0 || account.pausedApps.length > 0) && (
            <ul className="paused">
              {account.pausedWatches.map((watch) => (
                <li key={watch.id}>
                  {watch.name} — {watch.reason}
                </li>
              ))}
              {account.pausedApps.map((app) => (
                <li key={app.id}>
                  {app.packageName} — {app.reason}
                </li>
              ))}
            </ul>
          )}
          <div className="save-actions">
            <button type="button" onClick={() => void window.api.accountPortal().catch((reason: Error) => setError(reason.message))}>
              Manage plan
            </button>
            <button
              type="button"
              onClick={() =>
                void window.api.accountSignOut().then(() => {
                  setAccount({ ...account, signedIn: false, email: '', planName: '' })
                  setDevice(null)
                })
              }
            >
              Sign out
            </button>
          </div>
        </div>
      )}
      {error && <p className="save-error">{error}</p>}
    </>
  )
}

/** One sentence, and a way to never see it again on this computer. */
export function UpgradeNote({ id, sentence, onDismiss }: { id: UpgradePromptId; sentence: string; onDismiss: () => void }) {
  return (
    <p className="upgrade">
      {sentence}{' '}
      <button type="button" className="link" onClick={onDismiss}>
        Don't show again
      </button>
    </p>
  )
}
