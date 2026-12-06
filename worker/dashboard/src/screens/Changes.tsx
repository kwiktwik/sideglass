import { useEffect, useRef, useState } from 'react'
import { api, ApiError, type AppTimeline, type FeedChange } from '../api'
import { day, dayHeading, stamp } from '../format'
import { ChangeDiff, changeCounts, Counts } from '../ledger'
import { Link, setQuery, useNow, useQueryParam } from '../router'
import { appPath, watchPath } from '../routes'
import { uiChangePath } from '../ui-compare'
import { ScreenHead } from '../shell'
import { Empty, Failure, Groove, Region, Skeleton, useResource } from '../ui'

type Subject = 'all' | 'watch' | 'app'
const DAY = 86_400_000

/** The day group a change sits under: Today, Yesterday, Earlier this week, then the date. */
export function groupHeading(at: number, now: number): string {
  const heading = dayHeading(at, now)
  if (heading === 'Today' || heading === 'Yesterday') return heading
  return now - at < 7 * DAY ? 'Earlier this week' : day(at)
}

/** Inside a group: the time today and yesterday, the weekday earlier this week, else nothing (the heading is the date). */
function whenIn(heading: string, at: number): string {
  if (heading === 'Today' || heading === 'Yesterday') return new Date(at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
  if (heading === 'Earlier this week') return new Date(at).toLocaleDateString('en-GB', { weekday: 'short' })
  return new Date(at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
}

function kindOf(change: FeedChange): { label: string; bad?: boolean } {
  if (change.subject === 'app') return { label: 'App update' }
  if (change.type === 'ignore-suggestion') return { label: 'Noise' }
  return { label: 'API response' }
}

/** Everything that changed in the workspace's watched APIs and tracked apps, newest first, grouped by day. */
export function Changes() {
  const [subjectParam] = useQueryParam('subject', 'all')
  const [id] = useQueryParam('id')
  const subject: Subject = subjectParam === 'watch' || subjectParam === 'app' ? subjectParam : 'all'
  const filter = subject === 'all' ? {} : { subject, id: id || undefined }
  const [first, reload] = useResource(() => api.feed(filter), [subject, id])
  const [more, setMore] = useState<{ changes: FeedChange[]; next: string | null; loading: boolean; error: ApiError | null }>({ changes: [], next: null, loading: false, error: null })
  const [openId, setOpenId] = useQueryParam('open')
  const now = useNow()
  // The filter the older pages belong to. A page that comes back after the filter changed is dropped.
  const filterKey = `${subject}:${id}`
  const current = useRef(filterKey)
  current.current = filterKey
  useEffect(() => setMore({ changes: [], next: null, loading: false, error: null }), [filterKey])

  const loadMore = async (before: string) => {
    const asked = filterKey
    setMore((state) => ({ ...state, loading: true, error: null }))
    try {
      const page = await api.feed({ ...filter, before })
      if (current.current !== asked) return
      setMore((state) => ({ changes: [...state.changes, ...page.changes], next: page.next, loading: false, error: null }))
    } catch (error) {
      if (current.current !== asked) return
      setMore((state) => ({ ...state, loading: false, error: error instanceof ApiError ? error : new ApiError(0, 'Something went wrong.', 'error') }))
    }
  }

  return (
    <>
      <ScreenHead
        title={subject === 'app' ? 'App updates' : 'Changes'}
        lede={subject === 'app' ? 'What changed in the Play listings of the apps you track, newest first.' : 'Everything that changed in your APIs and tracked apps, newest first.'}
      />
      <Groove<Subject>
        label="Show"
        value={subject}
        onChange={(value) => setQuery({ subject: value === 'all' ? '' : value, id: '', open: '' })}
        options={[
          { value: 'all', label: 'Everything' },
          { value: 'watch', label: 'API responses' },
          { value: 'app', label: 'App updates' },
        ]}
      />
      {subject === 'app' && id ? <AppHead id={id} /> : null}
      {subject === 'watch' && id && first.state === 'ready' ? (
        <p className="sub">
          Only {first.data.changes[0]?.name ?? 'this watch'}.{' '}
          <button type="button" className="btn btn-quiet" onClick={() => setQuery({ id: '', open: '' })}>
            Show every API
          </button>
        </p>
      ) : null}
      <Region resource={first} retry={reload} what="the changes" rows={6} columns={['When', 'Kind', 'API', 'What changed']}>
        {(page) => {
          const changes = [...page.changes, ...more.changes]
          const next = more.changes.length ? more.next : page.next
          if (!changes.length) {
            return (
              <Empty title={subject === 'app' ? 'No app updates yet' : subject === 'watch' ? 'No API changes yet' : 'No changes yet'} action={<Link to="/dashboard/watches" className="btn btn-card">See your watches</Link>}>
                A change shows here when a watched API answers differently, or a tracked app's Play listing moves. Your plan keeps them for its history days.
              </Empty>
            )
          }
          return (
            <>
              <Days changes={changes} now={now} openId={openId} setOpenId={setOpenId} />
              {more.error ? <Failure error={more.error} what="older changes" retry={() => next && loadMore(next)} /> : null}
              {more.loading ? <Skeleton rows={2} columns={['When', 'Kind', 'API', 'What changed']} label="Loading older changes" /> : null}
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
        }}
      </Region>
    </>
  )
}

function Days({ changes, now, openId, setOpenId }: { changes: FeedChange[]; now: number; openId: string; setOpenId: (id: string) => void }) {
  const groups: { heading: string; changes: FeedChange[] }[] = []
  for (const change of changes) {
    const heading = groupHeading(change.at, now)
    if (groups.at(-1)?.heading === heading) groups.at(-1)!.changes.push(change)
    else groups.push({ heading, changes: [change] })
  }
  return (
    <>
      {groups.map((group) => (
        <section key={group.heading} className="day" aria-label={group.heading}>
          <h2>{group.heading}</h2>
          <table className="tbl tbl--ruled tbl--days tbl--stack">
            <colgroup>
              <col className="col-when" />
              <col className="col-kind" />
              <col className="col-api" />
              <col />
            </colgroup>
            <tbody>
              {group.changes.map((change) => {
                const kind = kindOf(change)
                const open = openId === change.id
                const to = change.subject === 'watch' ? watchPath(change.subjectId) : appPath(change.subjectId)
                const counts = changeCounts(change)
                return (
                  <tr key={change.id}>
                    <td className="when">
                      <time dateTime={new Date(change.at).toISOString()} title={stamp(change.at)}>
                        {whenIn(group.heading, change.at)}
                      </time>
                    </td>
                    <td className={`kind${kind.bad ? ' kind-bad' : ''}`} data-label="Kind">
                      {kind.label}
                    </td>
                    <td data-label="API">
                      {change.name ? (
                        <Link className="name" to={to}>
                          {change.name}
                        </Link>
                      ) : (
                        <span className="name">Removed</span>
                      )}
                      {change.where ? <div className="code">{change.where}</div> : null}
                    </td>
                    <td className="wide">
                      {change.summary}{' '}
                      {change.severity && change.severity !== 'normal' ? <span className={`sev sev-${change.severity}`}>{change.severity}</span> : null}{' '}
                      {uiChangePath(change) ? (
                        <Link className="btn btn-quiet" to={uiChangePath(change)!}>
                          Compare the screens
                        </Link>
                      ) : null}{' '}
                      {hasDetail(change) ? (
                        <button type="button" className="btn btn-quiet" aria-expanded={open} onClick={() => setOpenId(open ? '' : change.id)}>
                          {open ? 'Hide' : 'Show the change'}
                        </button>
                      ) : null}
                      {open ? (
                        <div className="sheet">
                          {counts ? (
                            <div className="sheet-head">
                              <Counts {...counts} />
                              <span className="stamp">Changed</span>
                            </div>
                          ) : null}
                          <ChangeDiff change={change} />
                        </div>
                      ) : null}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </section>
      ))}
    </>
  )
}

const hasDetail = (change: FeedChange) => (change.subject === 'watch' ? change.type !== 'ignore-suggestion' && Boolean(change.json?.length || change.lines?.length) : change.before !== undefined || change.after !== undefined)

/** A tracked app's listing and its versions, above its updates: what older `changes?subject=app&id=` links open. Its page has the rest. */
function AppHead({ id }: { id: string }) {
  const [timeline, reload] = useResource(() => api.app(id), [id])
  return (
    <Region resource={timeline} retry={reload} what="this app" rows={1}>
      {(data: AppTimeline) => (
        <div className="app-head">
          <div>
            <h2 className="num">{data.app.packageName}</h2>
            <p className="sub">
              {data.app.paused ? `Paused. ${data.app.pauseReason ?? ''}` : data.app.lastFetchedAt ? `Listing checked ${day(data.app.lastFetchedAt)}.` : 'Not checked yet.'} <a href={data.app.playUrl}>Google Play listing</a>{' '}
              <Link to={appPath(data.app.id)}>Open the app's page</Link>{' '}
              <button type="button" className="btn btn-quiet" onClick={() => setQuery({ id: '', open: '' })}>
                Show every app
              </button>
            </p>
            {data.app.lastError ? <p className="err">The last check failed: {data.app.lastError}</p> : null}
          </div>
          {data.snapshots.length ? (
            <dl className="versions">
              {data.snapshots
                .filter((snapshot, index, all) => index === 0 || all[index - 1].listing.version !== snapshot.listing.version)
                .slice(0, 6)
                .map((snapshot) => (
                  <div key={snapshot.id}>
                    <dt className="num">{snapshot.listing.version}</dt>
                    <dd>{day(snapshot.fetchedAt)}</dd>
                  </div>
                ))}
            </dl>
          ) : null}
        </div>
      )}
    </Region>
  )
}
