/**
 * Sideglass Cloud on the lab server (P4-01 to P4-06). Set SIDEGLASS_CLOUD_PUBKEYS (or
 * SIDEGLASS_CLOUD_JWKS_URL) and the lab also accepts per-phone tokens signed by sideglass-worker:
 *
 *   - a token opens one phone (`phone`) on this host (`host`) for the `ui` or `mcp` scope, until `exp`;
 *   - the first token that touches a phone binds it to that session (`jti`); another session gets 409
 *     until the phone has been stopped and rebuilt from a clean container;
 *   - a signed heartbeat goes to the worker every minute per bound phone, and the worker meters minutes
 *     from them. The reply can stop the phone or revoke a session at once;
 *   - a phone with no input for 5 minutes, or whose token has run out, is stopped;
 *   - a phone is dirty until a rebuild has succeeded in this process: every slot is rebuilt at start-up, and a
 *     failed rebuild is retried, so a restart or a crash never hands one customer's phone to the next.
 *
 * The lab holds only public keys. SIDEGLASS_TOKEN stays the admin path and is checked by the caller.
 */
import { verifyPhoneToken, type PhoneClaims } from '../shared-phone-token'

export interface CloudOptions {
  /** Ed25519 public keys (base64url `x`). Tried in turn, so a key can be rotated. */
  publicKeys: () => Promise<string[]>
  /** This host's id: the `host` claim a token must carry. */
  hostId: string
  /** The worker's origin, for heartbeats. Unset: no metering (a lab with no worker, e.g. tests). */
  api?: string
  fetch?: typeof fetch
  now?: () => number
  /** The phone slots this lab runs as cloud phones. */
  slots: number[]
  /** Stops the phone's session. */
  stopPhone: (slot: number) => Promise<void>
  /**
   * The run's capture and recordings, asked for just before the phone is stopped and wiped, and handed to the worker
   * (P4-10). Without it nothing is kept. Each file is at most RUN_FILE_MAX bytes.
   */
  collect?: (slot: number) => Promise<{ kind: 'capture' | 'video'; name: string; bytes: Uint8Array }[]>
  /** Wipes the phone's lab state and rebuilds its container from the clean image. */
  recycle: (slot: number) => Promise<void>
  log?: (line: string) => void
  idleMs?: number
  beatMs?: number
}

export type Authz = { ok: true; claims: PhoneClaims } | { ok: false; status: 401 | 403 | 409 | 503; reason: string }

interface Bound {
  claims: PhoneClaims
  /** The newest token seen for this session: the one the heartbeat presents. */
  token: string
  lastInput: number
  lastBeat: number
}

export class CloudGate {
  private readonly bound = new Map<number, Bound>()
  /** Slots not yet rebuilt in this process (or whose rebuild failed): nobody may bind them. */
  private readonly dirty = new Set<number>()
  private readonly resetting = new Set<number>()
  private readonly lastReset = new Map<number, number>()
  /** Sessions that ended but whose end the worker has not heard yet: told when the slot's rebuild works, even a retry's. */
  private readonly unreported = new Map<number, { state: Bound; reason: string }>()
  /** Session ids that may not come back, until their token would have expired anyway. */
  private readonly revoked = new Map<string, number>()
  private readonly now: () => number
  private readonly doFetch: typeof fetch
  readonly idleMs: number
  readonly beatMs: number

  constructor(private readonly options: CloudOptions) {
    this.now = options.now ?? Date.now
    this.doFetch = options.fetch ?? fetch
    this.idleMs = options.idleMs ?? 5 * 60_000
    this.beatMs = options.beatMs ?? 60_000
    for (const slot of options.slots) this.dirty.add(slot)
  }

  /** Rebuilds every slot before it can be used. Awaiting it is optional: phones are refused until their slot is done. */
  async start(): Promise<void> {
    await Promise.all([...this.dirty].map((slot) => this.rebuild(slot)))
  }

  private async rebuild(slot: number): Promise<boolean> {
    if (this.resetting.has(slot)) return false
    this.resetting.add(slot)
    this.lastReset.set(slot, this.now())
    try {
      await this.options.stopPhone(slot)
      await this.options.recycle(slot)
      this.dirty.delete(slot)
      const pending = this.unreported.get(slot)
      if (pending) {
        this.unreported.delete(slot)
        await this.tell(pending.state, pending.reason)
      }
      return true
    } catch (error) {
      // The slot stays out of service: a phone that could not be rebuilt must not reach the next customer.
      this.log(`phone ${slot}: reset failed, phone stays out of service: ${(error as Error).message}`)
      return false
    } finally {
      this.resetting.delete(slot)
    }
  }

  private isRevoked(jti: string): boolean {
    const until = this.revoked.get(jti)
    if (until === undefined) return false
    if (until <= this.now()) {
      this.revoked.delete(jti)
      return false
    }
    return true
  }

  /** Is this token allowed to use `slot` for `scope` now? Binds the phone to the session on first use. */
  async authorize(token: string | null, slot: number, scope: 'ui' | 'mcp' | 'any'): Promise<Authz> {
    if (!token) return { ok: false, status: 401, reason: 'no phone token' }
    const check = await verifyPhoneToken(await this.options.publicKeys(), token, this.now())
    if (!check.ok) return { ok: false, status: 401, reason: check.reason }
    const { claims } = check
    if (claims.host !== this.options.hostId) return { ok: false, status: 403, reason: 'token is for another host' }
    if (claims.phone !== slot) return { ok: false, status: 403, reason: 'token is for another phone' }
    if (scope !== 'any' && claims.scope !== scope) return { ok: false, status: 403, reason: `token does not allow ${scope}` }
    if (this.isRevoked(claims.jti)) return { ok: false, status: 401, reason: 'revoked' }
    if (this.dirty.has(slot)) return { ok: false, status: 503, reason: 'phone is being reset' }
    const now = this.now()
    const current = this.bound.get(slot)
    if (current && current.claims.jti !== claims.jti) return { ok: false, status: 409, reason: 'phone is in use' }
    if (current) {
      // A refreshed token for the same session: keep the one that lasts longest.
      if (claims.exp > current.claims.exp) {
        current.claims = claims
        current.token = token
      }
      current.lastInput = now
    } else {
      this.bound.set(slot, { claims, token, lastInput: now, lastBeat: 0 })
      this.log(`phone ${slot} bound to ${claims.ws} (${claims.jti})`)
    }
    return { ok: true, claims }
  }

  /** Input on a phone the session already holds (a WebSocket message): keeps it from going idle. */
  touch(slot: number): void {
    const current = this.bound.get(slot)
    if (current) current.lastInput = this.now()
  }

  isBound(slot: number): boolean {
    return this.bound.has(slot)
  }

  /** Called every few seconds: idle and expired phones stop, bound phones beat. */
  async tick(): Promise<void> {
    const now = this.now()
    for (const [slot, state] of [...this.bound]) {
      if (now - state.lastInput >= this.idleMs) await this.end(slot, 'idle')
      else if (now >= state.claims.exp) await this.end(slot, 'token expired')
      else if (now - state.lastBeat >= this.beatMs) await this.beat(slot, state)
    }
    // A slot whose rebuild failed is tried again once a minute.
    for (const slot of [...this.dirty]) {
      if (!this.bound.has(slot) && now - (this.lastReset.get(slot) ?? 0) >= this.beatMs) await this.rebuild(slot).then((ok) => ok && this.log(`phone ${slot} is back in service`))
    }
  }

  private async beat(slot: number, state: Bound): Promise<void> {
    state.lastBeat = this.now()
    if (!this.options.api) return
    try {
      const res = await this.doFetch(`${this.options.api.replace(/\/+$/, '')}/cloud/heartbeat`, {
        method: 'POST',
        headers: { authorization: `Bearer ${state.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ phone: slot, host: this.options.hostId, state: 'running' }),
      })
      if (res.status === 401 || res.status === 403 || res.status === 402) return await this.end(slot, `worker refused the heartbeat (${res.status})`)
      if (!res.ok) return void this.log(`phone ${slot}: heartbeat ${res.status}`)
      const reply = (await res.json()) as { stop?: string; revoke?: string[] }
      for (const jti of reply.revoke ?? []) this.revoked.set(jti, this.now() + 24 * 3600_000)
      if (reply.stop || this.isRevoked(state.claims.jti)) await this.end(slot, reply.stop ?? 'revoked')
    } catch (error) {
      // The worker being unreachable must not bill or hold a phone for ever: the token's own expiry still stops it.
      this.log(`phone ${slot}: heartbeat failed: ${(error as Error).message}`)
    }
  }

  /** Stop the phone and rebuild it, then tell the worker the slot is free. The session's token never works again. */
  async end(slot: number, reason: string): Promise<void> {
    const state = this.bound.get(slot)
    if (!state) return
    this.log(`phone ${slot} ending (${reason})`)
    // The record of the run goes to the worker while the phone still holds it; a failure here never keeps the phone.
    await this.handIn(state).catch((error: Error) => this.log(`phone ${slot}: could not hand in the run files: ${error.message}`))
    this.bound.delete(slot)
    // Refused from here on, even though the same token (and cookie) is still valid and the rebuilt phone is free.
    this.revoked.set(state.claims.jti, this.now() + 24 * 3600_000)
    this.dirty.add(slot)
    this.unreported.set(slot, { state, reason })
    await this.rebuild(slot)
  }

  private async handIn(state: Bound): Promise<void> {
    if (!this.options.api || !this.options.collect) return
    const slot = state.claims.phone
    const files = await this.options.collect(slot)
    for (const file of files) {
      const query = new URLSearchParams({ host: this.options.hostId, phone: String(slot), kind: file.kind, name: file.name })
      const res = await this.doFetch(`${this.options.api.replace(/\/+$/, '')}/cloud/run-file?${query}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${state.token}`, 'content-type': 'application/octet-stream' },
        body: file.bytes as BodyInit,
      })
      // 404: this phone was not an agent run (a person's window); nothing to keep.
      if (res.status === 404) return
      if (!res.ok) this.log(`phone ${slot}: the worker refused ${file.name} (${res.status})`)
    }
  }

  /** Slots that are not usable: being rebuilt, or whose rebuild failed. */
  outOfService(): number[] {
    return [...this.dirty]
  }

  /**
   * The worker frees the slot when told (or when the token lease runs out). The worker accepts this one
   * call on an expired token, so a phone that outlived its token still gets reported.
   */
  private async tell(state: Bound, reason: string): Promise<void> {
    if (!this.options.api) return
    await this.doFetch(`${this.options.api.replace(/\/+$/, '')}/cloud/heartbeat`, {
      method: 'POST',
      headers: { authorization: `Bearer ${state.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ phone: state.claims.phone, host: this.options.hostId, state: 'ended', reason }),
    }).catch((error: Error) => this.log(`phone ${state.claims.phone}: could not report the end: ${error.message}`))
  }

  private log(line: string): void {
    this.options.log?.(line)
  }
}

/** The public keys: a fixed list from SIDEGLASS_CLOUD_PUBKEYS, or the worker's key list, cached for 10 minutes. */
export function keySource(env: { pubkeys?: string; jwksUrl?: string }, doFetch: typeof fetch = fetch, now: () => number = Date.now): (() => Promise<string[]>) | null {
  const fixed = (env.pubkeys ?? '').split(',').map((k) => k.trim()).filter(Boolean)
  if (!fixed.length && !env.jwksUrl) return null
  let cache: { at: number; keys: string[] } | null = null
  return async () => {
    if (fixed.length || !env.jwksUrl) return fixed
    if (cache && now() - cache.at < 600_000) return cache.keys
    try {
      const res = await doFetch(env.jwksUrl)
      const body = (await res.json()) as { keys?: { x?: string }[] }
      const keys = (body.keys ?? []).map((k) => k.x).filter((x): x is string => typeof x === 'string')
      if (res.ok && keys.length) cache = { at: now(), keys }
    } catch {
      // Keep the last list when the worker cannot be reached.
    }
    return cache?.keys ?? []
  }
}
