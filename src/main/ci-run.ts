import { COMMENT_MARKER, renderComment, type CiCheck } from './ci-check'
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

async function cloud<T>(input: CiRunInput, path: string, init: RequestInit): Promise<T> {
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
    const verdict = await cloud<Verdict>(input, '/ci/check', json({ snapshotId: upload.id, updateBaseline: input.updateBaseline }))
    const markdown = renderComment({ ...verdict, baselineVersion: verdict.baselineVersion, runUrl: verdict.url })
    input.log(markdown)
    if (input.pullRequest) await commentOnPullRequest(input, markdown)
    return { exitCode: verdict.check.ok ? 0 : 1, markdown }
  } catch (error) {
    input.log(`ci-check could not run: ${(error as Error).message}`)
    return { exitCode: 2, markdown: null }
  }
}

/** Edits the comment this check left earlier on the pull request, or adds the first one. */
async function commentOnPullRequest(input: CiRunInput, markdown: string): Promise<void> {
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
