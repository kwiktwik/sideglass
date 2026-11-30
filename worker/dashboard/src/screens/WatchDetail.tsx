import { useState } from 'react'
import { api, type Run, type Watch } from '../api'
import { ago, bytes, dayHeading, interval, runOutcome, stamp } from '../format'
import { Counts, jsonLines, RunDiffLines } from '../ledger'
import { Link, navigate, useNow, useQueryParam } from '../router'
import { changesPath } from '../routes'
import { ScreenHead } from '../shell'
import { ConfirmButton, Empty, Notice, Region, Tabs, useAction, useResource } from '../ui'
import { whenLabel } from './Overview'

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
  const now = useNow()

  if (watch.state !== 'ready') {
    return (
      <>
        <ScreenHead crumb={<Link to="/dashboard/watches">Watches</Link>} title="Watch" />
        <Region resource={watch} retry={reloadWatch} what="this watch" rows={3}>
          {() => null}
        </Region>
      </>
    )
  }
  const data = watch.data
  const canResume = data.paused && data.pauseReason !== 'plan' && data.pauseReason !== 'host' && data.pauseReason !== 'suspended'
  const runColumns = ['When', 'Status', 'Size', 'Result']

  return (
    <>
      <ScreenHead
        crumb={
          <>
            <Link to="/dashboard/watches">Watches</Link> / {data.name}
          </>
        }
        title={data.name}
        lede={
          <p>
            <span className="method">{data.method}</span>
            <span className="url">{data.url}</span>
          </p>
        }
        actions={
          canResume ? (
            <button type="button" className="btn btn-ink" aria-busy={resume.busy} disabled={resume.busy} onClick={() => resume.run(async () => setWatch(await api.resumeWatch(id)))}>
              Resume
            </button>
          ) : undefined
        }
      />
      {resume.error ? <Notice tone="error">{resume.error}</Notice> : null}
      <Facts watch={data} now={now} />
      {data.paused ? (
        <div className="notice notice-bad" role="status">
          <p>{data.pauseDetail ?? 'This watch is paused.'}</p>
        </div>
      ) : null}
      {data.suggestIgnoreKeys?.length && !data.paused ? (
        <div className="notice" role="status">
          <p>
            {data.suggestIgnoreKeys.join(', ')} changed in each of the last 3 checks, so it is probably noise. Ignore it from the desktop app, in the watch's settings.
          </p>
        </div>
      ) : null}
      <Tabs label="Watch views" value={tab} tabs={TABS} onChange={(value) => setTab(value, { push: true })} />
      <div id={`panel-${tab}`} role="tabpanel" aria-labelledby={`tab-${tab}`} >
        {tab === 'compare' ? (
          <Region resource={runs} retry={reloadRuns} what="the checks" rows={4}>
            {({ runs: list }) => <Compare runs={list} watch={data} now={now} />}
          </Region>
        ) : tab === 'history' ? (
          <Region resource={runs} retry={reloadRuns} what="the checks" rows={6} columns={runColumns}>
            {({ runs: list }) => <History runs={list} now={now} columns={runColumns} />}
          </Region>
        ) : (
          <RequestTab watch={data} />
        )}
      </div>
    </>
  )
}

/** Checks every, Calls from and Ignored fields. Calls from is Sideglass Cloud until KWIK-1130. */
function Facts({ watch, now }: { watch: Watch; now: number }) {
  const [callsFrom, setCallsFrom] = useState(false)
  return (
    <dl className="facts">
      <div>
        <dt>Checks every</dt>
        <dd>
          {interval(watch.everySeconds)}
          <p className="note">{watch.paused ? 'Paused' : watch.nextRunAt <= now ? 'Next check due now' : `Next check ${ago(watch.nextRunAt, now)}`}</p>
        </dd>
      </div>
      <div>
        <dt>Calls from</dt>
        <dd>
          Sideglass Cloud
          <button type="button" className="btn btn-quiet" aria-expanded={callsFrom} onClick={() => setCallsFrom(!callsFrom)}>
            Change
          </button>
          {callsFrom ? <p className="note">Sending a watch from your own machine or the phone's network is coming soon. For now every check runs from Sideglass Cloud.</p> : null}
        </dd>
      </div>
      <div>
        <dt>Ignored fields</dt>
        <dd>
          {watch.ignoreKeys.length ? (
            watch.ignoreKeys.map((key) => (
              <span key={key} className="key">
                {key}
              </span>
            ))
          ) : (
            <span className="sub">None</span>
          )}
        </dd>
      </div>
    </dl>
  )
}

/**
 * The newest change as a sheet. Picking any two snapshots needs stored snapshots (KWIK-1132); until then this
 * shows the diff the last changed check recorded, against the check before it, and no pickers.
 */
function Compare({ runs, watch, now }: { runs: Run[]; watch: Watch; now: number }) {
  const changed = runs.find((run) => run.diff)
  if (!changed) {
    return (
      <Empty title="No change found yet" tight action={<Link to={changesPath('watch', watch.id)} className="btn btn-card">See its change feed</Link>}>
        {runs.length ? `${runs.length} checks so far, each answered the same as the one before.` : `The first check is ${ago(watch.nextRunAt, now)}.`}
      </Empty>
    )
  }
  const previous = runs.slice(runs.indexOf(changed) + 1).find((run) => !run.error)
  const counts = changed.diff?.kind === 'json' ? jsonLines(changed.diff.changes) : null
  return (
    <section className="sheet" aria-labelledby="change">
      <div className="sheet-head">
        <div>
          <h2 id="change">{dayHeading(changed.at, now) === 'Today' ? `Changed today at ${whenLabel(changed.at, now)}` : `Changed ${stamp(changed.at)}`}</h2>
          <p className="sub">
            {previous ? `Against the check at ${stamp(previous.at)}.` : 'Against the check before it.'}
            {changed.status !== null && previous?.status === changed.status ? ` Status ${changed.status} both times.` : changed.status !== null ? ` Status ${changed.status}.` : ''}
          </p>
        </div>
        {counts ? <Counts {...counts} /> : null}
        <span className="stamp">Changed</span>
      </div>
      <RunDiffLines diff={changed.diff} />
    </section>
  )
}

function History({ runs, now, columns }: { runs: Run[]; now: number; columns: string[] }) {
  const [open, setOpen] = useState<string | null>(null)
  if (!runs.length) return <Empty title="No checks yet" tight>Checks show here once the watch has run. The history keeps as many days as your plan allows.</Empty>
  const shown = runs
  return (
    <table className="tbl tbl--stack">
      <thead>
        <tr>
          {columns.map((column) => (
            <th scope="col" key={column}>
              {column}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {shown.map((run, index) => {
          const outcome = runOutcome(run)
          const result = run.error ? `Error: ${run.error}` : outcome.tone === 'bad' ? 'Error' : run.diff ? 'Changed' : index === shown.length - 1 ? 'First check' : 'No change'
          return (
            <tr key={run.id}>
              <td className="num">
                <time dateTime={new Date(run.at).toISOString()} title={stamp(run.at)}>
                  {whenLabel(run.at, now)}
                </time>
              </td>
              <td className="num" data-label="Status">
                {run.status ?? '–'}
              </td>
              <td className="num" data-label="Size">
                {bytes(run.bytes)}
              </td>
              <td data-label="Result" className={`wide${outcome.tone === 'bad' ? ' err' : run.diff ? '' : ' sub'}`}>
                {run.diff ? (
                  <>
                    <button type="button" className="btn btn-quiet" aria-expanded={open === run.id} onClick={() => setOpen(open === run.id ? null : run.id)}>
                      {open === run.id ? 'Hide the change' : 'Changed'}
                    </button>
                    {open === run.id ? (
                      <div className="sheet">
                        <RunDiffLines diff={run.diff} />
                      </div>
                    ) : null}
                  </>
                ) : (
                  result
                )}
              </td>
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}

function RequestTab({ watch }: { watch: Watch }) {
  const remove = useAction()
  return (
    <section className="sheet" aria-label="Saved request">
      <div className="sheet-head">
        <p className="sub">Sent exactly as the app sent it. Cookies and tokens are encrypted; only a masked value shows.</p>
      </div>
      <div className="req">
        {watch.method} {watch.url}
        {watch.headers.map((header) => (
          <span key={header.name}>
            <br />
            {header.name}: {header.value}
          </span>
        ))}
      </div>
      <div className="sheet-head" style={{ borderBottom: 0, borderTop: '1px solid var(--color-rule)' }}>
        <div className="actions">
          <ConfirmButton
            label="Delete this watch"
            danger
            question={`Delete ${watch.name} and its history?`}
            confirmLabel="Delete"
            busy={remove.busy}
            onConfirm={() =>
              remove.run(async () => {
                await api.removeWatch(watch.id)
                navigate('/dashboard/watches')
              })
            }
          />
          {remove.error ? <p className="err">{remove.error}</p> : null}
        </div>
      </div>
    </section>
  )
}
