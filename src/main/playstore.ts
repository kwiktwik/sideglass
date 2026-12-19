import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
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

function cacheKey(pkg: string, fingerprint: string): string {
  return createHash('sha256').update(`${pkg}\n${fingerprint}`).digest('hex').slice(0, 24)
}

/**
 * What an installed app carries, from its `dumpsys package` output plus its base APK.
 * The APK inspection is cached per package version under [cacheDir]/inspections, so only the
 * first launch after an install or update pulls the APK. Falls back to the dump alone when the
 * APK cannot be read.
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
  const remote = paths.find((path) => path.endsWith('/base.apk')) ?? paths[0]
  if (!remote) return fromDump

  mkdirSync(dir, { recursive: true })
  const temp = join(dir, `${key || `tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`}.apk`)
  try {
    await adb.exec(['pull', remote, temp], 120_000)
    const zip = await openZipFile(temp)
    let fromApk: AppProtections
    try {
      fromApk = await detectZipProtections(zip)
    } finally {
      await zip.close()
    }
    const merged = mergeProtections(fromDump, fromApk)
    if (cacheFile) writeFileSync(cacheFile, JSON.stringify({ pkg, protections: merged }))
    return merged
  } catch {
    return fromDump
  } finally {
    rmSync(temp, { force: true })
  }
}
