import { manifestValues } from './clone/axml'
import { entryNames, openZipFile, readEntry, type ZipFile } from './clone/zip'

/**
 * Detection for Google Play app protections: PairIP (the application wrapper, the licence
 * check in dex, and the native libpairipcore.so) plus the Play Integrity API and classic Play
 * licence (LVL). Markers follow the behavior APKiD #495/#496 looks for, written here as plain
 * string checks so no YARA rule code is copied.
 */
export interface AppProtections {
  /** Any PairIP part: wrapper, licence check or native core. */
  pairip: boolean
  /** The manifest application class is com.pairip.application.Application (or that class is in dex). */
  pairipWrapper: boolean
  /** PairIP licence check classes (com.pairip.licensecheck / licensecheck3). */
  pairipLicense: boolean
  /** libpairipcore.so is bundled for an ABI. */
  pairipNative: boolean
  /** Google Play Integrity API classes are bundled. */
  playIntegrity: boolean
  /** Classic Google Play licence (LVL / com.android.vending.CHECK_LICENSE). */
  playLicense: boolean
}

export function noProtections(): AppProtections {
  return {
    pairip: false,
    pairipWrapper: false,
    pairipLicense: false,
    pairipNative: false,
    playIntegrity: false,
    playLicense: false,
  }
}

/** OR together detections from several sources (dump, dex, split APKs). */
export function mergeProtections(...items: Partial<AppProtections>[]): AppProtections {
  const out = noProtections()
  for (const p of items) {
    if (!p) continue
    out.pairip ||= Boolean(p.pairip)
    out.pairipWrapper ||= Boolean(p.pairipWrapper)
    out.pairipLicense ||= Boolean(p.pairipLicense)
    out.pairipNative ||= Boolean(p.pairipNative)
    out.playIntegrity ||= Boolean(p.playIntegrity)
    out.playLicense ||= Boolean(p.playLicense)
  }
  out.pairip ||= out.pairipWrapper || out.pairipLicense || out.pairipNative
  return out
}

const PAIRIP_WRAPPER_CLASS = 'com.pairip.application.Application'
const PAIRIP_APPLICATION_DESCRIPTOR = 'Lcom/pairip/application/Application;'

function includes(buffer: Buffer, text: string): boolean {
  return buffer.indexOf(text) !== -1
}

function markManifest(manifest: Buffer, out: AppProtections): void {
  if (includes(manifest, PAIRIP_WRAPPER_CLASS)) out.pairipWrapper = true
  if (includes(manifest, 'com.pairip.licensecheck.')) out.pairipLicense = true
  if (includes(manifest, 'com.pairip.')) out.pairip = true
  if (includes(manifest, 'com.android.vending.CHECK_LICENSE')) out.playLicense = true
  if (includes(manifest, 'com.google.android.play.core.integrity')) out.playIntegrity = true
  try {
    const application = manifestValues(manifest).find((e) => e.element === 'application')
    const name = application?.attrs.name
    if (name === PAIRIP_WRAPPER_CLASS) out.pairipWrapper = true
    if (name?.includes('com.pairip.')) out.pairip = true
  } catch {
    // The raw marker checks above still work on an unusual manifest.
  }
}

function markDex(dex: Buffer, out: AppProtections): void {
  if (includes(dex, PAIRIP_APPLICATION_DESCRIPTOR) || includes(dex, PAIRIP_WRAPPER_CLASS)) out.pairipWrapper = true
  if (includes(dex, 'Lcom/pairip/licensecheck') || includes(dex, 'com.pairip.licensecheck')) out.pairipLicense = true
  if (includes(dex, 'Lcom/pairip/') || includes(dex, 'com.pairip.')) out.pairip = true
  if (
    includes(dex, 'Lcom/google/android/play/core/integrity') ||
    includes(dex, 'com.google.android.play.core.integrity')
  ) {
    out.playIntegrity = true
  }
  if (
    includes(dex, 'Lcom/android/vending/licensing') ||
    includes(dex, 'com.android.vending.licensing') ||
    includes(dex, 'com.android.vending.CHECK_LICENSE')
  ) {
    out.playLicense = true
  }
}

const isDex = (name: string) => /^classes\d*\.dex$/i.test(name)
const isPairipLib = (name: string) => /(^|\/)libpairipcore\.so$/i.test(name)

/** Detect protections inside an APK already loaded as a Buffer. */
export function detectApkProtections(zip: Buffer): AppProtections {
  const out = noProtections()
  const names = entryNames(zip)
  try {
    const manifest = readEntry(zip, 'AndroidManifest.xml')
    if (manifest) markManifest(manifest, out)
  } catch {
    // A corrupt manifest must not hide the dex/lib markers below.
  }
  for (const name of names) {
    if (isPairipLib(name)) {
      out.pairipNative = true
      continue
    }
    if (!isDex(name)) continue
    try {
      const dex = readEntry(zip, name)
      if (dex) markDex(dex, out)
    } catch {
      // A damaged or unsupported dex must not hide the markers in other entries.
    }
  }
  return mergeProtections(out)
}

/** Detect protections in an APK opened on disk (only manifest, dex and lib names are read). */
export async function detectZipProtections(zip: ZipFile): Promise<AppProtections> {
  const out = noProtections()
  for (const name of zip.names) if (isPairipLib(name)) out.pairipNative = true
  if (zip.names.includes('AndroidManifest.xml')) {
    try {
      const manifest = await zip.read('AndroidManifest.xml')
      if (manifest) markManifest(manifest, out)
    } catch {
      // Keep the lib/dex markers below.
    }
  }
  for (const name of zip.names) {
    if (!isDex(name)) continue
    try {
      const dex = await zip.read(name)
      if (dex) markDex(dex, out)
    } catch {
      // As above: keep what the other entries show.
    }
  }
  return mergeProtections(out)
}

/** Detect protections in a single APK path without loading the whole archive into memory. */
export async function detectApkFileProtections(path: string): Promise<AppProtections> {
  const zip = await openZipFile(path)
  try {
    return await detectZipProtections(zip)
  } finally {
    await zip.close()
  }
}

/** What a `dumpsys package` listing alone reveals (permissions, declared components, metadata). */
export function detectProtectionsFromDump(dump: string): AppProtections {
  const out = noProtections()
  if (/com\.pairip\.application\.Application/i.test(dump)) out.pairipWrapper = true
  if (/com\.pairip\.licensecheck/i.test(dump)) out.pairipLicense = true
  if (/libpairipcore\.so/i.test(dump)) out.pairipNative = true
  if (/com\.pairip\./i.test(dump)) out.pairip = true
  if (/com\.google\.android\.play\.core\.integrity/i.test(dump)) out.playIntegrity = true
  if (/com\.android\.vending\.CHECK_LICENSE\b|com\.android\.vending\.licensing/i.test(dump)) out.playLicense = true
  return mergeProtections(out)
}

/** Whether the app benefits from the real Play Store being present on the capture phone. */
export function needsPlayStore(p: AppProtections): boolean {
  return p.pairip || p.playLicense
}

/** Short names for a log line, in a stable order. */
export function protectionLabels(p: AppProtections): string[] {
  const labels: string[] = []
  if (p.pairipWrapper) labels.push('PairIP application wrapper')
  if (p.pairipNative) labels.push('PairIP native core (libpairipcore.so)')
  if (p.pairipLicense) labels.push('PairIP licence check')
  if (p.playIntegrity) labels.push('Play Integrity API')
  if (p.playLicense) labels.push('Google Play licence (LVL)')
  if (p.pairip && !p.pairipWrapper && !p.pairipNative && !p.pairipLicense) labels.push('PairIP')
  return labels
}

export interface LaunchProtectionContext {
  /** This launch loaded the hooks agent into the app process. */
  hooked: boolean
  /** The Hooks switch is on for this phone. */
  hooksEnabled: boolean
  /** False when hooks cannot run on this phone (it is not rooted). Defaults to true. */
  hooksAvailable?: boolean
  /** False when no Google account is signed in on the phone; undefined leaves it unmentioned. */
  playAccount?: boolean
  /** Package name used in user-facing notes. */
  pkg?: string
}

/** What the user should know after launching an app with protections. */
export function launchProtectionNotes(p: AppProtections, ctx: LaunchProtectionContext): string[] {
  const notes: string[] = []
  const hooksAvailable = ctx.hooksAvailable !== false
  if (needsPlayStore(p) && ctx.playAccount === false) {
    notes.push(
      `${ctx.pkg ? `${ctx.pkg} checks` : 'The app checks'} its Google Play licence: sign in to Google Play on this phone with the account that has the app.`,
    )
  }
  if (p.pairip) {
    const native = p.pairipNative
      ? ', and its native checker (libpairipcore.so) has the usual root, emulator, Frida and property checks masked but can still refuse'
      : ''
    if (ctx.hooked) {
      notes.push(`PairIP Java signature and licence checks are hooked${native}.`)
    } else if (ctx.hooksEnabled && hooksAvailable) {
      notes.push(`Hooks did not load for this launch, so PairIP's signature and licence checks may refuse${native}.`)
    } else if (hooksAvailable) {
      notes.push(
        `PairIP checks the app's signature and licence; turn Hooks on so its Java checks are bypassed${native}.`,
      )
    } else {
      notes.push(`PairIP checks the app's signature and licence; this phone is not rooted, so hooks cannot run${native}.`)
    }
  }
  if (p.playIntegrity) {
    if (ctx.hooked) {
      notes.push(
        'Play Integrity verdicts the app reads locally are rewritten; a token the app’s own server verifies with Google cannot be faked.',
      )
    } else if (ctx.hooksEnabled && hooksAvailable) {
      notes.push('Hooks did not load for this launch, so Play Integrity may refuse this emulator.')
    } else if (hooksAvailable) {
      notes.push(
        'Play Integrity may refuse this emulator; turn Hooks on to rewrite local verdicts (a token the app’s own server verifies with Google cannot be faked).',
      )
    } else {
      notes.push('Play Integrity may refuse this phone; hooks need root.')
    }
  }
  return notes
}

/* --- DEX reader for the PairIP wrapper superclass (used by the clone patcher) --- */

function readUleb128(buf: Buffer, start: number): { value: number; next: number } | null {
  let value = 0
  let shift = 0
  let at = start
  while (at < buf.length && shift < 35) {
    const byte = buf[at++]
    value += (byte & 0x7f) * 2 ** shift
    if ((byte & 0x80) === 0) return { value, next: at }
    shift += 7
  }
  return null
}

/**
 * Find the real application class that com.pairip.application.Application extends, from one
 * dex buffer. Returns a dotted class name such as `com.example.MyApplication`, or null when
 * the dex is unreadable, the wrapper class is absent, or it has no superclass.
 */
export function findPairipApplicationSuperclass(dex: Buffer): string | null {
  try {
    if (dex.length < 0x70 || dex.toString('latin1', 0, 4) !== 'dex\n') return null
    const stringCount = dex.readUInt32LE(0x38)
    const stringOff = dex.readUInt32LE(0x3c)
    const typeCount = dex.readUInt32LE(0x40)
    const typeOff = dex.readUInt32LE(0x44)
    const classCount = dex.readUInt32LE(0x60)
    const classOff = dex.readUInt32LE(0x64)
    const limit = 1_000_000
    if (stringCount > limit || typeCount > limit || classCount > limit) return null
    if (stringOff + stringCount * 4 > dex.length) return null
    if (typeOff + typeCount * 4 > dex.length) return null
    if (classOff + classCount * 32 > dex.length) return null

    const strings: (string | null)[] = []
    for (let i = 0; i < stringCount; i++) {
      const dataOff = dex.readUInt32LE(stringOff + i * 4)
      if (dataOff >= dex.length) {
        strings.push(null)
        continue
      }
      const length = readUleb128(dex, dataOff)
      if (!length) {
        strings.push(null)
        continue
      }
      const end = dex.indexOf(0, length.next)
      if (end < 0) {
        strings.push(null)
        continue
      }
      strings.push(dex.toString('utf8', length.next, end))
    }

    const descriptor = (typeIndex: number): string | null => {
      if (typeIndex >= typeCount) return null
      const descriptorIndex = dex.readUInt32LE(typeOff + typeIndex * 4)
      if (descriptorIndex >= strings.length) return null
      return strings[descriptorIndex] ?? null
    }

    for (let i = 0; i < classCount; i++) {
      const at = classOff + i * 32
      const classIndex = dex.readUInt32LE(at)
      if (descriptor(classIndex) !== PAIRIP_APPLICATION_DESCRIPTOR) continue
      const superIndex = dex.readUInt32LE(at + 8)
      if (superIndex === 0xffffffff) return null
      const superDescriptor = descriptor(superIndex)
      if (!superDescriptor || !superDescriptor.startsWith('L') || !superDescriptor.endsWith(';')) return null
      return superDescriptor.slice(1, -1).replaceAll('/', '.')
    }
    return null
  } catch {
    return null
  }
}

/** Resolve the PairIP wrapper's real application class from an APK's dex files. */
export function findPairipWrapperSuperclass(zip: Buffer): string | null {
  let names: string[]
  try {
    names = entryNames(zip)
  } catch {
    return null
  }
  for (const name of names) {
    if (!isDex(name)) continue
    try {
      const dex = readEntry(zip, name)
      if (!dex) continue
      const superclass = findPairipApplicationSuperclass(dex)
      if (superclass) return superclass
    } catch {
      // Try the next dex.
    }
  }
  return null
}
