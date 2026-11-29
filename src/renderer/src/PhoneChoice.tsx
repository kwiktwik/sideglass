import { useEffect, useState } from 'react'
import type { PhoneMode, Settings, UsbPhone } from '../../shared'
import { NetworkExitSettings } from './NetworkExit'
import { UpdateSettings } from './Update'
import { AccountSettings } from './Account'
import { AnalyticsSettings } from './Analytics'
import { UpsellNote, useUpsell } from './Upsell'

/**
 * Whether this computer can run the virtual phone. null while asking. Only offered once the
 * answer is yes; a failed check counts as no.
 */
function useVirtualPhone(): boolean | null {
  const [ok, setOk] = useState<boolean | null>(null)
  useEffect(() => {
    window.api.virtualPhone().then(setOk, () => setOk(false))
  }, [])
  return ok
}

const OPTIONS: { id: PhoneMode; title: string; points: string[] }[] = [
  {
    id: 'virtual',
    title: 'Virtual phone',
    points: [
      'Sideglass runs its own rooted Android emulator.',
      'Full capture: every app’s HTTPS requests and responses.',
      'First run downloads about 1.5 GB.',
    ],
  },
  {
    id: 'usb',
    title: 'My phone or another emulator',
    points: [
      'Any device adb can see: your phone over USB or the network, Redroid, or another emulator.',
      'With root (Redroid, a userdebug build, Magisk) it captures fully. Without root: every host an app talks to, HTTPS contents only for apps that trust user certificates.',
      'Google Play, licence checks and your SIM work as normal.',
    ],
  },
]

/** Choose between the virtual phone and a USB phone. Used on first run and in Settings. */
export function PhoneChoice({
  initial,
  saveLabel,
  saveNote,
  onSave,
}: {
  initial: Settings
  saveLabel: string
  /** Shown under the save button. Settings uses it so this button is not mistaken for the network exit. */
  saveNote?: string
  /** May reject (e.g. the virtual phone cannot run here); the message is shown under the button. */
  onSave: (s: Settings) => void | Promise<unknown>
}) {
  const virtualOk = useVirtualPhone()
  const [picked, setMode] = useState<PhoneMode | undefined>(initial.phone)
  // Nothing picked yet: the virtual phone where it runs, else a phone over adb. Never a virtual phone that is not offered.
  const mode: PhoneMode = picked === 'virtual' || picked === undefined ? (virtualOk ? 'virtual' : 'usb') : picked
  const [serial, setSerial] = useState(initial.usbSerial ?? '')
  const [phones, setPhones] = useState<UsbPhone[] | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)
  const options = OPTIONS.filter((o) => o.id !== 'virtual' || virtualOk === true)
  const save = async () => {
    setSaveError(null)
    try {
      await onSave({ phone: mode, usbSerial: mode === 'usb' && serial ? serial : undefined })
    } catch (e) {
      // Electron wraps main-process errors as "Error invoking remote method '…': Error: <message>".
      const message = e instanceof Error ? e.message : String(e)
      setSaveError(message.replace(/^Error invoking remote method '[^']*': (Error: )?/, ''))
    }
  }

  const refresh = async () => {
    setPhones(null)
    setPhones(await window.api.usbPhones().catch(() => []))
  }
  useEffect(() => {
    if (mode === 'usb') void refresh()
  }, [mode])

  return (
    <div className="choice">
      <div className="choice-options">
        {options.map((o) => (
          <button key={o.id} className={`choice-card ${mode === o.id ? 'on' : ''}`} onClick={() => setMode(o.id)}>
            <b>{o.title}</b>
            <ul>
              {o.points.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          </button>
        ))}
      </div>
      {mode === 'usb' && (
        <div className="choice-usb">
          {phones === null && <span className="muted">Looking for phones…</span>}
          {phones?.length === 0 && (
            <span className="muted">
              No phone found. Connect it with a USB cable, turn on USB debugging (Settings → Developer options) and allow
              this computer on the phone.
            </span>
          )}
          {!!phones?.length && (
            <select value={serial} onChange={(e) => setSerial(e.target.value)}>
              <option value="">Any connected phone</option>
              {phones.map((p) => (
                <option key={p.serial} value={p.serial}>
                  {p.model} ({p.emulator ? 'emulator, ' : ''}{p.serial}){p.root ? ' · root, full capture' : ''}
                </option>
              ))}
            </select>
          )}
          <button onClick={() => void refresh()}>↻</button>
        </div>
      )}
      <div className="choice-actions">
        <button className="primary" disabled={virtualOk === null} onClick={() => void save()}>
          {saveLabel}
        </button>
      </div>
      {saveError && <p className="error">{saveError}</p>}
      {saveNote && <p className="muted">{saveNote}</p>}
    </div>
  )
}

/** Settings dialog: the phone choice (saving restarts the session) and the network exit (applies live). */
export function SettingsDialog({
  initial,
  onClose,
  onSave,
}: {
  initial: Settings
  onClose: () => void
  onSave: (s: Settings) => void | Promise<unknown>
}) {
  return (
    <div className="modal-back" onClick={onClose}>
      <div className="modal settings" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <b>Settings</b>
          <button className="close" onClick={onClose}>
            ×
          </button>
        </div>
        <div className="modal-body">
          <h3>Network exit</h3>
          <NetworkExitSettings initial={initial.upstream} />
          <h3>Phone</h3>
          <PhoneChoice
            initial={initial}
            saveLabel="Save and restart"
            saveNote="Restarts the phone. Does not change the network exit — use Apply above for that."
            onSave={onSave}
          />
          <h3>Updates</h3>
          <UpdateSettings />
          <AnalyticsSettings />
          <AccountSettings />
        </div>
      </div>
    </div>
  )
}

/** The device menu's upgrade entry; never a device value. */
const CLOUD_PHONE = 'upsell:cloud-phone'

/** Top-bar switcher: Sideglass's virtual phone or any connected device. Choosing one restarts the session. */
export function DeviceSwitch({ current, onSave }: { current: Settings; onSave: (s: Settings) => void }) {
  const virtualOk = useVirtualPhone()
  const [phones, setPhones] = useState<UsbPhone[]>([])
  const refresh = () => void window.api.usbPhones().then(setPhones, () => setPhones([]))
  useEffect(refresh, [])
  const value = current.phone === 'usb' ? `usb:${current.usbSerial ?? ''}` : 'virtual'
  const listed = phones.some((p) => `usb:${p.serial}` === value)
  const cloudPhone = useUpsell('cloud-phone')
  const [cloudPrompt, setCloudPrompt] = useState(false)
  return (
    <>
      <select
        className="device-switch"
        title="Which phone Sideglass watches"
        value={value}
        // Devices come and go; look again whenever the list is opened.
        onMouseDown={refresh}
        onFocus={refresh}
        onChange={(e) => {
          const next = e.target.value
          if (next === value) return
          // Not a device: the prompt opens and the session keeps its phone.
          if (next === CLOUD_PHONE) return setCloudPrompt(true)
          onSave(next === 'virtual' ? { phone: 'virtual' } : { phone: 'usb', usbSerial: next.slice(4) || undefined })
        }}
      >
        {(virtualOk === true || current.phone === 'virtual') && <option value="virtual">Sideglass virtual phone</option>}
        {current.phone === 'usb' && !listed && (
          <option value={value}>{current.usbSerial ? `${current.usbSerial} (not connected)` : 'Any connected device'}</option>
        )}
        {phones.map((p) => (
          <option key={p.serial} value={`usb:${p.serial}`}>
            {p.model} ({p.emulator ? 'emulator' : 'USB'}, {p.serial})
          </option>
        ))}
        {cloudPhone.visible && <option value={CLOUD_PHONE}>Cloud phone (Sideglass Cloud)…</option>}
      </select>
      {cloudPrompt && (
        <div className="modal-back" onClick={() => setCloudPrompt(false)}>
          <div className="modal upsell-dialog" onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <b>Cloud phone</b>
              <button className="close" onClick={() => setCloudPrompt(false)}>
                ×
              </button>
            </div>
            <div className="modal-body">
              <UpsellNote
                id="cloud-phone"
                onDismiss={() => {
                  cloudPhone.dismiss()
                  setCloudPrompt(false)
                }}
              />
            </div>
          </div>
        </div>
      )}
    </>
  )
}
