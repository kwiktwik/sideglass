// Works out which installer to offer first. Pure, so website/functions/_lib/os.test.ts can check it.

/**
 * @param {{ userAgent?: string, platform?: string, uaPlatform?: string, architecture?: string }} nav
 *   `uaPlatform` and `architecture` come from navigator.userAgentData (Chromium only).
 * @returns {{ os: 'mac' | 'windows' | 'linux' | 'other', target: string | null, archKnown: boolean }}
 *   `target` is a key of /api/release `downloads`. Every Mac browser reports "Intel Mac OS X", so
 *   unless Chromium tells us the architecture, a Mac gets Apple Silicon (every Mac sold since 2023)
 *   with `archKnown: false`, and the page offers Intel next to it.
 */
export function detectOS(nav) {
  const ua = nav.userAgent || ''
  const platform = `${nav.uaPlatform || ''} ${nav.platform || ''}`
  const arch = (nav.architecture || '').toLowerCase()
  if (/android|iphone|ipad|ipod/i.test(ua)) return { os: 'other', target: null, archKnown: true }
  if (/mac/i.test(platform) || /macintosh|mac os x/i.test(ua)) {
    if (arch === 'x86') return { os: 'mac', target: 'mac-x64', archKnown: true }
    if (arch === 'arm') return { os: 'mac', target: 'mac-arm64', archKnown: true }
    return { os: 'mac', target: 'mac-arm64', archKnown: false }
  }
  if (/win/i.test(platform) || /windows/i.test(ua)) return { os: 'windows', target: 'windows', archKnown: true }
  if (/linux|x11|cros/i.test(platform) || /linux|x11|cros/i.test(ua)) return { os: 'linux', target: 'linux-appimage', archKnown: true }
  return { os: 'other', target: null, archKnown: true }
}

/** "84 MB" */
export function formatSize(bytes) {
  if (!bytes) return ''
  return `${Math.round(bytes / 1e6)} MB`
}
