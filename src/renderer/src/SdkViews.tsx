import { useEffect, useMemo, useState } from 'react'
import type { ConfigView, SavedSession, SdkEvent } from '../../shared'

const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour12: false })

function valueText(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value)
}

/** Live session (empty value) or one saved session, for both tabs. */
function SessionPick({ value, onChange }: { value: string; onChange: (id: string) => void }) {
  const [sessions, setSessions] = useState<SavedSession[]>([])
  useEffect(() => {
    void window.api.sessions().then(setSessions, () => setSessions([]))
  }, [])
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)} title="Read this session or a saved one">
      <option value="">This session</option>
      {sessions.map((s) => (
        <option key={s.id} value={s.id}>
          {new Date(s.startedAt).toLocaleString()} ({s.count})
        </option>
      ))}
    </select>
  )
}

/** Reload [load] when the session changes, and while live, at most twice a second as requests arrive. */
function useDecoded<T>(load: (session?: string) => Promise<T>, empty: T, session: string, requestCount: number): T {
  const [data, setData] = useState<T>(empty)
  useEffect(() => {
    let stale = false
    const timer = setTimeout(() => {
      void load(session || undefined).then(
        (next) => !stale && setData(next),
        () => !stale && setData(empty),
      )
    }, 500)
    return () => {
      stale = true
      clearTimeout(timer)
    }
  }, [session, session ? 0 : requestCount])
  return data
}

/** Analytics events the app's SDKs sent (Firebase, AppsFlyer, Adjust, Amplitude), newest first. */
export function SdkEvents({ requestCount }: { requestCount: number }) {
  const [session, setSession] = useState('')
  const [sdk, setSdk] = useState('')
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState<number | null>(null)
  const events = useDecoded<SdkEvent[]>((s) => window.api.sdkEvents(s), [], session, requestCount)
  const sdks = useMemo(() => [...new Set(events.map((e) => e.sdk))].sort(), [events])
  const needle = query.trim().toLowerCase()
  const shown = useMemo(
    () =>
      events
        .map((e, i) => ({ e, i }))
        .filter(({ e }) => (!sdk || e.sdk === sdk) && (!needle || `${e.name} ${e.label ?? ''} ${JSON.stringify(e.properties)}`.toLowerCase().includes(needle)))
        .reverse(),
    [events, sdk, needle],
  )
  return (
    <div className="versions scroll">
      <div className="toolbar">
        <SessionPick value={session} onChange={setSession} />
        <select value={sdk} onChange={(e) => setSdk(e.target.value)}>
          <option value="">All SDKs ({events.length})</option>
          {sdks.map((s) => (
            <option key={s} value={s}>
              {s} ({events.filter((e) => e.sdk === s).length})
            </option>
          ))}
        </select>
        <input placeholder="Filter by name or property" value={query} onChange={(e) => setQuery(e.target.value)} />
      </div>
      {events.length === 0 && (
        <div className="empty">Analytics events from Firebase / GA4, AppsFlyer, Adjust and Amplitude show here as the app sends them.</div>
      )}
      {shown.length > 0 && (
        <table className="sdk-table">
          <thead>
            <tr>
              <th>Time</th>
              <th>SDK</th>
              <th>Event</th>
              <th>Properties</th>
            </tr>
          </thead>
          <tbody>
            {shown.map(({ e, i }) => (
              <EventRow key={i} event={e} open={open === i} onToggle={() => setOpen(open === i ? null : i)} />
            ))}
          </tbody>
        </table>
      )}
    </div>
  )
}

function EventRow({ event: e, open, onToggle }: { event: SdkEvent; open: boolean; onToggle: () => void }) {
  const props = Object.entries(e.properties)
  return (
    <>
      <tr className="sdk-row" onClick={onToggle}>
        <td className="mono">{clock(e.at)}</td>
        <td>{e.sdk}</td>
        <td>
          <b>{e.label ?? e.name}</b>
          {e.label && <span className="muted mono"> {e.name}</span>}
          {e.note && <div className="muted">{e.note}</div>}
        </td>
        <td className="mono muted">
          {props
            .slice(0, 4)
            .map(([k, v]) => `${k}=${valueText(v)}`)
            .join('  ')
            .slice(0, 160)}
          {props.length > 4 ? `  +${props.length - 4}` : ''}
        </td>
      </tr>
      {open && (
        <tr>
          <td colSpan={4}>
            <PropTable title="Properties" props={e.properties} />
            {e.userProperties && <PropTable title="User properties" props={e.userProperties} />}
            <div className="muted mono">
              {e.app ? `${e.app} · ` : ''}request {e.exchangeId}
            </div>
          </td>
        </tr>
      )}
    </>
  )
}

function PropTable({ title, props }: { title: string; props: Record<string, unknown> }) {
  const rows = Object.entries(props)
  return (
    <>
      <div className="muted">{title}</div>
      {rows.length === 0 ? (
        <div className="muted">none</div>
      ) : (
        <table className="headers">
          <tbody>
            {rows.map(([k, v]) => (
              <tr key={k}>
                <td>{k}</td>
                <td>{valueText(v)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  )
}

const NO_CONFIG: ConfigView = { values: [], experiments: [], fetches: [] }

/** Remote-config values (latest per key), experiment and rollout assignments, and the fetches they came from. */
export function RemoteConfig({ requestCount }: { requestCount: number }) {
  const [session, setSession] = useState('')
  const [query, setQuery] = useState('')
  const view = useDecoded<ConfigView>((s) => window.api.remoteConfig(s), NO_CONFIG, session, requestCount)
  const needle = query.trim().toLowerCase()
  const values = view.values.filter((v) => !needle || `${v.key} ${v.value}`.toLowerCase().includes(needle))
  return (
    <div className="versions scroll">
      <div className="toolbar">
        <SessionPick value={session} onChange={setSession} />
        <input placeholder="Filter keys and values" value={query} onChange={(e) => setQuery(e.target.value)} />
      </div>
      {view.fetches.length === 0 && (
        <div className="empty">Firebase Remote Config and Amplitude Experiment values show here after the app fetches them. Clear the app's data first to see a full fetch.</div>
      )}
      {view.experiments.length > 0 && (
        <>
          <h3>Experiments and variants</h3>
          <table className="sdk-table">
            <thead>
              <tr>
                <th>Source</th>
                <th>Kind</th>
                <th>Id</th>
                <th>Variant</th>
                <th>Keys</th>
              </tr>
            </thead>
            <tbody>
              {view.experiments.map((x) => (
                <tr key={`${x.source}/${x.kind}/${x.id}/${x.variant}`}>
                  <td>{x.source}</td>
                  <td>{x.kind}</td>
                  <td className="mono">{x.id}</td>
                  <td className="mono">{x.variant}</td>
                  <td className="mono muted">{x.keys?.join(', ') ?? (x.startedAt ? `since ${x.startedAt}` : '')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      {view.values.length > 0 && (
        <>
          <h3>Values ({values.length})</h3>
          <table className="sdk-table">
            <thead>
              <tr>
                <th>Source</th>
                <th>Key</th>
                <th>Value</th>
                <th>Fetched</th>
              </tr>
            </thead>
            <tbody>
              {values.map((v) => (
                <tr key={`${v.source}/${v.key}`}>
                  <td>{v.source}</td>
                  <td className="mono">{v.key}</td>
                  <td className="mono sdk-value">{v.value}</td>
                  <td className="mono muted">{clock(v.at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      {view.fetches.length > 0 && (
        <details>
          <summary>Fetches ({view.fetches.length})</summary>
          <table className="sdk-table">
            <tbody>
              {view.fetches.map((f) => (
                <tr key={f.exchangeId}>
                  <td className="mono">{clock(f.at)}</td>
                  <td>{f.source}</td>
                  <td>{f.state ?? ''}</td>
                  <td>{f.keys} keys</td>
                  <td className="muted">{f.note ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}
    </div>
  )
}
