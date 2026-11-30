import { useState } from 'react'

/** Light, dark, or whatever the OS says. Kept on this computer only. */
export type Mode = 'system' | 'light' | 'dark'
const KEY = 'sideglass-mode'
const MODES: { id: Mode; label: string }[] = [
  { id: 'system', label: 'System' },
  { id: 'light', label: 'Light' },
  { id: 'dark', label: 'Dark' },
]

export function savedMode(): Mode {
  try {
    const value = localStorage.getItem(KEY)
    return value === 'light' || value === 'dark' ? value : 'system'
  } catch {
    return 'system'
  }
}

/** Set before the first render so the window never flashes the other mode. System leaves it to prefers-color-scheme. */
export function applyMode(mode: Mode = savedMode()): void {
  if (mode === 'system') delete document.documentElement.dataset.mode
  else document.documentElement.dataset.mode = mode
}

/** Settings section: a three-stop groove. */
export function AppearanceSettings() {
  const [mode, setMode] = useState<Mode>(savedMode)
  const pick = (next: Mode) => {
    setMode(next)
    try {
      if (next === 'system') localStorage.removeItem(KEY)
      else localStorage.setItem(KEY, next)
    } catch {
      // Storage off: the choice holds until the window closes.
    }
    applyMode(next)
  }
  return (
    <section className="settings-section">
      <h3 id="appearance-label">Appearance</h3>
      <div className="segmented" role="radiogroup" aria-labelledby="appearance-label">
        {MODES.map((m) => (
          <button key={m.id} type="button" role="radio" aria-checked={mode === m.id} className={mode === m.id ? 'on' : ''} onClick={() => pick(m.id)}>
            {m.label}
          </button>
        ))}
      </div>
      <p className="muted small">System follows your computer’s light or dark setting.</p>
    </section>
  )
}
