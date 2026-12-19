import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { PlayResult } from '../main/flow-run'
import type { UiSnapshot } from '../main/ui-snapshot'
import { FlowRunner, type FlowJob } from './flow-runner'

const FLOW = { name: 'Sign in', package: 'com.demo.shop', steps: [{ do: 'launch' as const }, { do: 'text' as const, secret: 'password' }] }

function fakeWorker(claim: unknown) {
  const calls: { path: string; auth: string; body: unknown }[] = []
  const fetchImpl = async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname
    const body = init?.body instanceof Uint8Array ? `bytes:${init.body.byteLength}` : init?.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ path, auth: String((init?.headers as Record<string, string>).authorization), body })
    if (path.endsWith('/claim')) return Response.json(claim)
    if (path.endsWith('/snapshot')) return Response.json({ id: 'uis_1', missingShots: ['a'.repeat(64)] }, { status: 201 })
    if (path.endsWith('/token')) return Response.json({ uiToken: 'tok-2' })
    if (path.endsWith('/build')) return new Response(new Uint8Array([0x50, 0x4b, 3, 4]))
    return Response.json({ ok: true })
  }
  return { calls, fetchImpl: fetchImpl as typeof fetch }
}

const result = (complete: boolean): PlayResult => ({
  snapshot: { format: 1, packageName: FLOW.package } as unknown as UiSnapshot,
  shots: new Map([['a'.repeat(64), Buffer.from('png')]]),
  complete,
  failed: complete ? undefined : { index: 1, error: 'typed hunter2 nowhere', shotSha256: 'a'.repeat(64) },
  secrets: ['hunter2'],
})

function runner(claim: unknown, play: (slot: number, job: FlowJob) => Promise<PlayResult>, free = [2]) {
  const worker = fakeWorker(claim)
  const events: string[] = []
  const r = new FlowRunner({
    api: 'https://cloud.test',
    key: 'runner-key',
    hostId: 'https://lab1.test',
    freeSlots: () => free,
    bind: async (slot, token) => (events.push(`bind ${slot} ${token}`), true),
    release: async (slot, reason) => void events.push(`release ${slot} ${reason}`),
    play,
    fetch: worker.fetchImpl,
  })
  return { r, worker, events }
}

const claimed = { run: { id: 'frn_1' }, flow: FLOW, secrets: { password: 'hunter2' }, phone: { slot: 2, uiToken: 'tok-1' } }

test('the lab claims a run for its free phone, binds it, plays it, uploads the snapshot and shots, then finishes and frees the phone (P4-13)', async () => {
  let played: FlowJob | undefined
  const { r, worker, events } = runner(claimed, async (_slot, job) => ((played = job), result(true)))
  assert.equal(await r.tick(), 'ran')
  assert.deepEqual(played, { runId: 'frn_1', flow: FLOW, secrets: { password: 'hunter2' } })
  assert.deepEqual(worker.calls.map((c) => [c.path, c.auth]), [
    ['/cloud/flow-runs/claim', 'Bearer runner-key'],
    ['/cloud/flow-runs/frn_1/snapshot', 'Bearer tok-1'],
    [`/cloud/flow-runs/frn_1/shots/${'a'.repeat(64)}`, 'Bearer tok-1'],
    ['/cloud/flow-runs/frn_1/finish', 'Bearer tok-1'],
  ])
  assert.deepEqual(worker.calls[0].body, { host: 'https://lab1.test', slots: [2] })
  assert.equal((worker.calls[1].body as { confirmedRight: boolean }).confirmedRight, true)
  assert.deepEqual(worker.calls[3].body, { passed: true })
  assert.deepEqual(events, ['bind 2 tok-1', 'release 2 flow run done'])
})

test('a failed run reports its step and a scrubbed error; nothing is claimed with no free phone', async () => {
  const { r, worker } = runner(claimed, async () => result(false))
  await r.tick()
  const finish = worker.calls.find((c) => c.path.endsWith('/finish'))!.body as Record<string, unknown>
  assert.deepEqual(finish, { passed: false, failedStep: 1, error: 'typed *** nowhere', failShot: 'a'.repeat(64) })

  const crash = runner(claimed, async () => {
    throw new Error('adb lost hunter2')
  })
  await crash.r.tick()
  assert.deepEqual(crash.worker.calls.at(-1)!.body, { passed: false, error: 'adb lost ***' })
  assert.deepEqual(crash.events.at(-1), 'release 2 flow run done')

  const none = runner(claimed, async () => result(true), [])
  assert.equal(await none.r.tick(), 'idle')
  assert.equal(none.worker.calls.length, 0)
  const empty = runner({ run: null }, async () => result(true))
  assert.equal(await empty.r.tick(), 'idle')
  assert.deepEqual(empty.events, [])
})

test('a CI run fetches its build with the phone token and plays with it; a build that cannot be fetched fails the run (P4-25)', async () => {
  let played: FlowJob | undefined
  const { r, worker } = runner({ ...claimed, build: true }, async (_slot, job) => ((played = job), result(true)))
  await r.tick()
  assert.deepEqual([...(played?.apk ?? [])], [0x50, 0x4b, 3, 4])
  assert.deepEqual(worker.calls[1], { path: '/cloud/flow-runs/frn_1/build', auth: 'Bearer tok-1', body: undefined })

  const gone = runner({ ...claimed, build: true }, async () => result(true))
  const fetchImpl = gone.worker.fetchImpl
  ;(gone.r as unknown as { doFetch: typeof fetch }).doFetch = (async (url: string | URL | Request, init?: RequestInit) =>
    String(url).endsWith('/build') ? new Response('gone', { status: 404 }) : fetchImpl(url, init)) as typeof fetch
  await gone.r.tick()
  assert.deepEqual(gone.worker.calls.at(-1)!.body, { passed: false, error: "The run's build could not be fetched (404)." })
})
