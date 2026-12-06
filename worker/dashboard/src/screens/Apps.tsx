import { useState, type FormEvent } from 'react'
import { api, type AppSummary } from '../api'
import { ago, plural, stamp } from '../format'
import { Link, navigate, useNow } from '../router'
import { appPath } from '../routes'
import { ScreenHead, useMe } from '../shell'
import { Empty, Region, Status, useAction, useResource } from '../ui'

const COLUMNS = ['App', 'Version', 'Listing checked', 'Watches', 'This week', 'Newest change']

/** The tracked apps: one row each, with its version, its linked watches and what changed lately (KWIK-1292). */
export function Apps() {
  const [apps, reload] = useResource(api.apps, [])
  const [adding, setAdding] = useState(false)
  const { me } = useMe()
  const now = useNow()
  return (
    <>
      <ScreenHead
        title="Apps"
        lede="Each app you track, with its Play listing, its builds and the APIs linked to it on one page."
        actions={
          <button type="button" className="btn btn-ink" aria-expanded={adding} onClick={() => setAdding(!adding)}>
            Track an app
          </button>
        }
      />
      {adding ? <TrackApp /> : null}
      <Region resource={apps} retry={reload} what="your apps" columns={COLUMNS}>
        {({ apps: list }) => {
          if (!list.length) {
            return (
              <Empty title="No tracked apps yet" tight={adding} action={adding ? undefined : <button type="button" className="btn btn-card" onClick={() => setAdding(true)}>Track an app</button>}>
                Paste an app's Google Play link. Sideglass Cloud checks the listing on your plan's schedule, and the watches you link to it share its page.
              </Empty>
            )
          }
          return (
            <>
              <div className="scroll">
                <table className="tbl tbl--watches tbl--stack">
                  <thead>
                    <tr>
                      {COLUMNS.map((column) => (
                        <th scope="col" key={column}>
                          {column}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {list.map((app) => (
                      <AppRow key={app.id} app={app} now={now} />
                    ))}
                  </tbody>
                </table>
              </div>
              {me.state === 'ready' ? (
                <p className="foot">
                  <span className="num">{list.length}</span> of <span className="num">{me.data.entitlements.limits.trackedApps}</span> tracked apps on your plan.
                </p>
              ) : null}
            </>
          )
        }}
      </Region>
    </>
  )
}

function AppRow({ app, now }: { app: AppSummary; now: number }) {
  return (
    <tr>
      <td>
        <Link className="name" to={appPath(app.id)}>
          {app.packageName}
        </Link>
        {app.paused ? <div className="sub">Paused. {app.pauseReason}</div> : null}
      </td>
      <td className="num" data-label="Version">
        {app.version ?? <span className="sub">Unknown</span>}
      </td>
      <td data-label="Listing checked">
        {app.lastError ? <Status bad>Failing</Status> : null}{' '}
        <span className="sub" title={app.lastError ?? (app.lastFetchedAt ? stamp(app.lastFetchedAt) : undefined)}>
          {app.lastFetchedAt ? ago(app.lastFetchedAt, now) : 'Not yet'}
        </span>
      </td>
      <td className="num" data-label="Watches">
        {app.linkedWatches}
      </td>
      <td className="num" data-label="This week">
        {plural(app.changesWeek, 'change')}
      </td>
      <td data-label="Newest change">
        {app.newestChange ? (
          <>
            {app.newestChange.summary} {app.newestChange.severity !== 'normal' ? <span className={`sev sev-${app.newestChange.severity}`}>{app.newestChange.severity}</span> : null}
            <div className="sub">
              <time title={stamp(app.newestChange.at)}>{ago(app.newestChange.at, now)}</time>
            </div>
          </>
        ) : (
          <span className="sub">None yet</span>
        )}
      </td>
    </tr>
  )
}

/** A Play link or a package name, and the app's page once it is tracked. */
function TrackApp() {
  const [link, setLink] = useState('')
  const add = useAction()
  const submit = (event: FormEvent) => {
    event.preventDefault()
    void add.run(async () => navigate(appPath((await api.addApp(link.trim())).id)))
  }
  return (
    <form className="panel panel--tight" aria-label="Track an app" onSubmit={submit}>
      <div className="bar">
        <label className="field grow">
          Google Play link or package name
          <input className="input" value={link} onChange={(event) => setLink(event.target.value)} placeholder="https://play.google.com/store/apps/details?id=com.example.shop" required />
        </label>
        <button type="submit" className="btn btn-ink" aria-busy={add.busy} disabled={add.busy || !link.trim()}>
          Track it
        </button>
      </div>
      {add.error ? <p className="err">{add.error}</p> : null}
    </form>
  )
}
