import { PdfDocument, type Logo, type Rgb } from './pdf'
import { countBySeverity, SEVERITIES, type Finding, type Report, type Severity } from './reports'

/** Markdown and PDF for a report (P4-23). Both read the same Report, so they cannot disagree. */

/** The Team plan's own logo and client name on the PDF. Other plans get Sideglass's plain header. */
export interface Branding {
  clientName?: string
  logo?: Logo
}

/** Branding is a Team feature. Returns what may be applied, or throws a sentence saying why not. */
export function brandingFor(plan: string, branding: Branding | undefined): Branding | undefined {
  if (!branding || (!branding.clientName && !branding.logo)) return undefined
  if (plan !== 'team') throw new Error('A logo and client name on reports are part of the Team plan.')
  return branding
}

const SEVERITY_TEXT: Record<Severity, string> = { high: 'High', medium: 'Medium', low: 'Low', info: 'Info' }
const SEVERITY_COLOR: Record<Severity, Rgb> = { high: [0.78, 0.15, 0.15], medium: [0.85, 0.47, 0.02], low: [0.15, 0.4, 0.75], info: [0.42, 0.45, 0.5] }

const SUMMARY_NOTE = 'Summary written by an AI from the findings below. The findings are the report; the summary adds none.'

function cell(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').replace(/\|/g, '\\|')
}

function counts(report: Report): string {
  const c = countBySeverity(report)
  return SEVERITIES.map((s) => `${c[s]} ${SEVERITY_TEXT[s].toLowerCase()}`).join(', ')
}

export function reportMarkdown(report: Report, branding?: Branding): string {
  const lines: string[] = []
  lines.push(`# ${report.title}${branding?.clientName ? `: ${branding.clientName}` : ''}`, '')
  lines.push(`App: \`${report.app}\`  `, `Generated: ${report.generatedAt}  `)
  lines.push(`Based on: ${report.basis.requests} captured request${report.basis.requests === 1 ? '' : 's'}${report.basis.apk ? ` and ${report.basis.apk}` : ''}`, '')
  if (report.summary) lines.push('## Summary', '', report.summary.replace(/\r?\n/g, '\n'), '', `_${SUMMARY_NOTE}_`, '')
  lines.push(`## Findings (${report.findings.length}: ${counts(report)})`, '')
  if (!report.findings.length) lines.push('Nothing found in the evidence this report was built from.', '')
  for (const f of report.findings) {
    lines.push(`### ${f.id} [${SEVERITY_TEXT[f.severity]}] ${f.title}`, '', f.detail, '', `**Fix:** ${f.fix}`, '')
    if (f.evidence.length) {
      lines.push('Evidence:')
      for (const e of f.evidence) lines.push(`- ${e.kind === 'request' ? `request \`${e.ref}\`` : `APK \`${e.ref}\``}: ${cell(e.note)}`)
      lines.push('')
    }
  }
  if (report.hosts) {
    const third = report.hosts.filter((h) => h.party === 'third')
    lines.push(`## Third-party hosts (${third.length} of ${report.hosts.length})`, '')
    if (third.length) {
      lines.push('| Host | SDK | Requests | Request ids |', '|---|---|---|---|')
      for (const h of third) lines.push(`| ${cell(h.host)} | ${h.sdk ? cell(h.sdk) : 'not identified'} | ${h.requests} | ${h.requestIds.map((id) => `\`${id}\``).join(' ')} |`)
    } else lines.push('The capture contacted no third-party host.')
    const own = report.hosts.filter((h) => h.party === 'first')
    if (own.length) lines.push('', `The app's own hosts: ${own.map((h) => `${h.host} (${h.requests})`).join(', ')}.`)
    lines.push('')
  }
  if (report.pinnedHosts?.length) lines.push('## Hosts that refused the Sideglass certificate (pinned)', '', report.pinnedHosts.join(', '), '')
  return lines.join('\n').trimEnd() + '\n'
}

/** A PDF a client can read: plain sentences first, severity badges, the fix under each finding, technical detail in grey. */
export function reportPdf(report: Report, branding?: Branding): Buffer {
  const doc = new PdfDocument(`${report.title} - ${report.app}`, branding?.logo)
  doc.placeLogo()
  doc.text(report.title, { size: 22, bold: true, gap: 2 })
  if (branding?.clientName) doc.text(`Prepared for ${branding.clientName}`, { size: 13, color: [0.25, 0.27, 0.3], gap: 2 })
  doc.text(`App ${report.app}   |   ${report.generatedAt.slice(0, 10)}`, { size: 10, color: [0.42, 0.45, 0.5] })
  doc.text(`Based on ${report.basis.requests} captured request${report.basis.requests === 1 ? '' : 's'}${report.basis.apk ? ` and ${report.basis.apk}` : ''}.`, { size: 10, color: [0.42, 0.45, 0.5] })
  doc.rule()
  if (report.summary) {
    doc.text('Summary', { size: 14, bold: true, gap: 3 })
    doc.text(report.summary, { gap: 3 })
    doc.text(SUMMARY_NOTE, { size: 8.5, color: [0.42, 0.45, 0.5], gap: 6 })
  }
  const c = countBySeverity(report)
  doc.text(`${report.findings.length} finding${report.findings.length === 1 ? '' : 's'}: ${SEVERITIES.map((s) => `${c[s]} ${SEVERITY_TEXT[s].toLowerCase()}`).join(', ')}`, { size: 12, bold: true, gap: 6 })
  if (!report.findings.length) doc.text('Nothing was found in the evidence this report was built from.')
  for (const f of report.findings) writeFinding(doc, f)
  if (report.hosts) {
    doc.space(6)
    doc.text('Who the app talks to', { size: 14, bold: true, gap: 3 })
    for (const h of report.hosts) {
      doc.text(`${h.party === 'third' ? 'Third party' : 'Own server'}: ${h.host}${h.sdk ? ` (${h.sdk})` : ''} - ${h.requests} request${h.requests === 1 ? '' : 's'}`, { size: 9.5, indent: 8 })
    }
  }
  if (report.pinnedHosts?.length) {
    doc.space(6)
    doc.text('Hosts that pin their certificate (good)', { size: 12, bold: true, gap: 2 })
    doc.text(report.pinnedHosts.join(', '), { size: 9.5, indent: 8 })
  }
  return doc.build()
}

function writeFinding(doc: PdfDocument, f: Finding): void {
  doc.space(6)
  doc.badge(`${SEVERITY_TEXT[f.severity].toUpperCase()}  ${f.id}`, SEVERITY_COLOR[f.severity])
  doc.text(f.title, { size: 11.5, bold: true, gap: 2 })
  doc.text(`Fix: ${f.fix}`, { gap: 2 })
  doc.text(f.detail, { size: 9, color: [0.38, 0.4, 0.44], gap: 1 })
  if (f.evidence.length) {
    doc.text(`Evidence: ${f.evidence.map((e) => `${e.kind === 'request' ? 'request' : 'APK'} ${e.ref} (${e.note})`).join('; ')}`, { size: 8.5, color: [0.5, 0.52, 0.56] })
  }
  doc.rule()
}

export function reportName(report: Report): string {
  return `${report.kind}-report-${report.app.replace(/[^A-Za-z0-9._-]+/g, '_')}`
}
