import { useState, type FormEvent } from 'react'
import { api, type AlertRule, type AlertsView, type ChannelView, type Severity } from './api'
import { localToUtc, utcToLocal, zoneName } from './format'
import { useMe } from './shell'
import { ConfirmButton, Groove, useAction } from './ui'

/** The change types as people say them. Unknown ones show as stored. */
export const TYPE_LABEL: Record<string, string> = {
  response: 'Response changed',
  'ignore-suggestion': 'Noisy-field suggestion',
  'watch-failing': 'Watch failing',
  'watch-recovered': 'Watch recovered',
  'watch-paused': 'Watch paused',
  version: 'Version',
  updatedAt: 'Update date',
  changelog: 'What’s new',
  description: 'Description',
  rating: 'Rating',
  price: 'Price',
  screenshots: 'Screenshots',
  iap: 'In-app price range',
  endpoints: 'Endpoints',
  sdks: 'SDKs',
  permissions: 'Permissions',
  strings: 'Strings',
  secrets: 'Secrets',
}

const SEVERITY_OPTIONS: { value: Severity; label: string }[] = [
  { value: 'low', label: 'Every change' },
  { value: 'normal', label: 'Normal and high' },
  { value: 'high', label: 'High only' },
]

const KIND: Record<ChannelView['kind'], string> = { email: 'Email', slack: 'Slack', webhook: 'Webhook' }

export const channelLabel = (channel: ChannelView) => `${KIND[channel.kind]} ${channel.target}`

/** What the rule does, in one line: severity, where, quiet hours (local), cap. */
export function ruleSummary(rule: AlertRule, channels: ChannelView[]): string {
  const named = (ids: string[]) => channels.filter((channel) => ids.includes(channel.id)).map((channel) => KIND[channel.kind])
  const where = named(rule.channelIds)
  const high = named(rule.highChannelIds)
  const parts = [SEVERITY_OPTIONS.find((option) => option.value === rule.minSeverity)?.label ?? 'Every change']
  if (rule.changeTypes.length) parts.push(rule.changeTypes.map((type) => TYPE_LABEL[type] ?? type).join(', '))
  parts.push(where.length ? `to ${where.join(', ')}` : 'to every channel')
  if (high.length) parts.push(`high to ${high.join(', ')}`)
  if (rule.quietStart !== null && rule.quietEnd !== null && rule.quietStart !== rule.quietEnd) parts.push(`quiet ${utcToLocal(rule.quietStart)}–${utcToLocal(rule.quietEnd)}`)
  parts.push(`at most ${rule.maxPerHour} an hour`)
  return parts.join(' · ')
}

function Checks({ legend, note, options, value, onChange }: { legend: string; note: string; options: { value: string; label: string }[]; value: string[]; onChange: (value: string[]) => void }) {
  return (
    <fieldset className="checks">
      <legend>
        {legend} <span className="sub">{note}</span>
      </legend>
      {options.map((option) => (
        <label key={option.value} className="check">
          <input type="checkbox" checked={value.includes(option.value)} onChange={(event) => onChange(event.target.checked ? [...value, option.value] : value.filter((item) => item !== option.value))} />
          {option.label}
        </label>
      ))}
    </fieldset>
  )
}

/**
 * Edits one rule. `rule` is the saved one, or null for a new rule, which starts from `seed` (the default).
 * Quiet hours are typed in the browser's zone and saved as UTC.
 */
export function RuleEditor({ subject, subjectId, rule, seed, view, onSaved, onCancel }: { subject: 'watch' | 'app'; subjectId: string; rule: AlertRule | null; seed?: AlertRule | null; view: AlertsView; onSaved: (rule: AlertRule) => void; onCancel?: () => void }) {
  const { me } = useMe()
  const planMax = me.state === 'ready' ? me.data.entitlements.limits.alertsPerHour : 20
  const start = rule ?? seed ?? null
  const live = new Set(view.channels.map((channel) => channel.id))
  const [types, setTypes] = useState(start?.changeTypes ?? [])
  const [min, setMin] = useState<Severity>(start?.minSeverity ?? 'low')
  const [channelIds, setChannelIds] = useState((start?.channelIds ?? []).filter((id) => live.has(id)))
  const [highIds, setHighIds] = useState((start?.highChannelIds ?? []).filter((id) => live.has(id)))
  const hasQuiet = start?.quietStart !== null && start?.quietStart !== undefined && start.quietEnd !== null && start.quietStart !== start.quietEnd
  const [quiet, setQuiet] = useState(hasQuiet)
  const [from, setFrom] = useState(hasQuiet ? utcToLocal(start!.quietStart!) : '22:00')
  const [to, setTo] = useState(hasQuiet ? utcToLocal(start!.quietEnd!) : '07:00')
  const [max, setMax] = useState(String(Math.min(start?.maxPerHour ?? planMax, planMax)))
  const save = useAction()
  const zone = zoneName()
  const channelOptions = view.channels.map((channel) => ({ value: channel.id, label: channelLabel(channel) }))
  const typeOptions = view.changeTypes[subject].map((type) => ({ value: type, label: TYPE_LABEL[type] ?? type }))
  const id = `rule-${subject}-${subjectId}`.replace(/[^\w-]/g, '_')

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    let saved: AlertRule | null = null
    const ok = await save.run(async () => {
      saved = await api.putRule({
        subject,
        subjectId,
        changeTypes: types,
        minSeverity: min,
        channelIds,
        highChannelIds: highIds,
        quietStart: quiet ? localToUtc(from) : null,
        quietEnd: quiet ? localToUtc(to) : null,
        maxPerHour: Number(max),
      })
    })
    if (ok && saved) onSaved(saved)
  }

  return (
    <form className="rule-form" aria-label={subjectId === '*' ? `Rule for every ${subject}` : 'Alert rule'} onSubmit={submit}>
      <div className="field">
        Send
        <Groove label="Minimum severity" value={min} options={SEVERITY_OPTIONS} onChange={setMin} />
      </div>
      <Checks legend="Change types" note="None ticked: every type." options={typeOptions} value={types} onChange={setTypes} />
      {channelOptions.length ? (
        <>
          <Checks legend="Channels" note="None ticked: every channel." options={channelOptions} value={channelIds} onChange={setChannelIds} />
          {channelOptions.length > 1 ? <Checks legend="High-severity changes go to" note="None ticked: the channels above." options={channelOptions} value={highIds} onChange={setHighIds} /> : null}
        </>
      ) : (
        <p className="sub">No channels yet. Add one above; until then nothing is sent.</p>
      )}
      <div className="add">
        <label className="check">
          <input type="checkbox" checked={quiet} onChange={(event) => setQuiet(event.target.checked)} />
          Hold alerts during quiet hours
        </label>
        {quiet ? (
          <>
            <label className="field">
              From
              <input className="input input-time" type="time" required value={from} onChange={(event) => setFrom(event.target.value)} />
            </label>
            <label className="field">
              To
              <input className="input input-time" type="time" required value={to} onChange={(event) => setTo(event.target.value)} />
            </label>
            <p className="sub">Times in {zone}. Held alerts go out when quiet hours end.</p>
          </>
        ) : null}
      </div>
      <div className="add">
        <label className="field">
          At most, per hour
          <input className="input input-num" type="number" min={1} max={planMax} required value={max} aria-describedby={`${id}-max`} onChange={(event) => setMax(event.target.value)} />
        </label>
        <p id={`${id}-max`} className="sub">
          Your plan allows {planMax} an hour for one {subject}.
        </p>
      </div>
      <div className="row">
        <button type="submit" className="btn btn-ink" aria-busy={save.busy} disabled={save.busy}>
          Save rule
        </button>
        {onCancel ? (
          <button type="button" className="btn btn-quiet" onClick={onCancel}>
            Cancel
          </button>
        ) : null}
      </div>
      {save.error ? <p className="field-error">{save.error}</p> : null}
    </form>
  )
}

/** One rule as a line with Edit, and its editor when open. Overrides can be removed. */
export function RuleBlock({ title, subject, subjectId, rule, seed, view, removable, onChange }: { title: string; subject: 'watch' | 'app'; subjectId: string; rule: AlertRule | null; seed?: AlertRule | null; view: AlertsView; removable?: boolean; onChange: (message: string) => Promise<void> }) {
  const [open, setOpen] = useState(false)
  const remove = useAction()
  return (
    <div className="rule">
      <div className="rule-head">
        <div>
          <div className="name">{title}</div>
          <div className="sub">{rule ? ruleSummary(rule, view.channels) : seed ? `Uses the default: ${ruleSummary(seed, view.channels)}` : 'Every change to every channel, up to the plan’s hourly cap'}</div>
        </div>
        <div className="row">
          {!open ? (
            <button type="button" className="btn btn-card" onClick={() => setOpen(true)}>
              {rule ? 'Edit' : 'Set rule'}
            </button>
          ) : null}
          {removable && rule ? (
            <ConfirmButton
              label="Remove"
              question={`Remove the rule for ${title}? It goes back to the default.`}
              confirmLabel="Remove"
              busy={remove.busy}
              onConfirm={() =>
                remove.run(async () => {
                  await api.removeRule(rule.id)
                  await onChange(`Removed the rule for ${title}.`)
                })
              }
            />
          ) : null}
        </div>
      </div>
      {remove.error ? <p className="err">{remove.error}</p> : null}
      {open ? (
        <RuleEditor
          subject={subject}
          subjectId={subjectId}
          rule={rule}
          seed={seed}
          view={view}
          onCancel={() => setOpen(false)}
          onSaved={async () => {
            setOpen(false)
            await onChange(`Saved the rule for ${title}.`)
          }}
        />
      ) : null}
    </div>
  )
}
