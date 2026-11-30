import { api, type WatchSummary } from '../api'
import { ago, every, runOutcome, stamp } from '../format'
import { Link, useNow, useQueryParam } from '../router'
import { watchPath } from '../routes'
import { ScreenHead } from '../shell'
import { Empty, Groove, Panel, Region, Tag, useResource } from '../ui'
import { DESKTOP_DOWNLOAD } from './Overview'

type Status = 'all' | 'active' | 'failing' | 'paused'

export function statusOf(watch: WatchSummary): Exclude<Status, 'all'> {
  if (watch.paused) return 'paused'
  return runOutcome(watch.lastRun).tone === 'bad' ? 'failing' : 'active'
}

export function Watches() {
  const [board, reload] = useResource(api.board, [])
  const [status, setStatus] = useQueryParam('status', 'all')
  const [query, setQuery] = useQueryParam('q')
  const now = useNow()

  return (
    <>
      <ScreenHead title="Watches" lede="Each saved request, how often Sideglass Cloud sends it, and what it answered last." />
      <Panel flush>
        <Region resource={board} retry={reload} what="your watches" rows={6}>
          {({ watches }) => {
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
                  In the desktop app, right-click a captured request and choose Watch. It shows up here and runs on your schedule.
                </Empty>
              )
            }
            const counts = { all: watches.length, active: 0, failing: 0, paused: 0 }
            for (const watch of watches) counts[statusOf(watch)]++
            const needle = query.trim().toLowerCase()
            const shown = watches.filter((watch) => (status === 'all' || statusOf(watch) === status) && (!needle || `${watch.name} ${watch.url}`.toLowerCase().includes(needle)))
            return (
              <>
                <div className="toolbar">
                  <Groove<Status>
                    label="Show"
                    value={(['all', 'active', 'failing', 'paused'] as const).includes(status as Status) ? (status as Status) : 'all'}
                    onChange={(value) => setStatus(value)}
                    options={[
                      { value: 'all', label: 'All', count: counts.all },
                      { value: 'active', label: 'Active', count: counts.active },
                      { value: 'failing', label: 'Failing', count: counts.failing },
                      { value: 'paused', label: 'Paused', count: counts.paused },
                    ]}
                  />
                  <label className="search">
                    <span className="visually-hidden">Find a watch</span>
                    <input className="input" type="search" placeholder="Find by name or URL" value={query} onChange={(event) => setQuery(event.target.value)} />
                  </label>
                </div>
                {shown.length ? (
                  <div className="table-wrap">
                    <table className="table table--stack">
                      <thead>
                        <tr>
                          <th scope="col">Watch</th>
                          <th scope="col">Last check</th>
                          <th scope="col">Last change</th>
                          <th scope="col">Runs</th>
                          <th scope="col">Status</th>
                        </tr>
                      </thead>
                      <tbody>
                        {shown.map((watch) => (
                          <WatchRow key={watch.id} watch={watch} now={now} />
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <Empty
                    title="No watch matches"
                    action={
                      <button
                        type="button"
                        className="btn btn--card"
                        onClick={() => {
                          setQuery('')
                          setStatus('all')
                        }}
                      >
                        Clear the filter
                      </button>
                    }
                  />
                )}
              </>
            )
          }}
        </Region>
      </Panel>
    </>
  )
}

function WatchRow({ watch, now }: { watch: WatchSummary; now: number }) {
  const outcome = runOutcome(watch.lastRun)
  const status = statusOf(watch)
  return (
    <tr>
      <th scope="row" className="cell-main">
        <Link to={watchPath(watch.id)} className="cell-title">
          {watch.name}
        </Link>
        <span className="fig cell-sub muted">
          {watch.method} {watch.url}
        </span>
      </th>
      <td data-label="Last check">
        {watch.lastRun ? (
          <time dateTime={new Date(watch.lastRun.at).toISOString()} title={stamp(watch.lastRun.at)}>
            {ago(watch.lastRun.at, now)}
          </time>
        ) : (
          <span className="muted">First check {ago(watch.nextRunAt, now)}</span>
        )}
        <span className={`cell-sub ${outcome.tone === 'bad' ? 'error' : 'muted'}`}>{watch.lastRun?.error ?? outcome.label}</span>
      </td>
      <td data-label="Last change">
        {watch.lastChangeAt ? (
          <time dateTime={new Date(watch.lastChangeAt).toISOString()} title={stamp(watch.lastChangeAt)}>
            {ago(watch.lastChangeAt, now)}
          </time>
        ) : (
          <span className="muted">None yet</span>
        )}
        <span className="cell-sub muted fig">{watch.changes} kept</span>
      </td>
      <td className="muted" data-label="Runs">{every(watch.everySeconds)}</td>
      <td data-label="Status">{status === 'paused' ? <Tag tone="paused">Paused</Tag> : status === 'failing' ? <Tag tone="bad">Failing</Tag> : <Tag tone="ok">Active</Tag>}</td>
    </tr>
  )
}
