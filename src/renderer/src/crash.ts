import type { RendererCrash } from '../../shared'

/** posthog-cli's injected `stack → chunk id` map (release builds only), so main can attach chunk ids. */
function chunkIds(): Record<string, string> | undefined {
  return (window as unknown as { _posthogChunkIds?: Record<string, string> })._posthogChunkIds
}

function send(kind: RendererCrash['kind'], error: unknown): void {
  const e = error instanceof Error ? error : null
  const crash: RendererCrash = {
    kind,
    name: e?.name,
    message: e ? e.message : typeof error === 'string' ? error : undefined,
    stack: e?.stack,
    chunkIds: chunkIds(),
  }
  // Main decides whether anything is sent (crash reports on) and scrubs it first.
  void window.api.reportCrash(crash).catch(() => undefined)
}

class ForcedCrashError extends Error {
  override name = 'ForcedCrashError'
}

/** Uncaught errors and unhandled rejections in the window go to main, which reports them if allowed. */
export function installCrashReports(): void {
  window.addEventListener('error', (event) => {
    // No error object ("Script error.", a failed resource): nothing useful to report.
    if (event.error) send('error', event.error)
  })
  window.addEventListener('unhandledrejection', (event) => send('rejection', event.reason))
  // Hidden acceptance check: SIDEGLASS_FORCE_CRASH=renderer or renderer-rejection.
  void window.api
    .forcedCrash()
    .then((kind) => {
      if (!kind) return
      setTimeout(() => {
        if (kind === 'renderer-rejection') void Promise.reject(new ForcedCrashError('Forced rejection in the window'))
        else throw new ForcedCrashError('Forced crash in the window')
      }, 5_000)
    })
    .catch(() => undefined)
}
