import type { ReactNode } from 'react'
import { api, uiShotUrl, type UiComparison, type UiLinkedWatch, type UiScreen, type UiScreenChange, type UiSnapshotRow } from '../api'
import { ago, stamp } from '../format'
import { DiffLines, type Line } from '../ledger'
import { Link, setQuery, useNow, useQueryParam } from '../router'
import { watchPath } from '../routes'
import { flowsOf, pickPair, sameScreens, screenCounts } from '../ui-compare'
import { ConfirmButton, Empty, Notice, Region, useAction, useResource } from '../ui'

/**
 * The app page's UI tab (KWIK-1295): two runs of one flow side by side, from the UI snapshots the runner
 * uploads. Screens group as added, removed, changed and the same; a changed screen opens to both
 * screenshots, its structure, text and call changes; a screen that calls a linked watch shows that watch.
 */
export function UiTab({ packageName }: { packageName: string }) {
  const [list, reload] = useResource(() => api.uiSnapshots(packageName), [packageName])
  return (
    <Region resource={list} retry={reload} what="the UI snapshots" rows={4} columns={['Screen', 'Before', 'After']}>
      {({ snapshots }) =>
        snapshots.length ? (
          <UiCompare rows={snapshots} />
        ) : (
          <Empty title="No UI snapshots yet" tight>
            Run a flow against {packageName} with the Sideglass runner. Each run uploads every screen it reached, and the next run of the same flow is compared with it here.
          </Empty>
        )
      }
    </Region>
  )
}

function runLabel(row: UiSnapshotRow): string {
  return `${row.versionName} · ${stamp(row.capturedAt)}${row.complete ? '' : ' · stopped early'}`
}

function UiCompare({ rows }: { rows: UiSnapshotRow[] }) {
  const [flowParam] = useQueryParam('flow')
  const [fromParam] = useQueryParam('from')
  const [toParam] = useQueryParam('to')
  const pair = pickPair(rows, { flow: flowParam, from: fromParam, to: toParam })!
  const [compared, reload] = useResource(() => api.uiCompare(pair.from, pair.to), [pair.from, pair.to])
  const picker = (side: 'from' | 'to', label: string, selected: string) => (
    <label className="field grow">
      {label}
      <select className="select" value={selected} onChange={(event) => setQuery({ [side]: event.target.value })}>
        {pair.runs.map((row) => (
          <option key={row.id} value={row.id}>
            {runLabel(row)}
          </option>
        ))}
      </select>
    </label>
  )
  return (
    <>
      <form className="add head--section" aria-label="Pick a flow and two runs" onSubmit={(event) => event.preventDefault()}>
        <label className="field">
          Flow
          <select className="select" value={pair.flow} onChange={(event) => setQuery({ flow: event.target.value, from: '', to: '' })}>
            {flowsOf(rows).map((flow) => (
              <option key={flow} value={flow}>
                {flow}
              </option>
            ))}
          </select>
        </label>
        {picker('from', 'Compare', pair.from)}
        {picker('to', 'with', pair.to)}
      </form>
      {pair.runs.length < 2 ? <p className="sub">Only one run of this flow so far. The next run is compared with it.</p> : null}
      <CiBaseline packageName={rows[0].packageName} flow={pair.flow} run={pair.runs.find((row) => row.id === pair.to)!} />
      <Region resource={compared} retry={reload} what="the comparison" rows={6} columns={['Screen', 'Before', 'After']}>
        {(comparison) => <UiSheet comparison={comparison} />}
      </Region>
    </>
  )
}

/** The CI check's baseline of this flow (P4-26), and a button that makes the selected newer run the baseline. */
function CiBaseline({ packageName, flow, run }: { packageName: string; flow: string; run: UiSnapshotRow }) {
  const [current, reload, replace] = useResource(() => api.ciBaseline(packageName, flow), [packageName, flow])
  const action = useAction()
  if (current.state === 'loading') return null
  if (current.state === 'error') return <Notice tone="error">Could not read the CI baseline: {current.error.message}</Notice>
  return (
    <BaselineBar
      baseline={current.data.baseline}
      run={run}
      busy={action.busy}
      error={action.error}
      onSet={() => void action.run(async () => replace(await api.setCiBaseline(run.id))).then((ok) => ok || reload())}
    />
  )
}

export function BaselineBar({ baseline, run, busy, error, onSet }: { baseline: UiSnapshotRow | null; run: UiSnapshotRow; busy?: boolean; error?: string; onSet: () => void }) {
  const isBaseline = baseline?.id === run.id
  return (
    <div className="add head--section" aria-label="CI baseline">
      <p className="sub grow">
        CI baseline: {baseline ? runLabel(baseline) : 'none yet. The first complete run of this flow in the CI check becomes it.'}
      </p>
      {isBaseline ? (
        <span className="sub">The selected run is the baseline.</span>
      ) : (
        <ConfirmButton
          label="Make this run the baseline"
          question={`The CI check will compare the next runs with ${run.versionName}.`}
          confirmLabel="Make it the baseline"
          onConfirm={onSet}
          busy={busy}
          disabled={!run.complete}
        />
      )}
      {!run.complete ? <span className="sub">A run that stopped early cannot be the baseline.</span> : null}
      {error ? <Notice tone="error">{error}</Notice> : null}
    </div>
  )
}

export function UiSheet({ comparison }: { comparison: UiComparison }) {
  const { diff, from, to, watches } = comparison
  const counts = screenCounts(comparison)
  const before = new Map(from.screens.map((screen) => [screen.id, screen]))
  const after = new Map(to.screens.map((screen) => [screen.id, screen]))
  const same = sameScreens(comparison)
  return (
    <>
      <Incomplete comparison={comparison} />
      <p className="counts" aria-label="Screens">
        <b>{counts.added}</b> added, <b>{counts.removed}</b> removed, <b>{counts.changed}</b> changed, <b>{counts.same}</b> the same
      </p>
      {diff.screens.added.length ? (
        <ScreenGroup title="Added" id="ui-added">
          {diff.screens.added.map((ref) => (
            <li key={ref.id} className="ui-screen">
              <ScreenHeadLine label={ref.label} activity={ref.activity} step={ref.step} />
              <div className="ui-row">
                <Shot snapshotId={to.id} screen={after.get(ref.id)} version={to.versionName} />
                <Watches list={watches[ref.id]} />
              </div>
            </li>
          ))}
        </ScreenGroup>
      ) : null}
      {diff.screens.removed.length ? (
        <ScreenGroup title="Removed" id="ui-removed">
          {diff.screens.removed.map((ref) => (
            <li key={ref.id} className="ui-screen">
              <ScreenHeadLine label={ref.label} activity={ref.activity} step={ref.step} />
              <Shot snapshotId={from.id} screen={before.get(ref.id)} version={from.versionName} />
            </li>
          ))}
        </ScreenGroup>
      ) : null}
      {diff.screens.changed.length ? (
        <ScreenGroup title="Changed" id="ui-changed">
          {diff.screens.changed.map((change) => (
            <Changed key={`${change.before.id}:${change.after.id}`} change={change} comparison={comparison} before={before.get(change.before.id)} after={after.get(change.after.id)} />
          ))}
        </ScreenGroup>
      ) : null}
      {same.length ? (
        <details className="ui-group">
          <summary>
            <h2 className="ui-group-head">The same ({same.length})</h2>
          </summary>
          <ul className="list">
            {same.map((screen) => (
              <li key={screen.id} className="row">
                <span className="name">{screen.label}</span> <span className="code">{screen.activity}</span>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      {!diff.changed ? <p className="sub">These two runs show the same screens.</p> : null}
      <Moves title="Navigation" id="ui-navigation" added={diff.edges.added} removed={diff.edges.removed} />
      <Moves title="Notifications" id="ui-notifications" added={diff.notifications.added} removed={diff.notifications.removed} />
    </>
  )
}

/** A run that stopped early is called out first, with the step that failed. */
function Incomplete({ comparison }: { comparison: UiComparison }) {
  const { failedSteps, comparedUpToStep } = comparison.diff
  const sides = [
    { step: failedSteps.after, run: comparison.to, which: 'The newer run' },
    { step: failedSteps.before, run: comparison.from, which: 'The older run' },
  ].filter((side) => side.step)
  if (!sides.length) return null
  return (
    <Notice tone="error">
      {sides.map(({ step, run, which }) => (
        <span key={which}>
          {which} ({run.versionName}) stopped at step {step!.index}, “{step!.do}”{step!.error ? `: ${step!.error}` : ''}.{' '}
        </span>
      ))}
      {comparedUpToStep !== null && comparedUpToStep >= 0 ? `Only the screens reached up to step ${comparedUpToStep} are compared.` : 'No screens could be compared.'}
    </Notice>
  )
}

function ScreenGroup({ title, id, children }: { title: string; id: string; children: ReactNode }) {
  return (
    <section className="ui-group" aria-labelledby={id}>
      <h2 id={id} className="ui-group-head">
        {title}
      </h2>
      <ul className="ui-screens">{children}</ul>
    </section>
  )
}

function ScreenHeadLine({ label, activity, step, was }: { label: string; activity: string; step: number; was?: string }) {
  return (
    <div className="ui-screen-head">
      <strong>{label}</strong>
      {was ? <span className="sub"> (was {was})</span> : null} <span className="code">{activity}</span> <span className="sub">step {step}</span>
    </div>
  )
}

function Shot({ snapshotId, screen, version }: { snapshotId: string; screen: UiScreen | undefined; version: string }) {
  if (!screen?.shotSha256) return <div className="ui-shot ui-shot--none">No screenshot</div>
  return <img className="ui-shot" src={uiShotUrl(snapshotId, screen.shotSha256)} alt={`${screen.label} in ${version}`} loading="lazy" />
}

/** A changed screen: both screenshots side by side, then what moved in its structure, its text and its calls. */
function Changed({ change, comparison, before, after }: { change: UiScreenChange; comparison: UiComparison; before: UiScreen | undefined; after: UiScreen | undefined }) {
  const structure: Line[] = [...change.structureRemoved.map((text) => ({ sign: '−' as const, text })), ...change.structureAdded.map((text) => ({ sign: '+' as const, text }))]
  const clickable: Line[] = [...change.clickableRemoved.map((text) => ({ sign: '−' as const, text })), ...change.clickableAdded.map((text) => ({ sign: '+' as const, text }))]
  const calls: Line[] = [...change.callsRemoved.map((text) => ({ sign: '−' as const, text })), ...change.callsAdded.map((text) => ({ sign: '+' as const, text }))]
  const what = [structure.length || change.orderChanged ? 'layout' : '', change.textChanges.length ? 'text' : '', calls.length ? 'calls' : ''].filter(Boolean).join(', ')
  return (
    <li className="ui-screen">
      <details>
        <summary>
          <ScreenHeadLine label={change.after.label} activity={change.after.activity} step={change.after.step} was={change.before.id === change.after.id ? undefined : change.before.label} />
          {what ? <span className="sub">Changed: {what}</span> : null}
        </summary>
        <div className="ui-row">
          <div className="ui-pair">
            <figure>
              <figcaption className="pane-head">Before · {comparison.from.versionName}</figcaption>
              <Shot snapshotId={comparison.from.id} screen={before} version={comparison.from.versionName} />
            </figure>
            <figure>
              <figcaption className="pane-head">After · {comparison.to.versionName}</figcaption>
              <Shot snapshotId={comparison.to.id} screen={after} version={comparison.to.versionName} />
            </figure>
          </div>
          <Watches list={comparison.watches[change.after.id]} />
        </div>
        {change.orderChanged && !structure.length ? <p className="sub">The same widgets, in a different order.</p> : null}
        {structure.length ? <DiffLines lines={structure} label={`Structure of ${change.after.label}`} /> : null}
        {clickable.length ? <DiffLines lines={clickable} label={`Buttons of ${change.after.label}`} /> : null}
        {change.textChanges.length ? (
          <div className="scroll">
            <table className="tbl tbl--stack">
              <caption className="visually-hidden">Text changes on {change.after.label}</caption>
              <thead>
                <tr>
                  <th scope="col">Element</th>
                  <th scope="col">Before</th>
                  <th scope="col">After</th>
                </tr>
              </thead>
              <tbody>
                {change.textChanges.map((text, index) => (
                  <tr key={index}>
                    <td className="code">{text.element}</td>
                    <td data-label="Before">{text.before || <span className="sub">empty</span>}</td>
                    <td data-label="After">{text.after || <span className="sub">empty</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
        {calls.length ? <DiffLines lines={calls} label={`Calls of ${change.after.label}`} /> : null}
      </details>
    </li>
  )
}

/** "This screen changed, and so did the API behind it": the linked watches this screen calls, with their last change. */
function Watches({ list }: { list: UiLinkedWatch[] | undefined }) {
  const now = useNow()
  if (!list?.length) return null
  return (
    <aside className="ui-watches" aria-label="Linked watches this screen calls">
      {list.map((watch) => (
        <div key={watch.id} className="ui-watch">
          <span className="stamp">Watch</span>{' '}
          <Link className="name" to={watchPath(watch.id)}>
            {watch.name}
          </Link>
          <div className="code">
            {watch.method} {watch.url.replace(/^https?:\/\//, '')}
          </div>
          {watch.lastChange ? (
            <p className="sub">
              {watch.lastChange.summary}, <time title={stamp(watch.lastChange.at)}>{ago(watch.lastChange.at, now)}</time>
              {watch.lastChange.severity !== 'normal' ? <span className={`sev sev-${watch.lastChange.severity}`}>{watch.lastChange.severity}</span> : null}
            </p>
          ) : (
            <p className="sub">No change yet</p>
          )}
        </div>
      ))}
    </aside>
  )
}

function Moves({ title, id, added, removed }: { title: string; id: string; added: string[]; removed: string[] }) {
  if (!added.length && !removed.length) return null
  return (
    <section className="ui-group" aria-labelledby={id}>
      <h2 id={id} className="ui-group-head">
        {title} <span className="sub">{added.length} added, {removed.length} removed</span>
      </h2>
      <DiffLines lines={[...removed.map((text) => ({ sign: '−' as const, text })), ...added.map((text) => ({ sign: '+' as const, text }))]} label={title} />
    </section>
  )
}
