import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runCiCheck, type CiRunInput } from './ci-run'

const sha = 'a'.repeat(64)
const snapshot = {
  format: 1,
  packageName: 'com.demo',
  versionName: '2',
  versionCode: null,
  flow: { name: 'login', sha256: 'f'.repeat(64), steps: 1 },
  device: { model: 'x', sdk: 33, width: 1, height: 1, density: 1, locale: 'en' },
  capturedAt: 1,
  durationMs: 1,
  complete: true,
  steps: [],
  screens: [{ id: 's', activity: 'a', label: 'l', hash: 'h', structure: [], elements: [], volatile: [], shotSha256: sha, step: 0, calls: [] }],
  edges: [],
  notifications: [],
}

function harness(ok: boolean, comments: { id: number; body: string }[] = []) {
  const seen: string[] = []
  const bodies: Record<string, string> = {}
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
  const fake: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname
    const method = init?.method ?? 'GET'
    seen.push(`${method} ${path}`)
    bodies[`${method} ${path}`] = String(init?.body ?? '')
    if (path.endsWith('/ui-snapshots') && method === 'POST') return reply({ id: 'uis_1', missingShots: [sha] }, 201)
    if (path.includes('/shots/')) return reply({ stored: true })
    if (path.endsWith('/ci/check')) {
      const check = { ok, missing: ok ? [] : ['GET api.demo.com /v1/feed'], shapeChanged: [], added: [], incomplete: false, baselineCalls: 1, runCalls: 0 }
      return reply({ check, baselineUpdated: false, baselineVersion: '1', versionName: '2', packageName: 'com.demo', flow: 'login', url: 'https://cloud/run' })
    }
    if (path.endsWith('/comments') && method === 'GET') return reply(comments)
    return reply({})
  }
  const input: CiRunInput = {
    server: 'https://cloud.test',
    token: 'tok',
    snapshotJson: JSON.stringify(snapshot),
    shot: async () => new Uint8Array([1]),
    updateBaseline: false,
    pullRequest: { repository: 'o/r', number: 7, token: 'gh' },
    fetch: fake,
    log: () => {},
  }
  return { input, seen, bodies }
}

test('a missing baseline call exits 1 after uploading the run and its screenshot, and comments once', async () => {
  const { input, seen, bodies } = harness(false)
  const result = await runCiCheck(input)
  assert.equal(result.exitCode, 1)
  assert.deepEqual(seen, [
    'POST /v1/workspaces/current/ui-snapshots',
    `PUT /v1/workspaces/current/ui-snapshots/uis_1/shots/${sha}`,
    'POST /v1/workspaces/current/ci/check',
    'GET /repos/o/r/issues/7/comments',
    'POST /repos/o/r/issues/7/comments',
  ])
  assert.ok(bodies['POST /repos/o/r/issues/7/comments'].includes('GET api.demo.com /v1/feed'))
})

test('a pass exits 0, and the comment from an earlier run is edited, not added', async () => {
  const { input, seen } = harness(true, [{ id: 99, body: '<!-- sideglass-ci --> old' }])
  assert.equal((await runCiCheck(input)).exitCode, 0)
  assert.equal(seen.at(-1), 'PATCH /repos/o/r/issues/comments/99')
})

test('--update-baseline is sent to the check; no pull request means no GitHub call', async () => {
  const { input, seen, bodies } = harness(true)
  await runCiCheck({ ...input, updateBaseline: true, pullRequest: null })
  assert.equal(JSON.parse(bodies['POST /v1/workspaces/current/ci/check']).updateBaseline, true)
  assert.ok(!seen.some((line) => line.includes('/repos/')))
})

test('a server refusal exits 2, not 1: the check did not run', async () => {
  const { input } = harness(true)
  const result = await runCiCheck({ ...input, fetch: async () => new Response(JSON.stringify({ error: 'nope' }), { status: 401 }) })
  assert.equal(result.exitCode, 2)
})
