import { useState, type FormEvent } from 'react'
import { api, type Entitlements, type Me, type Token } from '../api'
import { ago, day, stamp } from '../format'
import { useNow, useQueryParam } from '../router'
import { ScreenHead, useMe } from '../shell'
import { ConfirmButton, Notice, Region, useAction, useResource } from '../ui'

/** Fixed messages for the billing return, so a crafted link cannot put its own text here. */
const BILLING: Record<string, { text: string; tone: 'info' | 'error' }> = {
  return: { text: 'Thanks. Your plan is updated.', tone: 'info' },
  pending: { text: 'Payment is not confirmed yet. The plan changes as soon as the billing provider confirms it; reload in a minute.', tone: 'info' },
  cancel: { text: 'Checkout was cancelled. Nothing changed.', tone: 'info' },
}

export function Account() {
  const { me, reload } = useMe()
  const [billing, setBilling] = useQueryParam('billing')
  const flash = BILLING[billing]
  return (
    <>
      <ScreenHead
        title="Account"
        lede={me.state === 'ready' ? `${me.data.email}.` : undefined}
        actions={
          <form method="post" action="/logout">
            <button type="submit" className="btn btn-card">
              Sign out
            </button>
          </form>
        }
      />
      {flash ? (
        <Notice tone={flash.tone} onClose={() => setBilling('')}>
          {flash.text}
        </Notice>
      ) : null}
      <Region resource={me} retry={reload} what="your account" rows={3}>
        {(data) => (
          <>
            <Plan me={data} />
            <Tokens deletionPending={Boolean(data.deletionDueAt)} />
            <YourData me={data} reload={reload} />
          </>
        )}
      </Region>
    </>
  )
}

function Plan({ me }: { me: Me }) {
  const plan = me.entitlements
  return (
    <section className="section" aria-labelledby="plan">
      <h2 id="plan">Plan</h2>
      <p className="sub">
        {plan.billingEnabled === false ? `${plan.planName} during early access. Every feature is included.` : <PlanLine plan={plan} />}
      </p>
      <table className="tbl tbl--ruled tbl--middle">
        <tbody>
          <Meter label="Watches" used={plan.usage.watches} limit={plan.limits.watches} />
          <Meter label="Tracked apps" used={plan.usage.trackedApps} limit={plan.limits.trackedApps} />
        </tbody>
      </table>
      <p className="sub">
        History is kept {plan.limits.historyDays} days. A watch can run as often as every {plan.limits.minIntervalSeconds} seconds and send {plan.limits.alertsPerHour} alerts an hour.
      </p>
      {plan.paused.watches.length || plan.paused.apps.length ? (
        <p className="sub">
          Paused for the plan or by a check: {[...plan.paused.watches.map((watch) => watch.name), ...plan.paused.apps.map((app) => app.packageName)].join(', ')}. Nothing was deleted; choose which stay active from the desktop app.
        </p>
      ) : null}
      {me.deletionDueAt ? null : <BillingActions plan={plan} />}
    </section>
  )
}

function PlanLine({ plan }: { plan: Entitlements }) {
  if (plan.status === 'grace' && plan.graceUntil) return <span className="err">{plan.planName}. The last payment failed; update the card by {day(plan.graceUntil)}.</span>
  if (plan.status === 'canceled' && plan.periodEnd) return <>{plan.planName} until {day(plan.periodEnd)}, then Free.</>
  if (plan.periodEnd) return <>{plan.planName}, renews {day(plan.periodEnd)}.</>
  return <>{plan.planName}.</>
}

function Meter({ label, used, limit }: { label: string; used: number; limit: number }) {
  const share = Math.min(100, Math.round((used / Math.max(limit, 1)) * 100))
  return (
    <tr>
      <td className="col-meter">
        {label}
        {/* A progress element, so the fill comes from its value and not a style attribute the CSP would drop. */}
        <progress className={`meter${used >= limit ? ' meter-full' : ''}`} max={Math.max(limit, 1)} value={Math.min(used, limit)} aria-label={`${label}: ${used} of ${limit} used`}>
          {share}%
        </progress>
      </td>
      <td className="num">
        {used} of {limit}
      </td>
      <td />
    </tr>
  )
}

/** Billing opens the provider's hosted pages: plain forms, so the worker makes a fresh session each time. */
function BillingActions({ plan }: { plan: Entitlements }) {
  if (plan.billingEnabled === false) return null
  const form = (action: string, name: string, value: string, label: string, primary = false) => (
    <form method="post" action={action} key={`${action}-${value}`}>
      <input type="hidden" name={name} value={value} />
      <button type="submit" className={`btn ${primary ? 'btn-ink' : 'btn-card'}`}>
        {label}
      </button>
    </form>
  )
  if (!plan.plan || plan.plan === 'free') {
    return (
      <div className="actions">
        {form('/dashboard/billing/checkout', 'plan', 'pro', 'Upgrade to Pro', true)}
        {form('/dashboard/billing/checkout', 'plan', 'team', 'Upgrade to Team')}
        <span className="sub">Payment opens on the billing provider’s page.</span>
      </div>
    )
  }
  return (
    <div className="actions">
      {form('/dashboard/billing', 'flow', 'plan', 'Change plan')}
      {plan.status === 'canceled' ? form('/dashboard/billing', 'flow', '', 'Renew plan', true) : form('/dashboard/billing', 'flow', 'cancel', 'Cancel plan')}
      {form('/dashboard/billing', 'flow', 'invoices', 'Invoices')}
      {form('/dashboard/billing', 'flow', 'payment_method', 'Update card')}
    </div>
  )
}

function Tokens({ deletionPending }: { deletionPending: boolean }) {
  const [tokens, reload, setTokens] = useResource(api.tokens, [])
  const [creating, setCreating] = useState(false)
  const [created, setCreated] = useState<{ name: string; token: string } | null>(null)
  const [name, setName] = useState('')
  const create = useAction()
  const now = useNow()
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    await create.run(async () => {
      const made = await api.createToken(name.trim())
      setCreated({ name: name.trim(), token: made.token })
      setName('')
      setCreating(false)
      setTokens(await api.tokens())
    })
  }
  return (
    <section className="section" aria-labelledby="tokens">
      <div className="section-head">
        <div>
          <h2 id="tokens">API tokens</h2>
          <p className="sub">For CI and scripts. Revoke one to sign it out.</p>
        </div>
        {deletionPending ? null : (
          <button type="button" className="btn btn-ink" aria-expanded={creating} onClick={() => setCreating(!creating)}>
            New API token
          </button>
        )}
      </div>
      {deletionPending ? <p className="sub">API tokens stay off until the deletion is cancelled.</p> : null}
      {creating ? (
        <form className="add" onSubmit={submit}>
          <label className="field grow">
            Name
            <input className="input" required maxLength={100} value={name} placeholder="CI token" onChange={(event) => setName(event.target.value)} autoFocus />
          </label>
          <button type="submit" className="btn btn-ink" aria-busy={create.busy} disabled={create.busy}>
            Create token
          </button>
          {create.error ? <p className="field-error">{create.error}</p> : null}
        </form>
      ) : null}
      {created ? (
        <div className="token-once" role="status">
          <p>
            Copy the token for <b>{created.name}</b> now. It is shown once.
          </p>
          <code>{created.token}</code>
          <div className="actions">
            <button type="button" className="btn btn-card" onClick={() => navigator.clipboard?.writeText(created.token)}>
              Copy
            </button>
            <button type="button" className="btn btn-quiet" onClick={() => setCreated(null)}>
              Done
            </button>
          </div>
        </div>
      ) : null}
      <Region resource={tokens} retry={reload} what="your API tokens" rows={2} columns={['Name', 'Used', '']}>
        {(data) => {
          const live = data.tokens.filter((token) => !token.revokedAt)
          return live.length ? (
            <table className="tbl tbl--ruled tbl--middle tbl--stack">
              <tbody>
                {live.map((token) => (
                  <TokenRow key={token.id} token={token} now={now} onRevoked={async () => setTokens(await api.tokens())} />
                ))}
              </tbody>
            </table>
          ) : (
            <p className="sub">No API tokens. The desktop app signs in on its own and does not need one.</p>
          )
        }}
      </Region>
    </section>
  )
}

function TokenRow({ token, now, onRevoked }: { token: Token; now: number; onRevoked: () => Promise<void> }) {
  const revoke = useAction()
  return (
    <tr>
      <td>
        <b>{token.name}</b>
        <div className="code">{token.prefix}…</div>
      </td>
      <td className="sub" data-label="Used">
        {token.lastUsedAt ? <span title={stamp(token.lastUsedAt)}>Last used {ago(token.lastUsedAt, now)}</span> : `Created ${ago(token.createdAt, now)}, never used`}
        {revoke.error ? <div className="err">{revoke.error}</div> : null}
      </td>
      <td className="end">
        <ConfirmButton
          label="Revoke"
          question={`Revoke ${token.name}? Anything using it stops working.`}
          confirmLabel="Revoke"
          busy={revoke.busy}
          onConfirm={() =>
            revoke.run(async () => {
              await api.revokeToken(token.id)
              await onRevoked()
            })
          }
        />
      </td>
    </tr>
  )
}

function YourData({ me, reload }: { me: Me; reload: () => void }) {
  const remove = useAction()
  const keep = useAction()
  return (
    <section className="section" aria-labelledby="data">
      <h2 id="data">Your data</h2>
      <table className="tbl tbl--ruled tbl--middle tbl--stack">
        <tbody>
          <tr>
            <td className="wide">Download everything in this account: watches, changes and alert settings.</td>
            <td className="end">
              <a className="btn btn-card" href="/account/export">
                Export
              </a>
            </td>
          </tr>
          <tr>
            {me.deletionDueAt ? (
              <>
                <td className="wide">This account will be deleted by {day(me.deletionDueAt)}. Watches and alerts are paused until then; we email you when it is done.</td>
                <td className="end">
                  <button type="button" className="btn btn-ink" aria-busy={keep.busy} disabled={keep.busy} onClick={() => keep.run(api.cancelDeletion).then((ok) => ok && reload())}>
                    Keep my account
                  </button>
                </td>
              </>
            ) : (
              <>
                <td className="wide">Delete this account. Watches stop at once, and everything is removed after 30 days. You can cancel until then.</td>
                <td className="end">
                  <ConfirmButton label="Delete account" danger question={`Delete ${me.email} and its workspace?`} confirmLabel="Delete account" busy={remove.busy} onConfirm={() => remove.run(api.requestDeletion).then((ok) => ok && reload())} />
                </td>
              </>
            )}
          </tr>
        </tbody>
      </table>
      {remove.error || keep.error ? <p className="err">{remove.error || keep.error}</p> : null}
    </section>
  )
}

