import { useEffect, useState } from 'react'
import type { AccountSnapshot, Exchange, IntervalUnit, UpstreamState, WatchCreated } from '../../shared'
import { UpgradeNote } from './Account'
import { exitLabel } from './NetworkExit'

const UNITS: { id: IntervalUnit; label: string }[] = [
  { id: 'sec', label: 'seconds' },
  { id: 'min', label: 'minutes' },
  { id: 'hr', label: 'hours' },
  { id: 'day', label: 'days' },
]

function defaultName(detail: Exchange): string {
  const path = detail.path.split('?')[0] ?? detail.path
  return `${detail.method} ${detail.host}${path}`
}

/** Hand the selected request to Sideglass Cloud: how often, and which JSON keys to ignore. */
export function WatchPanel({ detail, onClose }: { detail: Exchange; onClose: () => void }) {
  const [account, setAccount] = useState<AccountSnapshot | null>(null)
  const [prompt, setPrompt] = useState<string | null>(null)
  const [name, setName] = useState(defaultName(detail))
  const [value, setValue] = useState('5')
  const [unit, setUnit] = useState<IntervalUnit>('min')
  const [ignore, setIgnore] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [changing, setChanging] = useState(false)
  const [captured, setCaptured] = useState<UpstreamState | null>(null)
  const [created, setCreated] = useState<WatchCreated | null>(null)

  useEffect(() => {
    void window.api.accountStatus().then(setAccount)
    void window.api.upstreamState().then(setCaptured)
    void window.api.accountPrompts().then((prompts) => setPrompt(prompts.find((item) => item.id === 'watch')?.sentence ?? null))
  }, [])
  useEffect(() => {
    setName(defaultName(detail))
    setCreated(null)
    setError('')
  }, [detail.id])

  const submit = async () => {
    setBusy(true)
    setError('')
    try {
      const ignoreKeys = ignore
        .split(',')
        .map((key) => key.trim())
        .filter(Boolean)
      setCreated(await window.api.watch(detail.id, { name, every: { value: Number(value), unit }, ignoreKeys }))
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  if (!account) return null
  const ready = account.signedIn
  return (
    <div className="watch-panel">
      <div className="watch-head">
        <b>Watch this request</b>
        <button type="button" className="close" onClick={onClose}>
          ×
        </button>
      </div>
      {prompt && (
        <UpgradeNote
          id="watch"
          sentence={prompt}
          onDismiss={() => {
            setPrompt(null)
            void window.api.accountDismiss('watch')
          }}
        />
      )}
      {!ready && <p className="muted small">Sideglass Cloud re-sends this request on a schedule and tells you when the answer changes, even when this computer is off. Sign in from Settings to start.</p>}
      {ready && created && (
        <div className="watch-done">
          <span>
            Watching <b>{created.name}</b> in Sideglass Cloud. The first answer is the baseline. Add an email, Slack, or webhook alert in the
            dashboard to hear about changes.
          </span>
          <button type="button" className="primary" onClick={() => void window.api.openWatcher()}>
            Open dashboard
          </button>
          <button type="button" onClick={() => setCreated(null)}>
            Watch again
          </button>
        </div>
      )}
      {ready && !created && (
        <div className="watch-form">
          <label>
            <span>Name</span>
            <input value={name} onChange={(e) => setName(e.target.value)} />
          </label>
          <label>
            <span>Check every</span>
            <span className="watch-every">
              <input type="number" min={1} value={value} aria-label="Interval" onChange={(e) => setValue(e.target.value)} />
              <select value={unit} aria-label="Unit" onChange={(e) => setUnit(e.target.value as IntervalUnit)}>
                {UNITS.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.label}
                  </option>
                ))}
              </select>
            </span>
          </label>
          <label title="JSON keys left out of the comparison anywhere in the response, such as timestamps or request ids">
            <span>Ignore keys</span>
            <input value={ignore} placeholder="timestamp, requestId" spellCheck={false} onChange={(e) => setIgnore(e.target.value)} />
          </label>
          <p className="muted small">
            Sideglass Cloud sends this request exactly as the phone did, on this schedule, around the clock. This computer can be off. You see every
            change in your dashboard.
          </p>
          <p className="small" data-testid="watch-exit">
            Calls from: <b>Sideglass Cloud (Cloudflare)</b>{' '}
            <a href="#" onClick={(e) => { e.preventDefault(); setChanging(!changing) }}>Change</a>
            {captured?.state === 'up' && captured.exit && <span className="muted"> · captured via {exitLabel(captured)}</span>}
          </p>
          {changing && (
            <div className="watch-exits muted small">
              <label><input type="radio" checked readOnly /> Sideglass Cloud (default): runs on Cloudflare, works with the computer off.</label>
              <label title="Needs a relay we run, because Cloudflare Workers cannot use a SOCKS or HTTP proxy. Waiting for approval."><input type="radio" disabled /> Same exit as the phone (coming soon)</label>
            </div>
          )}
          {captured?.state === 'up' && captured.exit && !/cloudflare/i.test(captured.exit.org) && (
            <p className="muted small">The phone went out through a different exit, so responses may differ by location.</p>
          )}
          {error && <p className="save-error">{error}</p>}
          <div className="save-actions">
            <button type="button" className="primary" disabled={busy || !name.trim()} onClick={() => void submit()}>
              {busy ? 'Starting…' : 'Start watching'}
            </button>
            <button type="button" onClick={onClose}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

/** Top-bar button: opens the Sideglass Cloud watches page (watches, their changes, alert channels) in the browser, signed in. */
export function WatchersButton() {
  const [error, setError] = useState('')
  return (
    <button
      title={error || 'Open your Sideglass Cloud dashboard: watches, changes, and alerts'}
      onClick={() => void window.api.openWatcher().then(() => setError(''), (e: Error) => setError(e.message))}
    >
      Watchers
    </button>
  )
}
