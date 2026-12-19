import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { Adb } from './adb'
import { openZipFile } from './clone/zip'
import {
  detectProtectionsFromDump,
  detectZipProtections,
  mergeProtections,
  needsPlayStore,
  type AppProtections,
} from './pairip'

/**
 * Apps protected by Google Play licensing (LVL, including PairIP) ask com.android.vending
 * whether the signed-in account owns them. The capture phone is a Play Store image, so the
 * real store is there; these helpers tell when an app needs it, and inspect the installed
 * APK to find PairIP/Play Integrity markers that `dumpsys package` does not list.
 */

/** The app declares the Play licence permission or bundles PairIP. Play Integrity alone does not need the Play Store. */
export function needsPlayLicense(packageDump: string): boolean {
  return needsPlayStore(detectProtectionsFromDump(packageDump))
}

/** True when com.android.vending is the real Play Store rather than the LicenseChecker stub. */
export async function hasPlayStore(adb: Adb): Promise<boolean> {
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    try {
      const out = await adb.shell('pm path com.android.vending')
      if (/LicenseChecker/i.test(out)) return false
      if (out.includes('.apk')) return true
    } catch {
      // Package manager is often still down after sys.boot_completed.
    }
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
  return false
}

/** Stable dump fields that change when an app is installed, updated or moved. */
function packageFingerprint(dump: string): string {
  return dump
    .split('\n')
    .filter((line) => /(?:versionCode|versionName|lastUpdateTime|firstInstallTime|codePath|resourcePath|primaryCpuAbi)=/.test(line))
    .map((line) => line.trim())
    .join('\n')
}

/**
 * Bumped when the scan reads more than before, so an entry from an older scan is not reused.
 * 2: every APK from `pm path`, not only base.apk.
 */
const INSPECTION_SCAN = 2

function cacheKey(pkg: string, fingerprint: string): string {
  return createHash('sha256')
    .update(`${pkg}\n${fingerprint}\nscan=${INSPECTION_SCAN}`)
    .digest('hex')
    .slice(0, 24)
}

/**
 * What an installed app carries, from its `dumpsys package` output plus every APK `pm path`
 * lists (the base and each split). PairIP's native library is often only in the ABI split.
 * The inspection is cached per package version under [cacheDir]/inspections once every APK
 * was read, so only the first launch after an install or update pulls them. A pull that fails
 * is skipped and not cached. Falls back to the dump alone when no APK can be read.
 */
export async function installedProtections(
  adb: Adb,
  pkg: string,
  cacheDir: string,
  dump?: string,
): Promise<AppProtections> {
  const listing = dump ?? (await adb.shell(`dumpsys package ${pkg}`).catch(() => ''))
  const fromDump = detectProtectionsFromDump(listing)
  const fingerprint = packageFingerprint(listing)
  const dir = join(cacheDir, 'inspections')
  const key = fingerprint ? cacheKey(pkg, fingerprint) : ''
  const cacheFile = key ? join(dir, `${key}.json`) : ''

  if (cacheFile && existsSync(cacheFile)) {
    try {
      const saved = JSON.parse(readFileSync(cacheFile, 'utf8')) as { protections?: Partial<AppProtections> }
      if (saved.protections) return mergeProtections(fromDump, saved.protections)
    } catch {
      // A damaged cache entry is replaced by a fresh inspection below.
    }
  }

  const paths = (await adb.shell(`pm path ${pkg}`).catch(() => ''))
    .split('\n')
    .map((line) => line.trim().replace(/^package:/, ''))
    .filter((path) => path.endsWith('.apk'))
  const ordered = [
    ...paths.filter((path) => path.endsWith('/base.apk')),
    ...paths.filter((path) => !path.endsWith('/base.apk')),
  ]
  if (ordered.length === 0) return fromDump

  mkdirSync(dir, { recursive: true })
  const found: AppProtections[] = []
  let inspected = 0
  const stamp = key || `tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`
  for (let i = 0; i < ordered.length; i++) {
    const remote = ordered[i]
    const temp = join(dir, `${stamp}-${i}-${basename(remote)}`)
    try {
      await adb.exec(['pull', remote, temp], 120_000)
      const zip = await openZipFile(temp)
      try {
        found.push(await detectZipProtections(zip))
        inspected++
      } finally {
        await zip.close()
      }
    } catch {
      // One unreadable split must not hide markers already found in the others.
    } finally {
      rmSync(temp, { force: true })
    }
  }
  if (inspected === 0) return fromDump
  const merged = mergeProtections(fromDump, ...found)
  // A missed split would cache pairipNative false until the next app update.
  if (cacheFile && inspected === ordered.length) {
    writeFileSync(cacheFile, JSON.stringify({ pkg, protections: merged }))
  }
  return merged
}
