import { useState } from 'react'
import { api, type Comparison, type Run, type Snapshot, type SnapshotList, type Watch, type WatchPage } from '../api'
import { ago, bytes, interval, runOutcome, stamp } from '../format'
import { Counts, jsonLines, RunDiffLines } from '../ledger'
import { Link, navigate, useNow, useQueryParam } from '../router'
import { appPath, changesPath } from '../routes'
import { RuleBlock } from '../rules'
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
            <button type="button" className="btn btn-ink" aria-busy={resume.busy} disabled={resume.busy} onClick={() => resume.run(async () => setWatch({ ...data, ...(await api.resumeWatch(id)) }))}>
              Resume
            </button>
          ) : undefined
        }
      />
      {resume.error ? <Notice tone="error">{resume.error}</Notice> : null}
      <Facts watch={data} now={now} />
      <WatchApp watch={data} onChange={setWatch} />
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
          <Compare watch={data} now={now} onBaseline={(baselineSnapshotId) => setWatch({ ...data, baselineSnapshotId })} />
        ) : tab === 'history' ? (
          <Region resource={runs} retry={reloadRuns} what="the checks" rows={6} columns={runColumns}>
            {({ runs: list }) => <History runs={list} now={now} columns={runColumns} />}
          </Region>
        ) : (
          <RequestTab watch={data} />
        )}
      </div>
      <WatchAlerts id={id} name={data.name} />
    </>
  )
}

/** The app this watch belongs to, or the one it looks like it belongs to: one click links it, never on its own (KWIK-1292). */
function WatchApp({ watch, onChange }: { watch: WatchPage; onChange: (next: WatchPage) => void }) {
  const link = useAction()
  const set = (appId: string | null) => link.run(async () => onChange(await api.setWatchApp(watch.id, appId)))
  if (watch.app) {
    return (
      <div className="status-line">
        <span>
          Part of <Link to={appPath(watch.app.id)}>{watch.app.packageName}</Link>: its changes sit on the app's timeline, marked with the release they came after.
        </span>
        <button type="button" className="btn btn-quiet" aria-busy={link.busy} disabled={link.busy} onClick={() => set(null)}>
          Unlink
        </button>
        {link.error ? <span className="err">{link.error}</span> : null}
      </div>
    )
  }
  if (!watch.suggestedApps.length) return null
  return (
    <div className="status-line">
      {watch.suggestedApps.map((app) => (
        <span key={app.id} className="row">
          <span>
            Looks like it belongs to <Link to={appPath(app.id)}>{app.packageName}</Link>.
          </span>
          <button type="button" className="btn btn-card" aria-busy={link.busy} disabled={link.busy} onClick={() => set(app.id)}>
            Link it
          </button>
        </span>
      ))}
      {link.error ? <span className="err">{link.error}</span> : null}
    </div>
  )
}

/** The same rule editor as the Alerts screen, for this watch only. */
function WatchAlerts({ id, name }: { id: string; name: string }) {
  const [view, reload, setView] = useResource(api.alerts, [])
  const [notice, setNotice] = useState('')
  const refresh = async (message: string) => {
    setView(await api.alerts())
    setNotice(message)
  }
  return (
    <section className="section" aria-labelledby="watch-alerts">
      <h2 id="watch-alerts">Alerts for this watch</h2>
      {notice ? <Notice onClose={() => setNotice('')}>{notice}</Notice> : null}
      <Region resource={view} retry={reload} what="the alert rule for this watch" rows={1} columns={['Rule', '']}>
        {(data) => {
          const rule = data.rules.find((item) => item.subject === 'watch' && item.subjectId === id) ?? null
          const seed = data.rules.find((item) => item.subject === 'watch' && item.subjectId === '*') ?? null
          return (
            <div className="rules">
              <RuleBlock title={name} subject="watch" subjectId={id} rule={rule} seed={seed} view={data} removable onChange={refresh} />
              <p className="sub">
                Channels and the default for every watch are on <Link to="/dashboard/alerts">Alerts</Link>.
              </p>
            </div>
          )
        }}
      </Region>
    </section>
  )
}

/** Checks every, Calls from and Ignored fields. Calls from is the worker's `callsFrom`; only the Cloud exit can be chosen so far. */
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
          {watch.callsFrom}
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
 * Two stored responses side by side (KWIK-1132): by default the baseline against the latest, with pickers for
 * any two, the fields that differ, and Set as baseline. Bodies come back with credentials masked.
 */
function Compare({ watch, now, onBaseline }: { watch: Watch; now: number; onBaseline: (snapshotId: string) => void }) {
  const [from, setFrom] = useQueryParam('from')
  const [to, setTo] = useQueryParam('to')
  const [list, reloadList] = useResource(() => api.snapshots(watch.id), [watch.id])
  const ready = list.state === 'ready' && list.data.snapshots.length > 0
  const [compared, reloadCompared] = useResource<Comparison | null>(() => (ready ? api.compare(watch.id, from, to) : Promise.resolve(null)), [watch.id, from, to, ready])
  const baseline = useAction()
  const [moved, setMoved] = useState(false)

  return (
    <Region resource={list} retry={reloadList} what="the stored responses" rows={4}>
      {(snapshots) =>
        !snapshots.snapshots.length ? (
          <Empty title="No responses stored yet" tight action={<Link to={changesPath('watch', watch.id)} className="btn btn-card">See its change feed</Link>}>
            {watch.paused ? 'The watch is paused. Its first check after resuming saves the baseline.' : `The first check saves the baseline. It is ${ago(watch.nextRunAt, now)}.`}
          </Empty>
        ) : (
          <>
            {moved ? <Notice onClose={() => setMoved(false)}>Baseline moved. Compare now starts from this response.</Notice> : null}
            {baseline.error ? <Notice tone="error">{baseline.error}</Notice> : null}
            <Region resource={compared} retry={reloadCompared} what="the comparison" rows={6}>
              {(comparison) =>
                comparison ? (
                  <ComparisonSheet
                    list={snapshots}
                    comparison={comparison}
                    now={now}
                    onPick={(side, id) => (side === 'from' ? setFrom(id) : setTo(id))}
                    busy={baseline.busy}
                    onBaseline={(snapshotId) =>
                      baseline.run(async () => {
                        await api.setBaseline(watch.id, snapshotId)
                        onBaseline(snapshotId)
                        setMoved(true)
                        reloadList()
                        reloadCompared()
                      })
                    }
                  />
                ) : null
              }
            </Region>
          </>
        )
      }
    </Region>
  )
}

function snapshotLabel(snapshot: Snapshot, list: SnapshotList): string {
  const tags = [snapshot.id === list.baselineSnapshotId ? 'baseline' : '', snapshot.id === list.latestSnapshotId ? 'latest' : ''].filter(Boolean)
  return `${stamp(snapshot.at)} · ${bytes(snapshot.bytes)}${tags.length ? ` · ${tags.join(', ')}` : ''}`
}

function ComparisonSheet({ list, comparison, now, onPick, onBaseline, busy }: { list: SnapshotList; comparison: Comparison; now: number; onPick: (side: 'from' | 'to', id: string) => void; onBaseline: (snapshotId: string) => void; busy: boolean }) {
  const { from, to, diff } = comparison
  const counts = diff?.kind === 'json' ? jsonLines(diff.changes) : null
  const picker = (side: 'from' | 'to', label: string, selected: string) => (
    <label className="field grow">
      {label}
      <select className="select" value={selected} onChange={(event) => onPick(side, event.target.value)}>
        {list.snapshots.map((snapshot) => (
          <option key={snapshot.id} value={snapshot.id}>
            {snapshotLabel(snapshot, list)}
          </option>
        ))}
      </select>
    </label>
  )
  const pane = (title: string, snapshot: Snapshot & { body: string }) => (
    <div>
      <div className="pane-head">
        {title}: {whenLabel(snapshot.at, now)}
        {snapshot.status !== null ? ` · status ${snapshot.status}` : ''} · {bytes(snapshot.bytes)}
      </div>
      <pre className="req body">{snapshot.body}</pre>
      <div className="sheet-foot">
        {snapshot.id === list.baselineSnapshotId ? (
          <span className="sub">This is the baseline.</span>
        ) : (
          <button type="button" className="btn btn-card" aria-busy={busy} disabled={busy} onClick={() => onBaseline(snapshot.id)}>
            Set as baseline
          </button>
        )}
      </div>
    </div>
  )
  return (
    <>
      <form className="add head--section" aria-label="Pick two responses" onSubmit={(event) => event.preventDefault()}>
        {picker('from', 'Compare', from.id)}
        {picker('to', 'with', to.id)}
      </form>
      <section className="sheet" aria-labelledby="compare-head">
        <div className="sheet-head">
          <div>
            <h2 id="compare-head">{from.id === comparison.baselineSnapshotId && to.id === list.latestSnapshotId ? 'Baseline against the latest response' : 'Two stored responses'}</h2>
            <p className="sub">{diff ? 'Ignored fields are left out of the difference.' : 'No differences, ignored fields aside.'}</p>
          </div>
          {counts ? <Counts {...counts} /> : null}
        </div>
        <RunDiffLines diff={diff} />
        <div className="shots">
          {pane('Before', from)}
          {pane('After', to)}
        </div>
      </section>
    </>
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
      <div className="sheet-head sheet-head--foot">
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
