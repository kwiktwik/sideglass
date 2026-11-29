/**
 * Plan limits are off until this is turned on.
 * Set it to true, or run with SIDEGLASS_BILLING=on, to enforce Free, Pro, and Team.
 * SIDEGLASS_BILLING=off forces every feature on even if the constant below is true.
 */
export const ENFORCE_PLAN_LIMITS = false

export function enforcePlanLimits(env: Record<string, string | undefined> = process.env): boolean {
  const flag = env.SIDEGLASS_BILLING?.trim().toLowerCase()
  if (flag === 'on' || flag === '1' || flag === 'true') return true
  if (flag === 'off' || flag === '0' || flag === 'false') return false
  return ENFORCE_PLAN_LIMITS
}
