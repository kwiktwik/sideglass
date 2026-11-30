import { useState } from 'react'
import { api, type WatchSummary } from '../api'
import { ago, interval, runOutcome, stamp } from '../format'
import { Link, useNow, useQueryParam } from '../router'
import { watchPath } from '../routes'
import { ScreenHead, useMe } from '../shell'
import { Empty, Groove, Region, Status, useResource } from '../ui'
import { AddWatch, whenLabel } from './Overview'

type Show = 'all' | 'changed' | 'attention' | 'paused'
const WEEK = 7 * 86_400_000

/** The word in the Last check column: OK, Noisy, Failing or Paused. */
export function statusWord(watch: WatchSummary): { word: 'OK' | 'Noisy' | 'Failing' | 'Paused' | 'Waiting'; bad: boolean; detail: string } {
  if (watch.paused) return { word: 'Paused', bad: true, detail: watch.pauseDetail ?? 'paused' }
  const outcome = runOutcome(watch.lastRun)
  if (outcome.tone === 'bad') return { word: 'Failing', bad: true, detail: watch.lastRun?.error ?? outcome.label }
  if (watch.suggestIgnoreKeys?.length) return { word: 'Noisy', bad: false, detail: `${watch.suggestIgnoreKeys.join(', ')} changes every check` }
  if (!watch.lastRun) return { word: 'Waiting', bad: false, detail: 'not checked yet' }
  return { word: 'OK', bad: false, detail: outcome.label }
}

/** The watches that need a person: paused, failing, or noisy. Overview lists them; the Needs attention filter shows them. */
export function attentionOf(watches: WatchSummary[]): { watch: WatchSummary; status: string; why: string; action: { label: string; tab?: string } }[] {
  const rows = []
  for (const watch of watches) {
    const status = statusWord(watch)
    if (status.word === 'Paused') rows.push({ watch, status: 'Paused', why: watch.pauseDetail ?? 'This watch is paused.', action: { label: 'Open the watch' } })
    else if (status.word === 'Failing') rows.push({ watch, status: 'Failing', why: `The last check failed: ${status.detail}.`, action: { label: 'See the checks', tab: 'history' } })
    else if (status.word === 'Noisy') rows.push({ watch, status: 'Noisy', why: `${watch.suggestIgnoreKeys!.join(', ')} changes on every check.`, action: { label: 'See the fields' } })
  }
  return rows
}

export function Watches() {
  const [board, reload] = useResource(api.board, [])
  const [show, setShow] = useQueryParam('show', 'all')
  const [query, setQuery] = useQueryParam('q')
  const [adding, setAdding] = useState(false)
  const { me } = useMe()
  const now = useNow()
  const filter: Show = (['all', 'changed', 'attention', 'paused'] as const).includes(show as Show) ? (show as Show) : 'all'
  const columns = ['API', 'Checks every', 'Calls from', 'Last check', 'Last change']

  return (
    <>
      <ScreenHead
        title="Watches"
        lede="Each watch re-sends one API exactly as the app did, and compares the answer."
        actions={
          <button type="button" className="btn btn-ink" aria-expanded={adding} onClick={() => setAdding(!adding)}>
            Add a watch
          </button>
        }
      />
      {adding ? <AddWatch title="Add a watch" tight /> : null}
      <div className="bar">
        <label className="visually-hidden" htmlFor="q">
          Search watches
        </label>
        <input id="q" className="input search" type="search" placeholder="Search by name or URL" value={query} onChange={(event) => setQuery(event.target.value)} />
        <Groove<Show>
          label="Show"
          value={filter}
          onChange={setShow}
          options={[
            { value: 'all', label: 'All' },
            { value: 'changed', label: 'Changed this week' },
            { value: 'attention', label: 'Needs attention' },
            { value: 'paused', label: 'Paused' },
          ]}
        />
      </div>
      <Region resource={board} retry={reload} what="your watches" columns={columns}>
        {({ watches }) => {
          if (!watches.length) return <AddWatch />
          const needle = query.trim().toLowerCase()
          const attention = new Set(attentionOf(watches).map((row) => row.watch.id))
          const shown = watches.filter((watch) => {
            if (needle && !`${watch.name} ${watch.url}`.toLowerCase().includes(needle)) return false
            if (filter === 'changed') return watch.lastChangeAt !== null && watch.lastChangeAt >= now - WEEK
            if (filter === 'attention') return attention.has(watch.id)
            if (filter === 'paused') return watch.paused
            return true
          })
          return (
            <>
              {shown.length ? (
                <div className="scroll">
                  <table className="tbl tbl--watches tbl--stack">
                    <thead>
                      <tr>
                        {columns.map((column) => (
                          <th scope="col" key={column}>
                            {column}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {shown.map((watch) => (
                        <WatchRow key={watch.id} watch={watch} now={now} />
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <Empty
                  title="No watch matches"
                  tight
                  action={
                    <button
                      type="button"
                      className="btn btn-card"
                      onClick={() => {
                        setQuery('')
                        setShow('all')
                      }}
                    >
                      Clear the filter
                    </button>
                  }
                />
              )}
              {me.state === 'ready' ? (
                <p className="foot">
                  <span className="num">{watches.length}</span> of <span className="num">{me.data.entitlements.limits.watches}</span> watches on your plan.
                </p>
              ) : null}
            </>
          )
        }}
      </Region>
    </>
  )
}

function WatchRow({ watch, now }: { watch: WatchSummary; now: number }) {
  const status = statusWord(watch)
  return (
    <tr>
      <td>
        <Link className="name" to={watchPath(watch.id)}>
          {watch.name}
        </Link>
        <div className="code">
          {watch.method} {watch.url.replace(/^https?:\/\//, '')}
        </div>
      </td>
      <td className="num" data-label="Checks every">
        {interval(watch.everySeconds)}
      </td>
      <td data-label="Calls from">{watch.callsFrom}</td>
      <td data-label="Last check">
        <Status bad={status.bad}>{status.word}</Status>{' '}
        <span className="sub" title={watch.lastRun ? stamp(watch.lastRun.at) : undefined}>
          {status.word === 'OK' && watch.lastRun ? ago(watch.lastRun.at, now) : status.detail}
        </span>
      </td>
      <td data-label="Last change">{watch.lastChangeAt ? <time title={stamp(watch.lastChangeAt)}>{whenLabel(watch.lastChangeAt, now)}</time> : <span className="sub">None yet</span>}</td>
    </tr>
  )
}
