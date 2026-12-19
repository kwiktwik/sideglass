import type { UiSnapshot, UiSnapshotCall } from './ui-snapshot'

/**
 * The CI regression check (P4-25, P4-26): a run of a named flow against a baseline run of it. Pure, so the CLI
 * (scripts/ci-check.mts) and the worker (worker/src/service.ts) judge a run the same way.
 *
 * A baseline call is one the baseline run made. It must still be made by the new run, and when both runs saw the
 * response, its shape (field names and types, never values) must be the same. A call only the new run makes is
 * reported, not failed: a new feature adds calls.
 */

export interface CiCheck {
  /** False when the exit code is 1. */
  ok: boolean
  /** Baseline calls the run did not make. */
  missing: string[]
  /** Calls both made whose response shape differs. */
  shapeChanged: { call: string; was: string; now: string }[]
  /** Calls only the run made. */
  added: string[]
  /** True when the run stopped early on a failed step: the flow did not get to every call. */
  incomplete: boolean
  baselineCalls: number
  runCalls: number
}

export const callKey = (call: UiSnapshotCall): string => `${call.method.toUpperCase()} ${call.host.toLowerCase()} ${call.template}`

/** Every distinct call of a run, by key, with its shape when the run recorded one. */
function callsOf(snapshot: UiSnapshot): Map<string, string | undefined> {
  const out = new Map<string, string | undefined>()
  for (const screen of snapshot.screens) {
    for (const call of screen.calls) {
      const key = callKey(call)
      // A call seen twice keeps the shape it has: one look without a body must not hide the other's.
      if (!out.has(key) || out.get(key) === undefined) out.set(key, call.shape)
    }
  }
  return out
}

export function checkRun(baseline: UiSnapshot, run: UiSnapshot): CiCheck {
  const was = callsOf(baseline)
  const now = callsOf(run)
  const missing = [...was.keys()].filter((key) => !now.has(key)).sort()
  const shapeChanged = [...was]
    .filter(([key, shape]) => shape !== undefined && now.get(key) !== undefined && now.get(key) !== shape)
    .map(([key, shape]) => ({ call: key, was: shape as string, now: now.get(key) as string }))
    .sort((a, b) => a.call.localeCompare(b.call))
  const added = [...now.keys()].filter((key) => !was.has(key)).sort()
  const incomplete = !run.complete
  return {
    ok: missing.length === 0 && shapeChanged.length === 0 && !incomplete,
    missing,
    shapeChanged,
    added,
    incomplete,
    baselineCalls: was.size,
    runCalls: now.size,
  }
}

export interface CiReport {
  check: CiCheck
  packageName: string
  flow: string
  versionName: string
  baselineVersion: string | null
  /** A link to the run in the dashboard. */
  runUrl: string
  /** True when this run was saved as the new baseline. */
  baselineUpdated: boolean
}

/** Marks the comment the action edits in place, so a pull request has one comment however often it runs. */
export const COMMENT_MARKER = '<!-- sideglass-ci -->'

const cell = (text: string) => `\`${text.replace(/`/g, "'")}\``

/** The pull-request comment: the verdict, the differences, and a link to the run. */
export function renderComment(report: CiReport): string {
  const { check } = report
  const lines = [COMMENT_MARKER, `### Sideglass: ${check.ok ? 'passed' : 'failed'} — ${report.flow}`, '']
  lines.push(`${report.packageName} ${report.versionName}${report.baselineVersion ? ` against baseline ${report.baselineVersion}` : ''}. ${check.runCalls} calls seen, ${check.baselineCalls} in the baseline.`)
  if (report.baselineUpdated) lines.push('', 'This run is now the baseline.')
  if (check.incomplete) lines.push('', '**The flow stopped early** on a failed step, so later calls were not made.')
  if (check.missing.length) lines.push('', `**Missing calls (${check.missing.length})**`, ...check.missing.map((key) => `- ${cell(key)}`))
  if (check.shapeChanged.length) {
    lines.push('', `**Response shape changed (${check.shapeChanged.length})**`)
    for (const item of check.shapeChanged) lines.push(`- ${cell(item.call)}: ${cell(item.was)} → ${cell(item.now)}`)
  }
  if (check.added.length) lines.push('', `New calls (${check.added.length}, not a failure)`, ...check.added.map((key) => `- ${cell(key)}`))
  if (check.ok && !check.added.length) lines.push('', 'No differences.')
  lines.push('', `[Open the run](${report.runUrl})`)
  return lines.join('\n')
}
