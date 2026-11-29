import { hmacHex } from './billing'
import { CloudError } from './errors'
import type { BillingNotice, BillingType } from './model'
import { isPlan, type PlanId } from './plans'

/**
 * Stripe Checkout and the Customer Portal are the hosted pages: plan change, cancel,
 * invoices, and the payment method all live there. We only map the webhook into a notice.
 */

export interface StripeConfig {
  secretKey: string
  webhookSecret: string
  prices: Partial<Record<PlanId, string>>
  origin: string
}

export async function stripeCheckout(
  config: StripeConfig,
  input: { workspaceId: string; plan: PlanId; customerId: string | null; email: string },
  fetcher: typeof fetch = fetch,
): Promise<{ url: string }> {
  const price = config.prices[input.plan]
  if (!config.secretKey || !price) throw new CloudError(503, 'billing', 'Billing is not configured for that plan.')
  const body = new URLSearchParams({
    mode: 'subscription',
    success_url: `${config.origin}/dashboard?billing=return`,
    cancel_url: `${config.origin}/dashboard?billing=cancel`,
    client_reference_id: input.workspaceId,
    'metadata[workspace_id]': input.workspaceId,
    'metadata[plan]': input.plan,
    'line_items[0][price]': price,
    'line_items[0][quantity]': '1',
    'subscription_data[metadata][workspace_id]': input.workspaceId,
    'subscription_data[metadata][plan]': input.plan,
  })
  if (input.customerId) body.set('customer', input.customerId)
  else body.set('customer_email', input.email)
  const response = await fetcher('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    headers: { authorization: `Bearer ${config.secretKey}`, 'content-type': 'application/x-www-form-urlencoded' },
    body,
  })
  const json = (await response.json()) as { url?: string; error?: { message?: string } }
  if (!response.ok || !json.url) throw new CloudError(502, 'billing', json.error?.message ?? 'The billing provider did not open a checkout page.')
  return { url: json.url }
}

export async function stripePortal(
  config: StripeConfig,
  input: { customerId: string },
  fetcher: typeof fetch = fetch,
): Promise<{ url: string }> {
  if (!config.secretKey) throw new CloudError(503, 'billing', 'Billing is not configured.')
  const body = new URLSearchParams({ customer: input.customerId, return_url: `${config.origin}/dashboard` })
  const response = await fetcher('https://api.stripe.com/v1/billing_portal/sessions', {
    method: 'POST',
    headers: { authorization: `Bearer ${config.secretKey}`, 'content-type': 'application/x-www-form-urlencoded' },
    body,
  })
  const json = (await response.json()) as { url?: string; error?: { message?: string } }
  if (!response.ok || !json.url) throw new CloudError(502, 'billing', json.error?.message ?? 'The billing provider did not open the customer portal.')
  return { url: json.url }
}

/** The subscription ends at its period end instead of renewing. */
export async function stripeCancelAtPeriodEnd(config: StripeConfig, input: { subscriptionId: string }, fetcher: typeof fetch = fetch): Promise<void> {
  if (!config.secretKey) throw new CloudError(503, 'billing', 'Billing is not configured.')
  const response = await fetcher(`https://api.stripe.com/v1/subscriptions/${encodeURIComponent(input.subscriptionId)}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${config.secretKey}`, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ cancel_at_period_end: 'true' }),
  })
  if (response.ok) return
  const json = (await response.json().catch(() => ({}))) as { error?: { message?: string; code?: string } }
  // Already gone on Stripe's side: nothing will renew.
  if (response.status === 404 || json.error?.code === 'resource_missing') return
  throw new CloudError(502, 'billing', json.error?.message ?? 'The billing provider did not cancel the subscription.')
}

/** Stripe-Signature: t=unix,v1=hex of `${t}.${body}`. */
export async function parseStripeWebhook(body: string, header: string | null, secret: string, prices: Partial<Record<string, PlanId>> = {}): Promise<BillingNotice[]> {
  if (!header) throw new CloudError(401, 'signature', 'The billing signature did not match.')
  const parts = Object.fromEntries(header.split(',').map((part) => part.split('=') as [string, string]))
  const timestamp = parts.t
  const given = parts.v1
  if (!timestamp || !given) throw new CloudError(401, 'signature', 'The billing signature did not match.')
  const expected = await hmacHex(secret, `${timestamp}.${body}`)
  if (given.length !== expected.length) throw new CloudError(401, 'signature', 'The billing signature did not match.')
  let diff = 0
  for (let i = 0; i < given.length; i++) diff |= given.charCodeAt(i) ^ expected.charCodeAt(i)
  if (diff !== 0) throw new CloudError(401, 'signature', 'The billing signature did not match.')
  const event = JSON.parse(body) as { id?: string; type?: string; created?: number; data?: { object?: StripeObject } }
  if (!event.id || !event.type || !event.data?.object) throw new CloudError(400, 'webhook', 'The billing notice is missing an id.')
  const notice = noticeFromStripe(event.id, event.type, event.created ?? 0, event.data.object, prices)
  return notice ? [notice] : []
}

interface StripeMeta {
  metadata?: Record<string, string> | null
  subscription?: string | null
}

interface StripeObject {
  id?: string
  object?: string
  customer?: string | { id?: string } | null
  subscription?: string | { id?: string } | null
  metadata?: Record<string, string> | null
  client_reference_id?: string | null
  current_period_end?: number | null
  ended_at?: number | null
  canceled_at?: number | null
  status?: string
  items?: { data?: { current_period_end?: number | null; price?: { id?: string; metadata?: Record<string, string> } }[] }
  /** Invoice, older API versions. */
  subscription_details?: StripeMeta | null
  /** Invoice, 2025 API versions and later. */
  parent?: { subscription_details?: StripeMeta | null } | null
  lines?: { data?: { period?: { end?: number | null }; metadata?: Record<string, string> | null; price?: { id?: string; metadata?: Record<string, string> } }[] }
}

/**
 * Maps a Stripe event onto a billing notice. The workspace comes from metadata when Stripe carries
 * it (checkout session, subscription, the invoice's subscription details). When it does not, the
 * notice keeps the customer and subscription ids and ingestWebhook matches the workspace by those.
 */
function noticeFromStripe(eventId: string, type: string, created: number, object: StripeObject, prices: Partial<Record<string, PlanId>>): BillingNotice | null {
  const occurredAt = created * 1000
  const mapped = mapType(type, object)
  if (!mapped) return null
  const isInvoice = object.object === 'invoice' || type.startsWith('invoice.')
  const isSubscription = object.object === 'subscription' || type.startsWith('customer.subscription.')
  const details = object.parent?.subscription_details ?? object.subscription_details ?? null
  const workspaceId = object.metadata?.workspace_id || details?.metadata?.workspace_id || object.client_reference_id || ''
  const subscriptionId = idOf(object.subscription) ?? details?.subscription ?? (isSubscription ? (object.id ?? null) : null)
  let periodEnd = seconds(object.current_period_end) ?? seconds(object.items?.data?.[0]?.current_period_end)
  if (isInvoice) periodEnd = seconds(object.lines?.data?.[0]?.period?.end)
  if (mapped === 'subscription.canceled') {
    // The subscription has ended: it ends now, not at a period end Stripe may leave out.
    periodEnd = seconds(object.ended_at) ?? seconds(object.canceled_at) ?? occurredAt
  }
  return {
    eventId,
    occurredAt,
    workspaceId,
    customerId: idOf(object.customer),
    subscriptionId,
    type: mapped,
    plan: isInvoice ? planOf({ metadata: details?.metadata ?? null, items: object.lines }, prices) : planOf(object, prices),
    periodEnd,
  }
}

/** A subscription update is mapped by its status, not taken as a successful plan change. */
function mapType(type: string, object: StripeObject): BillingType | null {
  if (type === 'checkout.session.completed') return 'checkout.completed'
  if (type === 'customer.subscription.created' || type === 'customer.subscription.updated') {
    const status = object.status
    if (status === 'active' || status === 'trialing') return 'plan.changed'
    if (status === 'past_due' || status === 'unpaid') return 'payment.failed'
    if (status === 'canceled' || status === 'incomplete_expired' || status === 'paused') return 'subscription.canceled'
    return null
  }
  if (type === 'customer.subscription.deleted' || type === 'customer.subscription.paused') return 'subscription.canceled'
  if (type === 'invoice.payment_failed') return 'payment.failed'
  if (type === 'invoice.paid') return 'payment.recovered'
  return null
}

function idOf(value: string | { id?: string } | null | undefined): string | null {
  if (!value) return null
  return typeof value === 'string' ? value : (value.id ?? null)
}

function seconds(value: number | null | undefined): number | null {
  return typeof value === 'number' && value > 0 ? value * 1000 : null
}

function planOf(object: Pick<StripeObject, 'metadata' | 'items'>, prices: Partial<Record<string, PlanId>>): PlanId | null {
  if (isPlan(object.metadata?.plan)) return object.metadata.plan
  const priceId = object.items?.data?.[0]?.price?.id
  if (priceId && prices[priceId]) return prices[priceId]
  const fromPrice = object.items?.data?.[0]?.price?.metadata?.plan
  return isPlan(fromPrice) ? fromPrice : null
}
