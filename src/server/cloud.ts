/**
 * Sideglass Cloud on the lab server (P4-01 to P4-06). Set SIDEGLASS_CLOUD_PUBKEYS (or
 * SIDEGLASS_CLOUD_JWKS_URL) and the lab also accepts per-phone tokens signed by sideglass-worker:
 *
 *   - a token opens one phone (`phone`) on this host (`host`) for the `ui` or `mcp` scope, until `exp`;
 *   - the first token that touches a phone binds it to that session (`jti`); another session gets 409
 *     until the phone has been stopped and rebuilt from a clean container;
 *   - a signed heartbeat goes to the worker every minute per bound phone, and the worker meters minutes
 *     from them. The reply can stop the phone or revoke a session at once;
 *   - a phone with no input for 5 minutes, or whose token has run out, is stopped.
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
  /** Stops the phone's session. */
  stopPhone: (slot: number) => Promise<void>
  /** Rebuilds the phone's container from the clean image and wipes its data. */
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
  private readonly recycling = new Set<number>()
  private readonly revoked = new Set<string>()
  private readonly now: () => number
  private readonly doFetch: typeof fetch
  readonly idleMs: number
  readonly beatMs: number

  constructor(private readonly options: CloudOptions) {
    this.now = options.now ?? Date.now
    this.doFetch = options.fetch ?? fetch
    this.idleMs = options.idleMs ?? 5 * 60_000
    this.beatMs = options.beatMs ?? 60_000
  }

  /** Is this token allowed to use `slot` for `scope` now? Binds the phone to the session on first use. */
  async authorize(token: string | null, slot: number, scope: 'ui' | 'mcp'): Promise<Authz> {
    if (!token) return { ok: false, status: 401, reason: 'no phone token' }
    const check = await verifyPhoneToken(await this.options.publicKeys(), token, this.now())
    if (!check.ok) return { ok: false, status: 401, reason: check.reason }
    const { claims } = check
    if (claims.host !== this.options.hostId) return { ok: false, status: 403, reason: 'token is for another host' }
    if (claims.phone !== slot) return { ok: false, status: 403, reason: 'token is for another phone' }
    if (claims.scope !== scope) return { ok: false, status: 403, reason: `token does not allow ${scope}` }
    if (this.revoked.has(claims.jti)) return { ok: false, status: 401, reason: 'revoked' }
    if (this.recycling.has(slot)) return { ok: false, status: 503, reason: 'phone is being reset' }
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
      for (const jti of reply.revoke ?? []) this.revoked.add(jti)
      if (reply.stop || this.revoked.has(state.claims.jti)) await this.end(slot, reply.stop ?? 'revoked')
    } catch (error) {
      // The worker being unreachable must not bill or hold a phone for ever: the token's own expiry still stops it.
      this.log(`phone ${slot}: heartbeat failed: ${(error as Error).message}`)
    }
  }

  /** Stop the phone, rebuild it from the clean image, then free the slot. */
  async end(slot: number, reason: string): Promise<void> {
    const state = this.bound.get(slot)
    if (!state || this.recycling.has(slot)) return
    this.log(`phone ${slot} ending (${reason})`)
    this.bound.delete(slot)
    this.recycling.add(slot)
    try {
      await this.options.stopPhone(slot)
      await this.tell(state, 'ended', reason)
      await this.options.recycle(slot)
    } catch (error) {
      // Keep the slot out of service: a phone that could not be rebuilt must not reach the next customer.
      this.log(`phone ${slot}: reset failed, phone stays out of service: ${(error as Error).message}`)
      return
    }
    this.recycling.delete(slot)
  }

  /** Slots a failed reset has left out of service. */
  outOfService(): number[] {
    return [...this.recycling]
  }

  private async tell(state: Bound, kind: 'ended', reason: string): Promise<void> {
    if (!this.options.api || this.now() >= state.claims.exp) return
    await this.doFetch(`${this.options.api.replace(/\/+$/, '')}/cloud/heartbeat`, {
      method: 'POST',
      headers: { authorization: `Bearer ${state.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ phone: state.claims.phone, host: this.options.hostId, state: kind, reason }),
    }).catch(() => undefined)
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
