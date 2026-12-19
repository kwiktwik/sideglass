import { SECRET_NAME, parseFlow, type Flow } from '../../src/main/ui-flow'
import { decryptText, encryptText, randomId } from './crypto'
import { CloudError } from './errors'
import type { FlowRow, FlowRunRow, Workspace } from './model'
import type { PhoneTokens } from './phones'
import type { Store } from './store'

/**
 * Saved flows and scheduled replay on cloud phones (P4-11 to P4-15). A flow is the file the desktop runner plays
 * (src/main/ui-flow.ts). Local replay is the desktop's own and costs nothing; everything here is the paid part: a
 * schedule queues a run, a lab runner (src/server/flow-runner.ts) claims it with a cloud phone session, plays it and
 * uploads the snapshot. The run is billed as that session's phone minutes, and the runner that claims it receives the
 * flow's secrets and nobody else ever does.
 */

export const MIN_EVERY_MINUTES = 60
export const MAX_EVERY_MINUTES = 7 * 24 * 60
/** What a run is assumed to take until one has been measured. */
export const DEFAULT_RUN_MINUTES = 5
/** A run claimed and not finished for this long is failed, so a runner that died does not bill forever. */
export const RUN_TIMEOUT_MS = 30 * 60_000
const MAX_SECRET_VALUE = 500
const MAX_SECRETS = 20
const MAX_FLOWS = 100
const MONTH_MINUTES = 30 * 24 * 60

const PRESETS: Record<string, number> = { hourly: 60, daily: 24 * 60, weekly: MAX_EVERY_MINUTES }

/** Minutes between runs from "hourly", "daily", "weekly" or a number of minutes (60 to 10080). null stops the schedule. */
export function parseEvery(value: unknown): number | null {
  if (value === null) return null
  const minutes = typeof value === 'string' && value in PRESETS ? PRESETS[value] : value
  if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < MIN_EVERY_MINUTES || minutes > MAX_EVERY_MINUTES) {
    throw new CloudError(400, 'schedule', 'A schedule runs from hourly to weekly: hourly, daily, weekly, or a whole number of minutes from 60 to 10080.')
  }
  return minutes
}

/** Phone minutes a month of runs would use if every scheduled, unpaused flow ran as often as it is set to. */
export function projectedMinutes(flows: Pick<FlowRow, 'everyMinutes' | 'paused' | 'lastRunMinutes'>[]): number {
  return flows.reduce((sum, flow) => (flow.paused || !flow.everyMinutes ? sum : sum + Math.floor(MONTH_MINUTES / flow.everyMinutes) * (flow.lastRunMinutes ?? DEFAULT_RUN_MINUTES)), 0)
}

/** Replaces every secret value in [text] with ***. */
export function scrubText(text: string, values: readonly string[]): string {
  let out = text
  for (const value of values) if (value.length > 0) out = out.split(value).join('***')
  return out
}

/** A flow as a member sees it: the steps (a secret step names its secret), the names, never the values. */
export function publicFlow(row: FlowRow) {
  const flow = row.flow as Flow
  return {
    id: row.id,
    name: row.name,
    packageName: row.packageName,
    flow,
    secrets: secretNamesOf(flow),
    everyMinutes: row.everyMinutes,
    nextRunAt: row.nextRunAt,
    paused: row.paused,
    lastRunMinutes: row.lastRunMinutes,
    rightsConfirmedAt: row.rightsConfirmedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

export function publicRun(row: FlowRunRow) {
  const { workspaceId: _workspace, ...rest } = row
  return rest
}

function secretNamesOf(flow: Flow): string[] {
  return [...new Set(flow.steps.flatMap((s) => (s.do === 'text' && 'secret' in s ? [s.secret] : [])))]
}

function validFlow(input: unknown): Flow {
  try {
    return parseFlow(typeof input === 'string' ? input : JSON.stringify(input))
  } catch (error) {
    throw new CloudError(400, 'flow', (error as Error).message)
  }
}

function validSecrets(input: unknown): Record<string, string | null> {
  if (input === undefined) return {}
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new CloudError(400, 'secrets', 'secrets must be an object of name and value.')
  const out: Record<string, string | null> = {}
  for (const [name, value] of Object.entries(input)) {
    if (!SECRET_NAME.test(name)) throw new CloudError(400, 'secrets', `"${name}" is not a secret name: use 1 to 40 letters, digits, dashes or underscores.`)
    // null removes a secret that was stored.
    if (value !== null && (typeof value !== 'string' || value.length === 0 || value.length > MAX_SECRET_VALUE)) {
      throw new CloudError(400, 'secrets', `The value of secret ${name} must be 1 to ${MAX_SECRET_VALUE} characters.`)
    }
    out[name] = value
  }
  return out
}

export const RIGHTS_MESSAGE = 'Confirm you have the right to run and record this app (confirmedRight: true) before it runs on a cloud phone.'

/** A cloud run records the app and stores the recording, so a person must have confirmed they may (as for UI snapshots). */
export function assertRights(row: Pick<FlowRow, 'rightsConfirmedAt'>): void {
  if (row.rightsConfirmedAt === null) throw new CloudError(400, 'rights', RIGHTS_MESSAGE)
}

export class Flows {
  constructor(
    private readonly store: Store,
    private readonly now: () => number,
    private readonly masterKey: string,
  ) {}

  private async openSecrets(workspace: Workspace, row: FlowRow): Promise<Record<string, string>> {
    if (!row.secretsCipher) return {}
    return JSON.parse(await decryptText(this.masterKey, workspace.wrappedKey, row.secretsCipher)) as Record<string, string>
  }

  private async sealSecrets(workspace: Workspace, secrets: Record<string, string>): Promise<string | null> {
    return Object.keys(secrets).length ? encryptText(this.masterKey, workspace.wrappedKey, JSON.stringify(secrets)) : null
  }

  async must(workspaceId: string, id: string): Promise<FlowRow> {
    const row = await this.store.flows.get(workspaceId, id)
    if (!row) throw new CloudError(404, 'flow', 'There is no such flow in this workspace.')
    return row
  }

  async create(workspace: Workspace, input: { name?: unknown; flow?: unknown; secrets?: unknown; confirmedRight?: unknown }): Promise<FlowRow> {
    const flow = validFlow(input.flow)
    const name = typeof input.name === 'string' && input.name.trim() ? input.name.trim().slice(0, 80) : flow.name
    if ((await this.store.flows.list(workspace.id)).length >= MAX_FLOWS) throw new CloudError(409, 'limit', `A workspace can keep ${MAX_FLOWS} flows.`)
    const row: FlowRow = {
      id: randomId('flw'),
      workspaceId: workspace.id,
      name,
      packageName: flow.package,
      flow,
      secretsCipher: null,
      everyMinutes: null,
      nextRunAt: null,
      paused: false,
      lastRunMinutes: null,
      rightsConfirmedAt: input.confirmedRight === true ? this.now() : null,
      createdAt: this.now(),
      updatedAt: this.now(),
    }
    row.secretsCipher = await this.mergeSecrets(workspace, row, flow, validSecrets(input.secrets))
    await this.store.flows.put(row)
    return row
  }

  /** The new sealed secrets: the old ones, plus or minus what was sent, and only names the flow still types. */
  private async mergeSecrets(workspace: Workspace, row: FlowRow, flow: Flow, sent: Record<string, string | null>): Promise<string | null> {
    const kept = await this.openSecrets(workspace, row)
    for (const [name, value] of Object.entries(sent)) {
      if (value === null) delete kept[name]
      else kept[name] = value
    }
    const names = new Set(secretNamesOf(flow))
    for (const name of Object.keys(kept)) if (!names.has(name)) delete kept[name]
    if (Object.keys(kept).length > MAX_SECRETS) throw new CloudError(400, 'secrets', `A flow can hold ${MAX_SECRETS} secrets.`)
    return this.sealSecrets(workspace, kept)
  }

  async update(workspace: Workspace, id: string, input: { name?: unknown; flow?: unknown; secrets?: unknown; confirmedRight?: unknown }): Promise<FlowRow> {
    const row = await this.must(workspace.id, id)
    const flow = input.flow === undefined ? (row.flow as Flow) : validFlow(input.flow)
    const next: FlowRow = {
      ...row,
      name: typeof input.name === 'string' && input.name.trim() ? input.name.trim().slice(0, 80) : row.name,
      packageName: flow.package,
      flow,
      // Another app is another permission: a changed package needs a new confirmation.
      rightsConfirmedAt: input.confirmedRight === true ? this.now() : flow.package === row.packageName ? row.rightsConfirmedAt : null,
      updatedAt: this.now(),
    }
    next.secretsCipher = await this.mergeSecrets(workspace, row, flow, validSecrets(input.secrets))
    await this.store.flows.put(next)
    return next
  }

  /**
   * Sets or clears the cloud schedule. [minutes] is the plan's phone minutes a month. A schedule whose projected use
   * is over them is refused, so a plan's minutes limit how often a flow can run.
   */
  async schedule(workspace: Workspace, id: string, input: { every?: unknown; paused?: unknown; confirmedRight?: unknown }, allowance: { phones: number; minutes: number }): Promise<FlowRow> {
    const row = await this.must(workspace.id, id)
    const next: FlowRow = { ...row, updatedAt: this.now(), ...(input.confirmedRight === true ? { rightsConfirmedAt: this.now() } : {}) }
    if (input.every !== undefined) {
      next.everyMinutes = parseEvery(input.every)
      next.nextRunAt = next.everyMinutes === null ? null : this.now() + next.everyMinutes * 60_000
    }
    if (typeof input.paused === 'boolean') next.paused = input.paused
    if (next.everyMinutes !== null && !next.paused) {
      if (allowance.phones < 1) throw new CloudError(402, 'plan', 'Scheduled replay runs on cloud phones. Upgrade to Pro or Team.')
      assertRights(next)
      const others = (await this.store.flows.list(workspace.id)).filter((flow) => flow.id !== id)
      const projected = projectedMinutes([...others, next])
      if (projected > allowance.minutes) {
        throw new CloudError(402, 'minutes', `This schedule would use about ${projected} phone minutes a month and your plan has ${allowance.minutes}. Choose a longer interval or upgrade.`)
      }
    }
    await this.store.flows.put(next)
    return next
  }

  async remove(workspace: Workspace, id: string): Promise<void> {
    await this.must(workspace.id, id)
    await this.store.flows.remove(workspace.id, id)
  }

  /** Queues a run now. The caller has already checked the plan and the minutes left. */
  async queue(workspace: Workspace, id: string, scheduled: boolean): Promise<FlowRunRow> {
    const row = await this.must(workspace.id, id)
    assertRights(row)
    const run: FlowRunRow = {
      id: randomId('frn'),
      workspaceId: workspace.id,
      flowId: row.id,
      status: 'queued',
      queuedAt: this.now(),
      startedAt: null,
      endedAt: null,
      minutes: 0,
      snapshotId: null,
      failedStep: null,
      error: null,
      failShot: null,
      scheduled,
      sessionId: null,
    }
    await this.store.flowRuns.put(run)
    return run
  }

  /**
   * Every minute: queue a run for each due flow and set its next time, fail runs a dead runner left open. [allowanceOf]
   * says whether a workspace has phone minutes left and may run at all; one that has not gets a failed run on record.
   * [closePhone] ends the phone session a dead run held, so its minutes stop.
   */
  async tick(
    allowanceOf: (workspaceId: string) => Promise<{ allowed: boolean; reason: string } | null>,
    closePhone: (workspaceId: string, sessionId: string) => Promise<unknown>,
  ): Promise<void> {
    const now = this.now()
    for (const row of await this.store.flows.due(now)) {
      const every = (row.everyMinutes ?? MIN_EVERY_MINUTES) * 60_000
      // Skip the times missed while the Worker was down: the next run is one interval from now.
      await this.store.flows.put({ ...row, nextRunAt: now + every })
      const workspace = await this.store.workspaces.byId(row.workspaceId)
      const verdict = workspace ? await allowanceOf(row.workspaceId) : null
      if (!workspace || !verdict) continue
      const open = (await this.store.flowRuns.list(row.workspaceId, row.id, 5)).some((run) => run.status === 'queued' || run.status === 'running')
      if (open) continue
      if (row.rightsConfirmedAt === null) continue
      const run = await this.queue(workspace, row.id, true)
      if (!verdict.allowed) await this.store.flowRuns.put({ ...run, status: 'failed', endedAt: now, error: verdict.reason })
    }
    for (const run of await this.store.flowRuns.running()) {
      if (run.startedAt !== null && now - run.startedAt > RUN_TIMEOUT_MS) {
        const failed: FlowRunRow = { ...run, status: 'failed', endedAt: now, minutes: this.elapsedMinutes(run.startedAt), error: 'The runner stopped answering.' }
        if (!(await this.store.flowRuns.move(failed, 'running'))) continue
        if (run.sessionId) await closePhone(run.workspaceId, run.sessionId).catch(() => undefined)
      }
    }
  }

  private elapsedMinutes(startedAt: number): number {
    return Math.max(1, Math.ceil((this.now() - startedAt) / 60_000))
  }

  /**
   * A lab runner with a free cloud phone takes the oldest queued run it may start, with the flow, its secrets and a
   * phone session on that lab. The run is billed as that session's phone minutes, like any other phone (P4-13).
   * Taking a run is conditional on it still being queued, so two runners never play the same run.
   */
  async claim(deps: {
    allowanceOf: (workspaceId: string) => Promise<{ allowed: boolean; reason: string } | null>
    openPhone: (workspace: Workspace) => Promise<PhoneTokens>
  }): Promise<{ run: ReturnType<typeof publicRun>; flow: Flow; secrets: Record<string, string>; phone: PhoneTokens; confirmedRight: true } | null> {
    for (const run of await this.store.flowRuns.queued(50)) {
      const now = this.now()
      const workspace = await this.store.workspaces.byId(run.workspaceId)
      const row = workspace ? await this.store.flows.get(run.workspaceId, run.flowId) : null
      if (!workspace || !row) {
        await this.store.flowRuns.move({ ...run, status: 'failed', endedAt: now, error: 'The flow was deleted.' }, 'queued')
        continue
      }
      if (row.rightsConfirmedAt === null) {
        await this.store.flowRuns.move({ ...run, status: 'failed', endedAt: now, error: RIGHTS_MESSAGE }, 'queued')
        continue
      }
      const verdict = await deps.allowanceOf(run.workspaceId)
      if (!verdict?.allowed) {
        await this.store.flowRuns.move({ ...run, status: 'failed', endedAt: now, error: verdict?.reason ?? 'The workspace cannot run cloud phones.' }, 'queued')
        continue
      }
      const started: FlowRunRow = { ...run, status: 'running', startedAt: now }
      if (!(await this.store.flowRuns.move(started, 'queued'))) continue
      let phone: PhoneTokens
      try {
        phone = await deps.openPhone(workspace)
      } catch (error) {
        const status = error instanceof CloudError ? error.status : 500
        // The workspace has every phone it may run in use (409), or this lab's phones went (503): the run waits.
        if (status === 409 || status === 503) {
          await this.store.flowRuns.move(run, 'running')
          if (status === 503) return null
          continue
        }
        await this.store.flowRuns.move({ ...started, status: 'failed', endedAt: this.now(), error: (error as Error).message.slice(0, 500) }, 'running')
        continue
      }
      const playing: FlowRunRow = { ...started, sessionId: phone.id }
      await this.store.flowRuns.put(playing)
      // Only a flow a person confirmed reaches here; the lab passes that confirmation on with the snapshot.
      return { run: publicRun(playing), flow: row.flow as Flow, secrets: await this.openSecrets(workspace, row), phone, confirmedRight: true }
    }
    return null
  }

  /** The running run a phone session plays, or a 404 for any other. */
  async runOfSession(workspaceId: string, runId: string, sessionId: string): Promise<FlowRunRow> {
    const run = await this.store.flowRuns.get(workspaceId, runId)
    if (!run || run.sessionId !== sessionId) throw new CloudError(404, 'run', 'There is no such run on this phone.')
    if (run.status !== 'running' || run.startedAt === null) throw new CloudError(409, 'run', 'This run is not running.')
    return run
  }

  /**
   * The runner's result. Nothing a person sees afterwards can hold a secret: the message is scrubbed with this flow's
   * values. [minutes] is what the run's phone session was billed, shown on the run and used to project schedules.
   */
  async finish(
    workspace: Workspace,
    run: FlowRunRow,
    input: { passed?: unknown; failedStep?: unknown; error?: unknown; failShot?: unknown },
    minutes: number,
  ): Promise<FlowRunRow> {
    const row = await this.store.flows.get(workspace.id, run.flowId)
    const values = row ? Object.values(await this.openSecrets(workspace, row)) : []
    const passed = input.passed === true
    const done: FlowRunRow = {
      ...run,
      status: passed ? 'passed' : 'failed',
      endedAt: this.now(),
      minutes,
      failedStep: !passed && Number.isInteger(input.failedStep) ? (input.failedStep as number) : null,
      error: !passed ? scrubText(typeof input.error === 'string' ? input.error : 'The run failed.', values).slice(0, 500) : null,
      failShot: !passed && typeof input.failShot === 'string' && /^[0-9a-f]{64}$/.test(input.failShot) ? input.failShot : null,
    }
    if (!(await this.store.flowRuns.move(done, 'running'))) throw new CloudError(409, 'run', 'This run is not running.')
    if (row && passed) await this.store.flows.put({ ...row, lastRunMinutes: minutes })
    return done
  }

  async runs(workspaceId: string, flowId?: string): Promise<FlowRunRow[]> {
    return this.store.flowRuns.list(workspaceId, flowId)
  }

}
