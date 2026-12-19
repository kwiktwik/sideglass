import { Adb } from '../adb'
import { capturePhoneFor, MAX_SLOTS } from '../emulator'

export interface UsbPhone {
  serial: string
  model: string
  /** Another emulator running on this computer (not one of Sideglass's own). */
  emulator: boolean
  /** Sideglass can get root on it (adb root on a userdebug build such as Redroid, or su), so it captures fully. */
  root: boolean
}

/**
 * Whether a device can give Sideglass root, without asking it for root yet (Magisk would show a
 * prompt on the phone): adbd is root already, the build allows `adb root`, or an `su` is installed.
 */
export async function canRoot(adb: Adb): Promise<boolean> {
  const out = await adb
    .shell('echo "$(id -u) $(getprop ro.debuggable) $(getprop ro.build.type) $(command -v su >/dev/null && echo su)"', 10_000)
    .catch(() => '')
  const [uid, debuggable, type, su] = out.trim().split(/\s+/)
  return uid === '0' || (debuggable === '1' && type !== 'user') || su === 'su'
}

/** Sideglass's own virtual phones; they are chosen as "Virtual phone", not as a connected device. */
/** Every Sideglass capture phone, including the other slots of a lab server. */
const OWN = new Set(Array.from({ length: MAX_SLOTS }, (_, slot) => `emulator-${capturePhoneFor(slot).port}`))

/**
 * Devices Sideglass can use without root: real phones over USB (or Wi-Fi adb), then any other
 * emulator already running on this computer.
 */
/** Devices Sideglass must never list or touch, e.g. a CI phone: SIDEGLASS_HIDE_DEVICES=127.0.0.1:5556,emulator-5556 */
export function hiddenDevices(env: NodeJS.ProcessEnv = process.env): Set<string> {
  return new Set((env.SIDEGLASS_HIDE_DEVICES ?? '').split(',').map((s) => s.trim()).filter(Boolean))
}

export async function usbPhones(adbPath: string): Promise<UsbPhone[]> {
  const hidden = hiddenDevices()
  const devices = (await Adb.devices(adbPath)).filter((d) => d.state === 'device' && !OWN.has(d.serial) && !hidden.has(d.serial))
  const list = await Promise.all(
    devices.map(async (d) => {
      const adb = new Adb(adbPath, d.serial)
      const emulator = d.serial.startsWith('emulator-')
      // An emulator's model is a generic "sdk_gphone…"; its AVD name tells them apart.
      const avd = emulator ? (await adb.exec(['emu', 'avd', 'name']).catch(() => '')).split(/\r?\n/)[0].trim() : ''
      const model = avd || (await adb.shell('getprop ro.product.model').catch(() => d.serial)).trim()
      return { serial: d.serial, model, emulator, root: await canRoot(adb) }
    }),
  )
  // Rooted devices first (they capture fully), then real phones before emulators.
  return list.sort((a, b) => Number(b.root) - Number(a.root) || Number(a.emulator) - Number(b.emulator))
}

/**
 * Which device an uninstall runs on. Omit [asked] for the capture phone (the Sideglass emulator,
 * or the connected phone this session is using). Otherwise it must be that phone or one of
 * [connected] (what list_devices shows). A pinned lab phone can only name itself.
 */
export function uninstallTarget(
  asked: string | undefined,
  options: { capture: string | null; connected: readonly string[]; pinSerial?: string; hidden?: ReadonlySet<string> },
): string {
  const serial = asked?.trim() || undefined
  if (options.pinSerial && serial && serial !== options.pinSerial) throw new Error('This phone can only use its own device.')
  if (!serial) {
    if (!options.capture) {
      throw new Error(
        'The phone is not connected yet. Call status, or start_phone. Pass serial from list_devices to uninstall from a connected phone.',
      )
    }
    return options.capture
  }
  if (options.hidden?.has(serial)) throw new Error(`${serial} is not a device Sideglass can use.`)
  if (serial === options.capture) return serial
  if (!options.connected.includes(serial)) throw new Error(`${serial} is not connected. Call list_devices for phones Sideglass can reach.`)
  return serial
}

/** Apps the user installed on that phone (not system apps). */
export async function userApps(adb: Adb): Promise<string[]> {
  const out = await adb.shell('pm list packages -3')
  return out
    .split('\n')
    .map((l) => l.replace('package:', '').trim())
    .filter(Boolean)
    .sort()
}
