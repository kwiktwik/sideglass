import { randomId } from './crypto'
import { CloudError } from './errors'
import type { AgentRun, AgentRunEvent, AgentRunFile, PhoneSession, Workspace } from './model'
import { billedMinutes, type Allowance, type Phones, type PhoneTokens } from './phones'
import type { ExportBucket } from './service'
import type { Store } from './store'
import { imageType } from './ui-changes'

/**
 * Agent runs (P4-08 to P4-10). A workspace has one stable MCP URL, /mcp/<workspace id>, that takes its API
 * token. The first call rents a cloud phone and starts a run on it; every later call goes to the same phone
 * until it ends (idle, out of minutes, closed). The worker forwards each call to the lab with the phone's
 * own short-lived MCP token, and keeps a record: each tool call, the pictures it returned, and, when the
 * lab hands them in as the phone ends, the capture and any recorded video.
 */

/** What one record keeps of a call's arguments and of its answer. */
const ARGS_MAX = 2000
const SUMMARY_MAX = 600
/** Most calls recorded per run, so a loop cannot grow a record for ever. Later calls still run. */
export const RUN_EVENTS_MAX = 2000
const SHOT_MAX_BYTES = 2 * 1024 * 1024
/** Pictures kept per run. */
const SHOTS_MAX = 300
export const RUN_FILE_MAX_BYTES = { capture: 25 * 1024 * 1024, video: 50 * 1024 * 1024 } as const
const FILES_MAX = 12
/** A body forwarded to the phone's upload route. */
export const AGENT_UPLOAD_MAX_BYTES = 100 * 1024 * 1024

export type RunFileKind = AgentRunFile['kind']

export const runFileKey = (workspaceId: string, runId: string, fileId: string) => `runs/${workspaceId}/${runId}/${fileId}`

const VIDEO_TYPES: Record<string, string> = { webm: 'video/webm', mp4: 'video/mp4' }

/** The content type a lab file is stored and served as, or null when it is not one we keep. */
export function runFileType(kind: string, name: string): string | null {
  if (kind === 'capture') return /\.har$/i.test(name) ? 'application/json' : null
  if (kind === 'video') return VIDEO_TYPES[name.split('.').pop()?.toLowerCase() ?? ''] ?? null
  return null
}

interface JsonRpc {
  id?: string | number | null
  method?: string
  params?: { name?: unknown; arguments?: unknown }
  result?: { isError?: boolean; content?: { type?: string; text?: string; data?: string; mimeType?: string }[] }
  error?: { message?: string }
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text)

function bytesOf(base64: string): Uint8Array | null {
  try {
    const raw = atob(base64)
    const out = new Uint8Array(raw.length)
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i)
    return out
  } catch {
    return null
  }
}

/** The JSON-RPC messages in a body or an answer: one object, or a batch. Anything else is none. */
function messages(text: string): JsonRpc[] {
  try {
    const value = JSON.parse(text) as unknown
    return (Array.isArray(value) ? value : [value]).filter((item): item is JsonRpc => !!item && typeof item === 'object')
  } catch {
    return []
  }
}

export class AgentRuns {
  constructor(
    private readonly store: Store,
    private readonly bucket: ExportBucket | null,
    private readonly now: () => number,
    private readonly doFetch: typeof fetch,
    private readonly phones: Phones,
  ) {}

  /** The workspace's open run and tokens for its phone, or a new phone and run when it has none. */
  private async ensure(workspace: Workspace, allowance: Allowance): Promise<{ tokens: PhoneTokens; run: AgentRun }> {
    // One first call at a time: two that both found no run would rent two phones.
    const until = this.now() + 15_000
    const lock = `agent-run:${workspace.id}`
    let held = false
    for (let attempt = 0; attempt < 40 && !held; attempt++) {
      held = await this.store.locks.claim(lock, this.now(), until)
      if (!held) await new Promise((resolve) => setTimeout(resolve, 100))
    }
    if (!held) throw new CloudError(503, 'busy', 'Starting the phone is taking long. Try again.')
    try {
      for (const session of await this.store.phoneSessions.open(workspace.id)) {
        const run = await this.store.agentRuns.bySession(session.id)
        if (run) return { tokens: await this.phones.refresh(workspace, session.id, allowance), run }
      }
      const tokens = await this.phones.open(workspace, allowance)
      const run: AgentRun = { id: randomId('ar'), workspaceId: workspace.id, sessionId: tokens.id, startedAt: this.now(), shareId: null }
      await this.store.agentRuns.put(run)
      return { tokens, run }
    } finally {
      await this.store.locks.release(lock, until)
    }
  }

  /** One MCP request from an agent: forwarded to the phone, recorded, and answered as the phone answered. */
  async mcp(workspace: Workspace, allowance: Allowance, request: Request): Promise<Response> {
    if (request.method !== 'POST') {
      return new Response(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Use POST (stateless MCP)' }, id: null }), { status: 405, headers: { allow: 'POST', 'content-type': 'application/json' } })
    }
    const body = await request.text()
    if (body.length > 2 * 1024 * 1024) throw new CloudError(413, 'size', 'An MCP request can be at most 2 MB. Upload files instead.')
    const { tokens, run } = await this.ensure(workspace, allowance)
    const sent = messages(body).filter((message) => message.method === 'tools/call')
    const at = this.now()
    let answer: Response
    try {
      answer = await this.doFetch(tokens.mcpUrl, {
        method: 'POST',
        headers: { authorization: `Bearer ${tokens.mcpToken}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body,
      })
    } catch {
      throw new CloudError(502, 'phone', 'The phone did not answer. Try again in a moment.')
    }
    const text = await answer.text()
    if (sent.length) await this.record(run, sent, messages(text), at)
    return new Response(text, { status: answer.status, headers: { 'content-type': answer.headers.get('content-type') ?? 'application/json' } })
  }

  /** An agent's file, sent on to the phone's upload route; the answer holds the id tools take. */
  async upload(workspace: Workspace, allowance: Allowance, request: Request, name: string): Promise<Response> {
    const declared = Number(request.headers.get('content-length') ?? 0)
    if (declared > AGENT_UPLOAD_MAX_BYTES) throw new CloudError(413, 'size', 'An upload can be at most 100 MB.')
    if (!request.body) throw new CloudError(400, 'file', 'Send the file as the request body.')
    const { tokens } = await this.ensure(workspace, allowance)
    const answer = await this.doFetch(`${tokens.host}/d/${tokens.slot}/upload?name=${encodeURIComponent(name)}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokens.mcpToken}`, 'content-type': 'application/octet-stream', ...(declared ? { 'content-length': String(declared) } : {}) },
      body: request.body,
      // @ts-expect-error Workers and Node need `duplex` to stream a request body.
      duplex: 'half',
    })
    return new Response(await answer.text(), { status: answer.status, headers: { 'content-type': 'application/json' } })
  }

  private async record(run: AgentRun, sent: JsonRpc[], got: JsonRpc[], at: number): Promise<void> {
    const byId = new Map(got.filter((message) => message.id !== undefined).map((message) => [message.id, message]))
    for (const call of sent) {
      if ((await this.store.agentRuns.events.list(run.id)).length >= RUN_EVENTS_MAX) return
      const reply = call.id === undefined ? undefined : byId.get(call.id)
      const content = reply?.result?.content ?? []
      const failed = !reply || Boolean(reply.error) || Boolean(reply.result?.isError)
      const words = reply?.error?.message ?? content.filter((item) => item.type === 'text').map((item) => item.text ?? '').join(' ')
      const shot = await this.keepShot(run, content)
      await this.store.agentRuns.events.append({
        runId: run.id,
        workspaceId: run.workspaceId,
        at,
        tool: clip(String(call.params?.name ?? 'unknown'), 80),
        args: clip(JSON.stringify(call.params?.arguments ?? {}), ARGS_MAX),
        ok: !failed,
        summary: clip(words || (shot ? 'Screenshot' : failed ? 'No answer' : 'Done'), SUMMARY_MAX),
        shotId: shot,
      })
    }
  }

  /** The first picture in a tool's answer, kept in R2 for the record. */
  private async keepShot(run: AgentRun, content: NonNullable<NonNullable<JsonRpc['result']>['content']>): Promise<string | null> {
    const image = content.find((item) => item.type === 'image' && typeof item.data === 'string')
    if (!image || !this.bucket) return null
    const bytes = bytesOf(image.data as string)
    const type = bytes && imageType(bytes)
    if (!bytes || !type || bytes.byteLength > SHOT_MAX_BYTES) return null
    const shots = (await this.store.agentRuns.files.list(run.id)).filter((file) => file.kind === 'screenshot').length
    if (shots >= SHOTS_MAX) return null
    const id = randomId('rf')
    const key = runFileKey(run.workspaceId, run.id, id)
    await this.bucket.put(key, bytes, { httpMetadata: { contentType: type } })
    await this.store.agentRuns.files.add({ id, runId: run.id, workspaceId: run.workspaceId, kind: 'screenshot', name: `step-${shots + 1}.${type === 'image/png' ? 'png' : type === 'image/jpeg' ? 'jpg' : 'webp'}`, contentType: type, bytes: bytes.byteLength, at: this.now(), r2Key: key })
    return id
  }

  /**
   * The lab hands in the capture or a recording as it ends a phone, with the phone token. The file goes
   * to the run of that session; it is refused for a session that was already released or has no run.
   */
  async receiveFile(token: string, input: { host: unknown; phone: unknown; kind: string; name: string }, bytes: Uint8Array): Promise<{ stored: true; id: string }> {
    const { session } = await this.phones.authenticate(token, input, true)
    if (session.releasedAt !== null) throw new CloudError(409, 'phone', 'That phone session is over.')
    const run = await this.store.agentRuns.bySession(session.id)
    if (!run) throw new CloudError(404, 'run', 'No agent run on that phone.')
    if (!this.bucket) throw new CloudError(503, 'storage', 'Run files cannot be stored: no bucket is set up.')
    const name = input.name.replace(/[^\w.\- ]/g, '_').slice(0, 100) || 'file'
    const type = runFileType(input.kind, name)
    if (!type || (input.kind !== 'capture' && input.kind !== 'video')) throw new CloudError(415, 'file', 'Only a .har capture or a .webm or .mp4 video is kept.')
    const kind: RunFileKind = input.kind
    if (bytes.byteLength > RUN_FILE_MAX_BYTES[kind]) throw new CloudError(413, 'size', `A ${kind} can be at most ${RUN_FILE_MAX_BYTES[kind] / 1024 / 1024} MB.`)
    if ((await this.store.agentRuns.files.list(run.id)).filter((file) => file.kind !== 'screenshot').length >= FILES_MAX) throw new CloudError(409, 'files', 'This run already holds the most files.')
    const id = randomId('rf')
    const key = runFileKey(run.workspaceId, run.id, id)
    await this.bucket.put(key, bytes, { httpMetadata: { contentType: type } })
    await this.store.agentRuns.files.add({ id, runId: run.id, workspaceId: run.workspaceId, kind, name, contentType: type, bytes: bytes.byteLength, at: this.now(), r2Key: key })
    return { stored: true, id }
  }

  // --- reading a record ---

  async list(workspaceId: string, origin: string) {
    const runs = await this.store.agentRuns.list(workspaceId, 50)
    return { runs: await Promise.all(runs.map((run) => this.summary(run, origin))) }
  }

  async get(workspaceId: string, id: string, origin: string) {
    const run = await this.store.agentRuns.get(workspaceId, id)
    if (!run) throw new CloudError(404, 'run', 'No such run.')
    return this.detail(run, origin, true)
  }

  async share(workspaceId: string, id: string, on: boolean, origin: string) {
    const run = await this.store.agentRuns.get(workspaceId, id)
    if (!run) throw new CloudError(404, 'run', 'No such run.')
    if (on && !run.shareId) run.shareId = randomId('rs')
    if (!on) run.shareId = null
    await this.store.agentRuns.put(run)
    return this.summary(run, origin)
  }

  /** What a share link shows: no workspace, no arguments (they can hold what the agent typed). */
  async shared(shareId: string, origin: string) {
    const run = await this.store.agentRuns.byShare(shareId)
    if (!run) throw new CloudError(404, 'share', 'This share link does not exist.')
    const detail = await this.detail(run, origin, false)
    return { ...detail, files: detail.files.map((file) => ({ ...file, url: `/r/${shareId}/files/${file.id}` })) }
  }

  /**
   * A stored file, for the workspace (`byRun` is the run id the caller named) or through a share link (`shared`).
   * A shared capture leaves out the timeline labels, which hold what the agent typed and the keys it pressed.
   */
  async file(run: AgentRun | null, fileId: string, shared = false): Promise<Response> {
    const file = run && (await this.store.agentRuns.files.get(run.id, fileId))
    const object = file && this.bucket ? await this.bucket.get(file.r2Key) : null
    if (!file || !object) throw new CloudError(404, 'file', 'No such file.')
    const inline = file.kind !== 'capture'
    const body = shared && file.kind === 'capture' ? sharedCapture(await new Response(object.body).text()) : object.body
    return new Response(body, {
      headers: {
        'content-type': file.contentType,
        'content-disposition': `${inline ? 'inline' : 'attachment'}; filename="${file.name.replace(/"/g, '')}"`,
        'cache-control': 'private, no-store',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; sandbox",
      },
    })
  }

  runOf(workspaceId: string, id: string): Promise<AgentRun | null> {
    return this.store.agentRuns.get(workspaceId, id)
  }

  runByShare(shareId: string): Promise<AgentRun | null> {
    return this.store.agentRuns.byShare(shareId)
  }

  private async session(run: AgentRun): Promise<PhoneSession | null> {
    return this.store.phoneSessions.get(run.workspaceId, run.sessionId)
  }

  private async summary(run: AgentRun, origin: string) {
    const session = await this.session(run)
    const events = await this.store.agentRuns.events.list(run.id)
    return {
      id: run.id,
      startedAt: run.startedAt,
      status: session && session.endedAt === null ? ('running' as const) : ('ended' as const),
      endedAt: session?.endedAt ?? null,
      endReason: session?.endReason ?? null,
      minutes: session ? billedMinutes(session) : 0,
      calls: events.length,
      failed: events.filter((event) => !event.ok).length,
      shareUrl: run.shareId ? `${origin}/r/${run.shareId}` : null,
    }
  }

  private async detail(run: AgentRun, origin: string, withArgs: boolean) {
    const events: AgentRunEvent[] = await this.store.agentRuns.events.list(run.id)
    const files = await this.store.agentRuns.files.list(run.id)
    return {
      ...(await this.summary(run, origin)),
      events: events.map((event) => ({ seq: event.seq, at: event.at, tool: event.tool, ...(withArgs ? { args: event.args } : {}), ok: event.ok, summary: event.summary, shotId: event.shotId })),
      files: files.map((file) => ({ id: file.id, kind: file.kind, name: file.name, contentType: file.contentType, bytes: file.bytes, at: file.at, url: `/v1/workspaces/current/runs/${run.id}/files/${file.id}` })),
    }
  }
}

/** A capture for a share link: the HAR without timeline labels. One that is not a HAR is not served at all. */
function sharedCapture(text: string): string {
  let har: { log?: { _sideglass?: { inputs?: unknown } } }
  try {
    har = JSON.parse(text)
  } catch {
    throw new CloudError(404, 'file', 'No such file.')
  }
  if (!har?.log || typeof har.log !== 'object') throw new CloudError(404, 'file', 'No such file.')
  const inputs = har.log._sideglass?.inputs
  if (har.log._sideglass) {
    har.log._sideglass = {
      inputs: Array.isArray(inputs) ? inputs.map((input: { id?: unknown; at?: unknown; device?: unknown; kind?: unknown }) => ({ id: input?.id, at: input?.at, device: input?.device, kind: input?.kind })) : [],
    }
  }
  return JSON.stringify(har)
}
