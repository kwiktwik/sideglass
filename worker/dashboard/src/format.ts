/** Times, intervals and values as the screens say them. Pure, so it is tested without a browser. */

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/** "just now", "4 min ago", "3 h ago", "2 days ago", then the date. In the future: "in 4 min". */
export function ago(at: number, now: number): string {
  const delta = now - at
  const future = delta < 0
  const span = Math.abs(delta)
  const say = (text: string) => (future ? `in ${text}` : `${text} ago`)
  if (span < MINUTE) return future ? 'in a moment' : 'just now'
  if (span < HOUR) return say(`${Math.floor(span / MINUTE)} min`)
  if (span < DAY) return say(`${Math.floor(span / HOUR)} h`)
  if (span < 7 * DAY) {
    const days = Math.floor(span / DAY)
    return say(`${days} day${days === 1 ? '' : 's'}`)
  }
  return day(at)
}

/** 30 Nov 2026, in the browser's time zone. */
export function day(at: number): string {
  return new Date(at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })
}

/** 30 Nov 2026, 14:05, for a title attribute or a table cell. */
export function stamp(at: number): string {
  return new Date(at).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })
}

/** The heading a change list groups under: Today, Yesterday, or the date. */
export function dayHeading(at: number, now: number): string {
  const start = (time: number) => new Date(time).setHours(0, 0, 0, 0)
  const days = Math.round((start(now) - start(at)) / DAY)
  return days === 0 ? 'Today' : days === 1 ? 'Yesterday' : day(at)
}

/** Every 10 seconds, every 5 minutes, every hour, every 2 days. */
export function every(seconds: number): string {
  const unit = (count: number, name: string) => (count === 1 ? `every ${name}` : `every ${count} ${name}s`)
  if (seconds % 86_400 === 0) return unit(seconds / 86_400, 'day')
  if (seconds % 3600 === 0) return unit(seconds / 3600, 'hour')
  if (seconds % 60 === 0) return unit(seconds / 60, 'minute')
  return unit(seconds, 'second')
}

/** The interval alone, as a table cell says it: 10 seconds, 5 minutes, 1 hour, 2 days. */
export function interval(seconds: number): string {
  const unit = (count: number, name: string) => `${count} ${name}${count === 1 ? '' : 's'}`
  if (seconds % 86_400 === 0) return unit(seconds / 86_400, 'day')
  if (seconds % 3600 === 0) return unit(seconds / 3600, 'hour')
  if (seconds % 60 === 0) return unit(seconds / 60, 'minute')
  return unit(seconds, 'second')
}

export function bytes(count: number): string {
  if (count < 1024) return `${count} B`
  if (count < 1024 * 1024) return `${(count / 1024).toFixed(1)} KB`
  return `${(count / 1024 / 1024).toFixed(1)} MB`
}

/** A JSON value on one line, cut at `max` characters. Missing is said as such. */
export function short(value: unknown, max = 160): string {
  const text = value === undefined ? '(missing)' : (JSON.stringify(value) ?? String(value))
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/** The run's outcome in a word or two. */
export function runOutcome(run: { status: number | null; error: string | null } | null): { label: string; tone: 'ok' | 'bad' | 'none' } {
  if (!run) return { label: 'Not run yet', tone: 'none' }
  if (run.error) return { label: 'Failed', tone: 'bad' }
  if (run.status !== null && run.status >= 400) return { label: `HTTP ${run.status}`, tone: 'bad' }
  return { label: run.status === null ? 'Done' : `HTTP ${run.status}`, tone: 'ok' }
}

export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`
}

/** `HH:MM` for a minute of the day. */
export function clock(minute: number): string {
  const m = ((minute % 1440) + 1440) % 1440
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
}

/**
 * Quiet hours are stored as minutes of the UTC day; the screens show them in the browser's zone.
 * `offset` is `Date#getTimezoneOffset()`: minutes to add to local time to get UTC.
 */
export function utcToLocal(minute: number, offset = new Date().getTimezoneOffset()): string {
  return clock(minute - offset)
}

/** A local `HH:MM` as the UTC `HH:MM` the rules route stores. */
export function localToUtc(value: string, offset = new Date().getTimezoneOffset()): string {
  const [hour, minute] = value.split(':').map(Number)
  return clock(hour * 60 + minute + offset)
}

/** The browser's time zone, for "quiet hours in Europe/Berlin". */
export function zoneName(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'your time zone'
  } catch {
    return 'your time zone'
  }
}
