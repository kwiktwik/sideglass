import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { UPSELLS, type Settings, type UpsellId, type Upstream } from '../shared'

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
      upsellsDismissed: readUpsells(parsed.upsellsDismissed),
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

/** Never show this upgrade prompt again. Unknown ids are ignored. Returns the saved list. */
export function dismissUpsell(file: string, id: unknown): UpsellId[] {
  const saved = loadSettings(file)
  const list = saved.upsellsDismissed ?? []
  if (!(UPSELLS as readonly unknown[]).includes(id) || list.includes(id as UpsellId)) return list
  const next = [...list, id as UpsellId]
  saveSettings(file, { ...saved, upsellsDismissed: next })
  return next
}

function readUpsells(value: unknown): UpsellId[] | undefined {
  if (!Array.isArray(value)) return undefined
  const ids = UPSELLS.filter((id) => value.includes(id))
  return ids.length ? ids : undefined
}

function readUpstream(value: unknown): Upstream | undefined {
  if (!value || typeof value !== 'object') return undefined
  const v = value as Record<string, unknown>
  if (v.kind === 'ssh' && typeof v.target === 'string') return { kind: 'ssh', target: v.target }
  if (v.kind === 'proxy' && typeof v.url === 'string') return { kind: 'proxy', url: v.url }
  return undefined
}
