import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { deflateSync } from 'node:zlib'
import { findSecrets, scanApkSecrets } from './apk-secrets'
import { profileApks } from './app-profile'
import { PdfDocument, readImage, wrap } from './pdf'
import type { Exchange, TlsFailure } from './proxy'
import { brandingFor, reportMarkdown, reportPdf } from './report-export'
import { privacyReport, securityReport, summaryInput, withSummary, type Report } from './reports'
import { binaryManifest, dex, storedZip } from './test-apk'

let n = 0
function exchange(url: string, extra: Partial<Exchange> = {}): Exchange {
  const u = new URL(url)
  n++
  return {
    id: `ex-${n}`,
    startedAt: 1000 + n,
    method: 'GET',
    url,
    host: u.host,
    path: u.pathname,
    httpVersion: '1.1',
    requestHeaders: {},
    requestBodySize: 0,
    status: 200,
    state: 'done',
    ...extra,
  }
}

const post = (url: string, body: unknown, extra: Partial<Exchange> = {}) =>
  exchange(url, { method: 'POST', requestBody: typeof body === 'string' ? body : JSON.stringify(body), requestHeaders: { 'content-type': 'application/json' }, ...extra })

// --- privacy (P4-21) ---

test('privacy: every third-party host is listed with its SDK and the requests behind it', () => {
  const calls = [
    exchange('https://api.shopapp.example/v1/items'),
    exchange('https://firebaseinstallations.googleapis.com/v1/projects/x'),
    exchange('https://api.mixpanel.com/track'),
    exchange('https://api.mixpanel.com/engage'),
    exchange('https://tracker.unknown-ads.net/p'),
  ]
  const report = privacyReport({ exchanges: calls }, { app: 'com.shopapp.mobile' })
  const third = report.hosts!.filter((h) => h.party === 'third')
  assert.deepEqual(third.map((h) => [h.host, h.sdk]).sort(), [
    ['api.mixpanel.com', 'Mixpanel'],
    ['firebaseinstallations.googleapis.com', 'Firebase'],
    ['tracker.unknown-ads.net', undefined],
  ])
  assert.equal(report.hosts!.find((h) => h.host === 'api.shopapp.example')?.party, 'first')
  assert.deepEqual(report.hosts!.find((h) => h.host === 'api.mixpanel.com')?.requestIds, [calls[2]!.id, calls[3]!.id])
})

test('privacy: email, phone, advertising ID, location and device IDs each link to the request that shows them, masked', () => {
  const body = post('https://api.mixpanel.com/track', {
    user: { email: 'maria.lopez@example.com', mobile: '+919812345678' },
    device: { advertising_id: '38400000-8cf0-11bd-b23e-10b96e40000d', android_id: '9774d56d682e549c' },
    geo: { lat: 12.971599, lng: 77.594566 },
  })
  const query = exchange('https://graph.facebook.com/v1/events?gaid=38400000-8cf0-11bd-b23e-10b96e40000d&imei=356938035643809')
  const own = post('https://api.shopapp.example/login', { email: 'maria.lopez@example.com' })
  const clean = exchange('https://api.shopapp.example/items?page=2')
  const report = privacyReport({ exchanges: [body, query, own, clean] }, { app: 'com.shopapp.mobile' })
  const categories = (id: string) => report.findings.filter((f) => f.evidence.some((e) => e.ref === id)).map((f) => f.title.split(' to ')[0]!.replace('The app sends ', ''))
  assert.deepEqual(categories(body.id).sort(), ['a device identifier', 'a phone number', 'an email address', 'the advertising ID', 'the location'])
  assert.deepEqual(categories(query.id).sort(), ['a device identifier', 'the advertising ID'])
  assert.equal(categories(clean.id).length, 0)
  for (const finding of report.findings) {
    assert.ok(finding.evidence.length > 0 && finding.evidence.every((e) => e.kind === 'request' && [body, query, own].some((x) => x.id === e.ref)))
    const text = JSON.stringify(finding)
    for (const secret of ['maria.lopez@example.com', '+919812345678', '38400000-8cf0-11bd-b23e-10b96e40000d', '9774d56d682e549c', '356938035643809', '12.971599,77.594566']) {
      assert.ok(!text.includes(secret), `${secret} leaked into ${finding.id}`)
    }
  }
  const emailToThird = report.findings.find((f) => f.title.includes('email') && f.title.includes('Mixpanel'))!
  assert.equal(emailToThird.severity, 'high')
  assert.match(emailToThird.detail, /ma\*\*\*@example\.com/)
  // The same email to the app's own server is information, not a leak.
  assert.equal(report.findings.find((f) => f.title.includes('email') && f.title.includes('api.shopapp.example'))?.severity, 'info')
  // High before low, ids in order.
  assert.deepEqual(report.findings.map((f) => f.id), report.findings.map((_, i) => `P-${String(i + 1).padStart(3, '0')}`))
})

test('privacy: an SDK in the code that made no call is reported as information, and aborted requests are ignored', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-report-'))
  try {
    const file = join(dir, 'a.apk')
    writeFileSync(
      file,
      storedZip([
        { name: 'AndroidManifest.xml', data: binaryManifest(['manifest', { package: 'com.shopapp.mobile' }, [['application', {}, []]]]) },
        { name: 'classes.dex', data: dex(['Lio/sentry/Sentry;', 'Lcom/shopapp/mobile/Main;']) },
      ]),
    )
    const profile = await profileApks([file])
    const aborted = post('https://api.mixpanel.com/track', { email: 'a.b@example.com' }, { state: 'aborted' })
    const report = privacyReport({ exchanges: [aborted, exchange('https://api.shopapp.example/x')] }, { profile })
    assert.equal(report.basis.requests, 1)
    const silent = report.findings.find((f) => f.title.startsWith('Sentry'))
    assert.equal(silent?.severity, 'info')
    assert.equal(silent?.evidence[0]?.kind, 'apk')
    assert.ok(!report.findings.some((f) => f.title.includes('email')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// --- security (P4-22) ---

const manifest = binaryManifest([
  'manifest',
  { package: 'com.shopapp.mobile' },
  [
    [
      'application',
      { debuggable: true, allowBackup: true, usesCleartextTraffic: true },
      [
        ['activity', { name: '.MainActivity', exported: true }, [['intent-filter', {}, [['action', { name: 'android.intent.action.MAIN' }, []]]]]],
        ['activity', { name: '.DebugActivity', exported: true }, []],
        ['service', { name: '.SyncService', exported: true }, []],
        ['service', { name: '.GuardedService', exported: true, permission: 'com.shopapp.SYNC' }, []],
        ['provider', { name: '.FilesProvider', authorities: 'com.shopapp.files', exported: true }, []],
        ['receiver', { name: '.Internal', exported: false }, []],
      ],
    ],
  ],
])
const AWS = 'AKIAIOSFODNN7EXAMPLQ'
const apkBytes = storedZip([
  { name: 'AndroidManifest.xml', data: manifest },
  { name: 'classes.dex', data: dex(['Lcom/shopapp/mobile/Main;', AWS, 'AIzaSyA1234567890abcdefghijklmnopqrstuv', 'nothing here', 'password = "your_password_here"']) },
  { name: 'assets/config.json', data: '{"api_secret": "s3cr3tValue-abcdef123456"}' },
])

async function withApk<T>(work: (file: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'sg-report-'))
  try {
    const file = join(dir, 'shop.apk')
    writeFileSync(file, apkBytes)
    return await work(file)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('security: cleartext calls, unpinned hosts, secrets, exported components, debuggable and backup flags, each with a severity and a fix', async () => {
  await withApk(async (file) => {
    const profile = await profileApks([file])
    const secrets = await scanApkSecrets([file])
    const cleartext = exchange('http://legacy.shopapp.example/login', { requestHeaders: { authorization: 'Bearer abc' } })
    const cleartextPlain = exchange('http://cdn.other.example/logo.png')
    const trusting = exchange('https://api.shopapp.example/v1/items')
    const trustingSdk = exchange('https://api.mixpanel.com/track')
    const pinned = exchange('https://pay.shopapp.example/charge', { status: undefined })
    const failure: TlsFailure = { id: 'tls-1', at: 1, host: 'pay.shopapp.example', cause: 'certificate unknown' }
    const both = exchange('https://pay.shopapp.example/earlier')
    const report = securityReport({ exchanges: [cleartext, cleartextPlain, trusting, trustingSdk, both, pinned], tlsFailures: [failure] }, { profile, secrets })

    const by = (text: string) => report.findings.find((f) => f.title.includes(text))!
    assert.equal(by('legacy.shopapp.example over plain HTTP').severity, 'high')
    assert.equal(by('cdn.other.example over plain HTTP').severity, 'medium')
    assert.equal(by('api.shopapp.example accepts').severity, 'medium')
    assert.equal(by('api.mixpanel.com accepts').severity, 'low')
    assert.ok(!report.findings.some((f) => f.title.includes('pay.shopapp.example')), 'a pinned host is not a finding')
    assert.deepEqual(report.pinnedHosts, ['pay.shopapp.example'])
    assert.equal(by('built as debuggable').severity, 'high')
    assert.equal(by('allows its data to be backed up').severity, 'medium')
    const noBackupAttr = securityReport({ exchanges: [] }, { profile: { ...profile, backupDeclared: false } })
    assert.equal(noBackupAttr.findings.find((f) => f.title.includes('does not turn off data backup'))?.severity, 'info')
    assert.equal(by('plain HTTP for every host').severity, 'medium')
    assert.equal(by('content provider FilesProvider').severity, 'high')
    assert.equal(by('service SyncService').severity, 'medium')
    assert.ok(!report.findings.some((f) => f.title.includes('GuardedService') || f.title.includes('Internal')), 'guarded and private components are not findings')
    assert.match(by('screen').detail, /DebugActivity/)
    assert.ok(!by('screen').detail.includes('MainActivity'), 'the launcher is meant to be exported')
    assert.equal(by('AWS access key').severity, 'high')
    assert.equal(by('Google API key').severity, 'low')
    assert.equal(by('password in a string').severity, 'medium')
    assert.ok(!report.findings.some((f) => f.detail.includes('your_password')), 'placeholders are not secrets')
    for (const f of report.findings) {
      assert.ok(['high', 'medium', 'low'].includes(f.severity))
      assert.ok(f.fix.length > 10 && !f.fix.includes('\n'), `${f.id} has a one-line fix`)
      assert.ok(f.evidence.length > 0)
    }
    const text = JSON.stringify(report)
    assert.ok(!text.includes(AWS) && !text.includes('s3cr3tValue-abcdef123456'), 'the credential itself is never in the report')
  })
})

test('security: findings are ordered by severity and numbered S-001…', () => {
  const report = securityReport({ exchanges: [exchange('https://x.example/a'), exchange('http://y.example/a', { requestHeaders: { cookie: 'a=b' } })] })
  assert.deepEqual(report.findings.map((f) => f.severity), ['high', 'low'])
  assert.deepEqual(report.findings.map((f) => f.id), ['S-001', 'S-002'])
})

test('findSecrets keeps one hit per value and masks it', () => {
  const hits = findSecrets(['xx ghp_abcdefghijklmnopqrstuvwxyz0123456789 yy', 'ghp_abcdefghijklmnopqrstuvwxyz0123456789 again', '-----BEGIN RSA PRIVATE KEY-----'], 'a.dex')
  assert.deepEqual(hits.map((h) => [h.kind, h.sample]), [['GitHub token', 'gh******89'], ['private key', 'PEM header']])
})

// --- LLM text never adds a finding (P4-24) ---

test('a summary changes nothing but the summary; without it the report is complete', () => {
  const base = securityReport({ exchanges: [exchange('http://legacy.shopapp.example/login'), exchange('https://api.shopapp.example/v1')] }, { now: new Date('2026-11-30T00:00:00Z') })
  const summarised = withSummary(base, 'Two things stand out.\u0007 CRITICAL: also an invented problem F-999.')
  assert.deepEqual({ ...summarised, summary: undefined }, { ...base, summary: undefined })
  assert.equal(summarised.findings, base.findings)
  assert.ok(!summarised.summary!.includes('\u0007'))
  assert.ok(!summarised.findings.some((f) => f.id === 'F-999'))
  assert.equal(withSummary(summarised, '   ').summary, undefined)
  assert.deepEqual(withSummary(summarised, null), base)
  assert.ok(withSummary(base, 'x'.repeat(5000)).summary!.length <= 1200)
  // What a summariser is shown carries no evidence values.
  assert.deepEqual(Object.keys(summaryInput(base).findings[0]!).sort(), ['fix', 'id', 'severity', 'title'])
  // The Markdown of the plain report lists every finding; the summary only adds a section.
  const plain = reportMarkdown(base)
  const withText = reportMarkdown(summarised)
  for (const f of base.findings) assert.ok(plain.includes(`### ${f.id} `) && plain.includes(f.fix))
  assert.ok(!plain.includes('## Summary') && withText.includes('## Summary'))
  assert.equal(withText.replace(/## Summary[\s\S]*?(?=## Findings)/, ''), plain)
})

// --- export (P4-23) ---

function report(): Report {
  return privacyReport(
    { exchanges: [post('https://api.mixpanel.com/track', { email: 'maria.lopez@example.com' }), exchange('https://api.shopapp.example/x')] },
    { app: 'com.shopapp.mobile', now: new Date('2026-11-30T00:00:00Z') },
  )
}

test('Markdown names the app, the findings with their requests, and the third-party table', () => {
  const r = report()
  const md = reportMarkdown(r)
  assert.match(md, /^# Privacy and SDK report\n/)
  assert.match(md, /App: `com\.shopapp\.mobile`/)
  assert.ok(md.includes(`request \`${r.findings[0]!.evidence[0]!.ref}\``))
  assert.match(md, /\| api\.mixpanel\.com \| Mixpanel \| 1 \|/)
  assert.match(reportMarkdown(r, { clientName: 'Acme Ltd' }), /^# Privacy and SDK report: Acme Ltd/)
})

/** The page text of a PDF made by PdfDocument: Tj strings, in order. */
function pdfText(pdf: Buffer): string {
  return [...pdf.toString('latin1').matchAll(/\(((?:\\.|[^\\)])*)\) Tj/g)].map((m) => m[1]!.replace(/\\(.)/g, '$1')).join('\n')
}

test('the PDF is a valid document with plain-language findings, fixes and the client name', () => {
  const pdf = reportPdf(report(), { clientName: 'Acme Ltd' })
  const text = pdfText(pdf)
  assert.equal(pdf.toString('latin1', 0, 9), '%PDF-1.4\n')
  assert.ok(pdf.toString('latin1').trimEnd().endsWith('%%EOF'))
  assert.ok(text.includes('Prepared for Acme Ltd'))
  assert.ok(text.includes('The app sends an email address to Mixpanel (api.mixpanel.com)'))
  assert.ok(text.includes('Fix: Stop sending an email address to api.mixpanel.com'))
  assert.ok(text.includes('HIGH  P-001'))
  assert.ok(!text.includes('maria.lopez@example.com'))
  // The cross-reference table points at real objects.
  const raw = pdf.toString('latin1')
  const start = Number(/startxref\n(\d+)/.exec(raw)![1])
  assert.ok(raw.startsWith('xref', start))
  const offsets = [...raw.slice(start).matchAll(/(\d{10}) 00000 n/g)].map((m) => Number(m[1]))
  offsets.forEach((offset, i) => assert.ok(raw.startsWith(`${i + 1} 0 obj`, offset), `object ${i + 1}`))
})

test('a long report runs over several pages and long words wrap instead of leaving the page', () => {
  const doc = new PdfDocument('footer')
  for (let i = 0; i < 120; i++) doc.text(`Line ${i} ${'com.very.long.class.name.'.repeat(8)}`)
  const raw = doc.build().toString('latin1')
  assert.match(raw, /\/Count (\d+)/)
  assert.ok(Number(/\/Count (\d+)/.exec(raw)![1]) > 2)
  assert.ok(raw.includes('Page 2 of'))
  assert.ok(wrap('x'.repeat(400), 10, 200).length > 1)
})

function png(width: number, height: number, type: 2 | 6): Buffer {
  const channels = type === 6 ? 4 : 3
  const rows = Buffer.alloc((width * channels + 1) * height)
  for (let y = 0; y < height; y++) for (let x = 0; x < width * channels; x++) rows[y * (width * channels + 1) + 1 + x] = (x * 7 + y) & 0xff
  const chunk = (name: string, body: Buffer) => {
    const head = Buffer.alloc(8)
    head.writeUInt32BE(body.length)
    head.write(name, 4, 'latin1')
    return Buffer.concat([head, body, Buffer.alloc(4)])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = type
  return Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))])
}

function jpeg(width: number, height: number, marker = 0xc0): Buffer {
  const sof = Buffer.alloc(19)
  sof.writeUInt16BE(17, 0)
  sof[2] = 8
  sof.writeUInt16BE(height, 3)
  sof.writeUInt16BE(width, 5)
  sof[7] = 3
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, marker]), sof, Buffer.from([0xff, 0xd9])])
}

test('the Team logo goes on the first page as an image, from a JPEG or a PNG with or without transparency', () => {
  for (const bytes of [jpeg(200, 80), png(30, 12, 2), png(30, 12, 6)]) {
    const pdf = reportPdf(report(), { clientName: 'Acme', logo: { bytes } }).toString('latin1')
    assert.match(pdf, /\/Subtype \/Image/)
    assert.match(pdf, /\/XObject << \/Im1 \d+ 0 R >>/)
    assert.match(pdf, / cm \/Im1 Do Q/)
  }
  assert.match(reportPdf(report(), { logo: { bytes: png(30, 12, 6) } }).toString('latin1'), /\/SMask \d+ 0 R/)
  assert.ok(!reportPdf(report()).toString('latin1').includes('/Im1'))
  assert.throws(() => readImage(Buffer.from('GIF89a')), /JPEG or a PNG/)
  assert.throws(() => readImage(jpeg(10, 10, 0xc2)), /progressive/)
})

test('branding is a Team feature: other plans are told so, and no branding means nothing to apply', () => {
  const branding = { clientName: 'Acme' }
  assert.deepEqual(brandingFor('team', branding), branding)
  assert.throws(() => brandingFor('pro', branding), /Team plan/)
  assert.throws(() => brandingFor('free', { logo: { bytes: jpeg(1, 1) } }), /Team plan/)
  assert.equal(brandingFor('free', undefined), undefined)
  assert.equal(brandingFor('free', {}), undefined)
})

test('a package token matches a whole host label, so a host that only contains it stays third-party', () => {
  const calls = [post('https://api.shopify.com/x', { email: 'a.b@example.com' }), exchange('https://api.shop.example/x'), exchange('https://shop.example/y')]
  const privacy = privacyReport({ exchanges: calls }, { app: 'com.shop.app' })
  assert.equal(privacy.hosts!.find((h) => h.host === 'api.shopify.com')?.party, 'third')
  assert.equal(privacy.hosts!.find((h) => h.host === 'api.shop.example')?.party, 'first')
  assert.equal(privacy.findings.find((f) => f.title.includes('api.shopify.com'))?.severity, 'high')
  const security = securityReport({ exchanges: calls }, { app: 'com.shop.app' })
  assert.equal(security.findings.find((f) => f.title.startsWith('api.shopify.com'))?.severity, 'low')
  assert.equal(security.findings.find((f) => f.title.startsWith('api.shop.example'))?.severity, 'medium')
})

test('secrets are found in the manifest, compiled resource XML and a Flutter snapshot; a Razorpay key id is low', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-report-'))
  try {
    const file = join(dir, 'm.apk')
    writeFileSync(
      file,
      storedZip([
        { name: 'AndroidManifest.xml', data: binaryManifest(['manifest', { package: 'com.k.app' }, [['application', {}, [['meta-data', { name: 'com.google.maps.KEY', value: 'AIzaSyB1234567890abcdefghijklmnopqrstuv' }, []]]]]]) },
        { name: 'lib/arm64-v8a/libapp.so', data: Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from('rzp_live_AbCdEfGh123456'), Buffer.from([0, 0])]) },
      ]),
    )
    const hits = await scanApkSecrets([file])
    assert.deepEqual(hits.map((h) => [h.kind, h.severity, h.file]).sort(), [['Google API key', 'low', 'AndroidManifest.xml'], ['Razorpay key ID', 'low', 'lib/arm64-v8a/libapp.so']])
    assert.ok(!JSON.stringify(hits).includes('AbCdEfGh123456'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
