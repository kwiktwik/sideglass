import type { AccountState, Entitlements, UpsellId } from '../../shared'

/** Words for the account panel (Settings → Sideglass Cloud). */

export const STATUS_WORDS: Record<NonNullable<Entitlements['plan']['status']>, string> = {
  active: '',
  trialing: 'Trial',
  past_due: 'Payment failed',
  canceled: 'Cancelled',
}

const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })

/** "just now", "5 min ago", "3 h ago", or the date and time for anything older than a day. */
export function checkedWhen(at: number, now: number): string {
  const s = Math.max(0, Math.round((now - at) / 1000))
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.floor(s / 60)} min ago`
  if (s < 86_400) return `${Math.floor(s / 3600)} h ago`
  return `on ${new Date(at).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}`
}

/** One line under the plan name: renewal, end, or grace date. */
export function planNote(plan: Entitlements['plan']): string | null {
  if (plan.status === 'past_due' && plan.graceUntil) return `Update your card by ${day(plan.graceUntil)} to keep this plan.`
  if (plan.endsAt) return `Ends ${day(plan.endsAt)}.`
  if (plan.renewsAt) return `${plan.status === 'trialing' ? 'Trial ends' : 'Renews'} ${day(plan.renewsAt)}.`
  return null
}

/** The plan ids that cost nothing. Anything else counts as paid, and paid users see no upgrade prompts. */
const FREE_PLANS = new Set(['free'])

/**
 * Whether to show an upgrade prompt: only in builds with a cloud, never once dismissed, and never to
 * a workspace on a paid plan. Signed in before the plan is read: not yet, so a payer never sees one.
 */
export function upsellVisible(account: AccountState | null, dismissed: readonly UpsellId[] | null, id: UpsellId): boolean {
  if (!account?.available || !dismissed || dismissed.includes(id)) return false
  if (account.status !== 'signed-in') return true
  // A cancelled paid plan keeps its features until `ends_at`; the cloud reports Free after that.
  const plan = account.entitlements?.plan
  return plan !== undefined && FREE_PLANS.has(plan.id)
}
