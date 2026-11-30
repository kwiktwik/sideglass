import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Settings, Upstream } from '../shared'
import { geoCountry } from '../shared-geo'

/** The user's choices, kept as JSON in the app's data folder. Missing `phone` means "ask". */
export function loadSettings(file: string): Settings {
  if (!existsSync(file)) return {}
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Settings
    return {
      phone: parsed.phone === 'virtual' || parsed.phone === 'usb' ? parsed.phone : undefined,
      usbSerial: typeof parsed.usbSerial === 'string' && parsed.usbSerial ? parsed.usbSerial : undefined,
      upstream: readUpstream(parsed.upstream),
      analytics: parsed.analytics === 'on' || parsed.analytics === 'off' ? parsed.analytics : undefined,
      crashReports: parsed.crashReports === 'on' || parsed.crashReports === 'off' ? parsed.crashReports : undefined,
    }
  } catch {
    return {}
  }
}

export function saveSettings(file: string, settings: Settings): Settings {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(settings, null, 2))
  return settings
}

function readUpstream(value: unknown): Upstream | undefined {
  if (!value || typeof value !== 'object') return undefined
  const v = value as Record<string, unknown>
  if (v.kind === 'ssh' && typeof v.target === 'string') return { kind: 'ssh', target: v.target }
  if (v.kind === 'proxy' && typeof v.url === 'string') return { kind: 'proxy', url: v.url }
  if (v.kind === 'geo' && geoCountry(v.country)) return { kind: 'geo', country: geoCountry(v.country)! }
  return undefined
}
