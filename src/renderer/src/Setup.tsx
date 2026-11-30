import type { PhoneMode, Progress } from '../../shared'

const COMMON: [string, string][] = [
  ['sdk', 'Find Android SDK'],
  ['ca', 'Local certificate'],
  ['proxy', 'Capture proxy'],
]
const STEPS: Record<PhoneMode, [string, string][]> = {
  virtual: [...COMMON, ['avd', 'Virtual phone'], ['boot', 'Boot'], ['magisk', 'Magisk root'], ['trust', 'Trust certificate']],
  usb: [...COMMON, ['device', 'Find your phone'], ['route', 'Route traffic over adb'], ['trust', 'Certificate']],
}

/** Each step's state as a word, never a coloured dot. */
const WORDS: Record<Progress['state'] | 'waiting', string> = { waiting: 'Waiting', running: 'Running', done: 'Done', failed: 'Failed' }

export function Setup({
  mode,
  progress,
  log,
  onRetry,
  onChangePhone,
}: {
  mode: PhoneMode
  progress: Record<string, Progress>
  log: string[]
  onRetry: () => void
  onChangePhone: () => void
}) {
  const failed = Object.values(progress).find((p) => p.state === 'failed')
  return (
    <div className="setup">
      <h1>Sideglass</h1>
      <p className="muted">
        {mode === 'usb'
          ? 'Connecting to your phone to show every API call its apps make.'
          : 'Setting up a private virtual phone that shows every API call its apps make.'}
      </p>
      <ol className="steps">
        {STEPS[mode].map(([id, label]) => {
          const p = progress[id]
          return (
            <li key={id} className={p?.state ?? 'waiting'}>
              <span className="step-label">{label}</span>
              <span className="state-word">{WORDS[p?.state ?? 'waiting']}</span>
              {p?.state === 'failed' && (
                <div className="error">
                  {p.message}
                  {p.fix?.length ? (
                    <ol className="fix">
                      {p.fix.map((line) => (
                        <li key={line}>{line}</li>
                      ))}
                    </ol>
                  ) : null}
                </div>
              )}
            </li>
          )
        })}
      </ol>
      {failed && (
        <div className="setup-actions">
          <button onClick={onRetry}>Try again</button>
          <button onClick={onChangePhone}>Change phone…</button>
        </div>
      )}
      <pre className="setup-log">{log.slice(-12).join('\n')}</pre>
    </div>
  )
}
