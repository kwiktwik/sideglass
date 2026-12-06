import type { ReactNode } from 'react'
import type { FeedChange, JsonChange, RunDiff } from './api'
import { short } from './format'

/**
 * The change sheet's diff, as the design draws it: one line per value, − in red for what went, + in green for
 * what came. A JSON field shows as "path": value; a text response shows its changed lines.
 */

const MAX_LINES = 120

export type Line = { sign: ' ' | '+' | '−'; text: string }

/** JSON field changes as diff lines, and how many fields were added, changed and removed. */
export function jsonLines(changes: JsonChange[]): { lines: Line[]; added: number; changed: number; removed: number } {
  const lines: Line[] = []
  let added = 0
  let changed = 0
  let removed = 0
  for (const change of changes) {
    const path = change.path || '(whole response)'
    if (change.old === undefined) added++
    else if (change.new === undefined) removed++
    else changed++
    if (change.old !== undefined) lines.push({ sign: '−', text: `"${path}": ${short(change.old)}` })
    if (change.new !== undefined) lines.push({ sign: '+', text: `"${path}": ${short(change.new)}` })
  }
  return { lines, added, changed, removed }
}

/** A text diff's "- x" and "+ x" lines. */
export function textLines(lines: string[]): Line[] {
  return lines.map((line) => (line.startsWith('+ ') ? { sign: '+', text: line.slice(2) } : line.startsWith('- ') ? { sign: '−', text: line.slice(2) } : { sign: ' ', text: line }))
}

export function DiffLines({ lines, label }: { lines: Line[]; label: string }) {
  const shown = lines.slice(0, MAX_LINES)
  return (
    <div className="diff" aria-label={label}>
      {shown.map((line, index) => (
        <div key={index} className={`ln${line.sign === '+' ? ' ln-add' : line.sign === '−' ? ' ln-del' : ''}`}>
          <span className="sign" aria-hidden="true">
            {line.sign}
          </span>
          <span className="visually-hidden">{line.sign === '+' ? 'Added: ' : line.sign === '−' ? 'Removed: ' : ''}</span>
          {line.text}
        </div>
      ))}
      {lines.length > MAX_LINES ? <div className="ln ln-path">{lines.length - MAX_LINES} more lines</div> : null}
    </div>
  )
}

/** "1 added, 2 changed, 1 removed", leaving out the kinds there are none of. */
export function Counts({ added, changed, removed }: { added: number; changed: number; removed: number }) {
  const parts: ReactNode[] = []
  if (added) parts.push(<span key="a"><b>{added}</b> added</span>)
  if (changed) parts.push(<span key="c"><b>{changed}</b> changed</span>)
  if (removed) parts.push(<span key="r"><b>{removed}</b> removed</span>)
  if (!parts.length) return null
  return (
    <p className="counts">
      {parts.map((part, index) => (
        <span key={index}>
          {index ? ', ' : ''}
          {part}
        </span>
      ))}
    </p>
  )
}

export function RunDiffLines({ diff }: { diff: RunDiff }) {
  if (!diff) return null
  return <DiffLines lines={diff.kind === 'json' ? jsonLines(diff.changes).lines : textLines(diff.lines)} label="The change" />
}

const urls = (value: unknown) => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.startsWith('https://')) : [])
const listItem = (value: unknown) => (typeof value === 'string' ? value : short(value))

/** What a change in the feed carries, for its sheet: a watch's diff, or an app listing's before and after. */
export function ChangeDiff({ change }: { change: FeedChange }) {
  if (change.subject === 'watch') {
    if (change.type === 'ignore-suggestion') return null
    if (change.json?.length) return <DiffLines lines={jsonLines(change.json).lines} label="The change" />
    if (change.lines?.length) return <DiffLines lines={textLines(change.lines)} label="The change" />
    return null
  }
  if (change.type.startsWith('ui-')) {
    // A UI snapshot change: the diff's summary lines. Its compare ref (`before`) is the link beside it.
    const lines = Array.isArray(change.after) ? change.after.filter((line): line is string => typeof line === 'string') : []
    return lines.length ? <DiffLines lines={lines.map((text) => ({ sign: ' ', text }))} label="What changed on screen" /> : null
  }
  if (change.type === 'screenshots') {
    return (
      <div className="shots">
        {(['before', 'after'] as const).map((side) => (
          <div key={side}>
            <div className="pane-head">{side === 'before' ? 'Before' : 'After'}</div>
            <div className="shots-row">
              {urls(change[side]).map((url) => (
                <img key={url} src={url} alt="" loading="lazy" referrerPolicy="no-referrer" />
              ))}
            </div>
          </div>
        ))}
      </div>
    )
  }
  const lines: Line[] = []
  if (Array.isArray(change.before) && Array.isArray(change.after)) {
    // Analysis changes: endpoints, SDKs, permissions and strings, as what went and what came.
    for (const value of change.before) lines.push({ sign: '−', text: listItem(value) })
    for (const value of change.after) lines.push({ sign: '+', text: listItem(value) })
  } else {
    if (change.before !== undefined && change.before !== null && change.before !== '') lines.push({ sign: '−', text: listItem(change.before) })
    if (change.after !== undefined && change.after !== null && change.after !== '') lines.push({ sign: '+', text: listItem(change.after) })
  }
  return lines.length ? <DiffLines lines={lines} label="The change" /> : null
}

/** Counts for a feed change, when it has field-level detail. */
export function changeCounts(change: FeedChange): { added: number; changed: number; removed: number } | null {
  return change.subject === 'watch' && change.json?.length ? jsonLines(change.json) : null
}
