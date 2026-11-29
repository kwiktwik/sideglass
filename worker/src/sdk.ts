import defaults from '../data/sdk-fingerprints.json'
import type { SdkRule } from './model'

/** Shipped with the server. An admin update replaces it at runtime; the file is only the seed. */
export const DEFAULT_FINGERPRINTS = defaults as SdkRule[]

export function matchSdks(rules: SdkRule[], hosts: string[], packageHits: string[]): string[] {
  const found: string[] = []
  for (const rule of rules) {
    const hostHit = hosts.some((host) => rule.hosts.some((needle) => host === needle || host.endsWith(`.${needle}`)))
    const pkgHit = packageHits.some((hit) => rule.packages.some((prefix) => hit.includes(prefix)))
    if (hostHit || pkgHit) found.push(rule.name)
  }
  return found.sort()
}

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
