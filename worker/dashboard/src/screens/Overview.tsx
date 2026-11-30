import { useState } from 'react'
import { api, type FeedChange, type WatchSummary } from '../api'
import { ago, dayHeading, stamp } from '../format'
import { ChangeDiff } from '../ledger'
import { Link, useNow } from '../router'
import { changesPath, watchPath } from '../routes'
import { ScreenHead } from '../shell'
import { Empty, Figure, Region, Status, useResource } from '../ui'
import { attentionOf } from './Watches'

export const DESKTOP_DOWNLOAD = 'https://github.com/kwiktwik/sideglass/releases'

/** How a watch gets added: from the desktop app. The empty Watches state and Add a watch both say it. */
export const ADD_STEPS = ['Open Sideglass on your computer and use the app on the phone.', 'Click the request you care about, then Watch….', 'It shows up here and runs in the cloud from then on.']

export function AddWatch({ title = 'No watches yet', tight }: { title?: string; tight?: boolean }) {
  return (
    <Empty
      title={title}
      tight={tight}
      steps={ADD_STEPS}
      action={
        <a className="btn btn-ink" href={DESKTOP_DOWNLOAD}>
          Get the desktop app
        </a>
      }
    >
      A watch re-sends one API your app calls and tells you when the answer changes. You add one from the desktop app.
    </Empty>
  )
}

export function Overview() {
  const [overview, reloadOverview] = useResource(api.overview, [])
  const [feed, reloadFeed] = useResource(() => api.feed({ limit: 20 }), [])
  const [board, reloadBoard] = useResource(api.board, [])
  const [adding, setAdding] = useState(false)
  const now = useNow()

  return (
    <>
      <ScreenHead
        title="Overview"
        lede="What changed in the APIs you watch."
        actions={
          <button type="button" className="btn btn-ink" aria-expanded={adding} onClick={() => setAdding(!adding)}>
            Add a watch
          </button>
        }
      />
      {adding ? <AddWatch title="Add a watch" tight /> : null}

      <Region resource={overview} retry={reloadOverview} what="the figures" rows={1} columns={['APIs watched', 'Changes in the last 7 days', 'Need your attention']}>
        {(data) => (
          <dl className="figs" aria-label="This week">
            <Figure value={data.watches.total} label="APIs watched" />
            <Figure value={data.changes.week} label="Changes in the last 7 days" />
            <Figure value={board.state === 'ready' ? attentionOf(board.data.watches).length : data.watches.failing + data.watches.paused} label="Need your attention" />
          </dl>
        )}
      </Region>

      <div className="cols">
        <section aria-labelledby="recent">
          <div className="head" style={{ marginBottom: 'var(--space-sm)' }}>
            <h2 id="recent">Recent changes</h2>
            <Link to={changesPath()} className="label">
              All changes
            </Link>
          </div>
          <Region resource={feed} retry={reloadFeed} what="the recent changes" rows={5} columns={['When', 'API', 'What changed']}>
            {(data) =>
              data.changes.length ? (
                <RecentTable changes={data.changes.slice(0, 5)} now={now} />
              ) : (
                <Empty title="No changes yet" tight action={<Link to="/dashboard/watches" className="btn btn-card">See your watches</Link>}>
                  When a watched response or a tracked app changes, it lands here, newest first.
                </Empty>
              )
            }
          </Region>
        </section>
        {feed.state === 'ready' ? <LatestSheet changes={feed.data.changes} now={now} /> : null}
      </div>

      <section aria-labelledby="attention">
        <h2 id="attention" style={{ marginBottom: 'var(--space-sm)' }}>
          Needs your attention
        </h2>
        <Region resource={board} retry={reloadBoard} what="your watches" rows={2} columns={['Watch', 'Status', 'Why', '']}>
          {(data) => <Attention watches={data.watches} />}
        </Region>
      </section>
    </>
  )
}

/** "09:30" today, "Yesterday", or the date, as the design's When column says it. */
export function whenLabel(at: number, now: number): string {
  const heading = dayHeading(at, now)
  return heading === 'Today' ? new Date(at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : heading
}

const target = (change: FeedChange) => (change.subject === 'watch' ? watchPath(change.subjectId) : changesPath('app', change.subjectId))

function RecentTable({ changes, now }: { changes: FeedChange[]; now: number }) {
  return (
    <table className="tbl tbl--stack">
      <thead>
        <tr>
          <th scope="col">When</th>
          <th scope="col">API</th>
          <th scope="col">What changed</th>
        </tr>
      </thead>
      <tbody>
        {changes.map((change) => (
          <tr key={change.id}>
            <td className="when">
              <time dateTime={new Date(change.at).toISOString()} title={stamp(change.at)}>
                {whenLabel(change.at, now)}
              </time>
            </td>
            <td>
              {change.name ? (
                <Link to={target(change)} className="name">
                  {change.name}
                </Link>
              ) : (
                <span className="name">Removed</span>
              )}
              {change.where ? <div className="code">{change.where}</div> : null}
            </td>
            <td className="wide">{change.summary}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

/** The signature: the newest response change as a sheet, Changed pressed in coral. */
function LatestSheet({ changes, now }: { changes: FeedChange[]; now: number }) {
  const latest = changes.find((change) => change.subject === 'watch' && (change.json?.length || change.lines?.length))
  if (!latest) return null
  return (
    <section className="sheet" aria-labelledby="latest">
      <div className="sheet-head">
        <div>
          <h2 id="latest">{latest.name ?? 'Removed'}</h2>
          {latest.where ? <div className="code">{latest.where}</div> : null}
        </div>
        <span className="stamp">Changed</span>
      </div>
      <ChangeDiff change={latest} />
      <div className="sheet-foot">
        <Link to={watchPath(latest.subjectId)}>Open the full diff</Link> <span className="sub">{ago(latest.at, now)}</span>
      </div>
    </section>
  )
}

function Attention({ watches }: { watches: WatchSummary[] }) {
  if (!watches.length) return <AddWatch tight />
  const rows = attentionOf(watches)
  if (!rows.length) return <p className="sub">Nothing needs you. Every watch answered on its last check.</p>
  return (
    <table className="tbl tbl--stack">
      <tbody>
        {rows.map(({ watch, status, why, action }) => (
          <tr key={watch.id}>
            <td style={{ width: '30%' }}>
              <b>{watch.name}</b>
              <div className="code">
                {watch.method} {watch.url.replace(/^https?:\/\//, '')}
              </div>
            </td>
            <td>
              <Status bad={status !== 'Noisy'}>{status}</Status>
            </td>
            <td className="wide">{why}</td>
            <td className="end">
              <Link className="btn btn-card" to={watchPath(watch.id, action.tab)}>
                {action.label}
              </Link>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}
