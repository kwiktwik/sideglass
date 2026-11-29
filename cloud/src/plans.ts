/** What a workspace may do. Paid endpoints read this themselves; the desktop app only draws it. */

export const PLAN_IDS = ['free', 'pro', 'team'] as const
export type PlanId = (typeof PLAN_IDS)[number]

export interface PlanLimits {
  id: PlanId
  name: string
  /** Watches that may stay active, and the most that can be created. */
  watches: number
  /** Fastest check the plan allows, in seconds. The absolute floor is still 10. */
  minIntervalSeconds: number
  trackedApps: number
  /** How often a public Play listing is fetched. */
  listing: 'daily' | 'weekly'
  listingEveryMs: number
  /** How long watch runs are kept. */
  historyDays: number
  alertsPerHour: number
  /** Cloud phones. Zero means the desktop prompt stays until they upgrade. */
  phones: number
  shareLinks: boolean
}

const DAY = 86_400_000

export const PLANS: Record<PlanId, PlanLimits> = {
  free: {
    id: 'free',
    name: 'Free',
    watches: 3,
    minIntervalSeconds: 60 * 60,
    trackedApps: 2,
    listing: 'weekly',
    listingEveryMs: 7 * DAY,
    historyDays: 7,
    alertsPerHour: 5,
    phones: 0,
    shareLinks: false,
  },
  pro: {
    id: 'pro',
    name: 'Pro',
    watches: 40,
    minIntervalSeconds: 60,
    trackedApps: 25,
    listing: 'daily',
    listingEveryMs: DAY,
    historyDays: 90,
    alertsPerHour: 30,
    phones: 0,
    shareLinks: true,
  },
  team: {
    id: 'team',
    name: 'Team',
    watches: 200,
    minIntervalSeconds: 10,
    trackedApps: 100,
    listing: 'daily',
    listingEveryMs: DAY,
    historyDays: 365,
    alertsPerHour: 120,
    phones: 5,
    shareLinks: true,
  },
}

export function isPlan(value: unknown): value is PlanId {
  return value === 'free' || value === 'pro' || value === 'team'
}

/** "60 minutes", "1 hour", "10 seconds". */
export function everyLabel(seconds: number): string {
  if (seconds % 86_400 === 0) {
    const days = seconds / 86_400
    return `${days} day${days === 1 ? '' : 's'}`
  }
  if (seconds % 3600 === 0) {
    const hours = seconds / 3600
    return `${hours} hour${hours === 1 ? '' : 's'}`
  }
  if (seconds % 60 === 0) {
    const minutes = seconds / 60
    return `${minutes} minute${minutes === 1 ? '' : 's'}`
  }
  return `${seconds} seconds`
}
