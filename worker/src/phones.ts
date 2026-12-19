import { importPhoneKey, PHONE_TOKEN_TTL_MS, signPhoneToken, verifyPhoneToken, type PhoneClaims } from '../../src/shared-phone-token'
import { randomId } from './crypto'
import { CloudError } from './errors'
import type { PhoneSession, Workspace } from './model'
import type { Store } from './store'

/**
 * Cloud phones (P4-01 to P4-04). The worker decides who may rent a phone and for how long, signs a
 * short-lived Ed25519 token per phone, and meters minutes from the lab's heartbeats. The lab holds
 * only the public key, so it can verify a token on its own but never mint one.
 */

/** A lab host and the slots on it that are cloud phones. `id` is its public origin and the token's `host` claim. */
export interface PhoneHost {
  id: string
  slots: number[]
}

/** A session with no heartbeat for this long is quiet: the lab beats every 60 s, so that is two misses and some slack. */
export const BEAT_LIVE_MS = 150_000

/** How long after expiry the lab may still report that a phone ended. */
const END_REPORT_GRACE_MS = 24 * 3600_000

/** Parses SIDEGLASS_PHONE_HOSTS: `[{"id":"https://lab1.example","slots":[1,2,3,4]}]`. */
export function parsePhoneHosts(raw: string | undefined): PhoneHost[] {
  if (!raw) return []
  const list = JSON.parse(raw) as unknown
  if (!Array.isArray(list)) throw new Error('SIDEGLASS_PHONE_HOSTS must be a JSON array.')
  return list.map((item) => {
    const host = item as { id?: unknown; slots?: unknown }
    if (typeof host.id !== 'string' || !/^https:\/\//.test(host.id) || !Array.isArray(host.slots) || !host.slots.every((n) => Number.isInteger(n) && n > 0)) {
      throw new Error('Each phone host needs an https id and a list of slot numbers.')
    }
    return { id: host.id.replace(/\/+$/, ''), slots: host.slots as number[] }
  })
}

export interface Allowance {
  /** Phones at once. */
  phones: number
  /** Minutes per calendar month. */
  minutes: number
  /** False when the workspace is suspended or its phones were stopped. */
  running: boolean
}

export interface PhoneTokens {
  id: string
  host: string
  slot: number
  /** Where the browser opens the phone, and where it posts the ui token once (sets an HttpOnly cookie). */
  url: string
  loginUrl: string
  uiToken: string
  mcpToken: string
  mcpUrl: string
  expiresAt: number
  minutesLeft: number
}

export type HeartbeatReply = { ok: true; minutesLeft: number } | { ok: false; stop: string; revoke: string[] }

export const monthStart = (now: number): number => {
  const d = new Date(now)
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)
}

/** Whole minutes a session is billed: from open to its end or last beat, rounded up, at least one. */
export function billedMinutes(session: PhoneSession): number {
  const to = session.endedAt ?? session.lastBeatAt
  return Math.max(1, Math.ceil((to - session.openedAt) / 60_000))
}

export class Phones {
  private key: Promise<{ sign: CryptoKey; publicX: string }> | null = null

  constructor(
    private readonly store: Store,
    private readonly now: () => number,
    private readonly secret: string | undefined,
    private readonly hosts: PhoneHost[],
  ) {}

  /** True when [host] is a configured lab and every slot in [slots] is one of its cloud phones. */
  ownsSlots(host: string, slots: number[]): boolean {
    const known = this.hosts.find((h) => h.id === host)
    return !!known && slots.length > 0 && slots.every((slot) => known.slots.includes(slot))
  }

  /** The session a phone token belongs to. A flow run's lab calls with it, so it only reaches that run's workspace. */
  async sessionOf(token: string): Promise<{ claims: PhoneClaims; session: PhoneSession }> {
    const signing = await this.signing()
    const check = await verifyPhoneToken([signing.publicX], token, this.now())
    if (!check.ok) throw new CloudError(401, 'token', `Phone token refused: ${check.reason}.`)
    const session = await this.store.phoneSessions.byId(check.claims.jti)
    if (!session || session.workspaceId !== check.claims.ws) throw new CloudError(401, 'token', 'Unknown phone session.')
    return { claims: check.claims, session }
  }

  private signing() {
    if (!this.secret || !this.hosts.length) throw new CloudError(503, 'phones', 'Cloud phones are not set up yet.')
    return (this.key ??= importPhoneKey(this.secret))
  }

  /** Public keys the labs verify with (served at /.well-known/sideglass-phone-keys.json). */
  async publicKeys(): Promise<{ keys: { kty: 'OKP'; crv: 'Ed25519'; x: string }[] }> {
    if (!this.secret) return { keys: [] }
    return { keys: [{ kty: 'OKP', crv: 'Ed25519', x: (await this.signing()).publicX }] }
  }

  async usedMinutes(workspaceId: string): Promise<number> {
    const sessions = await this.store.phoneSessions.listSince(workspaceId, monthStart(this.now()))
    // Flow runs play on phone sessions too, so this is every phone minute, each counted once (P4-13).
    return sessions.reduce((sum, session) => sum + billedMinutes(session), 0)
  }

  /** Sessions of this workspace that have not ended: what the plan's "phones at once" counts. */
  private async mine(workspaceId: string): Promise<PhoneSession[]> {
    return this.store.phoneSessions.open(workspaceId)
  }

  /** [at]: a lab runner asking for a phone on one of its own free slots (flow replay), instead of any free one. */
  async open(workspace: Workspace, allowance: Allowance, at?: { host: string; slots: number[] }): Promise<PhoneTokens> {
    const signing = await this.signing()
    if (allowance.phones < 1) throw new CloudError(402, 'plan', 'Your plan has no cloud phones. Upgrade to Pro or Team.')
    if (!allowance.running) throw new CloudError(403, 'phones', 'Cloud phones are stopped for this workspace.')
    const used = await this.usedMinutes(workspace.id)
    if (used >= allowance.minutes) throw new CloudError(402, 'minutes', 'No phone minutes left this month.')
    // Taking a slot is one step at a time: two opens that both saw it free would both mint tokens for it.
    const until = this.now() + 10_000
    let held = false
    for (let attempt = 0; attempt < 5 && !held; attempt++) {
      held = await this.store.locks.claim('phone-open', this.now(), until)
      if (!held) await new Promise((resolve) => setTimeout(resolve, 60))
    }
    if (!held) throw new CloudError(503, 'busy', 'Cloud phones are busy right now. Try again.')
    try {
      // Counted inside the lock: two opens that both saw room under the plan's cap must not both go on.
      if ((await this.mine(workspace.id)).length >= allowance.phones) throw new CloudError(409, 'phones', `Your plan runs ${allowance.phones} phone${allowance.phones === 1 ? '' : 's'} at a time. Close one first.`)
      // A slot stays taken until the lab says the phone was rebuilt, or the lab's token lease on it has run out.
      const taken = new Set((await this.store.phoneSessions.held(this.now())).map((s) => `${s.host}#${s.slot}`))
      const slot = this.hosts
        .flatMap((host) => host.slots.map((n) => ({ host: host.id, slot: n })))
        .filter((s) => !at || (s.host === at.host && at.slots.includes(s.slot)))
        .find((s) => !taken.has(`${s.host}#${s.slot}`))
      if (!slot) throw new CloudError(503, 'capacity', 'Every cloud phone is busy. Try again in a few minutes.')
      const now = this.now()
      const session: PhoneSession = { id: randomId('ph'), workspaceId: workspace.id, host: slot.host, slot: slot.slot, openedAt: now, lastBeatAt: now, endedAt: null, endReason: null, leaseUntil: now + PHONE_TOKEN_TTL_MS, releasedAt: null }
      await this.store.phoneSessions.put(session)
      return await this.tokens(signing.sign, session, allowance.minutes - used)
    } finally {
      await this.store.locks.release('phone-open', until)
    }
  }

  /** New tokens for a session still open: the browser calls this while the phone is in use. */
  async refresh(workspace: Workspace, id: string, allowance: Allowance): Promise<PhoneTokens> {
    const signing = await this.signing()
    const session = await this.store.phoneSessions.get(workspace.id, id)
    if (!session || session.endedAt !== null) throw new CloudError(404, 'phone', 'That phone session has ended.')
    if (!allowance.running) throw new CloudError(403, 'phones', 'Cloud phones are stopped for this workspace.')
    const left = allowance.minutes - (await this.usedMinutes(workspace.id))
    if (left <= 0) throw new CloudError(402, 'minutes', 'No phone minutes left this month.')
    return this.tokens(signing.sign, session, left)
  }

  async close(workspaceId: string, id: string, reason = 'closed'): Promise<{ closed: true; minutes: number }> {
    const session = await this.store.phoneSessions.get(workspaceId, id)
    if (!session) throw new CloudError(404, 'phone', 'No such phone session.')
    if (session.endedAt === null) await this.end(session, this.now(), reason)
    return { closed: true, minutes: billedMinutes({ ...session, endedAt: session.endedAt ?? this.now() }) }
  }

  private async end(session: PhoneSession, at: number, reason: string): Promise<void> {
    session.endedAt = at
    session.endReason = reason
    await this.store.phoneSessions.put(session)
  }

  private async tokens(sign: CryptoKey, session: PhoneSession, minutesLeft: number): Promise<PhoneTokens> {
    const exp = this.now() + PHONE_TOKEN_TTL_MS
    // The lab may keep the phone until this token expires, so the slot stays taken until then.
    if (exp > session.leaseUntil) {
      session.leaseUntil = exp
      await this.store.phoneSessions.put(session)
    }
    const claims = (scope: PhoneClaims['scope']): PhoneClaims => ({ ws: session.workspaceId, phone: session.slot, host: session.host, scope, exp, jti: session.id })
    return {
      id: session.id,
      host: session.host,
      slot: session.slot,
      url: `${session.host}/d/${session.slot}/`,
      loginUrl: `${session.host}/cloud/login`,
      mcpUrl: `${session.host}/d/${session.slot}/mcp`,
      uiToken: await signPhoneToken(sign, claims('ui')),
      mcpToken: await signPhoneToken(sign, claims('mcp')),
      expiresAt: exp,
      minutesLeft,
    }
  }

  /**
   * The lab's heartbeat. The token is the credential: it must verify and match the host and slot it names.
   * The reply tells the lab to stop the phone (session ended or revoked, workspace stopped, minutes used up).
   */
  async heartbeat(token: string, input: { host: unknown; phone: unknown; state: unknown; reason: unknown }, workspaceOf: (id: string) => Promise<{ workspace: Workspace; allowance: Allowance } | null>): Promise<HeartbeatReply> {
    const signing = await this.signing()
    // Only the report that a phone ended is taken on an expired token: a phone can outlive its token.
    const reportingEnd = input.state === 'ended'
    const check = await verifyPhoneToken([signing.publicX], token, reportingEnd ? this.now() - END_REPORT_GRACE_MS : this.now())
    if (!check.ok) throw new CloudError(401, 'token', `Phone token refused: ${check.reason}.`)
    const { claims } = check
    if (claims.host !== input.host || claims.phone !== input.phone) throw new CloudError(403, 'token', 'The token is for another phone.')
    const session = await this.store.phoneSessions.byId(claims.jti)
    if (!session || session.workspaceId !== claims.ws) throw new CloudError(401, 'token', 'Unknown phone session.')
    if (reportingEnd) {
      // The lab has rebuilt the phone: the slot can go to someone else now.
      if (session.endedAt === null) await this.end(session, this.now(), typeof input.reason === 'string' ? input.reason.slice(0, 80) : 'ended by the lab')
      session.releasedAt = this.now()
      await this.store.phoneSessions.put(session)
      return { ok: false, stop: 'ended', revoke: [session.id] }
    }
    // An ended session never comes back, and the lab is told to drop its token.
    if (session.endedAt !== null) return { ok: false, stop: session.endReason ?? 'ended', revoke: [session.id] }
    const scope = await workspaceOf(session.workspaceId)
    if (!scope || !scope.allowance.running) {
      await this.end(session, this.now(), 'workspace stopped')
      return { ok: false, stop: 'workspace stopped', revoke: [session.id] }
    }
    // The beat counts before the check, so the last minute is billed even when it uses the allowance up.
    session.lastBeatAt = this.now()
    await this.store.phoneSessions.put(session)
    const left = scope.allowance.minutes - (await this.usedMinutes(session.workspaceId))
    if (left <= 0) {
      await this.end(session, this.now(), 'out of minutes')
      return { ok: false, stop: 'out of minutes', revoke: [session.id] }
    }
    return { ok: true, minutesLeft: left }
  }

  /**
   * Cron: a session that stopped beating has ended, as of its last beat, which is where billing stops. Its
   * slot is released only when the lab's token lease has run out: until then the lab may still hold the phone
   * (it stops it itself at that point), and a slot given away earlier would put two customers on one phone.
   */
  async reap(): Promise<number> {
    let ended = 0
    const now = this.now()
    for (const session of await this.store.phoneSessions.open()) {
      if (now - session.lastBeatAt < BEAT_LIVE_MS || now < session.leaseUntil) continue
      await this.end(session, session.lastBeatAt, 'no heartbeat')
      session.releasedAt = now
      await this.store.phoneSessions.put(session)
      ended += 1
    }
    return ended
  }
}
