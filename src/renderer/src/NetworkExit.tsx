import { useEffect, useState } from 'react'
import type { Upstream, UpstreamState } from '../../shared'
import { upstreamProblem } from '../../main/upstream-parse'

type Kind = Upstream['kind']

/** Live state of the network exit, kept current from the main process. */
export function useUpstreamState(): UpstreamState | null {
  const [state, setState] = useState<UpstreamState | null>(null)
  useEffect(() => {
    let stale = false
    let sawEvent = false
    const stop = window.api.on('upstream-state', (next) => {
      sawEvent = true
      if (!stale) setState(next)
    })
    void window.api.upstreamState().then(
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

function flag(country: string): string {
  if (!/^[A-Z]{2}$/.test(country)) return ''
  return String.fromCodePoint(...[...country].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65))
}

export function exitLabel(state: UpstreamState): string {
  const exit = state.exit
  if (!exit) return ''
  return `${flag(exit.country)} ${exit.ip}${exit.city ? ` · ${exit.city}` : ''}`.trim()
}

/**
 * How the phone's traffic leaves, for the Watch panel. A cloud watch always calls from Cloudflare, so it
 * differs from every phone path: Direct, an exit that is up (even before the IP lookup), or one still connecting.
 */
export function captureVia(state: UpstreamState): { via: string; differs: boolean } {
  if (state.state === 'off') return { via: 'Direct', differs: true }
  if (state.state === 'up') return { via: exitLabel(state) || 'exit (IP unknown)', differs: true }
  if (state.state === 'connecting') return { via: 'exit (connecting)', differs: true }
  return { via: 'exit (down)', differs: true }
}

/** Top-bar text. An open exit with no IP lookup yet is not "down". */
export function badgeText(state: UpstreamState): string | null {
  if (state.state === 'off') return null
  if (state.state === 'up' && state.exit) return `Exit ${flag(state.exit.country)} ${state.exit.country}`
  if (state.state === 'up') return 'Exit (IP unknown)'
  if (state.state === 'connecting') return 'Exit connecting…'
  return 'Exit down'
}

/** Top-bar badge: shown only while traffic goes through another machine or proxy. */
export function UpstreamBadge({ onOpen }: { onOpen: () => void }) {
  const state = useUpstreamState()
  if (!state) return null
  const text = badgeText(state)
  if (!text) return null
  const title =
    state.state === 'up' && state.exit
      ? `Phone traffic leaves from ${exitLabel(state)}`
      : (state.message ?? text)
  return (
    <button className={`upstream-badge ${state.state}`} title={title} onClick={onOpen}>
      {text}
    </button>
  )
}

function proxyCredentials(url: string): boolean {
  try {
    const parsed = new URL(url)
    return Boolean(parsed.username || parsed.password)
  } catch {
    return /:\/\/[^/\s@]+@/.test(url)
  }
}

/** Settings section: send the phone's traffic out directly, through an SSH machine, or a proxy. */
export function NetworkExitSettings({ initial }: { initial?: Upstream }) {
  const state = useUpstreamState()
  const [kind, setKind] = useState<Kind>(initial?.kind ?? 'direct')
  const [target, setTarget] = useState(initial?.kind === 'ssh' ? initial.target : '')
  const [url, setUrl] = useState(initial?.kind === 'proxy' ? initial.url : '')
  const [country, setCountry] = useState(initial?.kind === 'geo' ? initial.country : '')
  const [countries, setCountries] = useState<{ country: string; name: string }[]>([])
  const [busy, setBusy] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  /** What is saved now; the dialog's `initial` goes stale once Apply saves without a restart. */
  const [saved, setSaved] = useState<Upstream>(initial ?? { kind: 'direct' })
  useEffect(() => {
    void window.api.settings().then(
      (s) => {
        const u = s.upstream ?? { kind: 'direct' as const }
        setSaved(u)
        setKind(u.kind)
        if (u.kind === 'ssh') setTarget(u.target)
        if (u.kind === 'proxy') setUrl(u.url)
        if (u.kind === 'geo') setCountry(u.country)
      },
      () => undefined,
    )
    void window.api.upstreamCountries().then(setCountries, () => undefined)
  }, [])

  const next: Upstream =
    kind === 'ssh' ? { kind, target: target.trim() } : kind === 'proxy' ? { kind, url: url.trim() } : kind === 'geo' ? { kind, country } : { kind: 'direct' }
  const changed = JSON.stringify(next) !== JSON.stringify(saved)
  const problem = upstreamProblem(next)
  const showProblem = Boolean(problem && ((kind === 'ssh' && target.trim()) || (kind === 'proxy' && url.trim())))

  const apply = async () => {
    setBusy(true)
    setFormError(null)
    try {
      const result = await window.api.setUpstream(next)
      if (!result.saved) {
        setFormError(result.state.message ?? 'Could not save the network exit.')
        return
      }
      setSaved(next)
    } catch (error) {
      setFormError(error instanceof Error ? error.message : 'Could not save the network exit.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="network-exit">
      <p className="muted">
        Optional, and most people leave it on Direct. It sets where the phone’s own traffic goes out, to test an app as
        if the phone were in another country. Cloud watches are not affected. Applies at once; the phone keeps running.
      </p>
      <div className="exit-kinds">
        <label className="check">
          <input type="radio" name="network-exit" checked={kind === 'direct'} onChange={() => setKind('direct')} />{' '}
          Direct (default)
        </label>
        <label className="check">
          <input type="radio" name="network-exit" checked={kind === 'ssh'} onChange={() => setKind('ssh')} /> Through
          another computer over SSH
        </label>
        <label className="check">
          <input type="radio" name="network-exit" checked={kind === 'proxy'} onChange={() => setKind('proxy')} /> Through
          a proxy
        </label>
        {countries.length > 0 && (
          <label className="check">
            <input type="radio" name="network-exit" checked={kind === 'geo'} onChange={() => setKind('geo')} /> From a
            country
          </label>
        )}
      </div>
      {kind === 'geo' && (
        <label className="exit-field">
          <span>Country</span>
          <select value={country} onChange={(e) => setCountry(e.target.value)}>
            <option value="">Pick a country…</option>
            {countries.map((c) => (
              <option key={c.country} value={c.country}>
                {flag(c.country)} {c.name}
              </option>
            ))}
          </select>
          <span className="muted">Every captured call records which exit it left from.</span>
        </label>
      )}
      {kind === 'ssh' && (
        <label className="exit-field">
          <span>Computer</span>
          <input
            value={target}
            placeholder="pi@203.0.113.7  or a Host from ~/.ssh/config"
            spellCheck={false}
            onChange={(e) => setTarget(e.target.value)}
          />
          <span className="muted">
            Needs key-based login (no password prompt). A ~/.ssh/config Host works too, including names with underscores
            and Cloudflare Tunnel hosts with <code>ProxyCommand cloudflared access ssh --hostname %h</code>.
          </span>
        </label>
      )}
      {kind === 'proxy' && (
        <label className="exit-field">
          <span>Proxy URL</span>
          <input
            value={url}
            placeholder="socks5h://127.0.0.1:1080  or  http://host:3128"
            spellCheck={false}
            onChange={(e) => setUrl(e.target.value)}
          />
          <span className="muted">
            socks5h resolves names at the exit. socks5 and socks4 resolve them on this computer.
            {proxyCredentials(url) ? ' A username or password in this URL is saved as plain text in the settings file.' : ''}
          </span>
        </label>
      )}
      <div className="exit-actions">
        <button className="primary" disabled={busy || !changed || problem !== null} onClick={() => void apply()}>
          Apply
        </button>
        {state && state.state !== 'off' && (
          <button
            disabled={busy || state.state === 'connecting'}
            onClick={() => {
              void window.api.checkUpstream().catch(() => undefined)
            }}
          >
            Check again
          </button>
        )}
        {showProblem && <span className="exit-status error">{problem}</span>}
        {formError && <span className="exit-status error">{formError}</span>}
        {state && <ExitStatus state={state} />}
      </div>
    </div>
  )
}

function ExitStatus({ state }: { state: UpstreamState }) {
  if (state.state === 'off') return <span className="muted">Direct.</span>
  if (state.state === 'up' && state.exit) {
    return (
      <span className="exit-status up">
        Exits from {exitLabel(state)}
        {state.exit.org ? ` (${state.exit.org})` : ''}
      </span>
    )
  }
  if (state.state === 'up') {
    return <span className="exit-status connecting">{state.message ?? 'Exit (IP unknown). Traffic still uses the exit.'}</span>
  }
  if (state.state === 'connecting') return <span className="exit-status connecting">{state.message ?? 'Connecting…'}</span>
  return (
    <span className="exit-status error">
      {state.message ?? 'Not connected.'} Phone requests fail until it is back, so nothing leaves from this computer
      by mistake.
    </span>
  )
}
