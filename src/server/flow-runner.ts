/**
 * Scheduled flow replay on the lab's cloud phones (P4-13, P4-14). Set SIDEGLASS_FLOW_RUNNER_KEY (the worker has the
 * same secret) and, while a cloud phone is free, the lab asks the worker for the next queued run:
 *
 *   - the claim names this host and its free slots; the worker opens a phone session on one of them for the run's
 *     workspace and replies with the flow, its secrets and that session's phone token;
 *   - the lab binds the slot with the token like a customer's phone, so its heartbeats meter the run as ordinary phone
 *     minutes (billed once), and keeps the token fresh while the flow plays;
 *   - the snapshot (screens, each step's API calls and response shapes) and its screenshots go up with the phone
 *     token, then the result. The phone is then ended and rebuilt from the clean image like any other session.
 *
 * The secrets live in memory for the run only; nothing the lab logs or uploads holds one.
 */
import type { PlayResult } from '../main/flow-run'
import type { Flow } from '../main/ui-flow'
import { scrubSecrets } from '../main/ui-flow'

export interface FlowJob {
  runId: string
  flow: Flow
  secrets: Record<string, string>
  /** A CI run's build (P4-25), downloaded for the run: installed instead of the app from F-Droid. */
  apk?: Uint8Array
}

export interface FlowRunnerOptions {
  /** The worker's origin. */
  api: string
  /** SIDEGLASS_FLOW_RUNNER_KEY. */
  key: string
  /** This host's id, as in phone tokens. */
  hostId: string
  /** Cloud phone slots nobody holds and that are not being rebuilt. */
  freeSlots: () => number[]
  /** Binds [slot] to the run's phone session (or refreshes it): what a customer's browser does with its token. */
  bind: (slot: number, token: string) => Promise<boolean>
  /** Starts the phone, installs the app if needed and plays the flow. */
  play: (slot: number, job: FlowJob) => Promise<PlayResult>
  /** Ends the phone session and rebuilds the phone. */
  release: (slot: number, reason: string) => Promise<void>
  fetch?: typeof fetch
  log?: (line: string) => void
  /** How often the phone token is renewed during a run (it lasts 15 minutes). */
  refreshMs?: number
  /** How often the run tells the gate the phone is in use, so it is not stopped as idle. */
  keepAliveMs?: number
}

interface Claim {
  run: { id: string } | null
  flow?: Flow
  secrets?: Record<string, string>
  phone?: { slot: number; uiToken: string }
  /** The run installs a build the CI check uploaded (P4-25). */
  build?: boolean
}

export class FlowRunner {
  private running = false
  private readonly doFetch: typeof fetch

  constructor(private readonly options: FlowRunnerOptions) {
    this.doFetch = options.fetch ?? fetch
  }

  get busy(): boolean {
    return this.running
  }

  private url(path: string): string {
    return `${this.options.api.replace(/\/+$/, '')}${path}`
  }

  private async call(path: string, token: string, init: { method: string; body?: string | Uint8Array; type?: string }): Promise<Response> {
    return this.doFetch(this.url(path), {
      method: init.method,
      headers: { authorization: `Bearer ${token}`, 'content-type': init.type ?? 'application/json' },
      body: init.body as BodyInit | undefined,
    })
  }

  /** One look for work. Plays at most one run at a time, so a lab never fills every phone with scheduled runs. */
  async tick(): Promise<'idle' | 'ran'> {
    if (this.running) return 'idle'
    const slots = this.options.freeSlots()
    if (!slots.length) return 'idle'
    this.running = true
    try {
      const res = await this.call('/cloud/flow-runs/claim', this.options.key, { method: 'POST', body: JSON.stringify({ host: this.options.hostId, slots }) })
      if (!res.ok) {
        this.log(`flow runs: claim refused (${res.status})`)
        return 'idle'
      }
      const claim = (await res.json()) as Claim
      if (!claim.run || !claim.flow || !claim.phone) return 'idle'
      await this.runOne({ runId: claim.run.id, flow: claim.flow, secrets: claim.secrets ?? {} }, claim.phone.slot, claim.phone.uiToken, claim.build === true)
      return 'ran'
    } catch (error) {
      this.log(`flow runs: ${(error as Error).message}`)
      return 'idle'
    } finally {
      this.running = false
    }
  }

  private async runOne(job: FlowJob, slot: number, firstToken: string, build = false): Promise<void> {
    const values = Object.values(job.secrets)
    const scrub = (text: string) => scrubSecrets(text, values).slice(0, 500)
    let token = firstToken
    const path = (tail: string) => `/cloud/flow-runs/${encodeURIComponent(job.runId)}${tail}`
    const finish = (body: Record<string, unknown>) => this.call(path('/finish'), token, { method: 'POST', body: JSON.stringify(body) })
    this.log(`phone ${slot}: flow run ${job.runId} (${job.flow.package})`)
    if (!(await this.options.bind(slot, token))) {
      await finish({ passed: false, error: 'The cloud phone could not be opened for the run.' }).catch(() => undefined)
      return this.options.release(slot, 'flow run could not bind')
    }
    let lastRefresh = Date.now()
    const keepAlive = setInterval(() => {
      void (async () => {
        if (Date.now() - lastRefresh >= (this.options.refreshMs ?? 10 * 60_000)) {
          lastRefresh = Date.now()
          const res = await this.call(path('/token'), token, { method: 'POST' })
          if (res.ok) token = ((await res.json()) as { uiToken: string }).uiToken
        }
        await this.options.bind(slot, token)
      })().catch((error: Error) => this.log(`phone ${slot}: keeping the run's phone: ${error.message}`))
    }, this.options.keepAliveMs ?? 60_000)
    try {
      if (build) {
        const res = await this.call(path('/build'), token, { method: 'GET' })
        if (!res.ok) throw new Error(`The run's build could not be fetched (${res.status}).`)
        job.apk = new Uint8Array(await res.arrayBuffer())
      }
      const result = await this.options.play(slot, job)
      await this.upload(path, () => token, result)
      const failed = result.failed
      const res = await finish(result.complete ? { passed: true } : { passed: false, failedStep: failed?.index, error: scrub(failed?.error ?? 'The run stopped early.'), failShot: failed?.shotSha256 ?? undefined })
      this.log(`phone ${slot}: flow run ${job.runId} ${result.complete ? 'passed' : 'failed'} (${res.status})`)
    } catch (error) {
      const message = scrub((error as Error).message)
      this.log(`phone ${slot}: flow run ${job.runId} failed: ${message}`)
      await finish({ passed: false, error: message }).catch(() => undefined)
    } finally {
      clearInterval(keepAlive)
      await this.options.release(slot, 'flow run done')
    }
  }

  /** The snapshot, then the screenshots the worker does not have yet. */
  private async upload(path: (tail: string) => string, token: () => string, result: PlayResult): Promise<void> {
    // The workspace's owner confirmed they may run the app when they saved and scheduled the flow.
    const body = JSON.stringify({ ...result.snapshot, confirmedRight: true })
    const res = await this.call(path('/snapshot'), token(), { method: 'POST', body })
    if (!res.ok) throw new Error(`the snapshot upload was refused (${res.status}): ${(await res.text()).slice(0, 200)}`)
    const { missingShots = [] } = (await res.json()) as { missingShots?: string[] }
    for (const sha of missingShots) {
      const png = result.shots.get(sha)
      if (png) await this.call(path(`/shots/${sha}`), token(), { method: 'PUT', body: new Uint8Array(png), type: 'image/png' })
    }
  }

  private log(line: string): void {
    this.options.log?.(line)
  }
}
