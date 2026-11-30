import { useState } from 'react'
import type { ExchangeSummary, NotificationEntry, PhoneInput } from '../../shared'
import { wakeLabel } from './Notifications'
import { Icon } from './icons'

const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour12: false })

/** Inputs on the phone, each opened to the requests that started within two seconds, with notifications between them. */
export function Timeline({ inputs, requests, notifications = [] }: { inputs: PhoneInput[]; requests: ExchangeSummary[]; notifications?: NotificationEntry[] }) {
  const [open, setOpen] = useState<string | null>(null)
  type Row = { at: number; input?: PhoneInput; note?: NotificationEntry }
  const ordered: Row[] = [
    ...inputs.map((input): Row => ({ at: input.at, input })),
    ...notifications.map((note): Row => ({ at: note.at, note })),
  ].sort((a, b) => b.at - a.at)
  return (
    <div className="timeline">
      {ordered.length === 0 && <div className="empty">Tap the phone. What you do, and the requests that follow, show up here.</div>}
      {ordered.map(({ input, note }) => {
        if (note) {
          const wake = wakeLabel(note, requests)
          return (
            <div key={note.id} className="tl-item notif">
              <div className="tl-head">
                <span className="tl-label">
                  <b className="with-icon"><Icon name="bell" /> {note.title ?? note.app}</b>
                  {note.text && <span>{note.text}</span>}
                  <span className="muted">
                    {clock(note.at)} · {note.app}
                    {wake ? ` · after ${wake}` : ''}
                  </span>
                </span>
              </div>
            </div>
          )
        }
        if (!input) return null
        const kids = requests.filter((r) => r.inputId === input.id)
        const shown = open === input.id
        return (
          <div key={input.id} className="tl-item">
            <button className="tl-head" onClick={() => setOpen(shown ? null : input.id)}>
              {input.shot && <img src={input.shot} alt="" />}
              <span className="tl-label">
                <b>{input.label}</b>
                <span className="muted">
                  {clock(input.at)} · {kids.length} request{kids.length === 1 ? '' : 's'}
                </span>
              </span>
            </button>
            {shown && (
              <ul className="tl-reqs">
                {kids.length === 0 && <li className="muted">No requests in the next two seconds.</li>}
                {kids.map((r) => (
                  <li key={r.id}>
                    <span className="method">{r.method}</span> {r.host}
                    {r.path}
                    {r.status ? ` · ${r.status}` : ''}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )
      })}
    </div>
  )
}
