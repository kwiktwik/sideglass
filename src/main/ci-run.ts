import { COMMENT_MARKER, renderComment, type CiCheck } from './ci-check'
import { parseFlow } from './ui-flow'
import { validateUiSnapshot } from './ui-snapshot'

/**
 * What `pnpm ci-check` does (P4-25, P4-26), with the network and the files passed in so a test can run it:
 * upload the run's UI snapshot and its screenshots, ask Sideglass Cloud to judge it against the flow's baseline,
 * and write the verdict as a pull-request comment. Returns the exit code: 0 passed, 1 a baseline call is missing,
 * a response shape changed or the flow stopped early, 2 the check could not run.
 */

export interface CiRunInput {
  server: string
  token: string
  /** The text of the runner's snapshot.json. */
  snapshotJson: string
  /** A screenshot by sha256, or null when the run has no such file. */
  shot: (sha256: string) => Promise<Uint8Array | null>
  updateBaseline: boolean
  /** The pull request to comment on, when there is one. */
  pullRequest: { repository: string; number: number; token: string } | null
  fetch: typeof fetch
  log: (line: string) => void
}

interface Verdict {
  check: CiCheck
  baselineUpdated: boolean
  baselineVersion: string | null
  versionName: string
  packageName: string
  flow: string
  url: string
}

async function cloud<T>(input: Common, path: string, init: RequestInit): Promise<T> {
  const res = await input.fetch(new URL(`/v1/workspaces/current${path}`, input.server), { ...init, headers: { authorization: `Bearer ${input.token}`, ...(init.headers ?? {}) } })
  const text = await res.text()
  if (!res.ok) {
    let why = text
    try {
      why = (JSON.parse(text) as { error?: string }).error ?? text
    } catch {
      // A body that is not JSON is its own message.
    }
    throw new Error(`${init.method ?? 'GET'} ${path}: ${res.status} ${why.slice(0, 300)}`)
  }
  return JSON.parse(text) as T
}

const json = (body: unknown): RequestInit => ({ method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } })

type Common = Omit<CiRunInput, 'snapshotJson' | 'shot'>

/** Judges an uploaded run against its baseline and writes the verdict (log and pull-request comment). */
async function judge(input: Common, snapshotId: string): Promise<{ exitCode: 0 | 1; markdown: string }> {
  const verdict = await cloud<Verdict>(input, '/ci/check', json({ snapshotId, updateBaseline: input.updateBaseline }))
  const markdown = renderComment({ ...verdict, baselineVersion: verdict.baselineVersion, runUrl: verdict.url })
  input.log(markdown)
  if (input.pullRequest) await commentOnPullRequest(input, markdown)
  return { exitCode: verdict.check.ok ? 0 : 1, markdown }
}

/** A run a job already recorded (`pnpm ui-snapshot run` on its own device): upload it, then judge it. */
export async function runCiCheck(input: CiRunInput): Promise<{ exitCode: 0 | 1 | 2; markdown: string | null }> {
  try {
    const snapshot = validateUiSnapshot(JSON.parse(input.snapshotJson))
    const upload = await cloud<{ id: string; missingShots: string[] }>(input, '/ui-snapshots', { method: 'POST', body: JSON.stringify({ ...snapshot, confirmedRight: true }) })
    for (const sha of upload.missingShots) {
      const bytes = await input.shot(sha)
      if (!bytes) {
        input.log(`No screenshot file for ${sha}; the run is stored without it.`)
        continue
      }
      await cloud(input, `/ui-snapshots/${upload.id}/shots/${sha}`, { method: 'PUT', body: bytes as BodyInit })
    }
    return await judge(input, upload.id)
  } catch (error) {
    input.log(`ci-check could not run: ${(error as Error).message}`)
    return { exitCode: 2, markdown: null }
  }
}

export interface CiCloudInput extends Common {
  /** The saved flow to run, by name. */
  flowName: string
  /** A flow file: saved under its name first (created, or the saved one updated), so the repository holds the flow. */
  flowText?: string
  /** The build under test, installed on the cloud phone. */
  apk: Uint8Array
  sleep?: (ms: number) => Promise<void>
  /** How often the run is looked at while it waits for a phone and plays. */
  pollMs?: number
  /** How long the job waits for the run in all (queue and play). */
  timeoutMs?: number
}

interface FlowRow {
  id: string
  name: string
  packageName: string
}

interface RunRow {
  id: string
  status: 'queued' | 'running' | 'passed' | 'failed'
  snapshotId: string | null
  error: string | null
}

/** The run must finish within the worker's 30 minutes once it plays; the rest is time in the queue for a phone. */
export const CI_RUN_TIMEOUT_MS = 45 * 60_000

/**
 * P4-25 end to end: upload the build, run the named flow on a cloud phone with it, wait for the run, then judge the
 * calls it captured against the flow's baseline. The run is a flow-replay run (worker/src/flows.ts) that installs this
 * build; it is billed as phone minutes like any other.
 */
export async function runCiOnCloudPhone(input: CiCloudInput): Promise<{ exitCode: 0 | 1 | 2; markdown: string | null }> {
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  try {
    const flow = await savedFlow(input)
    const run = await cloud<RunRow>(input, `/flows/${flow.id}/runs`, {
      method: 'POST',
      body: input.apk as BodyInit,
      headers: { 'content-type': 'application/vnd.android.package-archive' },
    })
    input.log(`Queued run ${run.id} of "${flow.name}" with the build (${Math.round(input.apk.byteLength / 1024)} KB).`)
    const deadline = Date.now() + (input.timeoutMs ?? CI_RUN_TIMEOUT_MS)
    let last = run.status
    let now = run
    while (now.status === 'queued' || now.status === 'running') {
      if (Date.now() > deadline) throw new Error(`run ${run.id} is still ${now.status} after ${Math.round((input.timeoutMs ?? CI_RUN_TIMEOUT_MS) / 60_000)} minutes`)
      await sleep(input.pollMs ?? 15_000)
      now = await cloud<RunRow>(input, `/flows/${flow.id}/runs/${run.id}`, { method: 'GET' })
      if (now.status !== last) input.log(now.status === 'running' ? 'A cloud phone took the run.' : `The run ${now.status}.`)
      last = now.status
    }
    // A run that stopped on a step still uploaded what it saw: the check fails it as stopped early. Without a
    // snapshot the phone never played it (no minutes, the build did not install): that is not a verdict.
    if (!now.snapshotId) throw new Error(`the run recorded nothing: ${now.error ?? 'no snapshot'}`)
    return await judge(input, now.snapshotId)
  } catch (error) {
    input.log(`ci-check could not run: ${(error as Error).message}`)
    return { exitCode: 2, markdown: null }
  }
}

/** The saved flow by name; with a flow file, saved first (so the job runs the flow its branch holds). */
async function savedFlow(input: CiCloudInput): Promise<FlowRow> {
  const { flows } = await cloud<{ flows: FlowRow[] }>(input, '/flows', { method: 'GET' })
  const found = flows.find((flow) => flow.name === input.flowName)
  if (!input.flowText) {
    if (!found) throw new Error(`there is no saved flow named "${input.flowName}". Pass --flow-file to save it, or save it from the Timeline.`)
    return found
  }
  const flow = parseFlow(input.flowText)
  if (found) return cloud<FlowRow>(input, `/flows/${found.id}`, { ...json({ name: input.flowName, flow }), method: 'PUT' })
  return cloud<FlowRow>(input, '/flows', json({ name: input.flowName, flow }))
}

/** Edits the comment this check left earlier on the pull request, or adds the first one. */
async function commentOnPullRequest(input: Common, markdown: string): Promise<void> {
  const pr = input.pullRequest!
  const api = `https://api.github.com/repos/${pr.repository}`
  const headers = { authorization: `Bearer ${pr.token}`, accept: 'application/vnd.github+json', 'content-type': 'application/json' }
  const list = await input.fetch(`${api}/issues/${pr.number}/comments?per_page=100`, { headers })
  const mine = list.ok ? ((await list.json()) as { id: number; body?: string }[]).find((item) => item.body?.includes(COMMENT_MARKER)) : undefined
  const res = await input.fetch(mine ? `${api}/issues/comments/${mine.id}` : `${api}/issues/${pr.number}/comments`, {
    method: mine ? 'PATCH' : 'POST',
    headers,
    body: JSON.stringify({ body: markdown }),
  })
  // The verdict is the exit code; a comment GitHub refused (a fork's read-only token) must not flip it.
  if (!res.ok) input.log(`Could not post the pull-request comment: ${res.status}.`)
}
