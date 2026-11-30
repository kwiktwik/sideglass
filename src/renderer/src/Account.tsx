import { useEffect, useState } from 'react'
import type { AccountCapacity, AccountSnapshot, UpgradePromptId } from '../../shared'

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

/** Watches paused for a reason other than the plan stay paused whatever is picked here. */
function pickable(watch: AccountCapacity['watches'][number]): boolean {
  return !watch.pauseReason || watch.pauseReason === 'plan'
}

/** After a downgrade: tick the watches and tracked apps that stay active. The rest are paused, not deleted. */
function ChooseActive({ onSaved, onCancel, onError }: { onSaved: () => void; onCancel: () => void; onError: (message: string) => void }) {
  const [capacity, setCapacity] = useState<AccountCapacity | null>(null)
  const [watchIds, setWatchIds] = useState<string[]>([])
  const [appIds, setAppIds] = useState<string[]>([])
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    void window.api.accountCapacity().then((loaded) => {
      setCapacity(loaded)
      setWatchIds(loaded.watches.filter((watch) => !watch.paused).map((watch) => watch.id))
      setAppIds(loaded.apps.filter((app) => !app.paused).map((app) => app.id))
    }, (reason: Error) => {
      onError(reason.message)
      onCancel()
    })
  }, [])

  if (!capacity) return <p className="muted">Loading…</p>
  const toggle = (list: string[], id: string, on: boolean) => (on ? [...list, id] : list.filter((item) => item !== id))
  const over = watchIds.length > capacity.limits.watches || appIds.length > capacity.limits.trackedApps
  // While suspended every watch reads as paused, so a save here would only record an empty pick.
  const suspended = capacity.watches.some((watch) => watch.pauseReason === 'suspended')
  const save = async () => {
    setSaving(true)
    try {
      await window.api.accountChooseActive({ watchIds, appIds })
      onSaved()
    } catch (reason) {
      onError((reason as Error).message)
    } finally {
      setSaving(false)
    }
  }
  return (
    <div className="choose-active">
      {capacity.watches.length > 0 && (
        <fieldset>
          <legend>
            Watches {watchIds.length} / {capacity.limits.watches} active
          </legend>
          {capacity.watches.map((watch) => (
            <label key={watch.id} title={pickable(watch) ? undefined : watch.pauseDetail}>
              <input
                type="checkbox"
                disabled={!pickable(watch)}
                checked={watchIds.includes(watch.id)}
                onChange={(e) => setWatchIds(toggle(watchIds, watch.id, e.target.checked))}
              />{' '}
              {watch.name}
              {!pickable(watch) && <span className="muted"> (paused: {watch.pauseDetail})</span>}
            </label>
          ))}
        </fieldset>
      )}
      {capacity.apps.length > 0 && (
        <fieldset>
          <legend>
            Tracked apps {appIds.length} / {capacity.limits.trackedApps} active
          </legend>
          {capacity.apps.map((app) => (
            <label key={app.id}>
              <input type="checkbox" checked={appIds.includes(app.id)} onChange={(e) => setAppIds(toggle(appIds, app.id, e.target.checked))} /> {app.packageName}
            </label>
          ))}
        </fieldset>
      )}
      {suspended && <p className="muted">This workspace is suspended. Choose once the suspension is lifted.</p>}
      {over && <p className="save-error">Your plan keeps fewer active. Untick some, or upgrade with Manage plan.</p>}
      <div className="save-actions">
        <button type="button" className="primary" disabled={over || suspended || saving} onClick={() => void save()}>
          {saving ? 'Saving…' : 'Keep these active'}
        </button>
        <button type="button" disabled={saving} onClick={onCancel}>
          Cancel
        </button>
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
  const [choosing, setChoosing] = useState(false)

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
    <section className="settings-section cloud-card">
      <h3>Sideglass Cloud</h3>
      {!account.signedIn && (
        <div className="account">
          <p>Watch any API your phone calls, and hear when it changes. Watches run in Sideglass Cloud around the clock, so this computer and the phone can be off.</p>
          <p className="muted">Everything is in one dashboard: your watches, what changed, and your alerts. Sign in to start. The app works without an account.</p>
          {!account.billingEnabled && <p className="muted">Free during early access.</p>}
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
          <p className="account-who">
            <b>{account.email}</b>
            <span className="state-word">
              {account.planName}
              {account.billingStatus && account.billingStatus !== 'active' ? ` (${account.billingStatus})` : ''}
            </span>
          </p>
          <p className="muted">Your watches run in Sideglass Cloud around the clock, even when this computer is off.</p>
          {!account.billingEnabled && <p className="muted">Free during early access.</p>}
          <Bar label="Watches" used={account.usage.watches} limit={account.limits.watches} />
          <Bar label="Tracked apps" used={account.usage.trackedApps} limit={account.limits.trackedApps} />
          {account.offline && <p className="muted">Offline. Last updated {when(account.fetchedAt)}.</p>}
          {!account.encrypted && <p className="muted">This system has no keychain, so the sign-in token is saved as plain text readable only by your user.</p>}
          {(account.pausedWatches.length > 0 || account.pausedApps.length > 0) && (
            <ul className="paused">
              {account.pausedWatches.map((watch) => (
                <li key={watch.id}>
                  {watch.name}: {watch.reason}
                </li>
              ))}
              {account.pausedApps.map((app) => (
                <li key={app.id}>
                  {app.packageName}: {app.reason}
                </li>
              ))}
            </ul>
          )}
          {(account.pausedWatches.length > 0 || account.pausedApps.length > 0) && !account.offline && (
            <>
              <p className="muted">Nothing was deleted. Paused items keep their history and start again when you pick them or upgrade.</p>
              {choosing ? (
                <ChooseActive
                  onSaved={() => {
                    setChoosing(false)
                    setError('')
                    refresh()
                  }}
                  onCancel={() => setChoosing(false)}
                  onError={setError}
                />
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setError('')
                    setChoosing(true)
                  }}
                >
                  Choose which stay active
                </button>
              )}
            </>
          )}
          <div className="save-actions">
            <button type="button" className="primary" onClick={() => void window.api.openWatcher().catch((reason: Error) => setError(reason.message))}>
              Open dashboard
            </button>
            {account.billingEnabled && (
              <button type="button" onClick={() => void window.api.accountPortal().catch((reason: Error) => setError(reason.message))}>
                Manage plan
              </button>
            )}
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
    </section>
  )
}

/** One sentence, and a way to never see it again on this computer. */
export function UpgradeNote({ id, sentence, onDismiss }: { id: UpgradePromptId; sentence: string; onDismiss: () => void }) {
  return (
    <p className="upgrade">
      {sentence}{' '}
      <button type="button" className="link" onClick={onDismiss}>
        Don’t show again
      </button>
    </p>
  )
}
