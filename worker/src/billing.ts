import { CloudError } from './errors'
import type { BillingNotice, BillingType } from './model'
import { isPlan, type PlanId } from './plans'

/** A failed payment keeps the paid plan this long, then the workspace returns to Free. */
export const GRACE_MS = 7 * 86_400_000

export interface BillingView {
  plan: PlanId
  /** active: the folded plan is in force. grace: paying failed, plan kept. canceled: kept until periodEnd. */
  status: 'active' | 'grace' | 'canceled'
  periodEnd: number | null
  graceUntil: number | null
  customerId: string | null
  subscriptionId: string | null
}

/**
 * The plan is the fold of every notice in the order they happened, then the clock.
 * A replayed event is not inserted. An older event that arrives late is inserted
 * by its time, so the fold comes out the same either way.
 */
export function foldBilling(notices: BillingNotice[], now: number): BillingView {
  const sorted = [...notices].sort((a, b) => a.occurredAt - b.occurredAt || (a.eventId < b.eventId ? -1 : 1))
  let plan: PlanId = 'free'
  let status: BillingView['status'] = 'active'
  let periodEnd: number | null = null
  let graceUntil: number | null = null
  let customerId: string | null = null
  let subscriptionId: string | null = null
  for (const notice of sorted) {
    if (notice.customerId) customerId = notice.customerId
    if (notice.subscriptionId) subscriptionId = notice.subscriptionId
    if (notice.type === 'checkout.completed' || notice.type === 'plan.changed') {
      if (notice.plan) plan = notice.plan
      status = 'active'
      graceUntil = null
      periodEnd = notice.periodEnd
    } else if (notice.type === 'payment.recovered') {
      status = 'active'
      graceUntil = null
      if (notice.periodEnd) periodEnd = notice.periodEnd
    } else if (notice.type === 'subscription.canceled') {
      // A plan change while a cancel is scheduled arrives as a canceled notice with the new plan.
      if (notice.plan) plan = notice.plan
      status = 'canceled'
      graceUntil = null
      // No period end means it has already ended.
      periodEnd = notice.periodEnd ?? notice.occurredAt
    } else if (notice.type === 'payment.failed') {
      // A subscription that is already ending does not gain a grace window. A second failure
      // (a retry, or the past_due update that follows the invoice) keeps the first window.
      if (status === 'active') {
        status = 'grace'
        graceUntil = notice.occurredAt + GRACE_MS
      }
    }
  }
  if (status === 'canceled' && periodEnd !== null && now >= periodEnd) {
    plan = 'free'
    status = 'active'
    periodEnd = null
  }
  if (status === 'grace' && graceUntil !== null && now >= graceUntil) {
    plan = 'free'
    status = 'active'
    graceUntil = null
  }
  return { plan, status, periodEnd, graceUntil, customerId, subscriptionId }
}

export interface CheckoutInput {
  workspaceId: string
  plan: PlanId
  customerId: string | null
  email: string
}

/** The portal page to open on. No flow opens the portal's home page, which also lists invoices. */
export const PORTAL_FLOWS = ['plan', 'cancel', 'payment_method', 'invoices'] as const
export type PortalFlow = (typeof PORTAL_FLOWS)[number]

export function isPortalFlow(value: unknown): value is PortalFlow {
  return typeof value === 'string' && (PORTAL_FLOWS as readonly string[]).includes(value)
}

export interface PortalInput {
  workspaceId: string
  customerId: string
  subscriptionId: string | null
  email: string
  flow?: PortalFlow
}

/** Hosted pages. Checkout starts a plan. The portal changes plan, cancels, shows invoices, and updates the card. */
export interface BillingProvider {
  checkout(input: CheckoutInput): Promise<{ url: string }>
  portal(input: PortalInput): Promise<{ url: string }>
  parseWebhook(body: string, signature: string | null): Promise<BillingNotice[]>
  /** Stops the subscription renewing; it ends at its period end. Used when the account is deleted. */
  cancelAtPeriodEnd?(input: { subscriptionId: string }): Promise<void>
  /**
   * Reads a finished checkout back from the provider when the buyer returns, so the plan applies
   * without waiting for the webhook. Returns no notices while the checkout is not paid.
   */
  confirmCheckout?(sessionId: string): Promise<BillingNotice[]>
}

export interface SignedNotice {
  id: string
  occurredAt: number
  type: BillingType
  workspaceId: string
  customerId?: string | null
  subscriptionId?: string | null
  plan?: PlanId | null
  periodEnd?: number | null
}

/** HMAC-signed notices. Tests and a provider that posts this shape both use it. */
export class HmacBilling implements BillingProvider {
  constructor(
    private readonly secret: string,
    private readonly origin = 'https://billing.test',
  ) {}

  async checkout(input: CheckoutInput): Promise<{ url: string }> {
    const url = new URL('/checkout', this.origin)
    url.searchParams.set('workspace', input.workspaceId)
    url.searchParams.set('plan', input.plan)
    return { url: url.toString() }
  }

  async portal(input: PortalInput): Promise<{ url: string }> {
    const url = new URL('/portal', this.origin)
    url.searchParams.set('customer', input.customerId)
    // One hosted page covers the four billing jobs the product promises.
    url.searchParams.set('flows', input.flow ?? 'plan,cancel,invoices,payment_method')
    return { url: url.toString() }
  }

  async sign(body: string): Promise<string> {
    return hmacHex(this.secret, body)
  }

  async parseWebhook(body: string, signature: string | null): Promise<BillingNotice[]> {
    const expected = await hmacHex(this.secret, body)
    if (!signature || !hexEqual(signature, expected)) throw new CloudError(401, 'signature', 'The billing signature did not match.')
    return noticesFromJson(body)
  }
}

export async function hmacHex(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body))
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

function hexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

export function noticesFromJson(body: string): BillingNotice[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    throw new CloudError(400, 'webhook', 'The billing notice is not JSON.')
  }
  const list = Array.isArray(parsed) ? parsed : [parsed]
  return list.map((item) => {
    const notice = item as Partial<SignedNotice>
    const occurredAt = notice.occurredAt
    if (!notice.id || !notice.workspaceId || !notice.type || typeof occurredAt !== 'number' || !Number.isFinite(occurredAt)) {
      throw new CloudError(400, 'webhook', 'The billing notice is missing an id, a workspace, or a time.')
    }
    if (notice.plan != null && !isPlan(notice.plan)) throw new CloudError(400, 'webhook', 'Unknown plan.')
    return {
      eventId: notice.id,
      occurredAt,
      workspaceId: notice.workspaceId,
      customerId: notice.customerId ?? null,
      subscriptionId: notice.subscriptionId ?? null,
      type: notice.type,
      plan: notice.plan ?? null,
      periodEnd: notice.periodEnd ?? null,
    }
  })
}
