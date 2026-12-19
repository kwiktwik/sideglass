import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runCiCheck, runCiOnCloudPhone, type CiCloudInput, type CiRunInput } from './ci-run'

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

/** A worker with one saved flow; the run queued with the build goes queued -> running -> [end]. */
function cloudHarness(end: { status: 'passed' | 'failed'; snapshotId: string | null; error?: string }, ok = true, saved = [{ id: 'flw_1', name: 'login', packageName: 'com.demo' }]) {
  const base = harness(ok)
  const states = ['running', end.status]
  const seen: string[] = []
  const sent: Record<string, { body: unknown; type: string }> = {}
  const fake: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname.replace('/v1/workspaces/current', '')
    const method = init?.method ?? 'GET'
    seen.push(`${method} ${path}`)
    sent[`${method} ${path}`] = { body: init?.body, type: String((init?.headers as Record<string, string>)['content-type'] ?? '') }
    const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
    if (path === '/flows' && method === 'GET') return reply({ flows: saved })
    if (path === '/flows' && method === 'POST') return reply({ id: 'flw_new', name: 'login', packageName: 'com.demo' }, 201)
    if (path === '/flows/flw_1' && method === 'PUT') return reply(saved[0])
    if (/^\/flows\/\w+\/runs$/.test(path)) return reply({ id: 'frn_1', status: 'queued', snapshotId: null, error: null, build: true }, 201)
    if (path.endsWith('/runs/frn_1')) {
      const status = states.shift() ?? end.status
      return reply({ id: 'frn_1', status, snapshotId: status === end.status ? end.snapshotId : null, error: end.error ?? null })
    }
    return base.input.fetch(url, init)
  }
  const input: CiCloudInput = {
    server: 'https://cloud.test',
    token: 'tok',
    flowName: 'login',
    apk: new Uint8Array([0x50, 0x4b, 3, 4]),
    updateBaseline: false,
    pullRequest: null,
    fetch: fake,
    log: () => {},
    sleep: async () => {},
  }
  return { input, seen, sent, ciBody: () => base.bodies['POST /v1/workspaces/current/ci/check'] }
}

test('cloud phone: the build goes up with a run of the named flow, the job waits for it, then judges the run it captured (P4-25)', async () => {
  const { input, seen, sent, ciBody } = cloudHarness({ status: 'passed', snapshotId: 'uis_run' }, false)
  const result = await runCiOnCloudPhone(input)
  assert.equal(result.exitCode, 1)
  assert.deepEqual(seen, ['GET /flows', 'POST /flows/flw_1/runs', 'GET /flows/flw_1/runs/frn_1', 'GET /flows/flw_1/runs/frn_1', 'POST /ci/check'])
  assert.equal(sent['POST /flows/flw_1/runs'].type, 'application/vnd.android.package-archive')
  assert.deepEqual([...(sent['POST /flows/flw_1/runs'].body as Uint8Array)], [0x50, 0x4b, 3, 4])
  assert.equal(JSON.parse(ciBody()).snapshotId, 'uis_run')
  assert.match(result.markdown!, /GET api\.demo\.com \/v1\/feed/)
})

test('cloud phone: a flow file is saved under the name first, created when there is none', async () => {
  const flowText = JSON.stringify({ name: 'login', package: 'com.demo', steps: [{ do: 'launch' }] })
  const update = cloudHarness({ status: 'passed', snapshotId: 'uis_run' })
  assert.equal((await runCiOnCloudPhone({ ...update.input, flowText })).exitCode, 0)
  assert.deepEqual(update.seen.slice(0, 3), ['GET /flows', 'PUT /flows/flw_1', 'POST /flows/flw_1/runs'])
  const create = cloudHarness({ status: 'passed', snapshotId: 'uis_run' }, true, [])
  assert.equal((await runCiOnCloudPhone({ ...create.input, flowText })).exitCode, 0)
  assert.deepEqual(create.seen.slice(0, 3), ['GET /flows', 'POST /flows', 'POST /flows/flw_new/runs'])
})

test('cloud phone: no saved flow, a run that recorded nothing, or a run that never ends exits 2, not 1', async () => {
  const missing = cloudHarness({ status: 'passed', snapshotId: 'x' }, true, [])
  const logs: string[] = []
  assert.equal((await runCiOnCloudPhone({ ...missing.input, log: (line) => logs.push(line) })).exitCode, 2)
  assert.match(logs.join('\n'), /no saved flow named "login"/)

  const nothing = cloudHarness({ status: 'failed', snapshotId: null, error: 'The build could not be installed: INSTALL_FAILED_OLDER_SDK' })
  const why: string[] = []
  assert.equal((await runCiOnCloudPhone({ ...nothing.input, log: (line) => why.push(line) })).exitCode, 2)
  assert.match(why.join('\n'), /INSTALL_FAILED_OLDER_SDK/)

  const stuck = cloudHarness({ status: 'passed', snapshotId: 'x' })
  assert.equal((await runCiOnCloudPhone({ ...stuck.input, timeoutMs: -1 })).exitCode, 2)
})

test('cloud phone: a run that stopped on a step still uploaded its snapshot, so the check judges it', async () => {
  const { input, ciBody } = cloudHarness({ status: 'failed', snapshotId: 'uis_broken', error: 'step 2 failed' })
  assert.equal((await runCiOnCloudPhone(input)).exitCode, 0)
  assert.equal(JSON.parse(ciBody()).snapshotId, 'uis_broken')
})
