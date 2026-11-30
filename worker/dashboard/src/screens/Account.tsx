import { useState, type FormEvent } from 'react'
import { api, type Entitlements, type Me, type Token } from '../api'
import { ago, day, stamp } from '../format'
import { useNow, useQueryParam } from '../router'
import { ScreenHead, useMe } from '../shell'
import { ConfirmButton, Empty, Notice, Panel, Region, Tag, useAction, useResource } from '../ui'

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
      <ScreenHead title="Account" lede={me.state === 'ready' ? me.data.email : undefined} />
      {flash ? (
        <Notice tone={flash.tone} onClose={() => setBilling('')}>
          {flash.text}
        </Notice>
      ) : null}
      <Panel title="Plan" labelledBy="plan">
        <Region resource={me} retry={reload} what="your plan" rows={3}>
          {(data) => <Plan me={data} />}
        </Region>
      </Panel>
      <Panel title="API tokens" labelledBy="tokens" flush>
        <Region resource={me} retry={reload} what="your account" rows={1}>
          {(data) => <Tokens deletionPending={Boolean(data.deletionDueAt)} />}
        </Region>
      </Panel>
      <Panel title="Your data" labelledBy="data">
        <Region resource={me} retry={reload} what="your account" rows={2}>
          {(data) => <YourData me={data} reload={reload} />}
        </Region>
      </Panel>
    </>
  )
}

function Plan({ me }: { me: Me }) {
  const plan = me.entitlements
  return (
    <div className="plan">
      <div className="plan-head">
        <p className="plan-name">{plan.planName}</p>
        <PlanStatus plan={plan} />
      </div>
      {plan.billingEnabled === false ? <p className="muted">Every feature is included for now.</p> : null}
      <dl className="meters">
        <Meter label="Watches" used={plan.usage.watches} limit={plan.limits.watches} />
        <Meter label="Tracked apps" used={plan.usage.trackedApps} limit={plan.limits.trackedApps} />
      </dl>
      <p className="muted">
        History is kept {plan.limits.historyDays} days. A watch can run as often as every {plan.limits.minIntervalSeconds} seconds and send {plan.limits.alertsPerHour} alerts an hour.
      </p>
      {plan.paused.watches.length || plan.paused.apps.length ? (
        <div className="paused-list">
          <h3>Paused</h3>
          <ul className="plain-list">
            {plan.paused.watches.map((watch) => (
              <li key={watch.id}>
                {watch.name} <span className="muted">{watch.reason}</span>
              </li>
            ))}
            {plan.paused.apps.map((app) => (
              <li key={app.id}>
                <span className="fig">{app.packageName}</span> <span className="muted">{app.reason ?? 'Paused'}</span>
              </li>
            ))}
          </ul>
          <p className="muted">Nothing was deleted. Choose which stay active from the desktop app.</p>
        </div>
      ) : null}
      {me.deletionDueAt ? null : <BillingActions plan={plan} />}
    </div>
  )
}

function PlanStatus({ plan }: { plan: Entitlements }) {
  if (plan.status === 'grace' && plan.graceUntil) return <Tag tone="bad">Payment failed, update by {day(plan.graceUntil)}</Tag>
  if (plan.status === 'canceled' && plan.periodEnd) return <Tag tone="paused">Ends {day(plan.periodEnd)}</Tag>
  if (plan.periodEnd) return <span className="muted">Renews {day(plan.periodEnd)}</span>
  return null
}

function Meter({ label, used, limit }: { label: string; used: number; limit: number }) {
  return (
    <div className="meter-row">
      <dt>{label}</dt>
      <dd>
        <span className="fig">
          {used} of {limit}
        </span>
        <span className="bar" role="meter" aria-valuemin={0} aria-valuemax={limit} aria-valuenow={used} aria-label={`${label}: ${used} of ${limit}`}>
          <span className={`bar-fill${used >= limit ? ' bar-fill--full' : ''}`} style={{ width: `${Math.min(100, Math.round((used / Math.max(limit, 1)) * 100))}%` }} />
        </span>
      </dd>
    </div>
  )
}

/** Billing opens the provider's hosted pages: plain forms, so the worker makes a fresh session each time. */
function BillingActions({ plan }: { plan: Entitlements }) {
  if (plan.billingEnabled === false) return null
  const form = (action: string, name: string, value: string, label: string, primary = false) => (
    <form method="post" action={action} key={`${action}-${value}`}>
      <input type="hidden" name={name} value={value} />
      <button type="submit" className={`btn ${primary ? 'btn--ink' : 'btn--card'}`}>
        {label}
      </button>
    </form>
  )
  if (!plan.plan || plan.plan === 'free') {
    return (
      <div className="actions">
        {form('/dashboard/billing/checkout', 'plan', 'pro', 'Upgrade to Pro', true)}
        {form('/dashboard/billing/checkout', 'plan', 'team', 'Upgrade to Team')}
        <p className="muted">Payment opens on the billing provider’s page.</p>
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
      setTokens(await api.tokens())
    })
  }
  return (
    <>
      {created ? (
        <div className="token-once" role="status">
          <p>
            Copy the token for <b>{created.name}</b> now. It is shown once.
          </p>
          <code className="fig">{created.token}</code>
          <div className="actions">
            <button type="button" className="btn btn--card" onClick={() => navigator.clipboard?.writeText(created.token)}>
              Copy
            </button>
            <button type="button" className="btn btn--quiet" onClick={() => setCreated(null)}>
              Done
            </button>
          </div>
        </div>
      ) : null}
      <Region resource={tokens} retry={reload} what="your API tokens" rows={2}>
        {(data) => {
          const live = data.tokens.filter((token) => !token.revokedAt)
          return live.length ? (
            <div className="table-wrap">
              <table className="table table--stack">
                <thead>
                  <tr>
                    <th scope="col">Name</th>
                    <th scope="col">Token</th>
                    <th scope="col">Last used</th>
                    <th scope="col">
                      <span className="visually-hidden">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {live.map((token) => (
                    <TokenRow key={token.id} token={token} now={now} onRevoked={async () => setTokens(await api.tokens())} />
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <Empty title="No API tokens">A token lets CI or a script read this workspace's watches and changes.</Empty>
          )
        }}
      </Region>
      {deletionPending ? (
        <p className="muted inline-form">API tokens stay off until the deletion is cancelled.</p>
      ) : (
        <form className="inline-form" onSubmit={submit}>
          <label className="field field--grow">
            <span>New token name</span>
            <input className="input" required maxLength={100} value={name} placeholder="CI" onChange={(event) => setName(event.target.value)} />
          </label>
          <button type="submit" className="btn btn--ink" aria-busy={create.busy} disabled={create.busy}>
            Create token
          </button>
          {create.error ? <p className="error field-error">{create.error}</p> : null}
        </form>
      )}
    </>
  )
}

function TokenRow({ token, now, onRevoked }: { token: Token; now: number; onRevoked: () => Promise<void> }) {
  const revoke = useAction()
  return (
    <tr>
      <th scope="row">{token.name}</th>
      <td className="fig" data-label="Token">{token.prefix}…</td>
      <td data-label="Last used">{token.lastUsedAt ? <time title={stamp(token.lastUsedAt)}>{ago(token.lastUsedAt, now)}</time> : <span className="muted">Never</span>}</td>
      <td className="cell-actions">
        <ConfirmButton label="Revoke" question={`Revoke ${token.name}? Anything using it stops working.`} confirmLabel="Revoke" busy={revoke.busy} onConfirm={() => revoke.run(async () => { await api.revokeToken(token.id); await onRevoked() })} />
        {revoke.error ? <span className="cell-sub error">{revoke.error}</span> : null}
      </td>
    </tr>
  )
}

function YourData({ me, reload }: { me: Me; reload: () => void }) {
  const remove = useAction()
  const keep = useAction()
  return (
    <div className="data-actions">
      <div className="data-row">
        <div>
          <h3>Export</h3>
          <p className="muted">Everything in this workspace as one JSON file. The link works for 15 minutes.</p>
        </div>
        <a className="btn btn--card" href="/account/export">
          Export my data
        </a>
      </div>
      <div className="data-row">
        {me.deletionDueAt ? (
          <>
            <div>
              <h3>Deletion scheduled</h3>
              <p className="muted">Captures, watches and reports are removed by {day(me.deletionDueAt)}. We email you when that is done.</p>
            </div>
            <button type="button" className="btn btn--ink" aria-busy={keep.busy} disabled={keep.busy} onClick={() => keep.run(api.cancelDeletion).then((ok) => ok && reload())}>
              Keep my account
            </button>
          </>
        ) : (
          <>
            <div>
              <h3>Delete account</h3>
              <p className="muted">Watches and alerts pause at once and API tokens stop working. Everything is removed within 30 days; until then you can keep the account.</p>
            </div>
            <ConfirmButton label="Delete account" question={`Delete ${me.email} and its workspace?`} confirmLabel="Delete account" busy={remove.busy} onConfirm={() => remove.run(api.requestDeletion).then((ok) => ok && reload())} />
          </>
        )}
      </div>
      {remove.error || keep.error ? <p className="error">{remove.error || keep.error}</p> : null}
    </div>
  )
}
