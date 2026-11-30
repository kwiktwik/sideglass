import type { Settings, Upstream } from '../shared'
import { GEO_COUNTRIES, geoCountry } from '../shared-geo'

/**
 * `user@host`, `host`, `user@host:2222`, a ~/.ssh/config alias (underscores allowed),
 * or a bracketed IPv6 address. Rejects anything that could reach ssh as an option.
 */
export function parseSshTarget(input: string): { target: string; port?: number } | null {
  const text = input.trim().replace(/^ssh:\/\//i, '').replace(/\/+$/, '')
  if (!text || /\s/.test(text) || text.startsWith('-')) return null
  let user = ''
  let hostport = text
  const at = text.lastIndexOf('@')
  if (at !== -1) {
    user = text.slice(0, at)
    hostport = text.slice(at + 1)
    if (!user || !/^[A-Za-z0-9._-]+$/.test(user)) return null
  }
  const bracket = /^(\[[0-9A-Fa-f:.]+\])(?::(\d{1,5}))?$/.exec(hostport)
  const plain = bracket ? null : /^([A-Za-z0-9._-]+)(?::(\d{1,5}))?$/.exec(hostport)
  const host = bracket?.[1] ?? plain?.[1]
  const portText = bracket?.[2] ?? plain?.[2]
  if (!host) return null
  const port = portText ? Number(portText) : undefined
  if (port !== undefined && (port < 1 || port > 65535)) return null
  return { target: user ? `${user}@${host}` : host, port }
}

/** A proxy URL Sideglass can forward through. socks5h resolves names on the far side. */
export function parseProxyUrl(input: string): string | null {
  try {
    const url = new URL(input.trim())
    if (!['socks5:', 'socks5h:', 'socks4:', 'socks:', 'http:', 'https:'].includes(url.protocol)) return null
    if (!url.hostname || !url.port) return null
    return url.toString().replace(/\/$/, '')
  } catch {
    return null
  }
}

/** Why a saved setting cannot be used, or null when it can. */
export function upstreamProblem(upstream: Upstream | undefined, geoExits?: Record<string, string>): string | null {
  if (!upstream || upstream.kind === 'direct') return null
  if (upstream.kind === 'geo') {
    const code = geoCountry(upstream.country)
    if (!code) return 'Pick a country from the list.'
    // Only the lab or desktop knows its catalog; the settings form checks the code alone.
    return geoExits && !geoExits[code] ? `There is no exit in ${GEO_COUNTRIES[code]} set up on this computer.` : null
  }
  if (upstream.kind === 'ssh') return parseSshTarget(upstream.target) ? null : 'Enter the computer as user@host or user@host:port.'
  return parseProxyUrl(upstream.url) ? null : 'Enter a proxy URL with a host and port, such as socks5h://127.0.0.1:1080 or http://host:3128.'
}

/**
 * The settings to store for a network-exit change. An unusable value is not stored:
 * the previous exit stays in place and `error` is the message to show.
 */
export function settingsWithUpstream(saved: Settings, next: Upstream, geoExits?: Record<string, string>): { settings: Settings } | { error: string } {
  const problem = upstreamProblem(next, geoExits)
  if (problem) return { error: problem }
  return { settings: { ...saved, upstream: next.kind === 'direct' ? undefined : next } }
}

/** The useful line of ssh's stderr, in words a user can act on. */
export function sshReason(stderr: string): string | null {
  const text = stderr.trim()
  if (!text) return null
  if (/ENOENT/i.test(text)) return 'Could not start ssh. Is OpenSSH installed and on PATH?'
  if (/Permission denied/i.test(text))
    return 'The computer refused the login. Sideglass needs key-based SSH login (ssh-copy-id user@host).'
  if (/Could not resolve hostname/i.test(text)) return 'Host name not found.'
  if (/Connection refused/i.test(text)) return 'Connection refused: is SSH running on it?'
  if (/No route to host/i.test(text)) return 'No route to host: is the computer online and reachable from here?'
  if (/timed out/i.test(text)) return 'Connection timed out: is the computer online and reachable from here?'
  if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(text))
    return 'Its host key changed. Check ~/.ssh/known_hosts.'
  if (/forwarding failed|Address already in use/i.test(text)) return 'Could not open the local tunnel port.'
  const last = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !/^warning:/i.test(line))
    .pop()
  return last ? `${last.replace(/\.$/, '')}.` : null
}
