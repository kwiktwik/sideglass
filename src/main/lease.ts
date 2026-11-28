/**
 * Who may drive one phone. Two agents tapping the same phone break each other's runs, so an
 * agent can claim it for a while. Unclaimed, anyone may drive it, as before. Each action by the
 * holder renews the claim; an agent that crashed loses it when the time runs out.
 */
export class PhoneLease {
  private holder: { owner: string; ttlMs: number; expiresAt: number } | null = null

  constructor(private readonly clock: () => number = Date.now) {}

  /** The current holder, or null when unclaimed or expired. */
  current(): { heldBy: string; expiresAt: number } | null {
    if (this.holder && this.holder.expiresAt <= this.clock()) this.holder = null
    return this.holder ? { heldBy: this.holder.owner, expiresAt: this.holder.expiresAt } : null
  }

  /** Claim or renew for ttlSeconds (10 s to 4 h). Throws when someone else holds it. */
  claim(owner: string, ttlSeconds: number): { heldBy: string; expiresAt: number } {
    const name = owner.trim()
    if (!name) throw new Error('Give owner: a name other agents will see, such as your agent or issue name.')
    const held = this.current()
    if (held && held.heldBy !== name) throw new Error(this.busy(held))
    const ttlMs = Math.round(Math.min(4 * 3600, Math.max(10, ttlSeconds)) * 1000)
    this.holder = { owner: name, ttlMs, expiresAt: this.clock() + ttlMs }
    return { heldBy: name, expiresAt: this.holder.expiresAt }
  }

  /**
   * Let go. Only the holder may: a holder that crashed loses the claim when its time runs out.
   * Returns whether it was held.
   */
  release(owner: string | undefined): boolean {
    const held = this.current()
    if (!held) return false
    if (held.heldBy !== owner?.trim()) throw new Error(`${this.busy(held)} Only they can release it; otherwise it ends by itself when that time runs out.`)
    this.holder = null
    return true
  }

  /** Before an action that changes the phone: throws for anyone but the holder, and renews the holder. */
  check(owner: string | undefined): void {
    const held = this.current()
    if (!held || !this.holder) return
    if (held.heldBy !== owner?.trim()) throw new Error(this.busy(held))
    this.holder.expiresAt = this.clock() + this.holder.ttlMs
  }

  private busy(held: { heldBy: string; expiresAt: number }): string {
    const seconds = Math.max(1, Math.round((held.expiresAt - this.clock()) / 1000))
    return `The phone is claimed by "${held.heldBy}" for ${seconds} more s (until ${new Date(held.expiresAt).toISOString()}). Reading is allowed; wait for them or use another phone. If you are ${held.heldBy}, pass owner: "${held.heldBy}".`
  }
}
