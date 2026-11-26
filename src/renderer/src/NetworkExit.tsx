import { useEffect, useState } from 'react'
import type { Upstream, UpstreamState } from '../../shared'

type Kind = Upstream['kind']

/** Live state of the network exit, kept current from the main process. */
export function useUpstreamState(): UpstreamState | null {
  const [state, setState] = useState<UpstreamState | null>(null)
  useEffect(() => {
    void window.api.upstreamState().then(setState)
    return window.api.on('upstream-state', setState)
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
  const place = [exit.city, exit.country].filter(Boolean).join(', ')
  return `${flag(exit.country)} ${exit.ip}${place ? ` · ${place}` : ''}`.trim()
}

/** Top-bar badge: shown only while traffic goes through another machine or proxy. */
export function UpstreamBadge({ onOpen }: { onOpen: () => void }) {
  const state = useUpstreamState()
  if (!state || state.state === 'off') return null
  const text =
    state.state === 'up' && state.exit
      ? `Exit ${flag(state.exit.country)} ${state.exit.country}`
      : state.state === 'connecting'
        ? 'Exit connecting…'
        : 'Exit down'
  return (
    <button
      className={`upstream-badge ${state.state}`}
      title={state.state === 'up' ? `Phone traffic leaves from ${exitLabel(state)}` : (state.message ?? '')}
      onClick={onOpen}
    >
      {text}
    </button>
  )
}

/** Settings section: send the phone's traffic out directly, through an SSH machine, or a proxy. */
export function NetworkExitSettings({ initial }: { initial?: Upstream }) {
  const state = useUpstreamState()
  const [kind, setKind] = useState<Kind>(initial?.kind ?? 'direct')
  const [target, setTarget] = useState(initial?.kind === 'ssh' ? initial.target : '')
  const [url, setUrl] = useState(initial?.kind === 'proxy' ? initial.url : '')
  const [busy, setBusy] = useState(false)
  /** What is saved now; the dialog's `initial` goes stale once Apply saves without a restart. */
  const [saved, setSaved] = useState<Upstream>(initial ?? { kind: 'direct' })
  useEffect(() => {
    void window.api.settings().then((s) => {
      const u = s.upstream ?? { kind: 'direct' as const }
      setSaved(u)
      setKind(u.kind)
      if (u.kind === 'ssh') setTarget(u.target)
      if (u.kind === 'proxy') setUrl(u.url)
    })
  }, [])

  const next: Upstream =
    kind === 'ssh' ? { kind, target: target.trim() } : kind === 'proxy' ? { kind, url: url.trim() } : { kind: 'direct' }
  const changed = JSON.stringify(next) !== JSON.stringify(saved)

  const apply = async () => {
    setBusy(true)
    try {
      await window.api.setUpstream(next)
      setSaved(next)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="network-exit">
      <p className="muted">
        Where the phone’s traffic leaves this computer. Servers see this IP and country, so use it to test an app as if
        the phone were somewhere else. Applies at once; the phone keeps running.
      </p>
      <div className="exit-kinds">
        <label className="check">
          <input type="radio" checked={kind === 'direct'} onChange={() => setKind('direct')} /> Directly from this computer
        </label>
        <label className="check">
          <input type="radio" checked={kind === 'ssh'} onChange={() => setKind('ssh')} /> Through another computer over
          SSH
        </label>
        <label className="check">
          <input type="radio" checked={kind === 'proxy'} onChange={() => setKind('proxy')} /> Through a proxy
        </label>
      </div>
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
            Needs key-based login (no password prompt). A ~/.ssh/config Host works too, including Cloudflare Tunnel
            hosts with <code>ProxyCommand cloudflared access ssh --hostname %h</code>.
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
        </label>
      )}
      <div className="exit-actions">
        <button className="primary" disabled={busy || !changed} onClick={() => void apply()}>
          Apply
        </button>
        {state && state.state !== 'off' && (
          <button disabled={busy || state.state === 'connecting'} onClick={() => void window.api.checkUpstream()}>
            Check again
          </button>
        )}
        {state && <ExitStatus state={state} />}
      </div>
    </div>
  )
}

function ExitStatus({ state }: { state: UpstreamState }) {
  if (state.state === 'off') return <span className="muted">Direct.</span>
  if (state.state === 'up') return <span className="exit-status up">Exits from {exitLabel(state)}{state.exit?.org ? ` (${state.exit.org})` : ''}</span>
  if (state.state === 'connecting') return <span className="exit-status connecting">{state.message ?? 'Connecting…'}</span>
  return (
    <span className="exit-status error">
      {state.message ?? 'Not connected.'} Phone requests fail until it is back, so nothing leaves from this computer
      by mistake.
    </span>
  )
}
