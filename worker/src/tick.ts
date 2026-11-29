/**
 * The Cron Triggers in wrangler.jsonc. Watches are not here: each runs on its own Durable
 * Object alarm (scheduler.ts), so a watch can run more often than once a minute.
 */
export const CRONS = {
  /** Listing checks, held alerts after quiet hours, the per-host call window, late alarms. */
  minute: '* * * * *',
  /** Billing grace and cancellation expiry, deletion due dates onto the queue, run history, old exports. */
  hourly: '0 * * * *',
  /** The weekly digest, Monday 09:00 UTC. */
  weekly: '0 9 * * 1',
} as const

/** How often the minute cron runs. A suspension stops a watch at its next alarm. */
export const TICK_MS = 60_000
