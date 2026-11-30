import { useState } from 'react'
import { api, type Run, type Watch } from '../api'
import { ago, bytes, every, runOutcome, stamp } from '../format'
import { RunLedger } from '../ledger'
import { Link, navigate, useNow, useQueryParam } from '../router'
import { changesPath } from '../routes'
import { ScreenHead } from '../shell'
import { ConfirmButton, Empty, Groove, Notice, Panel, Region, Tabs, Tag, useAction, useResource } from '../ui'

type Tab = 'compare' | 'history' | 'request'
const TABS: { value: Tab; label: string }[] = [
  { value: 'compare', label: 'Compare' },
  { value: 'history', label: 'History' },
  { value: 'request', label: 'Request' },
]

export function WatchDetail({ id }: { id: string }) {
  const [watch, reloadWatch, setWatch] = useResource(() => api.watch(id), [id])
  const [runs, reloadRuns] = useResource(() => api.runs(id), [id])
  const [tabParam, setTab] = useQueryParam('tab', 'compare')
  const tab: Tab = TABS.some((item) => item.value === tabParam) ? (tabParam as Tab) : 'compare'
  const resume = useAction()
  const remove = useAction()
  const now = useNow()

  if (watch.state !== 'ready') {
    return (
      <>
        <ScreenHead title="Watch" back={{ to: '/dashboard/watches', label: 'Watches' }} />
        <Panel>
          <Region resource={watch} retry={reloadWatch} what="this watch" rows={3}>
            {() => null}
          </Region>
        </Panel>
      </>
    )
  }
  const data = watch.data
  const canResume = data.paused && data.pauseReason !== 'plan' && data.pauseReason !== 'host' && data.pauseReason !== 'suspended'

  return (
    <>
      <ScreenHead
        back={{ to: '/dashboard/watches', label: 'Watches' }}
        title={data.name}
        lede={
          <span className="fig">
            {data.method} {data.url}
          </span>
        }
        actions={
          <>
            {canResume ? (
              <button type="button" className="btn btn--ink" aria-busy={resume.busy} disabled={resume.busy} onClick={() => resume.run(async () => setWatch(await api.resumeWatch(id)))}>
                Resume
              </button>
            ) : null}
            <ConfirmButton
              label="Delete watch"
              question={`Delete ${data.name} and its history?`}
              confirmLabel="Delete"
              busy={remove.busy}
              onConfirm={() =>
                remove.run(async () => {
                  await api.removeWatch(id)
                  navigate('/dashboard/watches?removed=1')
                })
              }
            />
          </>
        }
      />
      {resume.error ? <Notice tone="error">{resume.error}</Notice> : null}
      {remove.error ? <Notice tone="error">{remove.error}</Notice> : null}
      <div className="facts">
        <span>{data.paused ? <Tag tone="paused">Paused</Tag> : <Tag tone="ok">Active</Tag>}</span>
        <span className="muted">Runs {every(data.everySeconds)}</span>
        <span className="muted">{data.paused ? data.pauseDetail : data.nextRunAt <= now ? 'Next check due now' : `Next check ${ago(data.nextRunAt, now)}`}</span>
      </div>
      <Tabs label="Watch" value={tab} tabs={TABS} onChange={(value) => setTab(value, { push: true })} />
      <div id={`panel-${tab}`} role="tabpanel" aria-labelledby={`tab-${tab}`} className="tabpanel">
        {tab === 'compare' ? (
          <Panel>
            <Region resource={runs} retry={reloadRuns} what="the runs" rows={4}>
              {({ runs: list }) => <Compare runs={list} watch={data} now={now} />}
            </Region>
          </Panel>
        ) : tab === 'history' ? (
          <Panel flush>
            <Region resource={runs} retry={reloadRuns} what="the runs" rows={6}>
              {({ runs: list }) => <History runs={list} now={now} />}
            </Region>
          </Panel>
        ) : (
          <RequestTab watch={data} />
        )}
      </div>
    </>
  )
}

/**
 * The newest response change. Picking two snapshots to compare needs stored snapshots (KWIK-1132); until
 * then this shows the diff the last changed run recorded, and no pickers.
 */
function Compare({ runs, watch, now }: { runs: Run[]; watch: Watch; now: number }) {
  const changed = runs.find((run) => run.diff)
  if (!changed) {
    return (
      <Empty title="No change found yet" action={<Link to={changesPath('watch', watch.id)} className="btn btn--card">See its change feed</Link>}>
        {runs.length ? `${runs.length} checks so far, each answered the same as the one before.` : `The first check is ${ago(watch.nextRunAt, now)}.`}
      </Empty>
    )
  }
  const previous = runs.slice(runs.indexOf(changed) + 1).find((run) => !run.error)
  return (
    <article className="sheet-card">
      <header className="sheet-card-head">
        <div>
          <h2>Latest change</h2>
          <p className="muted">
            The check at {stamp(changed.at)}
            {previous ? ` against the one at ${stamp(previous.at)}` : ''}.
          </p>
        </div>
        <time className="muted" dateTime={new Date(changed.at).toISOString()}>
          {ago(changed.at, now)}
        </time>
      </header>
      <RunLedger diff={changed.diff} />
    </article>
  )
}

type RunFilter = 'all' | 'changed' | 'failed'

function History({ runs, now }: { runs: Run[]; now: number }) {
  const [filter, setFilter] = useQueryParam('runs', 'all')
  const [open, setOpen] = useState<string | null>(null)
  if (!runs.length) return <Empty title="No checks yet">Checks show here once the watch has run. The history keeps as many days as your plan allows.</Empty>
  const failed = (run: Run) => runOutcome(run).tone === 'bad'
  const shown = runs.filter((run) => filter === 'all' || (filter === 'changed' ? run.diff : failed(run)))
  return (
    <>
      <div className="toolbar">
        <Groove<RunFilter>
          label="Show"
          value={(['all', 'changed', 'failed'] as const).includes(filter as RunFilter) ? (filter as RunFilter) : 'all'}
          onChange={(value) => setFilter(value)}
          options={[
            { value: 'all', label: 'All', count: runs.length },
            { value: 'changed', label: 'Changed', count: runs.filter((run) => run.diff).length },
            { value: 'failed', label: 'Failed', count: runs.filter(failed).length },
          ]}
        />
      </div>
      {shown.length ? (
        <div className="table-wrap">
          <table className="table table--stack">
            <thead>
              <tr>
                <th scope="col">Checked</th>
                <th scope="col">Answer</th>
                <th scope="col" className="num">Size</th>
                <th scope="col">Change</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((run) => {
                const outcome = runOutcome(run)
                return (
                  <tr key={run.id}>
                    <th scope="row">
                      <time dateTime={new Date(run.at).toISOString()} title={stamp(run.at)}>
                        {ago(run.at, now)}
                      </time>
                    </th>
                    <td data-label="Answer" className={outcome.tone === 'bad' ? 'error' : undefined}>{run.error ?? outcome.label}</td>
                    <td className="num fig" data-label="Size">{bytes(run.bytes)}</td>
                    <td data-label="Change">
                      {run.diff ? (
                        <>
                          <button type="button" className="btn btn--quiet" aria-expanded={open === run.id} onClick={() => setOpen(open === run.id ? null : run.id)}>
                            {open === run.id ? 'Hide the change' : run.diff.kind === 'json' ? `${run.diff.changes.length} fields changed` : 'Text changed'}
                          </button>
                          {open === run.id ? <RunLedger diff={run.diff} /> : null}
                        </>
                      ) : (
                        <span className="muted">Same as before</span>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <Empty title="No check matches" action={<button type="button" className="btn btn--card" onClick={() => setFilter('all')}>Show all checks</button>} />
      )}
    </>
  )
}

function RequestTab({ watch }: { watch: Watch }) {
  const [changing, setChanging] = useState(false)
  return (
    <Panel>
      <dl className="pairs">
        <div>
          <dt>Request</dt>
          <dd className="fig">
            {watch.method} {watch.url}
          </dd>
        </div>
        <div>
          <dt>Calls from</dt>
          <dd>
            Sideglass Cloud{' '}
            <button type="button" className="btn btn--quiet" aria-expanded={changing} onClick={() => setChanging(!changing)}>
              Change
            </button>
            {changing ? <p className="muted note">Sending a watch from your own machine or a device is coming soon. For now every check runs from Sideglass Cloud.</p> : null}
          </dd>
        </div>
        <div>
          <dt>Schedule</dt>
          <dd>{every(watch.everySeconds)}</dd>
        </div>
        <div>
          <dt>Headers</dt>
          <dd>
            {watch.headers.length ? (
              <ul className="fig plain-list">
                {watch.headers.map((header) => (
                  <li key={header.name}>
                    {header.name}: {header.value}
                  </li>
                ))}
              </ul>
            ) : (
              <span className="muted">None</span>
            )}
            <p className="muted note">Cookies and tokens are stored encrypted and shown masked.</p>
          </dd>
        </div>
        <div>
          <dt>Ignored fields</dt>
          <dd>{watch.ignoreKeys.length ? <span className="fig">{watch.ignoreKeys.join(', ')}</span> : <span className="muted">None</span>}</dd>
        </div>
        {watch.suggestIgnoreKeys?.length ? (
          <div>
            <dt>Changes every time</dt>
            <dd>
              <span className="fig">{watch.suggestIgnoreKeys.join(', ')}</span>
              <p className="muted note">These fields changed on three checks in a row. Ignore them from the desktop app to stop the noise.</p>
            </dd>
          </div>
        ) : null}
        <div>
          <dt>Created</dt>
          <dd>{stamp(watch.createdAt)}</dd>
        </div>
      </dl>
    </Panel>
  )
}
