import type { FeedChange, JsonChange, RunDiff } from './api'
import { short } from './format'

/**
 * The change ledger: a response diff set on a cotton sheet, one ruled line per field with what it was
 * and what it is now. Text responses show their changed lines.
 */

const MAX_FIELDS = 50
const MAX_LINES = 200

export function JsonLedger({ changes }: { changes: JsonChange[] }) {
  const shown = changes.slice(0, MAX_FIELDS)
  return (
    <div className="ledger">
      <table className="ledger-table">
        <thead>
          <tr>
            <th scope="col">Field</th>
            <th scope="col">Was</th>
            <th scope="col">Now</th>
          </tr>
        </thead>
        <tbody>
          {shown.map((change, index) => (
            <tr key={`${change.path}-${index}`}>
              <th scope="row" className="fig ledger-path">{change.path || '(whole response)'}</th>
              <td className="fig ledger-old">{short(change.old)}</td>
              <td className="fig ledger-new">{short(change.new)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {changes.length > MAX_FIELDS ? <p className="ledger-more muted">{changes.length - MAX_FIELDS} more fields changed.</p> : null}
    </div>
  )
}

export function TextLedger({ lines }: { lines: string[] }) {
  const shown = lines.slice(0, MAX_LINES)
  return (
    <div className="ledger">
      <pre className="ledger-text fig">
        {shown.map((line, index) => (
          <span key={index} className={line.startsWith('+') ? 'line-new' : line.startsWith('-') ? 'line-old' : undefined}>
            {line}
            {'\n'}
          </span>
        ))}
      </pre>
      {lines.length > MAX_LINES ? <p className="ledger-more muted">{lines.length - MAX_LINES} more lines.</p> : null}
    </div>
  )
}

export function RunLedger({ diff }: { diff: RunDiff }) {
  if (!diff) return null
  if (diff.kind === 'json') return <JsonLedger changes={diff.changes} />
  return <TextLedger lines={diff.lines} />
}

const urls = (value: unknown) => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.startsWith('https://')) : [])

/** What a change in the feed carries: a watch's diff, or an app listing's before and after. */
export function ChangeDetail({ change }: { change: FeedChange }) {
  if (change.subject === 'watch') {
    if (change.json?.length) return <JsonLedger changes={change.json} />
    if (change.lines?.length) return <TextLedger lines={change.lines} />
    return <p className="muted">No field-level detail was kept for this change.</p>
  }
  if (change.type === 'screenshots') {
    return (
      <div className="shots">
        {(['before', 'after'] as const).map((side) => (
          <figure key={side} className="shots-side">
            <figcaption className="muted">{side === 'before' ? 'Before' : 'After'}</figcaption>
            <div className="shots-row">
              {urls(change[side]).map((url) => (
                <img key={url} src={url} alt="" loading="lazy" referrerPolicy="no-referrer" />
              ))}
            </div>
          </figure>
        ))}
      </div>
    )
  }
  if (Array.isArray(change.before) && Array.isArray(change.after)) {
    // Analysis changes: endpoints, SDKs, permissions and strings, as what went and what came.
    const item = (value: unknown) => (typeof value === 'string' ? value : short(value))
    return (
      <div className="ledger ledger-lists">
        {([['Removed', change.before, 'ledger-old'], ['Added', change.after, 'ledger-new']] as const).map(([label, values, tone]) => (
          <div key={label}>
            <h4>{label}</h4>
            {values.length ? (
              <ul className={`fig ${tone}`}>
                {values.slice(0, MAX_FIELDS).map((value, index) => (
                  <li key={index}>{item(value)}</li>
                ))}
              </ul>
            ) : (
              <p className="muted">Nothing.</p>
            )}
          </div>
        ))}
      </div>
    )
  }
  return (
    <div className="ledger">
      <table className="ledger-table">
        <thead>
          <tr>
            <th scope="col">Was</th>
            <th scope="col">Now</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td className="ledger-old ledger-prose">{typeof change.before === 'string' ? change.before : short(change.before, 600)}</td>
            <td className="ledger-new ledger-prose">{typeof change.after === 'string' ? change.after : short(change.after, 600)}</td>
          </tr>
        </tbody>
      </table>
    </div>
  )
}
