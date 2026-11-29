import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'electron-vite'

export default defineConfig({
  main: {
    // Opt-in analytics endpoint (docs/analytics.md). Either one missing: analytics is compiled out.
    define: {
      __SIDEGLASS_ANALYTICS_HOST__: JSON.stringify(process.env.SIDEGLASS_ANALYTICS_HOST ?? ''),
      __SIDEGLASS_ANALYTICS_KEY__: JSON.stringify(process.env.SIDEGLASS_ANALYTICS_KEY ?? ''),
      // Sideglass Cloud (docs/account.md). Missing: no sign-in in this build.
      __SIDEGLASS_CLOUD_URL__: JSON.stringify(process.env.SIDEGLASS_CLOUD_URL ?? ''),
    },
    build: {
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
    build: { rollupOptions: { input: { index: resolve(__dirname, 'src/preload/index.ts') } } },
  },
  renderer: {
    root: resolve(__dirname, 'src/renderer'),
    build: { rollupOptions: { input: { index: resolve(__dirname, 'src/renderer/index.html') } } },
    plugins: [react()],
  },
})
