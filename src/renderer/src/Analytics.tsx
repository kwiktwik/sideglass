import { useEffect, useState } from 'react'
import type { AnalyticsState } from '../../shared'

/** What is sent, in one line. The full list is docs/analytics.md. */
const WHAT = 'Which setup steps finish or fail, the kind of error, which tabs and features get used, and when the first request arrives.'
const NEVER = 'Never a URL, host, header, body, app package name, file path or error message.'
const CRASH_WHAT =
  'When Sideglass crashes: which process, the kind of error, and where in Sideglass’s own code it happened (file and line only).'

export interface AnalyticsAnswers {
  analytics?: 'on' | 'off'
  crashReports?: 'on' | 'off'
}

/** The analytics and crash report answers, loaded from the main process. Null while loading. */
export function useAnalyticsState(): [AnalyticsState | null, (answers: AnalyticsAnswers) => Promise<void>] {
  const [state, setState] = useState<AnalyticsState | null>(null)
  useEffect(() => {
    void window.api.analyticsState().then(setState, () => setState({ available: false, consent: 'off', crashReports: 'off' }))
  }, [])
  const set = async (answers: AnalyticsAnswers) => {
    let next: AnalyticsState | null = null
    if (answers.analytics) next = await window.api.setAnalytics(answers.analytics)
    if (answers.crashReports) next = await window.api.setCrashReports(answers.crashReports)
    if (next) setState(next)
  }
  return [state, set]
}

/** Whether the first-run question is still open: either answer missing. */
export function needsAnswer(state: AnalyticsState | null): boolean {
  return !!state?.available && (state.consent === 'undecided' || state.crashReports === 'undecided')
}

/**
 * Asked once, on first run (or after an update that added analytics or crash reports). Only the
 * questions not answered yet are shown. Nothing is sent until the user picks "Share selected".
 */
export function AnalyticsPrompt({ state, onAnswer }: { state: AnalyticsState; onAnswer: (answers: AnalyticsAnswers) => void }) {
  const askAnalytics = state.consent === 'undecided'
  const askCrashes = state.crashReports === 'undecided'
  const [usage, setUsage] = useState(true)
  const [crashes, setCrashes] = useState(true)
  const answer = (share: boolean) =>
    onAnswer({
      analytics: askAnalytics ? (share && usage ? 'on' : 'off') : undefined,
      crashReports: askCrashes ? (share && crashes ? 'on' : 'off') : undefined,
    })
  return (
    <div className="modal-back">
      <div className="modal settings analytics-prompt" role="dialog" aria-labelledby="analytics-title">
        <div className="modal-head">
          <b id="analytics-title">Help improve Sideglass?</b>
        </div>
        <div className="modal-body">
          <p>Sideglass can send anonymous usage counts and crash reports so we can see where setup breaks.</p>
          {askAnalytics && (
            <>
              <label className="check">
                <input type="checkbox" checked={usage} onChange={(e) => setUsage(e.target.checked)} /> Usage data
              </label>
              <p className="muted">{WHAT}</p>
            </>
          )}
          {askCrashes && (
            <>
              <label className="check">
                <input type="checkbox" checked={crashes} onChange={(e) => setCrashes(e.target.checked)} /> Crash reports
              </label>
              <p className="muted">{CRASH_WHAT}</p>
            </>
          )}
          <p className="muted">{NEVER} Nothing from your captures is sent.</p>
          <p className="muted">You can change this any time in Settings. Off means Sideglass makes no such network calls at all.</p>
          <div className="setup-actions">
            <button onClick={() => answer(true)}>Share selected</button>
            <button onClick={() => answer(false)}>No thanks</button>
          </div>
        </div>
      </div>
    </div>
  )
}

/** Settings section: the analytics and crash report toggles. Hidden in builds with no analytics endpoint. */
export function AnalyticsSettings() {
  const [state, set] = useAnalyticsState()
  if (!state?.available) return null
  const onOff = (checked: boolean): 'on' | 'off' => (checked ? 'on' : 'off')
  return (
    <>
      <h3>Usage analytics</h3>
      <label className="check">
        <input type="checkbox" checked={state.consent === 'on'} onChange={(e) => void set({ analytics: onOff(e.target.checked) })} />{' '}
        Send anonymous usage data
      </label>
      <p className="muted">
        {WHAT} {NEVER} Turning it off also forgets this computer's random install id.
      </p>
      <label className="check">
        <input
          type="checkbox"
          checked={state.crashReports === 'on'}
          onChange={(e) => void set({ crashReports: onOff(e.target.checked) })}
        />{' '}
        Send crash reports
      </label>
      <p className="muted">
        {CRASH_WHAT} Not the error message, function names or anything you captured. Crash dumps stay on this computer.
      </p>
    </>
  )
}
