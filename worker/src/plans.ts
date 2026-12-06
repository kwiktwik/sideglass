import defaults from '../data/plans.json'

/** What a workspace may do. Paid endpoints read this themselves; the desktop app only draws it. */

export const PLAN_IDS = ['free', 'pro', 'team'] as const
export type PlanId = (typeof PLAN_IDS)[number]

/** One plan record. The server reads these on every request; the JSON file is only the seed. */
export interface PlanRecord {
  id: PlanId
  name: string
  priceUsdMonthPerUser: number
  /** Watches that may stay active, and the most that can be created. */
  watches: number
  /** Fastest check the plan allows, in seconds. The absolute floor is still 10. */
  minIntervalSeconds: number
  trackedApps: number
  /** How often a public Play listing is fetched. */
  listing: 'daily' | 'weekly'
  /** How long watch runs are kept. */
  historyDays: number
  alertsPerHour: number
  /** Cloud phones. Zero means the desktop prompt stays until they upgrade. */
  phones: number
  /** Phone minutes a workspace may use per calendar month (UTC). Plans saved before this field read as 0. */
  phoneMinutes?: number
  /** UI snapshots kept per app and flow; the oldest is pruned on upload (KWIK-1295). Plans saved before this field read as the shipped value. */
  uiSnapshots?: number
  shareLinks: boolean
}

export interface PlanLimits extends PlanRecord {
  phoneMinutes: number
  uiSnapshots: number
  listingEveryMs: number
}

const DAY = 86_400_000
const COUNTS = ['priceUsdMonthPerUser', 'watches', 'minIntervalSeconds', 'trackedApps', 'historyDays', 'alertsPerHour', 'phones'] as const

/** UI snapshots kept per app and flow when a stored plan predates the field. Placeholders until Rajat confirms them. */
const UI_SNAPSHOTS: Record<PlanId, number> = { free: 2, pro: 20, team: 100 }

/** Shipped with the server. An admin update replaces it at runtime. */
export const DEFAULT_PLANS = validPlans(defaults)

export function limitsFrom(record: PlanRecord): PlanLimits {
  return { ...record, phoneMinutes: record.phoneMinutes ?? 0, uiSnapshots: record.uiSnapshots ?? UI_SNAPSHOTS[record.id], listingEveryMs: record.listing === 'daily' ? DAY : 7 * DAY }
}

/** Free, Pro and Team, once each, with whole non-negative numbers. Throws a sentence naming the bad field. */
export function validPlans(input: unknown): PlanRecord[] {
  if (!Array.isArray(input)) throw new Error('The plan list must be a JSON array.')
  const out = input.map((item): PlanRecord => {
    const plan = (item ?? {}) as Record<string, unknown>
    if (!isPlan(plan.id)) throw new Error(`Unknown plan ${JSON.stringify(plan.id)}. Use free, pro or team.`)
    const id = plan.id
    if (typeof plan.name !== 'string' || !plan.name.trim()) throw new Error(`Plan ${id} needs a name.`)
    for (const key of COUNTS) {
      const value = plan[key]
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) throw new Error(`Plan ${id}: ${key} must be a whole number, 0 or more.`)
    }
    const minutes = plan.phoneMinutes ?? 0
    if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 0) throw new Error(`Plan ${id}: phoneMinutes must be a whole number, 0 or more.`)
    const uiSnapshots = plan.uiSnapshots ?? UI_SNAPSHOTS[id]
    if (typeof uiSnapshots !== 'number' || !Number.isInteger(uiSnapshots) || uiSnapshots < 1) throw new Error(`Plan ${id}: uiSnapshots must be a whole number, 1 or more.`)
    if ((plan.minIntervalSeconds as number) < 10) throw new Error(`Plan ${id}: minIntervalSeconds cannot be under 10.`)
    if (plan.listing !== 'daily' && plan.listing !== 'weekly') throw new Error(`Plan ${id}: listing must be daily or weekly.`)
    if (typeof plan.shareLinks !== 'boolean') throw new Error(`Plan ${id}: shareLinks must be true or false.`)
    return {
      id,
      name: plan.name.trim(),
      priceUsdMonthPerUser: plan.priceUsdMonthPerUser as number,
      watches: plan.watches as number,
      minIntervalSeconds: plan.minIntervalSeconds as number,
      trackedApps: plan.trackedApps as number,
      listing: plan.listing,
      historyDays: plan.historyDays as number,
      alertsPerHour: plan.alertsPerHour as number,
      phones: plan.phones as number,
      phoneMinutes: minutes,
      uiSnapshots,
      shareLinks: plan.shareLinks,
    }
  })
  for (const id of PLAN_IDS) {
    const count = out.filter((plan) => plan.id === id).length
    if (count !== 1) throw new Error(`The list needs exactly one ${id} plan. It has ${count}.`)
  }
  return out
}

export function isPlan(value: unknown): value is PlanId {
  return value === 'free' || value === 'pro' || value === 'team'
}

/** Where a watch runs from. Stays Cloud until a run actually leaves through a relay (runWatch ignores `exit` today). */
export function callsFrom(_exit: string): string {
  return 'Sideglass Cloud (Cloudflare)'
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
