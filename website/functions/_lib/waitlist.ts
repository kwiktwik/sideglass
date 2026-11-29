/** Checks a Sideglass Cloud waitlist sign-up before it is stored. */

export const USE_CASES = ['qa', 'security', 'reverse', 'agents', 'other'] as const
export type UseCase = (typeof USE_CASES)[number]

export interface Signup {
  email: string
  useCase: UseCase | null
}

export type Parsed = { ok: true; signup: Signup } | { ok: false; error: string; bot?: boolean }

// Deliberately loose: one @, a dot in the domain, no spaces. The address is only used to write back.
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** Reads the form fields. `website` is a honeypot: people never see it, bots fill it in. */
export function parseSignup(fields: { email?: unknown; use?: unknown; website?: unknown }): Parsed {
  if (typeof fields.website === 'string' && fields.website.trim() !== '') return { ok: false, error: 'Rejected.', bot: true }
  const email = typeof fields.email === 'string' ? fields.email.trim().toLowerCase() : ''
  if (!email || email.length > 254 || !EMAIL.test(email)) return { ok: false, error: 'Enter a valid email address.' }
  const use = typeof fields.use === 'string' ? fields.use : ''
  const useCase = (USE_CASES as readonly string[]).includes(use) ? (use as UseCase) : null
  return { ok: true, signup: { email, useCase } }
}
