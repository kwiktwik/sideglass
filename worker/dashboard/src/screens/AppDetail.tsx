import { useEffect, useRef, useState } from 'react'
import { api, ApiError, type AppTimeline, type TimelineEntry, type TimelineShow } from '../api'
import { ago, day, stamp } from '../format'
import { ChangeDiff } from '../ledger'
import { Link, useNow, useQueryParam } from '../router'
import { watchPath } from '../routes'
import { ScreenHead } from '../shell'
import { releasedVersion, timelineBlocks } from '../timeline'
import { uiChangePath } from '../ui-compare'
import { UiTab } from './AppUi'
import { Empty, Failure, Groove, Notice, Region, Skeleton, Status, Tabs, useAction, useResource } from '../ui'

type Tab = 'timeline' | 'watches' | 'ui'
const TABS: { value: Tab; label: string }[] = [
  { value: 'timeline', label: 'Timeline' },
  { value: 'watches', label: 'Watches' },
  { value: 'ui', label: 'UI' },
]
const SHOWS: TimelineShow[] = ['all', 'app', 'api', 'high']

/** One tracked app: its listing, its builds and the APIs linked to it, on one timeline (KWIK-1292). */
export function AppDetail({ id }: { id: string }) {
  const [tabParam, setTab] = useQueryParam('tab', 'timeline')
  const [showParam, setShow] = useQueryParam('show', 'all')
  const tab: Tab = TABS.some((item) => item.value === tabParam) ? (tabParam as Tab) : 'timeline'
  const show: TimelineShow = SHOWS.includes(showParam as TimelineShow) ? (showParam as TimelineShow) : 'all'
  const [page, reload] = useResource(() => api.app(id, { show }), [id, show])
  const now = useNow()

  if (page.state !== 'ready') {
    return (
      <>
        <ScreenHead crumb={<Link to="/dashboard/apps">Apps</Link>} title="App" />
        <Region resource={page} retry={reload} what="this app" rows={4}>
          {() => null}
        </Region>
      </>
    )
  }
  const data = page.data
  const version = data.snapshots[0]?.listing.version ?? null

  return (
    <>
      <ScreenHead
        crumb={
          <>
            <Link to="/dashboard/apps">Apps</Link> / {data.app.packageName}
          </>
        }
        title={data.app.packageName}
        lede={
          <p>
            {version ? <span className="num">Version {version}</span> : 'Version not known yet'}.{' '}
            {data.app.paused ? `Paused. ${data.app.pauseReason ?? ''}` : data.app.lastFetchedAt ? <span title={stamp(data.app.lastFetchedAt)}>Listing checked {ago(data.app.lastFetchedAt, now)}.</span> : 'Listing not checked yet.'}{' '}
            <a href={data.app.playUrl}>Google Play listing</a>
          </p>
        }
      />
      {data.app.lastError ? <Notice tone="error">The last listing check failed: {data.app.lastError}</Notice> : null}
      <Tabs label="App views" value={tab} tabs={TABS} onChange={(value) => setTab(value, { push: true })} />
      <div id={`panel-${tab}`} role="tabpanel" aria-labelledby={`tab-${tab}`}>
        {tab === 'timeline' ? (
          <>
            <Groove<TimelineShow>
              label="Show"
              value={show}
              onChange={setShow}
              options={[
                { value: 'all', label: 'Everything' },
                { value: 'app', label: 'App only' },
                { value: 'api', label: 'API only' },
                { value: 'high', label: 'High only' },
              ]}
            />
            <Timeline key={`${id}:${show}`} id={id} show={show} first={data.timeline} packageName={data.app.packageName} now={now} />
          </>
        ) : tab === 'ui' ? (
          <UiTab packageName={data.app.packageName} />
        ) : (
          <WatchesTab data={data} reload={reload} />
        )}
      </div>
    </>
  )
}

function Timeline({ id, show, first, packageName, now }: { id: string; show: TimelineShow; first: AppTimeline['timeline']; packageName: string; now: number }) {
  const [more, setMore] = useState<{ entries: TimelineEntry[]; next: string | null; loading: boolean; error: ApiError | null }>({ entries: [], next: null, loading: false, error: null })
  const [openId, setOpenId] = useQueryParam('open')
  const live = useRef(true)
  useEffect(() => () => void (live.current = false), [])
  const entries = [...first.entries, ...more.entries]
  const next = more.entries.length ? more.next : first.next

  const loadMore = async (before: string) => {
    setMore((state) => ({ ...state, loading: true, error: null }))
    try {
      const page = await api.app(id, { show, before })
      if (live.current) setMore((state) => ({ entries: [...state.entries, ...page.timeline.entries], next: page.timeline.next, loading: false, error: null }))
    } catch (error) {
      if (live.current) setMore((state) => ({ ...state, loading: false, error: error instanceof ApiError ? error : new ApiError(0, 'Something went wrong.', 'error') }))
    }
  }

  if (!entries.length) {
    return (
      <Empty title={show === 'all' ? 'Nothing changed yet' : 'Nothing matches this filter'} tight>
        The Play listing's changes, the builds you analyse in the desktop app, and the answers of the watches linked to {packageName} show here, newest first.
      </Empty>
    )
  }
  return (
    <>
      <ol className="timeline" aria-label={`What changed in ${packageName}`}>
        {timelineBlocks(entries).map((block) =>
          block.kind === 'release' ? (
            <li key={block.release.id} className="release">
              <div className="release-head">
                <span className="stamp">Release</span>
                <strong className="num">
                  {packageName} {releasedVersion(block.release)}
                </strong>
                <time className="sub" dateTime={new Date(block.release.at).toISOString()} title={stamp(block.release.at)}>
                  {day(block.release.at)}
                </time>
              </div>
              {block.release.analysed === false ? (
                <p className="note">Analyse {releasedVersion(block.release)} in the desktop app to see what changed in the build.</p>
              ) : null}
              {block.under.length ? (
                <ul className="timeline-under">
                  {block.under.map((entry) => (
                    <Entry key={entry.id} entry={entry} now={now} openId={openId} setOpenId={setOpenId} />
                  ))}
                </ul>
              ) : null}
            </li>
          ) : (
            <Entry key={block.change.id} entry={block.change} now={now} openId={openId} setOpenId={setOpenId} packageName={packageName} />
          ),
        )}
      </ol>
      {more.error ? <Failure error={more.error} what="older changes" retry={() => next && loadMore(next)} /> : null}
      {more.loading ? <Skeleton rows={2} columns={['When', 'What changed']} label="Loading older changes" /> : null}
      <div className="more">
        {next && !more.loading && !more.error ? (
          <button type="button" className="btn btn-card" onClick={() => loadMore(next)}>
            Show older changes
          </button>
        ) : null}
        {!next ? <p className="sub">That is everything your plan keeps.</p> : null}
      </div>
    </>
  )
}

/** One change: when, what (an API answer links to its watch), how much it matters, and its diff on demand. */
function Entry({ entry, now, openId, setOpenId, packageName }: { entry: TimelineEntry; now: number; openId: string; setOpenId: (id: string) => void; packageName?: string }) {
  const open = openId === entry.id
  const ui = uiChangePath(entry)
  const detail = entry.subject === 'watch' ? Boolean(entry.json?.length || entry.lines?.length) : entry.before !== undefined || entry.after !== undefined
  return (
    <li className="entry">
      <time className="when" dateTime={new Date(entry.at).toISOString()} title={stamp(entry.at)}>
        {ago(entry.at, now)}
      </time>
      <div>
        <span className="kind">{entry.subject === 'watch' ? 'API' : 'App'}</span>{' '}
        {entry.subject === 'watch' && entry.name ? (
          <Link className="name" to={watchPath(entry.subjectId)}>
            {entry.name}
          </Link>
        ) : null}{' '}
        {entry.summary} {entry.severity && entry.severity !== 'normal' ? <span className={`sev sev-${entry.severity}`}>{entry.severity}</span> : null}
        {/* A change whose release is on another page, or past the plan's history, still says which one. */}
        {packageName && entry.release ? (
          <span className="sub">
            {' '}
            after {packageName} {entry.release.version}
          </span>
        ) : null}{' '}
        {ui ? (
          <Link className="btn btn-quiet" to={ui}>
            Compare the screens
          </Link>
        ) : null}{' '}
        {detail && entry.type !== 'ignore-suggestion' ? (
          <button type="button" className="btn btn-quiet" aria-expanded={open} onClick={() => setOpenId(open ? '' : entry.id)}>
            {open ? 'Hide' : 'Show the change'}
          </button>
        ) : null}
        {open ? (
          <div className="sheet">
            <ChangeDiff change={entry} />
          </div>
        ) : null}
      </div>
    </li>
  )
}

/** The watches linked to the app, with unlink, and the ones that look like they belong to it, with link. */
function WatchesTab({ data, reload }: { data: AppTimeline; reload: () => void }) {
  const action = useAction()
  const now = useNow()
  const [notice, setNotice] = useState('')
  const set = (watchId: string, appId: string | null, message: string) =>
    action.run(async () => {
      await api.setWatchApp(watchId, appId)
      reload()
      setNotice(message)
    })
  return (
    <>
      {notice ? <Notice onClose={() => setNotice('')}>{notice}</Notice> : null}
      {action.error ? <Notice tone="error">{action.error}</Notice> : null}
      {data.watches.length ? (
        <div className="scroll">
          <table className="tbl tbl--stack">
            <thead>
              <tr>
                <th scope="col">Watch</th>
                <th scope="col">State</th>
                <th scope="col">Last change</th>
                <th scope="col">
                  <span className="visually-hidden">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {data.watches.map((watch) => (
                <tr key={watch.id}>
                  <td>
                    <Link className="name" to={watchPath(watch.id)}>
                      {watch.name}
                    </Link>
                    <div className="code">
                      {watch.method} {watch.url.replace(/^https?:\/\//, '')}
                    </div>
                  </td>
                  <td data-label="State">{watch.paused ? <Status bad>Paused</Status> : <Status>Active</Status>}</td>
                  <td data-label="Last change">
                    {watch.lastChange ? (
                      <>
                        {watch.lastChange.summary}
                        <div className="sub">
                          <time title={stamp(watch.lastChange.at)}>{ago(watch.lastChange.at, now)}</time>
                        </div>
                      </>
                    ) : (
                      <span className="sub">None yet</span>
                    )}
                  </td>
                  <td>
                    <button type="button" className="btn btn-quiet" disabled={action.busy} onClick={() => set(watch.id, null, `${watch.name} is no longer linked to ${data.app.packageName}.`)}>
                      Unlink
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <Empty title="No watches linked yet" tight>
          Link a watch to put its API changes on this app's timeline, marked with the release they came after. A watch made from a call the desktop app saw this app make is linked when it is created.
        </Empty>
      )}
      {data.suggestions.length ? (
        <section className="section" aria-labelledby="suggested-watches">
          <h2 id="suggested-watches">Looks like it belongs to {data.app.packageName}</h2>
          <p className="sub">These watches call a host the latest analysed build of this app calls. Nothing is linked until you say so.</p>
          <ul className="list">
            {data.suggestions.map((watch) => (
              <li key={watch.id} className="row">
                <Link className="name" to={watchPath(watch.id)}>
                  {watch.name}
                </Link>
                <span className="code">
                  {watch.method} {watch.url.replace(/^https?:\/\//, '')}
                </span>
                <button type="button" className="btn btn-card" disabled={action.busy} aria-busy={action.busy} onClick={() => set(watch.id, data.app.id, `${watch.name} is linked to ${data.app.packageName}.`)}>
                  Link
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </>
  )
}
