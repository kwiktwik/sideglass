import { api, type FeedChange, type Overview as OverviewData, type WatchSummary } from '../api'
import { ago, dayHeading, plural, runOutcome, stamp } from '../format'
import { ChangeDetail } from '../ledger'
import { Link, useNow } from '../router'
import { changesPath, watchPath } from '../routes'
import { ScreenHead } from '../shell'
import { Empty, Figure, Panel, Region, Tag, useResource } from '../ui'

export const DESKTOP_DOWNLOAD = 'https://github.com/kwiktwik/sideglass/releases'

export function Overview() {
  const [overview, reloadOverview] = useResource(api.overview, [])
  const [feed, reloadFeed] = useResource(() => api.feed({ limit: 6 }), [])
  const [board, reloadBoard] = useResource(api.board, [])
  const now = useNow()

  return (
    <>
      <ScreenHead title="Overview" lede="What your watches found, and what needs you." />
      <Panel title="Today and this week" labelledBy="figures">
        <Region resource={overview} retry={reloadOverview} what="the figures" rows={1}>
          {(data) => <Figures data={data} />}
        </Region>
      </Panel>
      <div className="split">
        <Panel title="Latest change" labelledBy="latest" action={<Link to={changesPath()}>All changes</Link>}>
          <Region resource={feed} retry={reloadFeed} what="the latest changes" rows={3}>
            {(data) =>
              data.changes.length ? (
                <LatestChange changes={data.changes} now={now} />
              ) : (
                <Empty title="No changes yet" action={<Link to="/dashboard/watches" className="btn btn--card">See your watches</Link>}>
                  When a watched response changes, its fields land here as a ledger: what each was and what it is now.
                </Empty>
              )
            }
          </Region>
        </Panel>
        <Panel title="Needs you" labelledBy="attention">
          <Region resource={board} retry={reloadBoard} what="your watches" rows={3}>
            {(data) => <Attention watches={data.watches} now={now} />}
          </Region>
        </Panel>
      </div>
    </>
  )
}

function Figures({ data }: { data: OverviewData }) {
  return (
    <dl className="figures">
      <Figure label="Active watches" value={data.watches.active} detail={data.watches.paused ? `${data.watches.paused} paused` : `of ${data.watches.total}`} />
      <Figure label="Failing on the last check" value={data.watches.failing} />
      <Figure label="Changes in 24 hours" value={data.changes.day} detail={`${data.changes.week} this week`} />
      <Figure label="Alerts sent in 24 hours" value={data.alerts.sentDay} detail={data.alerts.failing ? `${plural(data.alerts.failing, 'channel')} failing` : plural(data.alerts.channels, 'channel')} />
      <Figure label="Tracked apps" value={data.apps.total} detail={data.apps.paused ? `${data.apps.paused} paused` : undefined} />
    </dl>
  )
}

/** The signature: the newest change set as its ledger, the ones before it as lines under it. */
function LatestChange({ changes, now }: { changes: FeedChange[]; now: number }) {
  const [first, ...rest] = changes
  const to = (change: FeedChange) => (change.subject === 'watch' ? watchPath(change.subjectId) : changesPath('app', change.subjectId))
  return (
    <div className="latest">
      <article className="sheet-card">
        <header className="sheet-card-head">
          <div>
            <h3>
              <Link to={to(first)}>{first.name ?? 'Removed'}</Link>
            </h3>
            <p className="muted">{first.summary}</p>
          </div>
          <time className="muted" dateTime={new Date(first.at).toISOString()} title={stamp(first.at)}>
            {dayHeading(first.at, now) === 'Today' ? ago(first.at, now) : stamp(first.at)}
          </time>
        </header>
        <ChangeDetail change={first} />
      </article>
      {rest.length ? (
        <ul className="rows">
          {rest.map((change) => (
            <li key={change.id} className="row">
              <Link to={to(change)} className="row-main">
                <span className="row-title">{change.name ?? 'Removed'}</span>
                <span className="muted row-sub">{change.summary}</span>
              </Link>
              <time className="muted fig" dateTime={new Date(change.at).toISOString()} title={stamp(change.at)}>
                {ago(change.at, now)}
              </time>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

function Attention({ watches, now }: { watches: WatchSummary[]; now: number }) {
  if (!watches.length) {
    return (
      <Empty
        title="No watches yet"
        action={
          <a className="btn btn--ink" href={DESKTOP_DOWNLOAD}>
            Get the desktop app
          </a>
        }
      >
        In the desktop app, right-click a request and choose Watch. It is checked from Sideglass Cloud on your schedule.
      </Empty>
    )
  }
  const failing = watches.filter((watch) => runOutcome(watch.lastRun).tone === 'bad' && !watch.paused)
  const paused = watches.filter((watch) => watch.paused)
  if (!failing.length && !paused.length) {
    return (
      <div className="settled">
        <p className="settled-word">All clear</p>
        <p className="muted">{plural(watches.length, 'watch', 'watches')} answered on the last check.</p>
      </div>
    )
  }
  return (
    <ul className="rows">
      {failing.map((watch) => (
        <li key={watch.id} className="row">
          <Link to={watchPath(watch.id, 'history')} className="row-main">
            <span className="row-title">{watch.name}</span>
            <span className="muted row-sub">{watch.lastRun?.error ?? runOutcome(watch.lastRun).label}</span>
          </Link>
          <Tag tone="bad">{watch.lastRun ? ago(watch.lastRun.at, now) : 'Failing'}</Tag>
        </li>
      ))}
      {paused.map((watch) => (
        <li key={watch.id} className="row">
          <Link to={watchPath(watch.id)} className="row-main">
            <span className="row-title">{watch.name}</span>
            <span className="muted row-sub">{watch.pauseDetail ?? 'Paused'}</span>
          </Link>
          <Tag tone="paused">Paused</Tag>
        </li>
      ))}
    </ul>
  )
}
