import type { FeedChange, UiComparison, UiSnapshotRow } from './api'
import { appPath } from './routes'

/**
 * The app page's UI tab (KWIK-1295), the parts that need no browser: which flow and which two runs it shows,
 * how the screens group, and where a UI change in the feed links to.
 */

/** Flows by their newest run first. */
export function flowsOf(rows: UiSnapshotRow[]): string[] {
  return [...new Set(rows.map((row) => row.flowName))]
}

/**
 * The flow and the two runs to compare: the asked ones when they are runs of that flow, otherwise the previous
 * and the latest run (the latest against itself when there is only one). `rows` are newest first.
 */
export function pickPair(rows: UiSnapshotRow[], asked: { flow: string; from: string; to: string }): { flow: string; runs: UiSnapshotRow[]; from: string; to: string } | null {
  const flows = flowsOf(rows)
  if (!flows.length) return null
  const flow = flows.includes(asked.flow) ? asked.flow : flows[0]
  const runs = rows.filter((row) => row.flowName === flow)
  const has = (id: string) => runs.some((row) => row.id === id)
  const to = runs.find((row) => row.id === asked.to) ?? runs[0]
  const previous = runs.find((row) => row.id !== to.id && row.capturedAt <= to.capturedAt) ?? runs.find((row) => row.id !== to.id) ?? to
  return { flow, runs, from: has(asked.from) ? asked.from : previous.id, to: to.id }
}

/** "2 added, 1 removed, 4 changed, 11 the same". */
export function screenCounts(comparison: UiComparison): { added: number; removed: number; changed: number; same: number } {
  const { screens } = comparison.diff
  return { added: screens.added.length, removed: screens.removed.length, changed: screens.changed.length, same: screens.unchanged }
}

/** The newer run's screens that are neither added nor changed: the Same group. */
export function sameScreens(comparison: UiComparison) {
  const moved = new Set([...comparison.diff.screens.added.map((screen) => screen.id), ...comparison.diff.screens.changed.map((change) => change.after.id)])
  const limit = comparison.diff.comparedUpToStep
  return comparison.to.screens.filter((screen) => !moved.has(screen.id) && (limit === null || screen.step <= limit))
}

/** A UI change in the feed or the timeline opens its compare on the app page; null for any other change. */
export function uiChangePath(change: Pick<FeedChange, 'subject' | 'subjectId' | 'type' | 'before'>): string | null {
  if (change.subject !== 'app' || !change.type.startsWith('ui-')) return null
  const ref = (change.before ?? {}) as { from?: unknown; to?: unknown; flow?: unknown }
  if (typeof ref.from !== 'string' || typeof ref.to !== 'string' || typeof ref.flow !== 'string') return null
  return `${appPath(change.subjectId, 'ui')}&${new URLSearchParams({ flow: ref.flow, from: ref.from, to: ref.to })}`
}
