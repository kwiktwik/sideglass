import type { ExchangeSummary, NotificationEntry } from '../../shared'

const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour12: false })

/** What led up to a notification: the request from the same app that came just before it. */
export function wakeLabel(n: NotificationEntry, requests: ExchangeSummary[]): string | null {
  const r = n.requestId ? requests.find((x) => x.id === n.requestId) : undefined
  return r ? `${r.method} ${r.host}${r.path}` : null
}

/** Every notification the phone showed, newest first. */
export function Notifications({ list, requests }: { list: NotificationEntry[]; requests: ExchangeSummary[] }) {
  const ordered = [...list].reverse()
  return (
    <div className="timeline">
      {ordered.length === 0 && <div className="empty">Notifications the phone shows, push or scheduled, appear here with the request that came just before.</div>}
      {ordered.map((n) => {
        const wake = wakeLabel(n, requests)
        return (
          <div key={n.id} className="tl-item notif">
            <div className="tl-head">
              <span className="tl-label">
                <b>{n.title ?? <span className="muted">(no title)</span>}</b>
                {n.text && <span>{n.text}</span>}
                <span className="muted">
                  {clock(n.at)} · {n.app}
                  {n.channel ? ` · ${n.channel}` : ''}
                  {n.updates ? ` · updated ${n.updates}×` : ''}
                </span>
                {wake && <span className="muted mono">after {wake}</span>}
              </span>
            </div>
          </div>
        )
      })}
    </div>
  )
}
