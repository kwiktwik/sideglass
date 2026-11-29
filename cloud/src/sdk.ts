import type { SdkRule } from './model'

/**
 * Shipped with the desktop app and the server (src/main/sdk-fingerprints.json). An admin update
 * replaces it at runtime; the file is only the seed. Matching is shared with the version diff.
 */
export { DEFAULT_FINGERPRINTS, matchSdks } from '../../src/main/version-diff'

export function validFingerprints(input: unknown): SdkRule[] {
  if (!Array.isArray(input)) throw new Error('The fingerprint list must be a JSON array.')
  return input.map((item) => {
    const rule = item as Partial<SdkRule>
    if (!rule || typeof rule.name !== 'string' || !rule.name.trim()) throw new Error('Each fingerprint needs a name.')
    const packages = Array.isArray(rule.packages) ? rule.packages.filter((p): p is string => typeof p === 'string' && p.length > 0) : []
    const hosts = Array.isArray(rule.hosts) ? rule.hosts.filter((p): p is string => typeof p === 'string' && p.length > 0) : []
    if (!packages.length && !hosts.length) throw new Error(`${rule.name} needs a package prefix or a host.`)
    return { name: rule.name.trim(), packages, hosts }
  })
}
