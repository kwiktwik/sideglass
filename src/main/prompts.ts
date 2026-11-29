/** Upgrade copy. Each one is a single sentence, and the desktop can hide it for good. */

export const UPGRADE_PROMPTS = {
  watch: 'Pro checks this request as often as every minute, with no Worker of your own to deploy.',
  phone: 'A cloud phone keeps this app running for your team when this computer is off.',
  share: 'A share link lets someone open this capture in the browser without the file.',
} as const

export type UpgradePromptId = keyof typeof UPGRADE_PROMPTS

export interface PromptLimits {
  minIntervalSeconds: number
  phones: number
  shareLinks: boolean
}

/** The paid benefit is already on this plan, so the prompt would be noise. */
export function promptEntitled(id: UpgradePromptId, limits: PromptLimits | null): boolean {
  if (!limits) return false
  if (id === 'watch') return limits.minIntervalSeconds <= 60
  if (id === 'phone') return limits.phones > 0
  return limits.shareLinks
}

/** Null when it was dismissed or the plan already includes it. */
export function promptToShow(id: UpgradePromptId, dismissed: readonly string[], limits: PromptLimits | null): string | null {
  if (dismissed.includes(id) || promptEntitled(id, limits)) return null
  return UPGRADE_PROMPTS[id]
}
