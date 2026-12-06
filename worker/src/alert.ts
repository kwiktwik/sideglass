import { hmacHex } from './billing'
import { randomToken, safeEqual } from './crypto'
import type { AlertChannel, AlertRule, ChangeEvent, JsonChange } from './model'
import { releaseNote, type ReleaseRef } from './releases'
import type { Severity } from './severity'
import { maskChange, maskText } from './snapshots'
import { uiComparePath } from './ui-changes'

/** At most this many change lines in an alert, each value cut to MAX_VALUE characters. */
export const MAX_CHANGES = 10
export const MAX_VALUE = 200
/** Slack shows fewer lines than email and webhooks. */
export const SLACK_LINES = 5

/** One changed path, masked as the dashboard compare masks it. `old` null: added. `new` null: removed or gone. */
export interface AlertChangeLine {
  path: string
  old: string | null
  new: string | null
}

export interface AlertEventBody {
  id: string
  type: string
  severity: Severity
  subject: 'watch' | 'app' | 'test'
  subjectId: string
  name: string
  summary: string
  at: number
  url: string
  changes: AlertChangeLine[]
  /** Set when the change came within the release window of its app's release (a watch linked to an app). */
  release?: ReleaseRef
}

/** What every channel gets. `text` stays first, so a webhook receiver that read `{ text }` keeps working. */
export interface AlertEvent {
  text: string
  event: AlertEventBody
}

/** Build-diff types store removed items in `before` and added ones in `after` (recordVersionDiff). */
const LIST_TYPES = new Set(['endpoints', 'sdks', 'permissions', 'strings', 'secrets'])

function cut(text: string, max = MAX_VALUE): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

function cell(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return cut(maskText(value))
  const secret = value as { kind?: unknown; file?: unknown; masked?: unknown }
  // A secret finding: only its masked form, never the value it was found from.
  if (typeof secret.masked === 'string') return cut(maskText(`${String(secret.kind ?? 'secret')} in ${String(secret.file ?? '?')}: ${secret.masked}`))
  return cut(maskText(JSON.stringify(value) ?? ''))
}

function isJsonChanges(value: unknown): value is JsonChange[] {
  return Array.isArray(value) && value.every((item) => !!item && typeof item === 'object' && typeof (item as JsonChange).path === 'string')
}

/** The change lines of a stored change, masked and capped. */
export function alertLines(change: Pick<ChangeEvent, 'type' | 'before' | 'after'>): AlertChangeLine[] {
  const lines: AlertChangeLine[] = []
  const { before, after } = change
  if (isJsonChanges(before) && before.length) {
    for (const item of before.map(maskChange)) lines.push({ path: cut(item.path), old: cell(item.old), new: cell(item.new) })
  } else if (change.type === 'response' && Array.isArray(after)) {
    for (const line of after) if (typeof line === 'string') lines.push({ path: 'body', old: line.startsWith('- ') ? cell(line.slice(2)) : null, new: line.startsWith('+ ') ? cell(line.slice(2)) : line.startsWith('- ') ? null : cell(line) })
  } else if (change.type === 'ignore-suggestion' && Array.isArray(after)) {
    for (const path of after) if (typeof path === 'string') lines.push({ path: cut(path), old: null, new: null })
  } else if (change.type.startsWith('ui-') && Array.isArray(after)) {
    // A UI snapshot change keeps the diff's summary lines in `after` and the compare it came from in `before`.
    for (const line of after) if (typeof line === 'string') lines.push({ path: change.type, old: null, new: cell(line) })
  } else if (LIST_TYPES.has(change.type) && (Array.isArray(before) || Array.isArray(after))) {
    for (const item of Array.isArray(before) ? before : []) lines.push({ path: change.type, old: cell(item), new: null })
    for (const item of Array.isArray(after) ? after : []) lines.push({ path: change.type, old: null, new: cell(item) })
  } else if (before !== null || after !== null) {
    lines.push({ path: change.type, old: cell(before), new: cell(after) })
  }
  return lines.slice(0, MAX_CHANGES)
}

export function changeUrl(origin: string, change: Pick<ChangeEvent, 'id' | 'subject' | 'subjectId'> & Partial<Pick<ChangeEvent, 'type' | 'before'>>): string {
  // A UI snapshot change opens its compare on the app page's UI tab.
  const ui = change.subject === 'app' && change.type?.startsWith('ui-') ? uiComparePath(change.subjectId, change.before) : null
  if (ui) return `${origin}${ui}`
  const params = new URLSearchParams({ subject: change.subject, id: change.subjectId, open: change.id })
  return `${origin}/dashboard/changes?${params}`
}

/**
 * One alert for one change. `name` is the watch's name or the app's package. `release` is the release the
 * change came after (its `releaseChangeId`), with the app's package: the text then ends with it.
 */
export function buildAlert(origin: string, change: ChangeEvent, name: string, release?: ReleaseRef & { packageName: string }): AlertEvent {
  const after = release ? `, ${releaseNote(release.packageName, release.version, release.at, change.at)}` : ''
  return {
    text: `${change.summary} (${change.severity})${after}`,
    event: {
      id: change.id,
      type: change.type,
      severity: change.severity,
      subject: change.subject,
      subjectId: change.subjectId,
      name,
      summary: change.summary,
      at: change.at,
      url: changeUrl(origin, change),
      changes: alertLines(change),
      ...(release ? { release: { appId: release.appId, version: release.version, at: release.at } } : {}),
    },
  }
}

/** What the Test button sends: the same shape, `type: test`. */
export function testAlert(origin: string, channelId: string, at: number): AlertEvent {
  const text = 'Sideglass Cloud test. If you can read this, the channel works.'
  return { text, event: { id: `test_${at}`, type: 'test', severity: 'low', subject: 'test', subjectId: channelId, name: 'Sideglass Cloud', summary: text, at, url: `${origin}/dashboard/alerts`, changes: [] } }
}

function lineText(line: AlertChangeLine): string {
  if (line.old === null && line.new === null) return line.path
  if (line.old === null) return `+ ${line.path}: ${line.new}`
  if (line.new === null) return `- ${line.path}: ${line.old}`
  return `${line.path}: ${line.old} → ${line.new}`
}

/** Slack mrkdwn treats &, < and > as markup; a code fence inside a value would end the block. */
function slackSafe(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/```/g, '`​``')
}

/** A Slack incoming-webhook message: the text, a header, up to five change lines, and a button to the change. */
export function slackMessage(alert: AlertEvent) {
  const { event } = alert
  const lines = event.changes.slice(0, SLACK_LINES).map(lineText)
  const more = event.changes.length - lines.length
  return {
    text: alert.text,
    blocks: [
      { type: 'header', text: { type: 'plain_text', text: cut(`${event.name} · ${event.severity}`, 150) } },
      { type: 'section', text: { type: 'mrkdwn', text: slackSafe(event.summary) } },
      ...(lines.length ? [{ type: 'section', text: { type: 'mrkdwn', text: `\`\`\`${slackSafe(lines.join('\n'))}${more > 0 ? `\n…and ${more} more` : ''}\`\`\`` } }] : []),
      { type: 'actions', elements: [{ type: 'button', text: { type: 'plain_text', text: event.type === 'test' ? 'Open alerts' : 'Open the change' }, url: event.url }] },
    ],
  }
}

/** An alert email: the name and summary as the subject, up to ten change lines and the link. */
export function emailMessage(alert: AlertEvent): { subject: string; text: string } {
  const { event } = alert
  const subject = cut(event.summary.startsWith(event.name) ? `${event.summary} (${event.severity})` : `${event.name}: ${event.summary} (${event.severity})`, 180)
  const lines = event.changes.map(lineText)
  return { subject, text: [alert.text, ...(lines.length ? ['', ...lines] : []), '', event.url].join('\n') }
}

/**
 * The channels a change goes to under a rule. High-severity changes go to `highChannelIds` when the
 * rule names any; the rest to `channelIds`; with neither, every channel. A named channel that was
 * removed is ignored, and a list left with none of its channels counts as not set.
 */
export function routeChannels(channels: AlertChannel[], rule: Pick<AlertRule, 'channelIds' | 'highChannelIds'> | undefined, severity: Severity): AlertChannel[] {
  const named = (ids: string[]) => channels.filter((channel) => ids.includes(channel.id))
  if (rule && severity === 'high') {
    const high = named(rule.highChannelIds)
    if (high.length) return high
  }
  const chosen = rule ? named(rule.channelIds) : []
  return chosen.length ? chosen : channels
}

/** A channel as a client may see it: everything but the signing secret, and whether it has one. */
export type PublicChannel = Omit<AlertChannel, 'secretCipher'> & { signed: boolean }

export function publicChannel(channel: AlertChannel): PublicChannel {
  const { secretCipher, ...rest } = channel
  return { ...rest, signed: !!secretCipher }
}

/** How far a receiver should let the timestamp be from its own clock before refusing the post. */
export const SIGNATURE_TOLERANCE_S = 300

export function newSigningSecret(): string {
  return `whsec_${randomToken(32)}`
}

/**
 * The headers a signed webhook post carries. The signature is HMAC-SHA256 of `<timestamp>.<body>`
 * with the channel's secret, hex, behind a `v1=` version tag. The timestamp is Unix seconds and is
 * part of what is signed, so an old post cannot be sent again with a new time.
 */
export async function signatureHeaders(secret: string, body: string, now: number): Promise<Record<string, string>> {
  const timestamp = String(Math.floor(now / 1000))
  return { 'x-sideglass-timestamp': timestamp, 'x-sideglass-signature': `v1=${await hmacHex(secret, `${timestamp}.${body}`)}` }
}

/** What a receiver does: the same HMAC over the raw body, compared in constant time, and a timestamp close to now. */
export async function verifySignature(secret: string, body: string, headers: { timestamp: string | null; signature: string | null }, now: number): Promise<boolean> {
  const seconds = Number(headers.timestamp)
  if (!headers.timestamp || !headers.signature || !Number.isFinite(seconds)) return false
  if (Math.abs(now / 1000 - seconds) > SIGNATURE_TOLERANCE_S) return false
  return safeEqual(headers.signature, `v1=${await hmacHex(secret, `${headers.timestamp}.${body}`)}`)
}
