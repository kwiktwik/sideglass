import type { TimelineEntry } from './api'

/**
 * An app timeline page as the App screen draws it: a release is a full-width marker with the changes that
 * came after it underneath; everything else is a row of its own. Newest first, as the worker sends it.
 * Pure, so it is tested without a browser.
 */
export type TimelineBlock = { kind: 'release'; release: TimelineEntry; under: TimelineEntry[] } | { kind: 'change'; change: TimelineEntry }

export function timelineBlocks(entries: TimelineEntry[]): TimelineBlock[] {
  const releases = new Set(entries.filter(isRelease).map((entry) => entry.id))
  const under = new Map<string, TimelineEntry[]>()
  for (const entry of entries) {
    if (entry.releaseChangeId && releases.has(entry.releaseChangeId)) under.set(entry.releaseChangeId, [...(under.get(entry.releaseChangeId) ?? []), entry])
  }
  const blocks: TimelineBlock[] = []
  for (const entry of entries) {
    if (isRelease(entry)) blocks.push({ kind: 'release', release: entry, under: under.get(entry.id) ?? [] })
    else if (!(entry.releaseChangeId && releases.has(entry.releaseChangeId))) blocks.push({ kind: 'change', change: entry })
  }
  return blocks
}

/** A listing `version` change is a release. */
export function isRelease(entry: TimelineEntry): boolean {
  return entry.subject === 'app' && entry.type === 'version'
}

/** The version a release moved to. */
export function releasedVersion(entry: TimelineEntry): string {
  return typeof entry.after === 'string' && entry.after.trim() ? entry.after.trim() : 'the new version'
}
