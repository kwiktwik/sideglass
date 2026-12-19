import { useState } from 'react'
import { addWait, DEFAULT_WAIT_MS, deleteStep, markSecret } from '../../main/flows'
import { SECRET_NAME, stepLabel, type Flow } from '../../main/ui-flow'

/**
 * Save the Timeline as a named flow (P4-11): delete steps, add waits, turn typed text into a secret, then save it to
 * the workspace. A secret's value goes up once, sealed there; the flow itself only names it.
 */
export function FlowSave({ pkg, onClose }: { pkg: string; onClose: () => void }) {
  const [flow, setFlow] = useState<Flow | null>(null)
  const [name, setName] = useState('')
  const [secrets, setSecrets] = useState<Record<string, string>>({})
  const [naming, setNaming] = useState<{ index: number; name: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [rights, setRights] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const edit = (next: () => Flow) => {
    try {
      setFlow(next())
      setError(null)
    } catch (e) {
      setError((e as Error).message)
    }
  }

  const load = async () => {
    setError(null)
    try {
      const draft = await window.api.flowDraft(pkg)
      setFlow(draft)
      setName(`${pkg} flow`)
    } catch (e) {
      setError((e as Error).message)
    }
  }

  const secret = () => {
    if (!flow || !naming) return
    if (!SECRET_NAME.test(naming.name)) return setError('A secret name is 1 to 40 letters, digits, dashes or underscores.')
    edit(() => {
      const { flow: next, value } = markSecret(flow, naming.index, naming.name)
      setSecrets((s) => ({ ...s, [naming.name]: value }))
      return next
    })
    setNaming(null)
  }

  const save = async () => {
    if (!flow) return
    setBusy(true)
    setError(null)
    try {
      const saved = await window.api.saveFlow({ name: name.trim() || flow.name, flow, secrets, confirmedRight: rights })
      setMessage(
        rights
          ? `Saved “${saved.name}” to your workspace. Schedule it from the dashboard to replay it on a cloud phone.`
          : `Saved “${saved.name}” to your workspace. It runs on a cloud phone once you confirm you may run and record ${pkg}.`,
      )
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  if (!flow) {
    return (
      <div className="flow-save">
        <div className="flow-save-head">
          <b>Save as flow</b>
          <span className="muted">The taps, swipes, keys and typing on this phone become steps for {pkg}.</span>
          <button className="primary" onClick={() => void load()}>
            Make the flow
          </button>
          <button onClick={onClose}>Cancel</button>
        </div>
        {error && <div className="error">{error}</div>}
      </div>
    )
  }

  return (
    <div className="flow-save">
      <div className="flow-save-head">
        <input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} aria-label="Flow name" placeholder="Flow name" />
        <button className="primary" disabled={busy || !!message} onClick={() => void save()}>
          {busy ? 'Saving…' : 'Save'}
        </button>
        <button onClick={onClose}>{message ? 'Close' : 'Cancel'}</button>
      </div>
      <label className="flow-rights">
        <input type="checkbox" checked={rights} disabled={!!message} onChange={(e) => setRights(e.target.checked)} />
        I have the right to run and record {pkg}. Scheduled runs on a cloud phone store its screens and API calls in the workspace.
      </label>
      {message && <div className="muted">{message}</div>}
      {error && <div className="error">{error}</div>}
      <ol className="flow-steps">
        {flow.steps.map((step, index) => (
          <li key={`${index}-${stepLabel(step)}`}>
            <span className="flow-step-label">
              {stepLabel(step)}
              {step.do === 'text' && 'value' in step ? ` “${step.value}”` : ''}
            </span>
            {naming?.index === index ? (
              <span className="flow-step-actions">
                <input autoFocus value={naming.name} onChange={(e) => setNaming({ index, name: e.target.value })} aria-label="Secret name" placeholder="password" />
                <button onClick={secret}>Keep secret</button>
                <button onClick={() => setNaming(null)}>Cancel</button>
              </span>
            ) : (
              <span className="flow-step-actions">
                {step.do === 'text' && 'value' in step && (
                  <button title="Store the text sealed in the workspace; the flow only names it" onClick={() => setNaming({ index, name: 'password' })}>
                    Mark secret
                  </button>
                )}
                <button title={`Wait ${DEFAULT_WAIT_MS / 1000} s after this step`} onClick={() => edit(() => addWait(flow, index, DEFAULT_WAIT_MS))}>
                  Add wait
                </button>
                <button title="Delete this step" onClick={() => edit(() => deleteStep(flow, index))}>
                  Delete
                </button>
              </span>
            )}
          </li>
        ))}
      </ol>
    </div>
  )
}
