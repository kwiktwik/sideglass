/**
 * Setup failures a person can fix: no virtualisation, no disk space, no Java, the SDK download
 * blocked. Each one says what is wrong and how to fix it on this OS, and carries the analytics
 * error class, so what the window shows and what `setup_step_failed` reports always agree.
 */
import { statfs } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { classifyError, type ErrorClass } from './analytics-schema'

/** Where Sideglass downloads the SDK from. A proxy or firewall must let this host through. */
export const SDK_DOWNLOAD_HOST = 'https://dl.google.com'
/** The package list sdkmanager reads before any install (platform-tools, emulator, system image). */
export const SDK_REPOSITORY_URL = `${SDK_DOWNLOAD_HOST}/android/repository/repository2-3.xml`

/** Free space the command-line tools and platform-tools need (zip, unpacked copy, platform-tools). */
export const SDK_TOOLS_BYTES = 1e9
/** Free space the system image, emulator and the phone's own data need on first setup. */
export const SYSTEM_IMAGE_BYTES = 8e9

/** A setup failure with a known cause. `kind` is the analytics class; `fix` is one to three steps. */
export class SetupError extends Error {
  constructor(
    readonly kind: ErrorClass,
    message: string,
    readonly fix: string[],
  ) {
    super(message)
    this.name = 'SetupError'
  }
}

export interface SetupFailure {
  errorClass: ErrorClass
  message: string
  /** Steps to fix it. Empty when the cause is not one Sideglass knows how to explain. */
  fix: string[]
}

const gb = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`

export function virtualizationError(platformName: NodeJS.Platform, detail?: string, cpu?: string): SetupError {
  const message = detail ?? 'This computer cannot run the virtual phone: hardware virtualisation is off or unavailable.'
  if (/SIDEGLASS_VIRTUAL=0/.test(message)) {
    return new SetupError('virtualization_unsupported', message, ['Start Sideglass without SIDEGLASS_VIRTUAL=0, or choose "Change phone…" and use a phone over USB.'])
  }
  if (platformName === 'linux' && cpu && cpu !== 'x64') {
    return new SetupError('virtualization_unsupported', message, [
      'The Android emulator only runs on x86-64 Linux. Choose "Change phone…" and connect a phone over USB instead.',
    ])
  }
  const fix: Record<string, string[]> = {
    win32: [
      'Turn on virtualisation (Intel VT-x or AMD-V/SVM) in the BIOS/UEFI settings.',
      'In Windows Features turn on "Windows Hypervisor Platform" (or install the Android Emulator hypervisor driver from the SDK Manager), restart Windows, then Try again.',
    ],
    linux: [
      'Turn on virtualisation (Intel VT-x or AMD-V/SVM) in the BIOS/UEFI settings and load KVM (sudo modprobe kvm_intel or kvm_amd).',
      'Let this user open /dev/kvm: sudo usermod -aG kvm $USER, then log out and back in and Try again. On a cloud server without KVM, use a phone over USB.',
    ],
    darwin: [
      'Quit other virtual machine apps (VirtualBox, VMware, Docker) that may hold the hypervisor, then Try again.',
      'On an Intel Mac, check that it supports virtualisation (sysctl kern.hv_support should print 1).',
    ],
  }
  return new SetupError('virtualization_unsupported', message, fix[platformName] ?? fix.linux)
}

/**
 * The disk at `path` is too full. With `needBytes` (a check before a download) it says how much is
 * needed and, with `freeBytes`, how much is free; without, the disk filled up during a write.
 */
export function diskFullError(platformName: NodeJS.Platform, path: string, needBytes?: number, freeBytes?: number): SetupError {
  const have = freeBytes === undefined ? '' : ` (${gb(freeBytes)} free now)`
  const cleaner: Record<string, string> = {
    win32: 'Free space with Settings → System → Storage (empty the Recycle Bin, remove temporary files), then Try again.',
    darwin: 'Free space with Apple menu → System Settings → General → Storage (empty the Trash), then Try again.',
    linux: 'Free space on that disk (df -h shows what is left), then Try again.',
  }
  if (needBytes === undefined) {
    return new SetupError('disk_full', `Not enough disk space: the disk that holds ${path} is full.`, [
      `Free space on the disk that holds ${path} (the virtual phone needs about ${gb(SYSTEM_IMAGE_BYTES)} in all).`,
      cleaner[platformName] ?? cleaner.linux,
    ])
  }
  return new SetupError('disk_full', `Not enough disk space: setup needs ${gb(needBytes)} free on the disk that holds ${path}${have}.`, [
    `Free at least ${gb(needBytes)} on the disk that holds ${path}.`,
    cleaner[platformName] ?? cleaner.linux,
  ])
}

export function javaMissingError(platformName: NodeJS.Platform, detail?: string): SetupError {
  const install: Record<string, string> = {
    darwin: 'Install a JDK 17 or newer (brew install --cask temurin, or Android Studio, which bundles one).',
    win32: 'Install a JDK 17 or newer (Eclipse Temurin from adoptium.net, or Android Studio, which bundles one).',
    linux: 'Install a JDK 17 or newer (sudo apt install openjdk-17-jdk-headless, or your distribution\'s package).',
  }
  const home: Record<string, string> = {
    darwin: 'Set JAVA_HOME to the JDK folder (/usr/libexec/java_home prints it). A launch from Finder does not read your shell profile, so if you only set it there, start Sideglass from Terminal. Then Try again.',
    win32: 'Set JAVA_HOME to the JDK folder (the one that holds bin\\java.exe) in System Properties → Environment Variables, restart Sideglass, then Try again.',
    linux: 'Set JAVA_HOME to the JDK folder (the one that holds bin/java), restart Sideglass, then Try again.',
  }
  return new SetupError('java_missing', detail ?? 'Java not found. The Android SDK tools need a Java runtime (JDK 17 or newer).', [
    install[platformName] ?? install.linux,
    home[platformName] ?? home.linux,
  ])
}

export function downloadBlockedError(url: string, detail?: string): SetupError {
  return new SetupError(
    'download_failed',
    `Could not download the Android SDK from ${SDK_DOWNLOAD_HOST}${detail ? ` (${detail})` : ''}.`,
    [
      `Check this computer is online: open ${url} in a browser.`,
      `On a work or school network a proxy or firewall may block it: ask your IT team to allow ${SDK_DOWNLOAD_HOST} (and https://dl-ssl.google.com), then Try again.`,
    ],
  )
}

function writtenPath(error: unknown): string | undefined {
  const path = (error as { path?: unknown } | null)?.path
  return typeof path === 'string' && path ? dirname(path) : undefined
}

/** The class, a message, and the fix for any error thrown by a setup step. */
export function explainSetupFailure(error: unknown, platformName: NodeJS.Platform = process.platform): SetupFailure {
  if (error instanceof SetupError) return { errorClass: error.kind, message: error.message, fix: error.fix }
  const message = error instanceof Error ? error.message : String(error)
  const errorClass = classifyError(error)
  // Errors that reach here without a SetupError (an ENOSPC from a write, a qemu message) still get the fix.
  const known: Partial<Record<ErrorClass, () => SetupError>> = {
    virtualization_unsupported: () => virtualizationError(platformName, message),
    // Node puts the file it could not write on an ENOSPC error; that names the disk.
    disk_full: () => diskFullError(platformName, writtenPath(error) ?? 'the folder Sideglass was writing to'),
    java_missing: () => javaMissingError(platformName, message),
    download_failed: () => new SetupError('download_failed', message, downloadBlockedError(SDK_DOWNLOAD_HOST).fix),
  }
  const explained = known[errorClass]?.()
  return { errorClass, message: explained?.message ?? message, fix: explained?.fix ?? [] }
}

/** Free bytes for this user on the disk holding `path` (or its nearest existing parent); null if unknown. */
export async function freeBytes(path: string, stat: typeof statfs = statfs): Promise<number | null> {
  let dir = resolve(path)
  for (;;) {
    try {
      const s = await stat(dir)
      return Number(s.bavail) * Number(s.bsize)
    } catch (error) {
      const parent = dirname(dir)
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === dir) return null
      dir = parent
    }
  }
}

/** Throw a disk_full SetupError before a download that would not fit. Unknown free space passes. */
export async function ensureFreeSpace(
  path: string,
  needBytes: number,
  platformName: NodeJS.Platform = process.platform,
  stat: typeof statfs = statfs,
): Promise<void> {
  const free = await freeBytes(path, stat)
  if (free !== null && free < needBytes) throw diskFullError(platformName, path, needBytes, free)
}

/**
 * Why sdkmanager failed, from the tail of its output. Java prints a stack trace for a blocked
 * download or a full disk; only the cause and the fix reach the window.
 */
export function sdkManagerFailure(
  code: number | null,
  output: string,
  url: string,
  path: string,
  platformName: NodeJS.Platform = process.platform,
  tool = 'sdkmanager',
): Error {
  if (/No space left|not enough (disk )?space|ENOSPC|insufficient (disk )?space/i.test(output)) {
    return diskFullError(platformName, path)
  }
  if (/UnsupportedClassVersionError|JAVA_HOME|java: (command )?not found|no java|Unable to locate a Java Runtime/i.test(output)) {
    return javaMissingError(
      platformName,
      /UnsupportedClassVersionError/.test(output) ? 'The installed Java is too old for the Android SDK tools (they need JDK 17 or newer).' : undefined,
    )
  }
  if (/UnknownHost|Failed to (download|fetch)|Connection (refused|reset|timed out)|SocketTimeout|SSLHandshake|SSLException|connect timed out|Could not (fetch|download)|Proxy Authentication|HTTP 407/i.test(output)) {
    return downloadBlockedError(url)
  }
  const last = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^\s*at /.test(line) && !/^\[=*\s*\]/.test(line))
    .at(-1)
  return new Error(`${tool} exited ${code}${last ? `: ${last.slice(0, 200)}` : ''}`)
}
