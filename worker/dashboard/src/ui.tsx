import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { ApiError } from './api'

/** Data for one region of a screen, with the four states every region draws. */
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

export function Panel({ title, action, children, flush, labelledBy }: { title?: ReactNode; action?: ReactNode; children: ReactNode; flush?: boolean; labelledBy?: string }) {
  return (
    <section className={`panel${flush ? ' panel--flush' : ''}`} aria-labelledby={labelledBy}>
      {title || action ? (
        <header className="panel-head">
          {title ? <h2 id={labelledBy}>{title}</h2> : <span />}
          {action}
        </header>
      ) : null}
      {children}
    </section>
  )
}

/** Loading: grey bars in the shape of what is coming. */
export function Skeleton({ rows = 4, label }: { rows?: number; label: string }) {
  return (
    <div className="skeleton" role="status" aria-live="polite">
      <span className="visually-hidden">{label}</span>
      {Array.from({ length: rows }, (_, index) => (
        <div className="skeleton-row" key={index} aria-hidden="true">
          <span className="skeleton-bar skeleton-bar--wide" />
          <span className="skeleton-bar" />
          <span className="skeleton-bar skeleton-bar--short" />
        </div>
      ))}
    </div>
  )
}

/** Empty: what belongs here, and the one action that fills it. */
export function Empty({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="empty">
      <h3>{title}</h3>
      {children ? <p className="muted">{children}</p> : null}
      {action ? <div className="empty-action">{action}</div> : null}
    </div>
  )
}

/** Error: what broke and the retry. */
export function Failure({ error, retry, what }: { error: ApiError; retry: () => void; what: string }) {
  return (
    <div className="failure" role="alert">
      <h3>Could not load {what}</h3>
      <p className="muted">{error.message}</p>
      <button type="button" className="btn btn--card" onClick={retry}>
        Try again
      </button>
    </div>
  )
}

/** Draws whichever of the four states a resource is in. */
export function Region<T>({ resource, retry, what, rows, children }: { resource: Resource<T>; retry: () => void; what: string; rows?: number; children: (data: T) => ReactNode }) {
  if (resource.state === 'loading') return <Skeleton rows={rows} label={`Loading ${what}`} />
  if (resource.state === 'error') return <Failure error={resource.error} retry={retry} what={what} />
  return <>{children(resource.data)}</>
}

/**
 * A destructive action, confirmed in place: the first press asks, the second does it. Escape or Cancel
 * backs out. The question names what goes.
 */
export function ConfirmButton({ label, question, confirmLabel, onConfirm, busy, disabled }: { label: string; question: string; confirmLabel: string; onConfirm: () => void; busy?: boolean; disabled?: boolean }) {
  const [asking, setAsking] = useState(false)
  const confirmRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (asking) confirmRef.current?.focus()
  }, [asking])
  if (!asking) {
    return (
      <button type="button" className="btn btn--card" onClick={() => setAsking(true)} disabled={disabled}>
        {label}
      </button>
    )
  }
  return (
    <span className="confirm" role="group" aria-label={question} onKeyDown={(event) => event.key === 'Escape' && setAsking(false)}>
      <span className="confirm-question">{question}</span>
      <button ref={confirmRef} type="button" className="btn btn--danger" onClick={onConfirm} aria-busy={busy} disabled={busy}>
        {confirmLabel}
      </button>
      <button type="button" className="btn btn--quiet" onClick={() => setAsking(false)} disabled={busy}>
        Cancel
      </button>
    </span>
  )
}

/** A short line that says what just happened. */
export function Notice({ children, tone = 'info', onClose }: { children: ReactNode; tone?: 'info' | 'error'; onClose?: () => void }) {
  return (
    <div className={`notice notice--${tone}`} role={tone === 'error' ? 'alert' : 'status'}>
      <span>{children}</span>
      {onClose ? (
        <button type="button" className="btn btn--quiet" onClick={onClose}>
          Dismiss
        </button>
      ) : null}
    </div>
  )
}

/** A status word in an ink outline. Coral is kept for the settled state only. */
export function Tag({ tone, children }: { tone: 'ok' | 'bad' | 'none' | 'paused' | 'settled'; children: ReactNode }) {
  return <span className={`tag tag--${tone}`}>{children}</span>
}

/** Two to four choices: a groove pressed into the stock, with a card riding to the chosen stop. */
export function Groove<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: { value: T; label: string; count?: number }[]; onChange: (value: T) => void }) {
  return (
    <div className="groove" role="radiogroup" aria-label={label}>
      {options.map((option) => (
        <button key={option.value} type="button" role="radio" aria-checked={option.value === value} className="groove-stop" onClick={() => onChange(option.value)}>
          {option.label}
          {option.count !== undefined ? <span className="fig groove-count">{option.count}</span> : null}
        </button>
      ))}
    </div>
  )
}

/** Tabs in the URL: each is a link-like button; arrow keys move between them. */
export function Tabs<T extends string>({ label, value, tabs, onChange }: { label: string; value: T; tabs: { value: T; label: string }[]; onChange: (value: T) => void }) {
  const move = (direction: number) => {
    const index = tabs.findIndex((tab) => tab.value === value)
    const next = tabs[(index + direction + tabs.length) % tabs.length]
    onChange(next.value)
    requestAnimationFrame(() => document.getElementById(`tab-${next.value}`)?.focus())
  }
  return (
    <div className="tabs" role="tablist" aria-label={label}>
      {tabs.map((tab) => (
        <button
          key={tab.value}
          id={`tab-${tab.value}`}
          type="button"
          role="tab"
          aria-selected={tab.value === value}
          aria-controls={`panel-${tab.value}`}
          tabIndex={tab.value === value ? 0 : -1}
          className="tab"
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

export function Figure({ value, label, detail }: { value: ReactNode; label: string; detail?: ReactNode }) {
  return (
    <div className="figure">
      <dt>{label}</dt>
      <dd>
        <span className="fig figure-value">{value}</span>
        {detail ? <span className="figure-detail muted">{detail}</span> : null}
      </dd>
    </div>
  )
}
