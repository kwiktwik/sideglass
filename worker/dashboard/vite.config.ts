import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { mockApi } from './mock/api'

/**
 * Built to dist/dashboard, so the worker's static assets (wrangler.jsonc `assets`, directory dashboard/dist)
 * serve /dashboard/assets/* and /dashboard/static/* as files. Every other /dashboard path runs the worker,
 * which checks the session and answers with index.html.
 *
 * `vite` proxies the API to `wrangler dev` on :8787. `vite --mode mock` serves fixture data instead
 * (mock/api.ts), for screenshots and for working on the screens without an account.
 */
export default defineConfig(({ command, mode }) => ({
  // The build links its files relatively under <base href="/dashboard/"> (index.html), so the same index.html
  // works at every /dashboard depth and its stylesheets resolve from the file itself (sloplint reads them).
  base: command === 'build' ? './' : '/dashboard/',
  plugins: [react(), ...(mode === 'mock' ? [mockApi()] : [])],
  build: { outDir: 'dist/dashboard', emptyOutDir: true, assetsDir: 'assets', cssMinify: false },
  server: {
    port: 5173,
    proxy: mode === 'mock' ? undefined : Object.fromEntries(['/v1', '/login', '/logout', '/auth', '/account', '/legal', '/dashboard/billing', '/dashboard/tokens'].map((path) => [path, 'http://localhost:8787'])),
  },
}))
