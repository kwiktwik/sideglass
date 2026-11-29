-- Sideglass Cloud waitlist, in the D1 database bound as WAITLIST_DB (see wrangler.toml).
-- Apply with: npx wrangler@4 d1 execute sideglass-site --remote --file=schema.sql
CREATE TABLE IF NOT EXISTS waitlist (
  email      TEXT PRIMARY KEY,   -- lower-cased
  use_case   TEXT,               -- qa | security | reverse | agents | other | NULL
  created_at TEXT NOT NULL       -- ISO 8601, UTC
);
