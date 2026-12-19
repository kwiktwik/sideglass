import { api, type AgentRunSummary } from '../api'
import { ago, bytes, plural, stamp } from '../format'
import { Link, useNow } from '../router'
import { runPath } from '../routes'
import { ScreenHead, useMe } from '../shell'
import { Empty, Notice, Region, Status, useAction, useResource } from '../ui'

const COLUMNS = ['Started', 'State', 'Tool calls', 'Phone minutes', 'Shared']

/** What an agent did on a cloud phone, one row per run (P4-10), and the MCP address that starts one (P4-08). */
export function Runs() {
  const [runs, reload] = useResource(api.agentRuns, [])
  const { me } = useMe()
  const now = useNow()
  const address = me.state === 'ready' ? `${location.origin}/mcp/${me.data.workspaceId}` : null
  return (
    <>
      <ScreenHead title="Agent runs" lede="Each run is one cloud phone driven through your workspace's MCP address. It keeps the tool calls, screenshots, video and capture." />
      {address ? (
        <p className="panel panel--tight">
          Point an MCP client at <code>{address}</code> with an API token from Account (<code>Authorization: Bearer sg_live_…</code>). The first call rents a phone; it ends after five idle minutes. To install an APK, POST the file to <code>{address}/upload?name=app.apk</code> with the same token and pass the <code>id</code> it returns to <code>install_apk</code>.
        </p>
      ) : null}
      <Region resource={runs} retry={reload} what="your agent runs" columns={COLUMNS}>
        {({ runs: list }) =>
          !list.length ? (
            <Empty title="No agent runs yet">A run appears here after an agent's first call to your MCP address.</Empty>
          ) : (
            <div className="scroll">
              <table className="tbl tbl--stack">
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
                  {list.map((run) => (
                    <tr key={run.id}>
                      <td>
                        <Link className="name" to={runPath(run.id)}>
                          <time title={stamp(run.startedAt)}>{ago(run.startedAt, now)}</time>
                        </Link>
                      </td>
                      <td data-label="State">{run.status === 'running' ? <Status>Running</Status> : <span className="sub">Ended{run.endReason ? `: ${run.endReason}` : ''}</span>}</td>
                      <td className="num" data-label="Tool calls">
                        {run.calls}
                        {run.failed ? <span className="sub"> ({run.failed} failed)</span> : null}
                      </td>
                      <td className="num" data-label="Phone minutes">
                        {run.minutes}
                      </td>
                      <td data-label="Shared">{run.shareUrl ? 'Yes' : <span className="sub">No</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        }
      </Region>
    </>
  )
}

/** One run: the steps in order with their pictures, the video and the capture, and the share link. */
export function RunDetail({ id }: { id: string }) {
  const [run, reload, set] = useResource(() => api.agentRun(id), [id])
  const share = useAction()
  const now = useNow()
  const crumb = <Link to="/dashboard/runs">Agent runs</Link>
  if (run.state !== 'ready') {
    return (
      <>
        <ScreenHead crumb={crumb} title="Agent run" />
        <Region resource={run} retry={reload} what="this run" rows={4}>
          {() => null}
        </Region>
      </>
    )
  }
  const data = run.data
  const setShare = (on: boolean) =>
    void share.run(async () => {
      const next: AgentRunSummary = await api.shareAgentRun(id, on)
      set({ ...data, shareUrl: next.shareUrl })
    })
  const shots = new Map(data.files.filter((file) => file.kind === 'screenshot').map((file) => [file.id, file]))
  return (
    <>
      <ScreenHead
        crumb={crumb}
        title={`Run from ${stamp(data.startedAt)}`}
        lede={
          <p>
            {plural(data.calls, 'tool call')}, {plural(data.minutes, 'phone minute')}. {data.status === 'running' ? 'Still running.' : `Ended${data.endReason ? `: ${data.endReason}` : ''}.`} Started {ago(data.startedAt, now)}.
          </p>
        }
        actions={
          data.shareUrl ? (
            <button type="button" className="btn btn-card" disabled={share.busy} onClick={() => setShare(false)}>
              Stop sharing
            </button>
          ) : (
            <button type="button" className="btn btn-ink" disabled={share.busy} onClick={() => setShare(true)}>
              Share this run
            </button>
          )
        }
      />
      {share.error ? <Notice tone="error">{share.error}</Notice> : null}
      {data.shareUrl ? (
        <Notice>
          Anyone with this link can see the steps, pictures, video and capture, but not what the agent typed: <a href={data.shareUrl}>{data.shareUrl}</a>
        </Notice>
      ) : null}
      {data.files.filter((file) => file.kind === 'video').map((file) => (
        <video key={file.id} controls src={file.url} aria-label={file.name} />
      ))}
      <h2>Steps</h2>
      {data.events.length ? (
        <ol className="steps">
          {data.events.map((event) => {
            const shot = event.shotId ? shots.get(event.shotId) : undefined
            return (
              <li key={event.seq}>
                <code>{event.tool}</code> {event.ok ? null : <Status bad>Failed</Status>} <span className="sub">{event.summary}</span>
                {event.args && event.args !== '{}' ? <div className="sub"><code>{event.args}</code></div> : null}
                {shot ? <img src={shot.url} alt={`After ${event.tool}`} width={240} /> : null}
              </li>
            )
          })}
        </ol>
      ) : (
        <p className="sub">No tool calls yet.</p>
      )}
      {data.files.some((file) => file.kind === 'capture') ? (
        <>
          <h2>Capture</h2>
          <ul>
            {data.files.filter((file) => file.kind === 'capture').map((file) => (
              <li key={file.id}>
                <a href={file.url}>{file.name}</a> <span className="sub">{bytes(file.bytes)}</span>
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </>
  )
}
