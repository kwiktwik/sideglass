/**
 * Picks the desktop installers out of the GitHub Releases list, for the download buttons.
 * The repository also publishes the Android Audit app (`android-v*` tags), and GitHub can mark
 * that one "Latest", so `releases/latest` is not enough: only `v*` tags with a desktop installer count.
 */

export interface GhAsset {
  name: string
  browser_download_url: string
  size: number
}

export interface GhRelease {
  tag_name: string
  draft: boolean
  prerelease: boolean
  published_at: string | null
  html_url: string
  assets: GhAsset[]
}

export const TARGETS = ['mac-arm64', 'mac-x64', 'windows', 'linux-appimage', 'linux-deb'] as const
export type Target = (typeof TARGETS)[number]

export interface Download {
  name: string
  url: string
  size: number
}

export interface DesktopRelease {
  version: string
  tag: string
  url: string
  publishedAt: string | null
  downloads: Partial<Record<Target, Download>>
}

const arm = /(arm64|aarch64)/i

/** Which download button an asset belongs to, or null (zips, blockmaps, latest*.yml, arm Linux…). */
export function targetOf(name: string): Target | null {
  const lower = name.toLowerCase()
  if (lower.endsWith('.dmg')) return arm.test(lower) ? 'mac-arm64' : 'mac-x64'
  if (lower.endsWith('.exe')) return arm.test(lower) ? null : 'windows'
  if (lower.endsWith('.appimage')) return arm.test(lower) ? null : 'linux-appimage'
  if (lower.endsWith('.deb')) return arm.test(lower) ? null : 'linux-deb'
  return null
}

export function desktopDownloads(assets: GhAsset[]): Partial<Record<Target, Download>> {
  const out: Partial<Record<Target, Download>> = {}
  for (const asset of assets) {
    const target = targetOf(asset.name)
    if (!target || out[target]) continue
    out[target] = { name: asset.name, url: asset.browser_download_url, size: asset.size }
  }
  return out
}

/** The newest published `v*` release that has at least one desktop installer, or null. */
export function latestDesktop(releases: GhRelease[]): DesktopRelease | null {
  const candidates = releases
    .filter((r) => !r.draft && !r.prerelease && /^v\d/.test(r.tag_name))
    .sort((a, b) => (b.published_at ?? '').localeCompare(a.published_at ?? ''))
  for (const release of candidates) {
    const downloads = desktopDownloads(release.assets)
    if (Object.keys(downloads).length === 0) continue
    return {
      version: release.tag_name.replace(/^v/, ''),
      tag: release.tag_name,
      url: release.html_url,
      publishedAt: release.published_at,
      downloads,
    }
  }
  return null
}
