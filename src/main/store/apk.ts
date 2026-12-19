import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { Adb } from '../adb'
import { findAdbOnly } from '../sdk'
import { hiddenDevices, uninstallTarget, usbPhones } from './usb'
import { isPackageName } from './package-name'

export { isPackageName }

/** Every APK file of an installed app (base plus splits), as `pm path` lists them. */
export async function apkPaths(adb: Adb, pkg: string, signal?: AbortSignal): Promise<string[]> {
  let out = ''
  try {
    out = await adb.shell(`pm path ${pkg}`, undefined, signal)
  } catch (error) {
    if (signal?.aborted) throw error
    out = ''
  }
  return out
    .split('\n')
    .map((l) => l.trim().replace(/^package:/, ''))
    .filter((p) => p.endsWith('.apk'))
}

/** Copy an installed app's APK files from a device to [dir]/[pkg]/. [signal] aborts an in-flight pull. */
export async function pullApp(adb: Adb, pkg: string, dir: string, signal?: AbortSignal): Promise<string[]> {
  const remote = await apkPaths(adb, pkg, signal)
  if (signal?.aborted) throw Object.assign(new Error('Cancelled'), { name: 'AbortError' })
  if (!remote.length) throw new Error(`${pkg} is not installed on ${adb.serial}`)
  const target = join(dir, pkg)
  rmSync(target, { recursive: true, force: true })
  mkdirSync(target, { recursive: true })
  const local: string[] = []
  for (const [i, path] of remote.entries()) {
    if (signal?.aborted) throw Object.assign(new Error('Cancelled'), { name: 'AbortError' })
    const file = join(target, `${i}-${path.split('/').pop()}`)
    await adb.exec(['pull', path, file], 300_000, signal)
    local.push(file)
  }
  return local
}

/**
 * Install one APK or a set of splits. Returns adb's last line ("Success" or the failure).
 * With [replaceMismatched], a user-installed copy signed with another key is uninstalled first.
 */
export async function installApks(adb: Adb, paths: string[], installer?: string, replaceMismatched = true): Promise<string> {
  const flags = ['-r', '-g', ...(installer ? ['-i', installer] : [])]
  const args = paths.length > 1 ? ['install-multiple', ...flags, ...paths] : ['install', ...flags, paths[0]]
  try {
    const out = await adb.exec(args, 300_000)
    return out.trim().split('\n').pop() ?? ''
  } catch (e) {
    const err = e as Error & { stdout?: string; stderr?: string }
    const message = (err.stderr || err.stdout || err.message).trim().split('\n').pop() ?? err.message
    const pkg = /Existing package (\S+) signatures do not match/.exec(message)?.[1]
    if (!pkg) throw new Error(message)
    if (!replaceMismatched) {
      throw new Error(`${pkg} is already installed and signed with another key. Pick another package name, or uninstall it first.`)
    }
    // A copy signed with another key is already there. Replace it if the user installed it;
    // a system app (preinstalled Google app) cannot be replaced.
    const system = (await adb.shell(`pm list packages -s ${pkg}`).catch(() => '')).split('\n').some((l) => l.trim() === `package:${pkg}`)
    if (system) throw new Error(`${pkg} is a preinstalled system app on the capture phone with a different signature; it cannot be replaced.`)
    await adb.shell(`pm uninstall ${pkg}`)
    const out = await adb.exec(args, 300_000)
    return `${out.trim().split('\n').pop() ?? ''} (replaced a differently signed copy)`
  }
}

function checkedPackage(pkg: string): string {
  const name = pkg.trim()
  if (!isPackageName(name)) throw new Error(`Invalid package name: ${name || pkg}`)
  return name
}

function listedPackage(out: string, pkg: string): boolean {
  return out.split('\n').some((line) => line.trim() === `package:${pkg}`)
}

function adbLine(error: unknown): string {
  const err = error as Error & { stdout?: string; stderr?: string }
  const lines = `${err.stdout ?? ''}\n${err.stderr ?? ''}`
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  return lines.find((line) => /^Failure\b/.test(line)) ?? lines.at(-1) ?? err.message
}

/**
 * Uninstall a user-installed app and its data. A preinstalled system app is refused: removing it
 * would take a Play or system package off the phone. `adb uninstall` works without root, on the
 * emulator and on a connected phone.
 */
export async function uninstallUserApp(adb: Adb, pkg: string): Promise<string> {
  const name = checkedPackage(pkg)
  const system = await adb.shell(`pm list packages -s ${name}`)
  if (listedPackage(system, name)) throw new Error(`${name} is a preinstalled system app on ${adb.serial}; it cannot be uninstalled.`)
  const user = await adb.shell(`pm list packages -3 ${name}`)
  if (!listedPackage(user, name)) throw new Error(`${name} is not installed on ${adb.serial}.`)
  let out: string
  try {
    out = await adb.exec(['uninstall', name])
  } catch (error) {
    throw new Error(adbLine(error))
  }
  const line = out.trim().split('\n').pop()?.trim() ?? ''
  if (!line.startsWith('Success')) throw new Error(line || `${name} could not be uninstalled on ${adb.serial}.`)
  return `${name} uninstalled from ${adb.serial}.`
}

/** adb for a phone that is not the capture device. The capture phone's own binary is preferred. */
function adbBinary(given: string | null | undefined): string {
  if (given && existsSync(given)) return given
  const found = findAdbOnly()
  if (found && existsSync(found.adb)) return found.adb
  throw new Error('adb was not found. Start the phone once, or install platform-tools.')
}

/**
 * Uninstall [pkg] from the capture phone, or from [serial] when that device is the capture phone
 * or one list_devices shows. A pinned lab phone can only name its own device.
 */
export async function uninstallFromPhone(
  pkg: string,
  serial: string | undefined,
  env: { capture: Adb | null; pinSerial?: string; adbPath?: string | null },
): Promise<string> {
  const name = checkedPackage(pkg)
  const asked = serial?.trim() || undefined
  const capture = env.capture
  const hidden = hiddenDevices()
  let connected: string[] = []
  let binary: string | null = null
  if (asked && asked !== capture?.serial) {
    if (env.pinSerial && asked !== env.pinSerial) throw new Error('This phone can only use its own device.')
    if (hidden.has(asked)) throw new Error(`${asked} is not a device Sideglass can use.`)
    binary = adbBinary(env.adbPath)
    connected = (await usbPhones(binary)).map((phone) => phone.serial)
  }
  const target = uninstallTarget(asked, { capture: capture?.serial ?? null, connected, pinSerial: env.pinSerial, hidden })
  const adb = capture?.serial === target ? capture : new Adb(binary ?? adbBinary(env.adbPath), target)
  return uninstallUserApp(adb, name)
}
