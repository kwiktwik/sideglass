import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { ApiError } from './api'

/** Data for one region of a screen, with the four states every region draws (the design's States board). */
export type Resource<T> = { state: 'loading' } | { state: 'error'; error: ApiError } | { state: 'ready'; data: T }

export function useResource<T>(load: () => Promise<T>, deps: unknown[]): [Resource<T>, () => void, (data: T) => void] {
  const [resource, setResource] = useState<Resource<T>>({ state: 'loading' })
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let live = true
    setResource((current) => (current.state === 'ready' && attempt > 0 ? current : { state: 'loading' }))
    load().then(
      (data) => live && setResource({ state: 'ready', data }),
      (error: unknown) => live && setResource({ state: 'error', error: error instanceof ApiError ? error : new ApiError(0, 'Something went wrong.', 'error') }),
    )
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, attempt])
  const reload = useCallback(() => setAttempt((count) => count + 1), [])
  const replace = useCallback((data: T) => setResource({ state: 'ready', data }), [])
  return [resource, reload, replace]
}

/** Runs one action at a time, keeping its error to show beside the control. */
export function useAction(): { busy: boolean; error: string; run: (action: () => Promise<unknown>) => Promise<boolean>; clear: () => void } {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const run = useCallback(async (action: () => Promise<unknown>) => {
    setBusy(true)
    setError('')
    try {
      await action()
      return true
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Something went wrong.')
      return false
    } finally {
      setBusy(false)
    }
  }, [])
  return { busy, error, run, clear: () => setError('') }
}

const BONE_WIDTHS = ['50%', '70%', '60%', '55%', '45%']

/** Loading: the table that is coming, with bones in its cells. */
export function Skeleton({ rows = 5, columns, label }: { rows?: number; columns?: string[]; label: string }) {
  const count = columns?.length ?? 3
  return (
    <table className="tbl tbl--bones" aria-busy="true" aria-label={label}>
      {columns ? (
        <thead>
          <tr>
            {columns.map((column) => (
              <th scope="col" key={column}>
                {column}
              </th>
            ))}
          </tr>
        </thead>
      ) : null}
      <tbody>
        {Array.from({ length: rows }, (_, row) => (
          <tr key={row} aria-hidden="true">
            {Array.from({ length: count }, (_, cell) =>
              cell === 0 ? (
                <td key={cell} style={{ width: '34%' }}>
                  <span className="bone" style={{ width: '50%' }} />
                  <span className="bone bone-s" />
                </td>
              ) : (
                <td key={cell}>
                  <span className="bone" style={{ width: BONE_WIDTHS[cell % BONE_WIDTHS.length] }} />
                </td>
              ),
            )}
          </tr>
        ))}
      </tbody>
    </table>
  )
}

/** Empty: what belongs here, how it gets filled, and the one action that fills it. */
export function Empty({ title, children, steps, action, tight }: { title: string; children?: ReactNode; steps?: ReactNode[]; action?: ReactNode; tight?: boolean }) {
  return (
    <section className={`panel${tight ? ' panel--tight' : ''}`} aria-label={title}>
      <h2>{title}</h2>
      {children ? <p>{children}</p> : null}
      {steps ? (
        <ol className="steps">
          {steps.map((step, index) => (
            <li key={index}>{step}</li>
          ))}
        </ol>
      ) : null}
      {action ? <div className="row">{action}</div> : null}
    </section>
  )
}

/** Error: what did not load, that the watches keep running, and Try again. */
export function Failure({ error, retry, what }: { error: ApiError; retry: () => void; what: string }) {
  return (
    <section className="panel" role="alert" aria-label={`${what} did not load`}>
      <h2>
        {what.charAt(0).toUpperCase() + what.slice(1)} did not load
      </h2>
      <p className="err">{error.message} Your watches keep running; only this page failed.</p>
      <div className="row">
        <button type="button" className="btn btn-ink" onClick={retry}>
          Try again
        </button>
      </div>
      <p className="sub">If it keeps failing, write to hello.kwiktwik@gmail.com and mention the time.</p>
    </section>
  )
}

/** Draws whichever of the four states a resource is in. */
export function Region<T>({ resource, retry, what, rows, columns, children }: { resource: Resource<T>; retry: () => void; what: string; rows?: number; columns?: string[]; children: (data: T) => ReactNode }) {
  if (resource.state === 'loading') return <Skeleton rows={rows} columns={columns} label={`Loading ${what}`} />
  if (resource.state === 'error') return <Failure error={resource.error} retry={retry} what={what} />
  return <>{children(resource.data)}</>
}

/**
 * A destructive action, confirmed in place: the first press asks, the second does it. Escape or Cancel
 * backs out. The question names what goes.
 */
export function ConfirmButton({ label, question, confirmLabel, onConfirm, busy, disabled, danger }: { label: string; question: string; confirmLabel: string; onConfirm: () => void; busy?: boolean; disabled?: boolean; danger?: boolean }) {
  const [asking, setAsking] = useState(false)
  const confirmRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (asking) confirmRef.current?.focus()
  }, [asking])
  if (!asking) {
    return (
      <button type="button" className={`btn btn-card${danger ? ' btn-danger' : ''}`} onClick={() => setAsking(true)} disabled={disabled}>
        {label}
      </button>
    )
  }
  return (
    <span className="confirm" role="group" aria-label={question} onKeyDown={(event) => event.key === 'Escape' && setAsking(false)}>
      <span className="confirm-question">{question}</span>
      <button ref={confirmRef} type="button" className="btn btn-card btn-danger" onClick={onConfirm} aria-busy={busy} disabled={busy}>
        {confirmLabel}
      </button>
      <button type="button" className="btn btn-quiet" onClick={() => setAsking(false)} disabled={busy}>
        Cancel
      </button>
    </span>
  )
}

/** A short line that says what just happened. */
export function Notice({ children, tone = 'info', onClose }: { children: ReactNode; tone?: 'info' | 'error'; onClose?: () => void }) {
  return (
    <div className={`status-line${tone === 'error' ? ' status-line--bad' : ''}`} role={tone === 'error' ? 'alert' : 'status'}>
      <span>{children}</span>
      {onClose ? (
        <button type="button" className="btn btn-quiet" onClick={onClose}>
          Dismiss
        </button>
      ) : null}
    </div>
  )
}

/** A status word in an ink outline; red only for what is broken. */
export function Status({ bad, children }: { bad?: boolean; children: ReactNode }) {
  return <span className={`status${bad ? ' status-bad' : ''}`}>{children}</span>
}

/** Two to four filters: a groove pressed into the paper, with a card riding to the chosen stop. */
export function Groove<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: { value: T; label: string }[]; onChange: (value: T) => void }) {
  return (
    <div className="groove" role="group" aria-label={label}>
      {options.map((option) => (
        <button key={option.value} type="button" className="seg" aria-pressed={option.value === value} onClick={() => onChange(option.value)}>
          {option.label}
        </button>
      ))}
    </div>
  )
}

/** Tabs in the URL, drawn as a groove; arrow keys move between them. */
export function Tabs<T extends string>({ label, value, tabs, onChange }: { label: string; value: T; tabs: { value: T; label: string }[]; onChange: (value: T) => void }) {
  const move = (direction: number) => {
    const index = tabs.findIndex((tab) => tab.value === value)
    const next = tabs[(index + direction + tabs.length) % tabs.length]
    onChange(next.value)
    requestAnimationFrame(() => document.getElementById(`tab-${next.value}`)?.focus())
  }
  return (
    <div className="groove" role="tablist" aria-label={label}>
      {tabs.map((tab) => (
        <button
          key={tab.value}
          id={`tab-${tab.value}`}
          type="button"
          role="tab"
          aria-selected={tab.value === value}
          aria-controls={`panel-${tab.value}`}
          tabIndex={tab.value === value ? 0 : -1}
          className="seg"
          onClick={() => onChange(tab.value)}
          onKeyDown={(event) => {
            if (event.key === 'ArrowRight') move(1)
            if (event.key === 'ArrowLeft') move(-1)
          }}
        >
          {tab.label}
        </button>
      ))}
    </div>
  )
}

/** One figure in the figures row: the number over its label. */
export function Figure({ value, label }: { value: ReactNode; label: string }) {
  return (
    <div className="fig-cell">
      <dt className="label">{label}</dt>
      <dd className="fig-value">{value}</dd>
    </div>
  )
}
