import { useState, type FormEvent } from 'react'
import { api, type AlertsView, type ChannelView } from '../api'
import { ago, stamp } from '../format'
import { useNow, useQueryParam } from '../router'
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
  const now = useNow()
  const flash = DONE[done] ?? notice
  const refresh = async (message: string) => {
    setView(await api.alerts())
    setNotice(message)
    setDone('')
  }

  return (
    <>
      <ScreenHead title="Alerts" lede="Where we tell you when a watch finds a change. Changes always show in the dashboard too." />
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
        <Region resource={view} retry={reload} what="your alert channels" rows={2} columns={['Channel', 'Where', 'Last sent', '']}>
          {(data) => (
            <>
              {data.channels.length ? (
                <table className="tbl tbl--ruled tbl--middle tbl--stack">
                  <tbody>
                    {data.channels.map((channel) => (
                      <ChannelRow key={channel.id} channel={channel} now={now} refresh={refresh} />
                    ))}
                  </tbody>
                </table>
              ) : (
                <Empty title="No alert channels yet" tight>
                  Add an email address, a Slack incoming webhook or your own webhook below. Until then, changes only show in the dashboard.
                </Empty>
              )}
              <AddChannel onAdded={() => refresh('Channel added. Send a test to check it.')} />
            </>
          )}
        </Region>
      </section>
      <section className="section" aria-labelledby="sent">
        <h2 id="sent">Sent this week</h2>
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

function ChannelRow({ channel, now, refresh }: { channel: ChannelView; now: number; refresh: (message: string) => Promise<void> }) {
  const test = useAction()
  const remove = useAction()
  const last = channel.lastSentAt ?? channel.lastTestAt
  return (
    <tr>
      <td className="name" style={{ width: 120 }}>
        {KIND_LABEL[channel.kind]}
      </td>
      <td data-label="Where">
        <span className="target">{channel.target}</span>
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

function AddChannel({ onAdded }: { onAdded: () => void }) {
  const [kind, setKind] = useState<ChannelView['kind']>('slack')
  const [target, setTarget] = useState('')
  const add = useAction()
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (await add.run(() => api.addChannel(kind, target.trim()))) {
      setTarget('')
      onAdded()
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

function Sends({ data, now }: { data: AlertsView; now: number }) {
  if (!data.sends.length) return <p className="sub">Nothing sent in the last 7 days.</p>
  const label = new Map(data.channels.map((channel) => [channel.id, `${KIND_LABEL[channel.kind]} ${channel.target}`]))
  return (
    <table className="tbl tbl--ruled tbl--stack">
      <tbody>
        {data.sends.map((send) => (
          <tr key={send.id}>
            <td className="when" style={{ width: 96 }}>
              <time title={stamp(send.at)}>{ago(send.at, now)}</time>
            </td>
            <td className="wide">{send.test ? 'Test' : send.text.split('\n')[0]}</td>
            <td data-label="To">
              <span className="target">{label.get(send.channelId) ?? 'A removed channel'}</span>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}
