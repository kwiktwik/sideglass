import { useState, type FormEvent } from 'react'
import { api, type AlertAbout, type AlertsView, type ChannelView } from '../api'
import { ago, stamp, zoneName } from '../format'
import { Link, useNow, useQueryParam } from '../router'
import { changesPath } from '../routes'
import { RuleBlock } from '../rules'
import { ScreenHead } from '../shell'
import { ConfirmButton, Empty, Notice, Region, useAction, useResource } from '../ui'

const KIND_LABEL: Record<ChannelView['kind'], string> = { email: 'Email', slack: 'Slack', webhook: 'Webhook' }
const TARGET_LABEL: Record<ChannelView['kind'], string> = { email: 'Email address', slack: 'Slack incoming webhook URL', webhook: 'Webhook URL (we POST JSON)' }

/** Fixed messages for the no-script form routes' redirects, so a crafted link cannot put its own text here. */
const DONE: Record<string, string> = { added: 'Channel added. Send a test to check it.', tested: 'Test sent.' }

export function Alerts() {
  const [view, reload, setView] = useResource(api.alerts, [])
  const [done, setDone] = useQueryParam('done')
  const [notice, setNotice] = useState('')
  const [secret, setSecret] = useState<{ secret: string; rotated: boolean } | null>(null)
  const now = useNow()
  const flash = DONE[done] ?? notice
  const refresh = async (message: string) => {
    setView(await api.alerts())
    setNotice(message)
    setDone('')
  }

  return (
    <>
      <ScreenHead title="Alerts" lede="Where we tell you when a watch or a tracked app changes, and which changes are worth a message. Changes always show in the dashboard too." />
      {flash ? (
        <Notice
          onClose={() => {
            setNotice('')
            setDone('')
          }}
        >
          {flash}
        </Notice>
      ) : null}
      <section className="section" aria-labelledby="where">
        <h2 id="where">Where alerts go</h2>
        {secret ? (
          <div className="token-once" role="status">
            <p>
              Copy the signing secret for your webhook now. It is shown once.{secret.rotated ? ' The old secret no longer works.' : ''}
            </p>
            <code>{secret.secret}</code>
            <p className="sub">
              Every post carries the headers x-sideglass-timestamp and x-sideglass-signature. The signature is v1= followed by the HMAC-SHA256, in hex, of the timestamp, a dot and the raw body, keyed with this secret. Check it, and refuse a timestamp more than five minutes old.
            </p>
            <div className="actions">
              <button type="button" className="btn btn-card" onClick={() => navigator.clipboard?.writeText(secret.secret)}>
                Copy
              </button>
              <button type="button" className="btn btn-quiet" onClick={() => setSecret(null)}>
                Done
              </button>
            </div>
          </div>
        ) : null}
        <Region resource={view} retry={reload} what="your alert channels" rows={2} columns={['Channel', 'Where', 'Last sent', '']}>
          {(data) => (
            <>
              {data.channels.length ? (
                <table className="tbl tbl--ruled tbl--middle tbl--stack">
                  <tbody>
                    {data.channels.map((channel) => (
                      <ChannelRow key={channel.id} channel={channel} now={now} refresh={refresh} onSecret={(value) => setSecret({ secret: value, rotated: channel.signed })} />
                    ))}
                  </tbody>
                </table>
              ) : (
                <Empty title="No alert channels yet" tight>
                  Add an email address, a Slack incoming webhook or your own webhook below. Until then, changes only show in the dashboard.
                </Empty>
              )}
              <AddChannel
                onAdded={(created) => {
                  setSecret(created ? { secret: created, rotated: false } : null)
                  return refresh('Channel added. Send a test to check it.')
                }}
              />
            </>
          )}
        </Region>
      </section>
      <section className="section" aria-labelledby="rules">
        <h2 id="rules">Rules</h2>
        <p className="sub">Which changes send an alert, how important they must be, and where they go. A rule for one watch or app replaces the default for it. Quiet hours are shown in {zoneName()}.</p>
        <Region resource={view} retry={reload} what="your alert rules" rows={2} columns={['Rule', '']}>
          {(data) => <Rules data={data} refresh={refresh} />}
        </Region>
      </section>
      <section className="section" aria-labelledby="sent">
        <h2 id="sent">Recent alerts</h2>
        <Region resource={view} retry={reload} what="the alerts sent" rows={3} columns={['When', 'Alert', 'To']}>
          {(data) => <Sends data={data} now={now} />}
        </Region>
      </section>
      <section className="section" aria-labelledby="digest">
        <h2 id="digest">Weekly digest</h2>
        <p className="sub">A short summary of the week's changes, every Monday at 09:00 UTC, to every channel above.</p>
      </section>
    </>
  )
}

function ChannelRow({ channel, now, refresh, onSecret }: { channel: ChannelView; now: number; refresh: (message: string) => Promise<void>; onSecret: (secret: string) => void }) {
  const test = useAction()
  const remove = useAction()
  const sign = useAction()
  const last = channel.lastSentAt ?? channel.lastTestAt
  return (
    <tr>
      <td className="name col-kind">
        {KIND_LABEL[channel.kind]}
      </td>
      <td data-label="Where">
        <span className="target">{channel.target}</span>
        {channel.kind === 'webhook' ? <div className="sub">{channel.signed ? 'Signed' : 'Not signed: anyone who knows the URL can post to it'}</div> : null}
      </td>
      <td data-label="Last sent" className={channel.lastError ? 'err' : 'sub'}>
        {channel.lastError ? (
          <>Last send failed: {channel.lastError.replace(/^The channel answered /, '').replace(/\.$/, '')}</>
        ) : last ? (
          <span title={stamp(last)}>
            Last {channel.lastSentAt ? 'sent' : 'test'} {ago(last, now)}
          </span>
        ) : (
          'Not tested yet'
        )}
        {test.error ? <div className="err">{test.error}</div> : null}
        {remove.error ? <div className="err">{remove.error}</div> : null}
        {sign.error ? <div className="err">{sign.error}</div> : null}
      </td>
      <td className="end">
        <button
          type="button"
          className="btn btn-card"
          aria-busy={test.busy}
          disabled={test.busy}
          onClick={() =>
            test
              .run(async () => {
                await api.testChannel(channel.id)
                await refresh(`Test sent to ${channel.target}.`)
              })
              .then((ok) => {
                if (!ok) void refresh('')
              })
          }
        >
          Send a test
        </button>
        {channel.kind === 'webhook' ? (
          <ConfirmButton
            label={channel.signed ? 'New secret' : 'Sign posts'}
            question={channel.signed ? `Make a new signing secret for ${channel.target}? The current one stops working at once.` : `Start signing posts to ${channel.target}? You get a secret to check them with.`}
            confirmLabel={channel.signed ? 'Make a new secret' : 'Sign posts'}
            busy={sign.busy}
            onConfirm={() =>
              sign.run(async () => {
                const made = await api.rotateChannelSecret(channel.id)
                onSecret(made.secret)
                await refresh('')
              })
            }
          />
        ) : null}
        <ConfirmButton
          label="Remove"
          question={`Stop sending alerts to ${channel.target}?`}
          confirmLabel="Remove"
          busy={remove.busy}
          onConfirm={() =>
            remove.run(async () => {
              await api.removeChannel(channel.id)
              await refresh(`Removed ${channel.target}.`)
            })
          }
        />
      </td>
    </tr>
  )
}

function AddChannel({ onAdded }: { onAdded: (secret?: string) => void }) {
  const [kind, setKind] = useState<ChannelView['kind']>('slack')
  const [target, setTarget] = useState('')
  const add = useAction()
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    let secret: string | undefined
    if (await add.run(async () => void (secret = (await api.addChannel(kind, target.trim())).secret))) {
      setTarget('')
      onAdded(secret)
    }
  }
  return (
    <form className="add" aria-label="Add a channel" onSubmit={submit}>
      <label className="field">
        Send to
        <select className="select" value={kind} onChange={(event) => setKind(event.target.value as ChannelView['kind'])}>
          <option value="slack">Slack</option>
          <option value="email">Email</option>
          <option value="webhook">Webhook</option>
        </select>
      </label>
      <label className="field grow">
        {TARGET_LABEL[kind]}
        <input className="input" required type={kind === 'email' ? 'email' : 'url'} value={target} placeholder={kind === 'email' ? 'you@example.com' : kind === 'slack' ? 'https://hooks.slack.com/services/…' : 'https://'} aria-invalid={add.error ? true : undefined} aria-describedby={add.error ? 'add-channel-error' : undefined} onChange={(event) => setTarget(event.target.value)} />
      </label>
      <button type="submit" className="btn btn-ink" aria-busy={add.busy} disabled={add.busy}>
        Add channel
      </button>
      {add.error ? (
        <p id="add-channel-error" className="field-error">
          {add.error}
        </p>
      ) : null}
    </form>
  )
}

function Rules({ data, refresh }: { data: AlertsView; refresh: (message: string) => Promise<void> }) {
  const [adding, setAdding] = useState('')
  const defaults = { watch: data.rules.find((rule) => rule.subject === 'watch' && rule.subjectId === '*') ?? null, app: data.rules.find((rule) => rule.subject === 'app' && rule.subjectId === '*') ?? null }
  const names = new Map<string, string>([...data.watches.map((watch) => [`watch:${watch.id}`, watch.name] as const), ...data.apps.map((app) => [`app:${app.id}`, app.packageName] as const)])
  const overrides = data.rules.filter((rule) => rule.subjectId !== '*')
  const taken = new Set(overrides.map((rule) => `${rule.subject}:${rule.subjectId}`))
  const choices = [...data.watches.map((watch) => ({ key: `watch:${watch.id}`, label: `Watch: ${watch.name}` })), ...data.apps.map((app) => ({ key: `app:${app.id}`, label: `App: ${app.packageName}` }))].filter((choice) => !taken.has(choice.key))
  const [addSubject, addId] = adding.split(':') as ['watch' | 'app', string]
  const done = async (message: string) => {
    setAdding('')
    await refresh(message)
  }
  return (
    <div className="rules">
      <RuleBlock title="Every watch" subject="watch" subjectId="*" rule={defaults.watch} view={data} onChange={done} />
      <RuleBlock title="Every tracked app" subject="app" subjectId="*" rule={defaults.app} view={data} onChange={done} />
      {overrides.map((rule) => (
        <RuleBlock key={rule.id} title={names.get(`${rule.subject}:${rule.subjectId}`) ?? `A removed ${rule.subject}`} subject={rule.subject} subjectId={rule.subjectId} rule={rule} view={data} removable onChange={done} />
      ))}
      {adding ? (
        <RuleBlock key={adding} title={names.get(adding) ?? adding} subject={addSubject} subjectId={addId} rule={null} seed={defaults[addSubject]} view={data} onChange={done} />
      ) : null}
      {choices.length ? (
        <label className="field">
          Add a rule for one watch or app
          <select className="select" value={adding} onChange={(event) => setAdding(event.target.value)}>
            <option value="">Choose…</option>
            {choices.map((choice) => (
              <option key={choice.key} value={choice.key}>
                {choice.label}
              </option>
            ))}
          </select>
        </label>
      ) : null}
    </div>
  )
}

function AboutLink({ text, change }: { text: string; change: AlertAbout | null }) {
  const line = text.split('\n')[0]
  if (!change) return <>{line}</>
  return (
    <>
      <Link to={changesPath(change.subject, change.subjectId, change.id)}>{line.replace(/ \((high|normal|low)\)$/, '')}</Link> <span className={`sev sev-${change.severity}`}>{change.severity}</span>
    </>
  )
}

function Sends({ data, now }: { data: AlertsView; now: number }) {
  const label = new Map(data.channels.map((channel) => [channel.id, `${KIND_LABEL[channel.kind]} ${channel.target}`]))
  return (
    <>
      {data.held.length ? (
        <>
          <h3>Held for quiet hours</h3>
          <table className="tbl tbl--ruled tbl--stack">
            <tbody>
              {data.held.map((alert) => (
                <tr key={alert.id}>
                  <td className="when col-ago">
                    <time title={stamp(alert.notBefore)}>Goes out {ago(alert.notBefore, now)}</time>
                  </td>
                  <td className="wide">
                    <AboutLink text={alert.text} change={alert.change} />
                  </td>
                  <td data-label="To">
                    <span className="target">{label.get(alert.channelId) ?? 'A removed channel'}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <h3>Sent this week</h3>
        </>
      ) : null}
      {data.sends.length ? (
        <table className="tbl tbl--ruled tbl--stack">
          <tbody>
            {data.sends.map((send) => (
              <tr key={send.id}>
                <td className="when col-ago">
                  <time title={stamp(send.at)}>{ago(send.at, now)}</time>
                </td>
                <td className="wide">{send.test ? 'Test' : <AboutLink text={send.text} change={send.change} />}</td>
                <td data-label="To">
                  <span className="target">{label.get(send.channelId) ?? 'A removed channel'}</span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="sub">Nothing sent in the last 7 days.</p>
      )}
    </>
  )
}
