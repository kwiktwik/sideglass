import { templatePath } from '../../src/main/url-template'
import type { UiSnapshot, UiSnapshotCall, UiSnapshotDiff } from '../../src/main/ui-snapshot'

/**
 * UI snapshots on the cloud side (KWIK-1295): which change events a diff records, which linked watch a
 * screen's call belongs to, and what kind of image an upload is. The diff itself is `diffUiSnapshots` in
 * src/main/ui-snapshot.ts, shared with the desktop. Pure, so it is tested without the store.
 */

/** The change types a UI snapshot upload records on its app, in the order they are recorded. */
export const UI_TYPES = ['ui-flow-broken', 'ui-screens', 'ui-layout', 'ui-navigation', 'ui-notifications', 'ui-text'] as const
export type UiType = (typeof UI_TYPES)[number]

/** Kept on a UI change (`before`), so the feed and the timeline link straight to this compare. */
export interface UiCompareRef {
  from: string
  to: string
  flow: string
  fromVersion: string
  toVersion: string
}

export interface UiChange {
  type: UiType
  /** The diff's own summary lines for this kind, newest wording from ui-snapshot.ts. Never empty. */
  lines: string[]
}

/** A move between screens, as an alert line. */
const move = (sign: 'added' | 'removed', edge: string) => `Move ${sign}: ${edge}`

/**
 * One change per kind that has findings, each with the summary lines that belong to it. `ui-flow-broken` is
 * only for a previous run that was complete and a new one that is not. Calls a changed screen gained or
 * lost go with `ui-layout`: they make the screen changed, and the alert says which call.
 */
export function uiChanges(before: Pick<UiSnapshot, 'complete'>, after: Pick<UiSnapshot, 'complete'>, diff: UiSnapshotDiff): UiChange[] {
  const out: UiChange[] = []
  const pick = (test: (line: string) => boolean) => diff.summary.filter(test)
  const add = (type: UiType, lines: string[]) => {
    if (lines.length) out.push({ type, lines })
  }
  if (before.complete && !after.complete) {
    const step = diff.failedSteps.after
    const lines = pick((line) => line.startsWith('The flow broke'))
    add('ui-flow-broken', lines.length ? lines : [`The flow broke in the new version${step ? ` at step ${step.index} (${step.do})` : ''}.`])
  }
  if (diff.screens.added.length || diff.screens.removed.length) add('ui-screens', pick((line) => /^\d+ screens? (added|removed): /.test(line)))
  add('ui-layout', pick((line) => line.includes(' changed layout: ') || line.includes(' now calls ') || line.includes(' no longer calls ') || line.includes(' changed response shape.')))
  if (diff.edges.added.length || diff.edges.removed.length) {
    add('ui-navigation', [...pick((line) => line.startsWith('Navigation changed: ')), ...diff.edges.added.map((edge) => move('added', edge)), ...diff.edges.removed.map((edge) => move('removed', edge))])
  }
  add('ui-notifications', pick((line) => line.startsWith('New notifications: ') || line.startsWith('Notifications gone: ')))
  // Volatile texts never reach textChanges, so they never make a text change.
  add('ui-text', pick((line) => line.includes(' text changed from ')))
  return out
}

/** "com.example.shop 4.13.1: 1 screen added: Pay later. (and 2 more)": the change's summary and the alert's text. */
export function uiSummary(packageName: string, version: string, lines: string[]): string {
  const more = lines.length > 1 ? ` (and ${lines.length - 1} more)` : ''
  return `${packageName} ${version}: ${lines[0]}${more}`
}

/**
 * True when a screen's call is the watch's request: the same method, host and path template, compared as
 * the desktop compares calls (templatePath).
 */
export function watchMatchesCall(watch: { method: string; host: string; url: string }, call: UiSnapshotCall): boolean {
  if (watch.method.toUpperCase() !== call.method.toUpperCase() || watch.host.toLowerCase() !== call.host.toLowerCase()) return false
  let pathname: string
  try {
    pathname = new URL(watch.url).pathname || '/'
  } catch {
    return false
  }
  return templatePath(pathname) === templatePath(call.template)
}

/** Screenshot bytes the runner uploads: PNG, JPEG or WebP by their first bytes, never by the header the client sent. */
export function imageType(bytes: Uint8Array): 'image/png' | 'image/jpeg' | 'image/webp' | null {
  const at = (offset: number, ...values: number[]) => values.every((value, index) => bytes[offset + index] === value)
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png'
  if (at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg'
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return 'image/webp'
  return null
}

/** The R2 key of a UI snapshot's body. */
export function uiSnapshotKey(workspaceId: string, id: string): string {
  return `ui/${workspaceId}/snapshots/${id}.json`
}

/** The R2 key of the pointer to a flow's CI baseline (P4-26). It names a snapshot, so the pointer holds no app data. */
export function ciBaselineKey(workspaceId: string, packageName: string, flowName: string): string {
  return `ui/${workspaceId}/baselines/${encodeURIComponent(packageName)}/${encodeURIComponent(flowName)}`
}

/** The R2 key of a screenshot: one object per picture per workspace. */
export function uiShotKey(workspaceId: string, sha256: string): string {
  return `ui/${workspaceId}/shots/${sha256}`
}

/** The app page's UI tab on one compare, or null when `ref` is not a UiCompareRef. */
export function uiComparePath(appId: string, ref: unknown): string | null {
  const value = (ref ?? {}) as Partial<UiCompareRef>
  if (typeof value.from !== 'string' || typeof value.to !== 'string' || typeof value.flow !== 'string') return null
  const params = new URLSearchParams({ tab: 'ui', flow: value.flow, from: value.from, to: value.to })
  return `/dashboard/apps/${encodeURIComponent(appId)}?${params}`
}
