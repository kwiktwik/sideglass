import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ApkFacts } from './apk-facts'
import { maskSecret } from './version-diff'

/** A version of an app whose facts were kept, so it can be diffed after the phone has moved on. */
export interface SavedVersion {
  id: string
  packageName: string
  version: string
  versionCode: string
  /** `installed` (pulled from the phone) or the APK file names it was read from. */
  source: string
  savedAt: number
}

interface Stored {
  meta: SavedVersion
  facts: ApkFacts
}

const ID = /^[\w.-]{1,160}$/

/**
 * Saved version facts, one JSON file each under `<dataDir>/versions`. Secrets are masked before
 * they are written, so a snapshot (and any diff made from it) never holds a raw key.
 */
export class VersionStore {
  constructor(private readonly dir: string) {}

  private file(id: string): string {
    if (!ID.test(id)) throw new Error(`Invalid saved version: ${id}`)
    return join(this.dir, `${id}.json`)
  }

  list(packageName?: string): SavedVersion[] {
    if (!existsSync(this.dir)) return []
    const out: SavedVersion[] = []
    for (const name of readdirSync(this.dir)) {
      if (!name.endsWith('.json')) continue
      try {
        const stored = JSON.parse(readFileSync(join(this.dir, name), 'utf8')) as Stored
        if (!packageName || stored.meta.packageName === packageName) out.push(stored.meta)
      } catch {
        // A broken file is skipped, not fatal: the other versions still list.
      }
    }
    return out.sort((a, b) => b.savedAt - a.savedAt)
  }

  save(facts: ApkFacts, source: string, now = Date.now()): SavedVersion {
    const packageName = facts.packageName || 'unknown'
    const versionCode = facts.versionCode ?? ''
    const stem = `${packageName}-${versionCode || facts.version || 'v'}`.replace(/[^\w.-]/g, '_').slice(0, 120)
    const meta: SavedVersion = { id: `${stem}-${now.toString(36)}`, packageName, version: facts.version || '?', versionCode, source, savedAt: now }
    const masked: ApkFacts = { ...facts, secrets: facts.secrets.map((secret) => ({ ...secret, value: secret.value.includes('•') ? secret.value : maskSecret(secret.value) })) }
    mkdirSync(this.dir, { recursive: true })
    const target = this.file(meta.id)
    writeFileSync(`${target}.part`, JSON.stringify({ meta, facts: masked } satisfies Stored))
    renameSync(`${target}.part`, target)
    return meta
  }

  load(id: string): Stored {
    const file = this.file(id)
    if (!existsSync(file)) throw new Error(`No saved version ${id}. Call list_versions.`)
    return JSON.parse(readFileSync(file, 'utf8')) as Stored
  }

  remove(id: string): void {
    rmSync(this.file(id), { force: true })
  }
}
