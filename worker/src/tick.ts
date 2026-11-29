/** How often the Cron Trigger runs due watches, listing fetches, and suspension checks (`* * * * *` in wrangler.jsonc). A suspension stops work within a minute. */
export const TICK_MS = 60_000
