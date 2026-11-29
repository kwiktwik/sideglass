import { useEffect, useState } from 'react'
import type { SavedVersion, VersionDiff, VersionDiffPick } from '../../shared'

const SECTIONS: [keyof VersionDiff['sections'], string][] = [
  ['endpoints', 'Endpoints'],
  ['hosts', 'Hosts'],
  ['permissions', 'Permissions'],
  ['features', 'Hardware features'],
  ['sdks', 'SDKs'],
  ['libraries', 'Libraries'],
  ['screens', 'Screens'],
  ['components', 'Components'],
  ['exported', 'Exported components'],
  ['flags', 'Feature flags'],
  ['secrets', 'Secret-shaped strings (masked)'],
  ['strings', 'Strings'],
]

const SHOWN = 200

function versionLabel(version: SavedVersion): string {
  return `${version.packageName} ${version.version}${version.versionCode ? ` (${version.versionCode})` : ''} · ${version.source} · ${new Date(version.savedAt).toLocaleDateString()}`
}

/** Save versions of an app (installed copy or APK file), then diff two of them, with an optional session compare. */
export function Versions({ focusApp }: { focusApp: string | null }) {
  const [versions, setVersions] = useState<SavedVersion[]>([])
  const [sessions, setSessions] = useState<{ id: string; startedAt: number; count: number }[]>([])
  const [before, setBefore] = useState('')
  const [after, setAfter] = useState('')
  const [beforeSession, setBeforeSession] = useState('')
  const [afterSession, setAfterSession] = useState('')
  const [diff, setDiff] = useState<VersionDiff | null>(null)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [note, setNote] = useState('')

  const refresh = () => void window.api.versions().then(setVersions, (reason: Error) => setError(reason.message))
  useEffect(() => {
    refresh()
    void window.api.sessions().then(setSessions, () => setSessions([]))
  }, [])

  const run = async (label: string, work: () => Promise<void>) => {
    setBusy(label)
    setError('')
    setNote('')
    try {
      await work()
    } catch (reason) {
      setError((reason as Error).message)
    } finally {
      setBusy('')
    }
  }

  const pick = (): VersionDiffPick => ({ before, after, beforeSession: beforeSession || undefined, afterSession: afterSession || undefined })
  const ready = before && after && before !== after && Boolean(beforeSession) === Boolean(afterSession)

  return (
    <div className="versions scroll">
      <p className="muted">
        Save each release of an app, then see what the newer one added or removed. Only the APK files are read; nothing leaves this computer.
      </p>
      <div className="toolbar">
        <button
          disabled={!focusApp || Boolean(busy)}
          title={focusApp ? `Read ${focusApp} from the phone` : 'Launch an app first'}
          onClick={() =>
            void run('Reading the installed app…', async () => {
              const saved = await window.api.saveInstalledVersion(focusApp!)
              setNote(`Saved ${versionLabel(saved)}`)
              refresh()
            })
          }
        >
          Save installed {focusApp ? focusApp.split('.').pop() : 'app'}
        </button>
        <button
          disabled={Boolean(busy)}
          onClick={() =>
            void run('Reading the APK…', async () => {
              const saved = await window.api.saveApkVersion()
              if (saved) setNote(`Saved ${versionLabel(saved)}`)
              refresh()
            })
          }
        >
          Add APK file…
        </button>
        {busy && <span className="muted">{busy}</span>}
      </div>
      {note && <p className="muted">{note}</p>}
      {error && <p className="error">{error}</p>}
      {versions.length === 0 ? (
        <p className="empty">No saved versions yet. Save the installed app, update it, and save it again, or add two APK files.</p>
      ) : (
        <>
          <div className="toolbar">
            <label>
              Before{' '}
              <select value={before} onChange={(event) => setBefore(event.target.value)}>
                <option value="">Pick a version…</option>
                {versions.map((version) => (
                  <option key={version.id} value={version.id}>
                    {versionLabel(version)}
                  </option>
                ))}
              </select>
            </label>
            <label>
              After{' '}
              <select value={after} onChange={(event) => setAfter(event.target.value)}>
                <option value="">Pick a version…</option>
                {versions.map((version) => (
                  <option key={version.id} value={version.id}>
                    {versionLabel(version)}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="toolbar" title="The same flow captured on each version, to see which calls and screens differ">
            <label>
              Session on before{' '}
              <select value={beforeSession} onFocus={() => void window.api.sessions().then(setSessions)} onChange={(event) => setBeforeSession(event.target.value)}>
                <option value="">None</option>
                {sessions.map((session) => (
                  <option key={session.id} value={session.id}>
                    {new Date(session.startedAt).toLocaleString()} ({session.count})
                  </option>
                ))}
              </select>
            </label>
            <label>
              Session on after{' '}
              <select value={afterSession} onFocus={() => void window.api.sessions().then(setSessions)} onChange={(event) => setAfterSession(event.target.value)}>
                <option value="">None</option>
                {sessions.map((session) => (
                  <option key={session.id} value={session.id}>
                    {new Date(session.startedAt).toLocaleString()} ({session.count})
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="toolbar">
            <button disabled={!ready || Boolean(busy)} onClick={() => void run('Comparing…', async () => setDiff(await window.api.diffVersions(pick())))}>
              Diff
            </button>
            <button
              disabled={!ready || Boolean(busy)}
              onClick={() =>
                void run('Exporting…', async () => {
                  const saved = await window.api.exportVersionDiff(pick())
                  if (saved) setNote(`Saved JSON and Markdown to ${saved.path}`)
                })
              }
            >
              Export JSON + Markdown
            </button>
            <button
              disabled={!before || Boolean(busy)}
              title="Forget the version picked as Before"
              onClick={() =>
                void run('Removing…', async () => {
                  await window.api.removeVersion(before)
                  setBefore('')
                  setDiff(null)
                  refresh()
                })
              }
            >
              Remove Before
            </button>
          </div>
        </>
      )}
      {diff && <DiffView diff={diff} />}
    </div>
  )
}

function DiffView({ diff }: { diff: VersionDiff }) {
  const label = (side: VersionDiff['before']) => `${side.version}${side.versionCode ? ` (${side.versionCode})` : ''}`
  const sessions = diff.sessions
  return (
    <div className="version-diff">
      <h3>
        {diff.app} {label(diff.before)} → {label(diff.after)}
      </h3>
      {diff.warning && <p className="error">{diff.warning}</p>}
      <table>
        <thead>
          <tr>
            <th>Section</th>
            <th>Added</th>
            <th>Removed</th>
            <th>Unchanged</th>
          </tr>
        </thead>
        <tbody>
          {SECTIONS.map(([key, title]) => (
            <tr key={key}>
              <td>{title}</td>
              <td>{diff.sections[key].added.length}</td>
              <td>{diff.sections[key].removed.length}</td>
              <td>{diff.sections[key].kept}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {SECTIONS.filter(([key]) => diff.sections[key].added.length || diff.sections[key].removed.length).map(([key, title]) => (
        <details key={key} open={key !== 'strings'}>
          <summary>
            {title} +{diff.sections[key].added.length} −{diff.sections[key].removed.length}
          </summary>
          <Lines added={diff.sections[key].added} removed={diff.sections[key].removed} />
        </details>
      ))}
      {sessions && (
        <details open>
          <summary>
            Session compare: calls +{sessions.added.length} −{sessions.removed.length} ~{sessions.changed.length}
            {sessions.screens ? `, screens +${sessions.screens.added.length} −${sessions.screens.removed.length}` : ', no screens recorded'}
          </summary>
          <Lines
            added={[...sessions.added.map((call) => `${call.method} ${call.host}${call.template}${call.screen ? ` (on ${call.screen})` : ''}`), ...(sessions.screens?.added ?? []).map((screen) => `screen ${screen}`)]}
            removed={[...sessions.removed.map((call) => `${call.method} ${call.host}${call.template}${call.screen ? ` (on ${call.screen})` : ''}`), ...(sessions.screens?.removed ?? []).map((screen) => `screen ${screen}`)]}
          />
          {sessions.changed.length > 0 && (
            <pre className="body">{sessions.changed.map((call) => `~ ${call.method} ${call.host}${call.template}: ${call.changes.join(', ')}`).join('\n')}</pre>
          )}
        </details>
      )}
    </div>
  )
}

function Lines({ added, removed }: { added: string[]; removed: string[] }) {
  const more = Math.max(0, added.length - SHOWN) + Math.max(0, removed.length - SHOWN)
  return (
    <pre className="body">
      {[...added.slice(0, SHOWN).map((item) => `+ ${item}`), ...removed.slice(0, SHOWN).map((item) => `- ${item}`)].join('\n')}
      {more > 0 && `\n…${more} more in the export`}
    </pre>
  )
}
