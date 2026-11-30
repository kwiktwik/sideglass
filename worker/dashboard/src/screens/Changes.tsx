import { useEffect, useState } from 'react'
import { api, ApiError, type AppTimeline, type FeedChange } from '../api'
import { ago, day, dayHeading, stamp } from '../format'
import { ChangeDetail } from '../ledger'
import { Link, setQuery, useNow, useQueryParam } from '../router'
import { changesPath, watchPath } from '../routes'
import { ScreenHead } from '../shell'
import { Empty, Failure, Groove, Panel, Region, Skeleton, useResource } from '../ui'

type Subject = 'all' | 'watch' | 'app'

/** Every change the workspace's watches and tracked apps found, newest first, grouped by day. */
export function Changes() {
  const [subjectParam] = useQueryParam('subject', 'all')
  const [id] = useQueryParam('id')
  const subject: Subject = subjectParam === 'watch' || subjectParam === 'app' ? subjectParam : 'all'
  const filter = subject === 'all' ? {} : { subject, id: id || undefined }
  const [first, reload] = useResource(() => api.feed(filter), [subject, id])
  const [more, setMore] = useState<{ changes: FeedChange[]; next: string | null; loading: boolean; error: ApiError | null }>({ changes: [], next: null, loading: false, error: null })
  const [openId, setOpenId] = useQueryParam('open')
  const now = useNow()
  useEffect(() => setMore({ changes: [], next: null, loading: false, error: null }), [subject, id])

  const loadMore = async (before: string) => {
    setMore((current) => ({ ...current, loading: true, error: null }))
    try {
      const page = await api.feed({ ...filter, before })
      setMore((current) => ({ changes: [...current.changes, ...page.changes], next: page.next, loading: false, error: null }))
    } catch (error) {
      setMore((current) => ({ ...current, loading: false, error: error instanceof ApiError ? error : new ApiError(0, 'Something went wrong.', 'error') }))
    }
  }

  return (
    <>
      <ScreenHead title="Changes" lede="What changed in the responses you watch and the apps you track." />
      {subject === 'app' && id ? <AppHeader id={id} /> : null}
      <Panel flush>
        <div className="toolbar">
          <Groove<Subject>
            label="Show changes from"
            value={subject}
            onChange={(value) => setQuery({ subject: value === 'all' ? '' : value, id: '', open: '' })}
            options={[
              { value: 'all', label: 'Everything' },
              { value: 'watch', label: 'Watches' },
              { value: 'app', label: 'Apps' },
            ]}
          />
          {id && first.state === 'ready' ? (
            <p className="filter-chip">
              Only {first.data.changes[0]?.name ?? 'this one'}{' '}
              <button type="button" className="btn btn--quiet" onClick={() => setQuery({ id: '', open: '' })}>
                Show all {subject === 'app' ? 'apps' : 'watches'}
              </button>
            </p>
          ) : null}
        </div>
        <Region resource={first} retry={reload} what="the changes" rows={6}>
          {(page) => {
            const changes = [...page.changes, ...more.changes]
            const next = more.changes.length ? more.next : page.next
            if (!changes.length) {
              return (
                <Empty title={subject === 'app' ? 'No app changes yet' : subject === 'watch' ? 'No watch changes yet' : 'No changes yet'} action={<Link to="/dashboard/watches" className="btn btn--card">See your watches</Link>}>
                  A change shows here when a watched response answers differently, or a tracked app's listing moves. Your plan keeps them for its history days.
                </Empty>
              )
            }
            return (
              <>
                <Feed changes={changes} now={now} openId={openId} setOpenId={setOpenId} />
                <div className="more">
                  {more.error ? <Failure error={more.error} what="more changes" retry={() => next && loadMore(next)} /> : null}
                  {more.loading ? <Skeleton rows={2} label="Loading more changes" /> : null}
                  {next && !more.loading && !more.error ? (
                    <button type="button" className="btn btn--card" onClick={() => loadMore(next)}>
                      Show older changes
                    </button>
                  ) : null}
                  {!next ? <p className="muted">That is everything your plan keeps.</p> : null}
                </div>
              </>
            )
          }}
        </Region>
      </Panel>
    </>
  )
}

function Feed({ changes, now, openId, setOpenId }: { changes: FeedChange[]; now: number; openId: string; setOpenId: (id: string) => void }) {
  const groups: { heading: string; changes: FeedChange[] }[] = []
  for (const change of changes) {
    const heading = dayHeading(change.at, now)
    if (groups.at(-1)?.heading === heading) groups.at(-1)!.changes.push(change)
    else groups.push({ heading, changes: [change] })
  }
  return (
    <div className="feed">
      {groups.map((group) => (
        <section key={group.heading} className="feed-day" aria-label={group.heading}>
          <h2 className="feed-heading">{group.heading}</h2>
          <ul className="rows">
            {group.changes.map((change) => {
              const open = openId === change.id
              const to = change.subject === 'watch' ? watchPath(change.subjectId) : changesPath('app', change.subjectId)
              return (
                <li key={change.id} className={`row row--stack${open ? ' row--open' : ''}`}>
                  <div className="row-line">
                    <button type="button" className="row-toggle" aria-expanded={open} onClick={() => setOpenId(open ? '' : change.id)}>
                      <span className="row-title">{change.summary}</span>
                      <span className="muted row-sub">
                        {change.subject === 'watch' ? 'Watch' : 'App'} {change.name ?? '(removed)'}
                      </span>
                    </button>
                    <time className="muted fig" dateTime={new Date(change.at).toISOString()} title={stamp(change.at)}>
                      {ago(change.at, now)}
                    </time>
                  </div>
                  {open ? (
                    <div className="row-detail">
                      <ChangeDetail change={change} />
                      {change.name ? (
                        <Link to={to} className="btn btn--quiet">
                          Open {change.subject === 'watch' ? 'the watch' : 'only this app'}
                        </Link>
                      ) : null}
                    </div>
                  ) : null}
                </li>
              )
            })}
          </ul>
        </section>
      ))}
    </div>
  )
}

/** A tracked app's listing and its versions, above its changes. This is where /dashboard/apps/:id lands. */
function AppHeader({ id }: { id: string }) {
  const [timeline, reload] = useResource(() => api.app(id), [id])
  return (
    <Panel>
      <Region resource={timeline} retry={reload} what="this app" rows={2}>
        {(data: AppTimeline) => (
          <div className="app-head">
            <div>
              <h2 className="fig">{data.app.packageName}</h2>
              <p className="muted">
                {data.app.paused ? `Paused. ${data.app.pauseReason ?? ''}` : data.app.lastFetchedAt ? `Listing checked ${day(data.app.lastFetchedAt)}.` : 'Not checked yet.'}{' '}
                <a href={data.app.playUrl}>Google Play listing</a>
              </p>
              {data.app.lastError ? <p className="error">The last check failed: {data.app.lastError}</p> : null}
            </div>
            {data.snapshots.length ? (
              <dl className="versions">
                {data.snapshots.filter((snapshot, index, all) => index === 0 || all[index - 1].listing.version !== snapshot.listing.version).slice(0, 6).map((snapshot) => (
                  <div key={snapshot.id}>
                    <dt className="fig">{snapshot.listing.version}</dt>
                    <dd className="muted">{day(snapshot.fetchedAt)}</dd>
                  </div>
                ))}
              </dl>
            ) : null}
          </div>
        )}
      </Region>
    </Panel>
  )
}
