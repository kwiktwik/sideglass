import { useEffect, useState } from 'react'
import type { AnalyticsConsent, AnalyticsState } from '../../shared'

/** What is sent, in one line. The full list is docs/analytics.md. */
const WHAT = 'Which setup steps finish or fail, the kind of error, which tabs and features get used, and when the first request arrives.'
const NEVER = 'Never a URL, host, header, body, app package name, file path or error message.'

/** The analytics answer, loaded from the main process. Null while loading. */
export function useAnalyticsState(): [AnalyticsState | null, (consent: AnalyticsConsent) => Promise<void>] {
  const [state, setState] = useState<AnalyticsState | null>(null)
  useEffect(() => {
    void window.api.analyticsState().then(setState, () => setState({ available: false, consent: 'off' }))
  }, [])
  const set = async (consent: AnalyticsConsent) => setState(await window.api.setAnalytics(consent))
  return [state, set]
}

/** Asked once, on first run (or after an update that added analytics). Nothing is sent until answered yes. */
export function AnalyticsPrompt({ onAnswer }: { onAnswer: (consent: 'on' | 'off') => void }) {
  return (
    <div className="modal-back">
      <div className="modal settings analytics-prompt" role="dialog" aria-labelledby="analytics-title">
        <div className="modal-head">
          <b id="analytics-title">Help improve Sideglass?</b>
        </div>
        <div className="modal-body">
          <p>Sideglass can send anonymous usage counts so we can see where setup breaks.</p>
          <p className="muted">{WHAT}</p>
          <p className="muted">{NEVER} Nothing from your captures is sent.</p>
          <p className="muted">You can change this any time in Settings. Off means Sideglass makes no analytics network calls at all.</p>
          <div className="setup-actions">
            <button onClick={() => onAnswer('on')}>Share usage data</button>
            <button onClick={() => onAnswer('off')}>No thanks</button>
          </div>
        </div>
      </div>
    </div>
  )
}

/** Settings section: the analytics toggle. Hidden in builds with no analytics endpoint. */
export function AnalyticsSettings() {
  const [state, set] = useAnalyticsState()
  if (!state?.available) return null
  return (
    <>
      <h3>Usage analytics</h3>
      <label className="check">
        <input type="checkbox" checked={state.consent === 'on'} onChange={(e) => void set(e.target.checked ? 'on' : 'off')} /> Send
        anonymous usage data
      </label>
      <p className="muted">
        {WHAT} {NEVER} Turning it off also forgets this computer's random install id.
      </p>
    </>
  )
}
