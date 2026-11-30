import { useState, type FormEvent } from 'react'
import { api, type AlertsView, type ChannelView } from '../api'
import { ago, stamp } from '../format'
import { useNow, useQueryParam } from '../router'
import { ScreenHead } from '../shell'
import { ConfirmButton, Empty, Notice, Panel, Region, Tag, useAction, useResource } from '../ui'

const KIND_LABEL: Record<ChannelView['kind'], string> = { email: 'Email', slack: 'Slack', webhook: 'Webhook' }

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
      <ScreenHead title="Alerts" lede="Where a change goes when a watch finds one. With no channel, changes only show in this dashboard." />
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
      <Panel title="Channels" labelledBy="channels" flush>
        <Region resource={view} retry={reload} what="your alert channels" rows={3}>
          {(data) => (
            <>
              {data.channels.length ? <ChannelTable channels={data.channels} now={now} refresh={refresh} /> : <Empty title="No alert channels yet">Add an email address, a Slack incoming webhook or your own webhook below.</Empty>}
              <AddChannel onAdded={() => refresh('Channel added. Send a test to check it.')} />
            </>
          )}
        </Region>
      </Panel>
      <Panel title="Sent this week" labelledBy="sent">
        <Region resource={view} retry={reload} what="the alerts sent" rows={4}>
          {(data) => <Sends data={data} now={now} />}
        </Region>
      </Panel>
    </>
  )
}

function ChannelTable({ channels, now, refresh }: { channels: ChannelView[]; now: number; refresh: (message: string) => Promise<void> }) {
  return (
    <div className="table-wrap">
      <table className="table table--stack">
        <thead>
          <tr>
            <th scope="col">Channel</th>
            <th scope="col">Last alert</th>
            <th scope="col">Last test</th>
            <th scope="col">Status</th>
            <th scope="col">
              <span className="visually-hidden">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {channels.map((channel) => (
            <ChannelRow key={channel.id} channel={channel} now={now} refresh={refresh} />
          ))}
        </tbody>
      </table>
    </div>
  )
}

function ChannelRow({ channel, now, refresh }: { channel: ChannelView; now: number; refresh: (message: string) => Promise<void> }) {
  const test = useAction()
  const remove = useAction()
  const when = (at: number | null) =>
    at ? (
      <time dateTime={new Date(at).toISOString()} title={stamp(at)}>
        {ago(at, now)}
      </time>
    ) : (
      <span className="muted">Never</span>
    )
  return (
    <tr>
      <th scope="row" className="cell-main">
        <span className="cell-title">{KIND_LABEL[channel.kind]}</span>
        <span className="fig cell-sub muted">{channel.target}</span>
      </th>
      <td data-label="Last alert">
        {when(channel.lastSentAt)}
        {channel.sentLastHour ? <span className="cell-sub muted fig">{channel.sentLastHour} in the last hour</span> : null}
      </td>
      <td data-label="Last test">{when(channel.lastTestAt)}</td>
      <td data-label="Status">
        {channel.lastError ? (
          <>
            <Tag tone="bad">Failing</Tag>
            <span className="cell-sub error">{channel.lastError}</span>
          </>
        ) : channel.lastSentAt || channel.lastTestAt ? (
          <Tag tone="settled">Delivered</Tag>
        ) : (
          <Tag tone="none">Not tested</Tag>
        )}
        {test.error ? <span className="cell-sub error">{test.error}</span> : null}
        {remove.error ? <span className="cell-sub error">{remove.error}</span> : null}
      </td>
      <td className="cell-actions">
        <button type="button" className="btn btn--card" aria-busy={test.busy} disabled={test.busy} onClick={() => test.run(async () => { await api.testChannel(channel.id); await refresh(`Test sent to ${channel.target}.`) }).then((ok) => { if (!ok) void refresh('') })}>
          Send a test
        </button>
        <ConfirmButton label="Remove" question={`Stop sending alerts to ${channel.target}?`} confirmLabel="Remove" busy={remove.busy} onConfirm={() => remove.run(async () => { await api.removeChannel(channel.id); await refresh(`Removed ${channel.target}.`) })} />
      </td>
    </tr>
  )
}

function AddChannel({ onAdded }: { onAdded: () => void }) {
  const [kind, setKind] = useState<ChannelView['kind']>('email')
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
    <form className="inline-form" onSubmit={submit}>
      <label className="field">
        <span>Send alerts to</span>
        <select className="select" value={kind} onChange={(event) => setKind(event.target.value as ChannelView['kind'])}>
          <option value="email">Email</option>
          <option value="slack">Slack incoming webhook</option>
          <option value="webhook">Webhook (JSON POST)</option>
        </select>
      </label>
      <label className="field field--grow">
        <span>{kind === 'email' ? 'Email address' : 'https URL'}</span>
        <input className="input" required type={kind === 'email' ? 'email' : 'url'} value={target} placeholder={kind === 'email' ? 'you@example.com' : 'https://hooks.slack.com/services/…'} aria-invalid={add.error ? true : undefined} aria-describedby={add.error ? 'add-channel-error' : undefined} onChange={(event) => setTarget(event.target.value)} />
      </label>
      <button type="submit" className="btn btn--ink" aria-busy={add.busy} disabled={add.busy}>
        Add channel
      </button>
      {add.error ? (
        <p id="add-channel-error" className="error field-error">
          {add.error}
        </p>
      ) : null}
    </form>
  )
}

function Sends({ data, now }: { data: AlertsView; now: number }) {
  if (!data.sends.length) return <Empty title="Nothing sent this week">Alerts and tests sent in the last 7 days list here, newest first.</Empty>
  const label = new Map(data.channels.map((channel) => [channel.id, `${KIND_LABEL[channel.kind]} ${channel.target}`]))
  return (
    <ul className="rows">
      {data.sends.map((send) => (
        <li key={send.id} className="row">
          <div className="row-main">
            <span className="row-title">{send.test ? 'Test' : send.text.split('\n')[0]}</span>
            <span className="muted row-sub fig">{label.get(send.channelId) ?? 'A removed channel'}</span>
          </div>
          <time className="muted fig" dateTime={new Date(send.at).toISOString()} title={stamp(send.at)}>
            {ago(send.at, now)}
          </time>
        </li>
      ))}
    </ul>
  )
}
