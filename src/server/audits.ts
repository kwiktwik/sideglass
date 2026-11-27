import { execFile } from 'node:child_process'
import { createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { join, relative, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { auditPage } from './pages'
import { FILE_ID, newId, safeName } from './slot'

const run = promisify(execFile)

export interface AuditSummary {
  id: string
  name: string
  uploadedAt: number
  bytes: number
  requests?: number
}

/** Every file under `dir`, as relative paths with forward slashes. */
function walk(dir: string, root = dir): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) return walk(full, root)
    return entry.isFile() ? [relative(root, full).split(sep).join('/')] : []
  })
}

/**
 * Python's zipfile, member by member. It keeps every name inside `into` (drops `..` and leading `/`)
 * and never makes a link; members marked as symlinks are skipped instead of written as text.
 * Not `unzip`: it restores symlink members, and a later member can be written through one.
 */
const EXTRACT = `import os, stat, sys, zipfile
src, into = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(src) as z:
    for info in z.infolist():
        if stat.S_ISLNK(info.external_attr >> 16):
            continue
        z.extract(info, into)
`

/** Delete anything under `dir` that is neither a plain file nor a folder (links, fifos, devices). */
export function keepRegular(dir: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) keepRegular(full)
    else if (!entry.isFile()) rmSync(full, { force: true })
  }
}

async function extract(zip: string, into: string): Promise<void> {
  mkdirSync(into, { recursive: true })
  try {
    await run('python3', ['-I', '-c', EXTRACT, zip, into], { timeout: 10 * 60_000 })
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === 'ENOENT'
    throw new Error(missing ? 'The lab needs python3 to unzip uploads' : `Could not unzip the upload: ${(error as Error).message}`)
  }
  keepRegular(into)
}

/** Captures uploaded by Sideglass Audit phones: <dir>/<id>/upload.zip, files/, meta.json. */
export class Audits {
  constructor(private readonly dir: string) {
    mkdirSync(dir, { recursive: true })
  }

  async receive(req: IncomingMessage, name: string, maxBytes = 4 * 1024 ** 3): Promise<AuditSummary> {
    const id = newId()
    const folder = join(this.dir, id)
    mkdirSync(folder)
    const zip = join(folder, 'upload.zip')
    try {
      let seen = 0
      req.on('data', (chunk: Buffer) => {
        seen += chunk.length
        if (seen > maxBytes) req.destroy(new Error('Upload too large'))
      })
      await pipeline(req, createWriteStream(zip))
      await extract(zip, join(folder, 'files'))
      const summary: AuditSummary = { id, name: safeName(name), uploadedAt: Date.now(), bytes: statSync(zip).size }
      const har = walk(join(folder, 'files')).find((f) => f.toLowerCase().endsWith('.har'))
      if (har) summary.requests = this.harEntries(join(folder, 'files', har))?.length
      writeFileSync(join(folder, 'meta.json'), JSON.stringify(summary))
      return summary
    } catch (error) {
      rmSync(folder, { recursive: true, force: true })
      throw error
    }
  }

  private harEntries(file: string): { request?: { url?: string } }[] | null {
    try {
      if (statSync(file).size > 300 * 1024 ** 2) return null
      const har = JSON.parse(readFileSync(file, 'utf8')) as { log?: { entries?: { request?: { url?: string } }[] } }
      return har.log?.entries ?? null
    } catch {
      return null
    }
  }

  list(): AuditSummary[] {
    return readdirSync(this.dir)
      .filter((id) => FILE_ID.test(id))
      .flatMap((id) => {
        try {
          return [JSON.parse(readFileSync(join(this.dir, id, 'meta.json'), 'utf8')) as AuditSummary]
        } catch {
          return []
        }
      })
      .sort((a, b) => b.uploadedAt - a.uploadedAt)
  }

  /** A plain file of one upload whose real path stays in that upload's files/, or null. */
  file(id: string, rel: string): string | null {
    if (!FILE_ID.test(id)) return null
    const root = resolve(this.dir, id, 'files')
    const full = resolve(root, rel)
    if (!full.startsWith(root + sep)) return null
    try {
      if (!lstatSync(full).isFile()) return null
      return realpathSync(full).startsWith(realpathSync(root) + sep) ? full : null
    } catch {
      return null
    }
  }

  page(id: string): string {
    const summary = this.list().find((a) => a.id === id)
    if (!summary) return '<!doctype html><p>No such upload.</p>'
    const root = join(this.dir, id, 'files')
    const files = existsSync(root) ? walk(root) : []
    const counts = new Map<string, number>()
    const har = files.find((f) => f.toLowerCase().endsWith('.har'))
    for (const entry of har ? (this.harEntries(join(root, har)) ?? []) : []) {
      try {
        const host = new URL(entry.request?.url ?? '').host
        counts.set(host, (counts.get(host) ?? 0) + 1)
      } catch {
        // Not a URL.
      }
    }
    return auditPage(summary, files, [...counts].sort((a, b) => b[1] - a[1]).slice(0, 30))
  }
}
