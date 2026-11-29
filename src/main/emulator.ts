import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { accessSync, constants, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir, arch } from 'node:os'
import { getServers } from 'node:dns'
import { isIPv4 } from 'node:net'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { Adb } from './adb'
import { sdkEnv, spawnTool, type Sdk } from './sdk'

const run = promisify(execFile)

export const API_LEVEL = 35
export const IMAGE_ABI = arch() === 'arm64' ? 'arm64-v8a' : 'x86_64'

export type Log = (line: string) => void

/**
 * Why this computer cannot run Sideglass's virtual phone, or null when it can. The Android
 * emulator runs on macOS, Windows and x86-64 Linux with KVM; not on ARM Linux or without KVM
 * (most cloud servers), where Redroid or a real phone over adb is the phone instead.
 * SIDEGLASS_VIRTUAL=0 turns it off anyway, =1 skips the check.
 */
export function virtualPhoneUnsupported(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  cpu: string = arch(),
  hasKvm: () => boolean = canOpenKvm,
): string | null {
  if (env.SIDEGLASS_VIRTUAL === '1') return null
  if (env.SIDEGLASS_VIRTUAL === '0') return 'The virtual phone is turned off on this computer (SIDEGLASS_VIRTUAL=0).'
  if (platform !== 'linux') return null
  if (cpu !== 'x64') {
    const name = cpu === 'arm64' || cpu === 'arm' ? 'ARM' : cpu
    return `The Android emulator does not run on ${name} Linux. Use Redroid or a phone over adb.`
  }
  if (!hasKvm())
    return 'The Android emulator needs KVM, and this user cannot open /dev/kvm (it is missing, or the user is not in the kvm group). Use Redroid or a phone over adb.'
  return null
}

/** Whether this process can read and write /dev/kvm; the node existing is not enough (0660, kvm group). */
function canOpenKvm(): boolean {
  try {
    accessSync('/dev/kvm', constants.R_OK | constants.W_OK)
    return true
  } catch {
    return false
  }
}

/** One virtual phone Sideglass manages. */
export interface PhoneSpec {
  avd: string
  /** google_apis (rootable) or google_apis_playstore (has Play, cannot be rooted). */
  tag: 'google_apis' | 'google_apis_playstore'
  port: number
}

/**
 * The only virtual phone: a Play Store image booted with a Magisk-patched ramdisk, so it has
 * both the Play Store and root. Reuses the signed-in Play phone from the earlier two-phone flow.
 */
export const CAPTURE_PHONE: PhoneSpec = { avd: 'sideglass_play_api35', tag: 'google_apis_playstore', port: 5590 }

/** How many capture phones one computer can run side by side (a lab server). Emulator ports stop at 5682. */
export const MAX_SLOTS = 16

/**
 * The capture phone for one lab slot. Slot 0 is the desktop app's phone; each other slot has its
 * own AVD and an even console port of its own, so several phones run at once.
 */
export function capturePhoneFor(slot: number): PhoneSpec {
  if (!Number.isInteger(slot) || slot < 0 || slot >= MAX_SLOTS) throw new Error(`No such phone slot: ${slot}`)
  if (slot === 0) return CAPTURE_PHONE
  return { ...CAPTURE_PHONE, avd: `${CAPTURE_PHONE.avd}_s${slot}`, port: CAPTURE_PHONE.port + slot * 2 }
}

/** Path of the phone's stock ramdisk inside the SDK system image. */
export function ramdiskOf(sdk: Sdk, spec: PhoneSpec): string {
  return join(sdk.root, 'system-images', `android-${API_LEVEL}`, spec.tag, IMAGE_ABI, 'ramdisk.img')
}

export const imageOf = (spec: PhoneSpec) => `system-images;android-${API_LEVEL};${spec.tag};${IMAGE_ABI}`

function avdHome(): string {
  return process.env.ANDROID_AVD_HOME ?? join(homedir(), '.android', 'avd')
}

export function avdExists(name: string): boolean {
  return existsSync(join(avdHome(), `${name}.ini`))
}

/**
 * avdmanager writes `PlayStore.enabled=no` (or `= false`) even for a Play system image.
 * Returns whether config.ini changed.
 */
function enablePlayStore(spec: PhoneSpec): boolean {
  if (spec.tag !== 'google_apis_playstore') return false
  const config = join(avdHome(), `${spec.avd}.avd`, 'config.ini')
  if (!existsSync(config)) return false
  const contents = readFileSync(config, 'utf8')
  const updated = /^PlayStore\.enabled\s*=.*$/m.test(contents)
    ? contents.replace(/^PlayStore\.enabled\s*=.*$/gm, 'PlayStore.enabled=yes')
    : `${contents.trimEnd()}\nPlayStore.enabled=yes\n`
  if (updated === contents) return false
  writeFileSync(config, updated)
  return true
}

/**
 * The pid in an AVD lock file. qemu NUL-terminates it (`"65385\0"`), which `trim()` keeps, so
 * strip NULs too. Returns 0 for an empty file and NaN for anything that is not a pid.
 */
export function parseLockPid(text: string): number {
  const cleaned = text.replace(/\0/g, '').trim()
  return cleaned ? Number(cleaned) : 0
}

/** A lock whose pid is still running. Stale locks left by a crash do not count. */
function avdLocked(spec: PhoneSpec): boolean {
  const dir = join(avdHome(), `${spec.avd}.avd`)
  try {
    return readdirSync(dir).some((name) => name.endsWith('.lock') && lockHeld(join(dir, name)))
  } catch {
    return false
  }
}

function lockHeld(lockPath: string): boolean {
  let text = ''
  try {
    const pidFile = join(lockPath, 'pid')
    if (existsSync(pidFile)) text = readFileSync(pidFile, 'utf8')
    else if (statSync(lockPath).isFile()) text = readFileSync(lockPath, 'utf8')
    else return true
  } catch {
    return true
  }
  // An empty file carries no pid. multiinstance.lock is always empty (qemu holds it with an
  // OS file lock), and stays behind after `emu kill`. A running emulator also writes its pid to
  // hardware-qemu.ini.lock, so treating an empty file as free never misses a live one.
  const pid = parseLockPid(text)
  if (pid === 0) return false
  if (!Number.isInteger(pid) || pid < 0) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Live pids from the AVD's lock files that belong to an emulator running this AVD. */
async function lockOwners(spec: PhoneSpec): Promise<number[]> {
  const dir = join(avdHome(), `${spec.avd}.avd`)
  const pids = new Set<number>()
  try {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.lock')) continue
      const lockPath = join(dir, name)
      const pidFile = existsSync(join(lockPath, 'pid')) ? join(lockPath, 'pid') : lockPath
      try {
        if (!statSync(pidFile).isFile()) continue
        const pid = parseLockPid(readFileSync(pidFile, 'utf8'))
        if (Number.isInteger(pid) && pid > 0 && lockHeld(lockPath)) pids.add(pid)
      } catch {
        // Lock vanished while reading: the emulator just exited.
      }
    }
  } catch {
    return []
  }
  const owners: number[] = []
  for (const pid of pids) {
    // Never signal a reused pid: only one whose command line runs this exact AVD.
    const command = await processCommandLine(pid)
    if (new RegExp(`(^|\\s)-avd\\s+${spec.avd}(\\s|$)`).test(command)) owners.push(pid)
  }
  return owners
}

/** A process's command line, or '' when it cannot be read. Windows has no `ps`; CIM has the command line. */
function processCommandLine(pid: number): Promise<string> {
  const lookup =
    process.platform === 'win32'
      ? run(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`],
          { windowsHide: true, timeout: 15_000 },
        )
      : run('ps', ['-p', String(pid), '-o', 'command='])
  return lookup.then((result) => result.stdout).catch(() => '')
}

/**
 * Why the emulator cannot use hardware acceleration on Windows, or null when it can (or the check
 * could not run). Without WHPX or the Android Emulator hypervisor driver the emulator either
 * refuses to start or crawls, so say how to fix it before trying a boot that would time out.
 */
export async function windowsAccelProblem(sdk: Sdk): Promise<string | null> {
  try {
    await run(sdk.emulator, ['-accel-check'], { env: sdkEnv(sdk), windowsHide: true, timeout: 60_000 })
    return null
  } catch (error) {
    const failure = error as { code?: unknown; stdout?: string; stderr?: string }
    if (typeof failure.code !== 'number') return null
    const detail = `${failure.stdout ?? ''}\n${failure.stderr ?? ''}`
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && line !== 'accel' && !/^\d+$/.test(line))
      .join(' ')
    return (
      'The Android emulator cannot use hardware acceleration on this PC' +
      (detail ? ` (${detail})` : '') +
      '. Turn on virtualisation (Intel VT-x or AMD-V/SVM) in the BIOS/UEFI settings, then turn on ' +
      '"Windows Hypervisor Platform" in Windows Features (or install the Android Emulator hypervisor ' +
      'driver from the SDK Manager), and restart Windows.'
    )
  }
}

function signal(pids: number[], sig: NodeJS.Signals): void {
  for (const pid of pids) {
    try {
      process.kill(pid, sig)
    } catch {
      // Already gone.
    }
  }
}

/**
 * `adb devices` drops the serial before qemu releases the AVD lock and console port. A guest
 * that is hung (often shown as `offline`) ignores `emu kill`, so escalate: ask again, then
 * SIGTERM, then SIGKILL the qemu process that holds this AVD's lock.
 */
async function waitForAvdRelease(sdk: Sdk, spec: PhoneSpec, serial: string, log?: Log): Promise<void> {
  const started = Date.now()
  const deadline = started + 90_000
  let stage = 0
  while (Date.now() < deadline) {
    const listed = (await Adb.devices(sdk.adb)).some((device) => device.serial === serial)
    if (!listed && !avdLocked(spec)) return
    const waited = Date.now() - started
    if (stage === 0 && waited > 15_000) {
      stage = 1
      log?.(`${serial} is slow to shut down. Asking it to stop again…`)
      await new Adb(sdk.adb, serial).exec(['emu', 'kill']).catch(() => undefined)
      signal(await lockOwners(spec), 'SIGTERM')
    } else if (stage === 1 && waited > 35_000) {
      stage = 2
      const owners = await lockOwners(spec)
      if (owners.length) log?.(`${serial} did not stop. Force-quitting it…`)
      signal(owners, 'SIGKILL')
    }
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  throw new Error(
    `Could not restart ${serial} to enable Google Play. The previous emulator is still shutting down.`,
  )
}

function playStoreRuntimeEnabled(spec: PhoneSpec): boolean {
  const hardware = join(avdHome(), `${spec.avd}.avd`, 'hardware-qemu.ini')
  if (!existsSync(hardware)) return false
  return /^PlayStore\.enabled\s*=\s*(?:yes|true)\s*$/mi.test(readFileSync(hardware, 'utf8'))
}

export function imageInstalled(sdk: Sdk, spec: PhoneSpec): boolean {
  return existsSync(join(sdk.root, 'system-images', `android-${API_LEVEL}`, spec.tag, IMAGE_ABI))
}

/** Download the system image if needed (accepting Google's SDK licenses) and create the AVD. */
export async function ensureAvd(sdk: Sdk, spec: PhoneSpec, log: Log): Promise<void> {
  const image = imageOf(spec)
  if (!imageInstalled(sdk, spec)) {
    if (!sdk.sdkmanager) throw new Error('Android cmdline-tools (sdkmanager) not found')
    log(`Downloading ${image} (about 1.5 GB, first time only)...`)
    await new Promise<void>((resolve, reject) => {
      const child = spawnTool(sdk.sdkmanager, ['--install', image, 'platform-tools', 'emulator'], { env: sdkEnv(sdk) })
      child.stdin.write('y\n'.repeat(20))
      child.stdin.end()
      child.stdout.on('data', (d: Buffer) => log(d.toString().trim()))
      child.on('error', reject)
      child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`sdkmanager exited ${code}`))))
    })
  }
  if (avdExists(spec.avd)) {
    enablePlayStore(spec)
    return
  }
  if (!sdk.avdmanager) throw new Error('Android cmdline-tools (avdmanager) not found')
  log(`Creating virtual phone ${spec.avd}...`)
  await new Promise<void>((resolve, reject) => {
    const child = spawnTool(
      sdk.avdmanager,
      ['create', 'avd', '--name', spec.avd, '--package', image, '--device', 'pixel_7', '--force'],
      { env: sdkEnv(sdk) },
    )
    child.stdin.write('no\n')
    child.stdin.end()
    let err = ''
    child.stderr.on('data', (d: Buffer) => (err += d.toString()))
    child.on('error', reject)
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`avdmanager exited ${code}: ${err}`))))
  })
  enablePlayStore(spec)
}

export interface RunningEmulator {
  serial: string
  process: ChildProcess | null
  adb: Adb
  /** True when this start skipped the quick-boot snapshot. */
  coldBoot: boolean
}

/**
 * Start a phone with no window (Sideglass draws the screen itself). With [proxyPort], all of
 * its TCP traffic goes through the capture proxy. Reuses it if already running.
 * The fifth argument is `true` to skip the quick-boot snapshot once, or a Magisk ramdisk
 * path. A ramdisk is never reused from a process that is already up: that process booted
 * without it. Userdata is kept.
 */
export async function startEmulator(
  sdk: Sdk,
  spec: PhoneSpec,
  log: Log,
  proxyPort?: number,
  boot?: boolean | string,
): Promise<RunningEmulator> {
  const ramdisk = typeof boot === 'string' ? boot : undefined
  const forceColdBoot = boot === true || Boolean(ramdisk)
  const serial = `emulator-${spec.port}`
  const running = await Adb.devices(sdk.adb)
  const existing = running.find((d) => d.serial === serial)
  // An offline serial is a guest that is already dying. Waiting on it when a ramdisk
  // must be loaded just burns the boot timeout; kill it and start fresh instead.
  if (existing && existing.state !== 'device' && !forceColdBoot) {
    log(`Waiting for ${serial} to finish booting…`)
    await new Adb(sdk.adb, serial).waitForBoot()
  }
  const play = spec.tag === 'google_apis_playstore'
  if (existing && !forceColdBoot && (!play || playStoreRuntimeEnabled(spec))) {
    log(`Using running emulator ${serial}`)
    const adb = new Adb(sdk.adb, serial)
    await adb.waitForBoot()
    return { serial, process: null, adb, coldBoot: false }
  }
  if (existing) {
    log(
      ramdisk
        ? `Restarting ${serial} so it boots the Magisk ramdisk…`
        : `Restarting ${serial} to apply the Play Store configuration…`,
    )
    await new Adb(sdk.adb, serial).exec(['emu', 'kill']).catch(() => undefined)
  }
  if ((await Adb.devices(sdk.adb)).some((device) => device.serial === serial) || avdLocked(spec)) {
    await waitForAvdRelease(sdk, spec, serial, log)
  }
  // The exiting emulator writes its old config back. Repair the flag only after it is gone.
  const configChanged = enablePlayStore(spec)
  const coldBoot = forceColdBoot || configChanged || (play && !playStoreRuntimeEnabled(spec))
  if (process.platform === 'win32') {
    const problem = await windowsAccelProblem(sdk)
    if (problem) throw new Error(problem)
  }
  log(`Starting ${spec.avd} on ${serial}...`)
  const args = ['-avd', spec.avd, '-port', String(spec.port), '-no-window', '-no-boot-anim', '-no-audio', '-gpu', 'auto']
  if (ramdisk) args.push('-ramdisk', ramdisk, '-no-snapshot')
  else if (coldBoot) args.push('-no-snapshot-load')
  // A snapshot would restore a boot that already happened. Userdata (sign-in, apps) stays.
  if (proxyPort) args.push('-no-snapshot-save', '-writable-system', '-http-proxy', `http://127.0.0.1:${proxyPort}`)
  args.push('-dns-server', phoneDnsServers(getServers()))
  const child = await bootEmulator(sdk, spec, log, args)
  log(`${serial} booted`)
  return { serial, process: child, adb: new Adb(sdk.adb, serial), coldBoot }
}

/**
 * The host's own resolvers first, then public ones. The emulator otherwise uses only the host's,
 * and a VPN's resolver often does not answer it, which leaves the phone with no DNS. Keeping the
 * host's first preserves internal names and networks that block outside DNS. Emulators before
 * 36.6.4 query only the first address, so loopback and 100.64.0.0/10 (Tailscale, CGNAT VPN
 * resolvers the emulator cannot reach) are dropped, and the last of the 4 accepted slots always
 * holds a public resolver.
 */
export function phoneDnsServers(host: string[]): string {
  const own = host.filter((ip) => isIPv4(ip) && !ip.startsWith('127.') && !isCgnat(ip)).slice(0, 3)
  return [...new Set([...own, '8.8.8.8', '1.1.1.1'])].slice(0, 4).join(',')
}

/** 100.64.0.0/10: second octet 64–127. */
function isCgnat(ip: string): boolean {
  const [a, b] = ip.split('.').map(Number)
  return a === 100 && b >= 64 && b <= 127
}

/** Retry when the previous qemu still holds the console port after adb has dropped it. */
async function bootEmulator(sdk: Sdk, spec: PhoneSpec, log: Log, args: string[]): Promise<ChildProcess> {
  const serial = `emulator-${spec.port}`
  let lastError = 'emulator exited early'
  for (let attempt = 1; attempt <= 3; attempt++) {
    const output: string[] = []
    const child = spawn(sdk.emulator, args, { env: sdkEnv(sdk), detached: false })
    const take = (chunk: Buffer) => {
      for (const line of chunk.toString().split('\n').map((item) => item.trim()).filter(Boolean)) {
        output.push(line)
        if (output.length > 30) output.shift()
        if (/ERROR|FATAL|boot completed/i.test(line)) log(line)
      }
    }
    child.stdout?.on('data', take)
    child.stderr?.on('data', take)
    // `close` fires after stdout ends, so a port-conflict message is not lost.
    const exited = new Promise<number | null>((resolve) => child.on('close', (code) => resolve(code)))
    let code: 'booted' | number | null
    try {
      code = await Promise.race([
        new Adb(sdk.adb, serial).waitForBoot().then(() => 'booted' as const),
        exited,
      ])
    } catch (error) {
      child.kill()
      throw error
    }
    if (code === 'booted') return child
    const text = output.join('\n')
    lastError = text
      ? `emulator exited early (code ${code}): ${output.slice(-4).join('; ')}`
      : `emulator exited early (code ${code})`
    const held =
      output.length === 0 ||
      /another emulator instance|Address already in use|port .* already|already running/i.test(text)
    if (!held || attempt === 3) throw new Error(lastError)
    log(`Emulator port is still held. Waiting to try again (${attempt}/3)…`)
    await waitForAvdRelease(sdk, spec, serial).catch(() => undefined)
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
  throw new Error(lastError)
}

export async function stopEmulator(emu: RunningEmulator): Promise<void> {
  await emu.adb.exec(['emu', 'kill']).catch(() => undefined)
  emu.process?.kill()
  await emu.adb.untilGone().catch(() => undefined)
}

export async function sdkVersion(adb: Adb): Promise<number> {
  return Number((await adb.shell('getprop ro.build.version.sdk')).trim())
}

export { run as execFileAsync }
