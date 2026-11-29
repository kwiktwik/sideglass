import { defineConfig } from 'drizzle-kit'

/** `pnpm db:generate` writes a migration for schema changes. wrangler applies them: `wrangler d1 migrations apply`. */
export default defineConfig({
  dialect: 'sqlite',
  schema: './src/schema.ts',
  out: './migrations',
})
