import type { AuthApi, AuthCredential, IssuedSession } from '../src/auth'
import { CloudError } from '../src/errors'

/**
 * thecurio-auth for app `sideglass`, in memory, until thecurious#2968 is deployed. One person per verified
 * email, as auth links them; magic-link tokens and Google codes work once; sessions last 30 days.
 */
export class FakeAuth implements AuthApi {
  /** auth user id by email. */
  readonly people = new Map<string, string>()
  readonly sessions = new Map<string, { userId: string; email: string; expiresAt: number }>()
  readonly links = new Map<string, string>()
  readonly codes = new Map<string, { email: string; name: string | null }>()
  readonly calls: string[] = []
  private counter = 0
  private linkCount = 0

  constructor(private readonly clock: { now(): number } = { now: () => Date.now() }) {}

  private next(prefix: string): string {
    this.counter += 1
    return `${prefix}_${this.counter.toString().padStart(4, '0')}_${crypto.randomUUID().replaceAll('-', '')}`
  }

  private personOf(email: string): string {
    const known = this.people.get(email)
    if (known) return known
    const id = crypto.randomUUID()
    this.people.set(email, id)
    return id
  }

  /** The code auth.kwiktwik.com puts on `#thecurio_code=` after Google. */
  googleCode(email: string, name: string | null = null): string {
    const code = this.next('wlc')
    this.codes.set(code, { email: email.toLowerCase(), name })
    return code
  }

  async createMagicLink(input: { email: string; ip: string | null }) {
    this.calls.push('createMagicLink')
    const email = input.email.trim().toLowerCase()
    if (!email.includes('@')) throw new CloudError(400, 'email', 'Email is invalid')
    // Hex, like auth's tokens, so tests can find it in the email text.
    const token = `${(++this.linkCount).toString(16).padStart(4, '0')}${crypto.randomUUID().replaceAll('-', '')}`
    this.links.set(token, email)
    return { email, token, expiresAt: new Date(this.clock.now() + 15 * 60_000).toISOString() }
  }

  async openSession(credential: AuthCredential): Promise<IssuedSession> {
    this.calls.push(`openSession:${credential.provider}`)
    let email: string | undefined
    let name: string | null = null
    if (credential.provider === 'email') {
      email = this.links.get(credential.token)
      this.links.delete(credential.token)
    } else {
      const code = this.codes.get(credential.code)
      this.codes.delete(credential.code)
      email = code?.email
      name = code?.name ?? null
    }
    if (!email) throw new CloudError(400, 'link', 'This sign-in link has expired or was already used.')
    const userId = this.personOf(email)
    const token = this.next('st')
    const expiresAt = this.clock.now() + 30 * 86_400_000
    this.sessions.set(token, { userId, email, expiresAt })
    return { token, userId, expiresAt: new Date(expiresAt).toISOString(), email, name }
  }

  async readSession(token: string) {
    this.calls.push('readSession')
    const session = this.sessions.get(token)
    if (!session || session.expiresAt <= this.clock.now()) return null
    return { userId: session.userId, email: session.email, expiresAt: new Date(session.expiresAt).toISOString() }
  }

  async refreshSession(token: string) {
    this.calls.push('refreshSession')
    const session = this.sessions.get(token)
    if (!session || session.expiresAt <= this.clock.now()) return null
    session.expiresAt = this.clock.now() + 30 * 86_400_000
    return { token, userId: session.userId, email: session.email, expiresAt: new Date(session.expiresAt).toISOString() }
  }

  async revokeSession(token: string) {
    this.calls.push('revokeSession')
    this.sessions.delete(token)
  }
}
