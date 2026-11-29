import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'electron-vite'

// Release builds with a PostHog CLI key set SIDEGLASS_SOURCEMAPS=1: release.yml uploads the maps
// for crash report stacks, then deletes them so no map ships in the installer (docs/analytics.md).
const sourcemap = process.env.SIDEGLASS_SOURCEMAPS === '1'

export default defineConfig({
  main: {
    // Opt-in analytics endpoint (docs/analytics.md). Either one missing: analytics is compiled out.
    define: {
      __SIDEGLASS_ANALYTICS_HOST__: JSON.stringify(process.env.SIDEGLASS_ANALYTICS_HOST ?? ''),
      __SIDEGLASS_ANALYTICS_KEY__: JSON.stringify(process.env.SIDEGLASS_ANALYTICS_KEY ?? ''),
    },
    build: {
      sourcemap,
      // Tango is ESM-only. Bundle it into the main process instead of require().
      externalizeDeps: {
        exclude: [
          '@yume-chan/adb',
          '@yume-chan/adb-scrcpy',
          '@yume-chan/adb-server-node-tcp',
          '@yume-chan/scrcpy',
          '@yume-chan/stream-extra',
        ],
      },
      // server: the lab server (no Electron), run with `pnpm lab`.
      rollupOptions: { input: { index: resolve(__dirname, 'src/main/index.ts'), server: resolve(__dirname, 'src/server/index.ts') } },
    },
  },
  preload: {
    build: { sourcemap, rollupOptions: { input: { index: resolve(__dirname, 'src/preload/index.ts') } } },
  },
  renderer: {
    root: resolve(__dirname, 'src/renderer'),
    build: { sourcemap, rollupOptions: { input: { index: resolve(__dirname, 'src/renderer/index.html') } } },
    plugins: [react()],
  },
})
