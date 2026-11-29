import assert from 'node:assert/strict'
import { test } from 'node:test'
import { gzipSync } from 'node:zlib'
import type { Exchange } from './proxy'
import { configView, decodeConfigFetches, decodeEvents, decodeMeasurement, needsBytes } from './sdk-events'

// Minimal protobuf writer for app-measurement fixtures.
const varint = (n: number | bigint): Buffer => {
  let v = BigInt.asUintN(64, BigInt(n))
  const out: number[] = []
  do {
    let b = Number(v & 0x7fn)
    v >>= 7n
    if (v) b |= 0x80
    out.push(b)
  } while (v)
  return Buffer.from(out)
}
const tag = (field: number, wire: number) => varint((field << 3) | wire)
const vf = (field: number, n: number | bigint) => Buffer.concat([tag(field, 0), varint(n)])
const lf = (field: number, body: Buffer | string) => {
  const b = typeof body === 'string' ? Buffer.from(body) : body
  return Buffer.concat([tag(field, 2), varint(b.length), b])
}
const df = (field: number, n: number) => {
  const b = Buffer.alloc(8)
  b.writeDoubleLE(n)
  return Buffer.concat([tag(field, 1), b])
}
const cat = (...parts: Buffer[]) => Buffer.concat(parts)

const param = (name: string, value: string | number, kind: 'str' | 'int' | 'double' = typeof value === 'string' ? 'str' : 'int') =>
  lf(1, cat(lf(1, name), kind === 'str' ? lf(2, String(value)) : kind === 'int' ? vf(3, Number(value)) : df(5, Number(value))))

function exchange(over: Partial<Exchange>): Exchange {
  return {
    id: over.id ?? 'x1',
    startedAt: 1_700_000_000_000,
    method: 'POST',
    url: `https://${over.host}${over.path}`,
    host: '',
    path: '/',
    httpVersion: '2',
    requestHeaders: {},
    requestBodySize: 0,
    state: 'done',
    app: 'com.example.test',
    ...over,
  }
}

const MEASUREMENT = cat(
  lf(
    1,
    cat(
      vf(1, 1),
      lf(2, cat(param('_o', 'auto'), param('_sn', 'Home'), param('_et', 1234), lf(2, '_vs'), vf(3, 1_700_000_001_000))),
      lf(2, cat(param('value', 9.99, 'double'), param('currency', 'INR'), param('delta', -3), lf(2, 'purchase'), vf(3, 1_700_000_002_000))),
      lf(3, cat(vf(1, 1_700_000_000_500), lf(2, 'plan'), lf(3, 'gold'))),
      lf(8, 'android'),
      lf(14, 'com.example.test'),
    ),
  ),
)

test('decodes a Firebase app-measurement batch: events, parameters, user properties', () => {
  const events = decodeMeasurement(MEASUREMENT, 0)
  assert.ok(events)
  assert.equal(events.length, 2)
  assert.deepEqual(events[0], {
    name: '_vs',
    label: 'screen_view',
    at: 1_700_000_001_000,
    properties: { origin: 'auto', screen_name: 'Home', engagement_time_msec: 1234 },
    userProperties: { plan: 'gold' },
  })
  assert.equal(events[1].name, 'purchase')
  assert.equal(events[1].label, undefined)
  assert.deepEqual(events[1].properties, { value: 9.99, currency: 'INR', delta: -3 })
  // Gzipped bodies decode the same.
  assert.deepEqual(decodeMeasurement(gzipSync(MEASUREMENT), 0), events)
})

test('Firebase rows come from app-measurement calls with kept bytes, and say why when bytes are missing', () => {
  const rows = decodeEvents([
    exchange({ id: 'a', host: 'app-measurement.com', path: '/a', requestBytes: MEASUREMENT }),
    exchange({ id: 'b', host: 'region1.app-measurement.com', path: '/a' }),
    exchange({ id: 'c', host: 'example.com', path: '/a', requestBytes: MEASUREMENT }),
  ])
  // Sorted by time: the undecodable upload uses its send time, which is before the events' own times.
  assert.deepEqual(
    rows.map((r) => [r.sdk, r.name, r.exchangeId, r.app]),
    [
      ['firebase', 'upload', 'b', 'com.example.test'],
      ['firebase', '_vs', 'a', 'com.example.test'],
      ['firebase', 'purchase', 'a', 'com.example.test'],
    ],
  )
  assert.match(rows.find((r) => r.exchangeId === 'b')?.note ?? '', /not kept/)
})

test('decodes AppsFlyer in-app events and launches', () => {
  const rows = decodeEvents([
    exchange({
      id: 'i',
      host: 'inapps.appsflyersdk.com',
      path: '/api/v6.13/androidevent?app_id=com.example.test&buildnumber=6.13.0',
      requestBody: JSON.stringify({ eventName: 'af_purchase', eventValue: JSON.stringify({ af_revenue: '99', af_currency: 'INR' }), timestamp: '1700000003000' }),
    }),
    exchange({
      id: 'l',
      host: 'launches.appsflyersdk.com',
      path: '/api/v6.13/androidevent?app_id=com.example.test',
      requestBody: JSON.stringify({ counter: '1', af_timestamp: '1', appsflyerKey: 'k' }),
    }),
    exchange({ id: 'e', host: 'inapps.appsflyer.com', path: '/api/v6.13/androidevent', requestBody: '<binary, 400 bytes>' }),
  ])
  const byId = Object.fromEntries(rows.map((r) => [r.exchangeId, r]))
  assert.equal(byId.i.name, 'af_purchase')
  assert.equal(byId.i.at, 1_700_000_003_000)
  assert.deepEqual(byId.i.properties, { af_revenue: '99', af_currency: 'INR' })
  assert.equal(byId.l.name, 'install')
  assert.equal(byId.l.properties.appsflyerKey, 'k')
  assert.equal(byId.e.name, 'inapps')
  assert.match(byId.e.note ?? '', /not JSON/)
})

test('decodes Adjust sessions and events, with callback and partner parameters', () => {
  const rows = decodeEvents([
    exchange({
      id: 'ev',
      host: 'app.adjust.com',
      path: '/event',
      requestBody: `event_token=abc123&revenue=9.99&currency=EUR&callback_params=${encodeURIComponent('{"order":"42"}')}&created_at=2023-11-14T22%3A13%3A20.000Z%2B0000`,
    }),
    exchange({ id: 'se', host: 'app.adjust.net.in', path: '/session', requestBody: 'app_token=t&session_count=3' }),
    exchange({ id: 'at', method: 'GET', host: 'app.adjust.com', path: '/attribution?app_token=t&initiated_by=sdk' }),
  ])
  const byId = Object.fromEntries(rows.map((r) => [r.exchangeId, r]))
  assert.equal(byId.ev.name, 'abc123')
  assert.equal(byId.ev.label, 'event (token)')
  assert.deepEqual(byId.ev.properties.callback_params, { order: '42' })
  assert.equal(byId.ev.properties.revenue, '9.99')
  assert.equal(byId.ev.at, Date.parse('2023-11-14T22:13:20.000Z'))
  assert.equal(byId.se.name, 'session')
  assert.equal(byId.se.properties.session_count, '3')
  assert.equal(byId.at.name, 'attribution')
  assert.equal(byId.at.properties.initiated_by, 'sdk')
})

test('decodes Amplitude HTTP API v2 and the legacy form upload', () => {
  const rows = decodeEvents([
    exchange({
      id: 'v2',
      host: 'api2.amplitude.com',
      path: '/2/httpapi',
      requestBody: JSON.stringify({
        api_key: 'k',
        events: [
          { event_type: 'Song Played', time: 1_700_000_004_000, event_properties: { genre: 'jazz' } },
          { event_type: '$identify', time: 1_700_000_005_000, user_properties: { $set: { plan: 'pro' } } },
        ],
      }),
    }),
    exchange({
      id: 'v1',
      host: 'api.amplitude.com',
      path: '/',
      requestBody: `client=k&v=2&e=${encodeURIComponent(JSON.stringify([{ event_type: 'Opened', timestamp: 1_700_000_006_000, event_properties: '{"from":"push"}' }]))}`,
    }),
    exchange({ id: 'lab', host: 'api.lab.amplitude.com', path: '/', requestBody: '{"events":[{"event_type":"no"}]}' }),
  ])
  assert.deepEqual(
    rows.map((r) => [r.sdk, r.name, r.at]),
    [
      ['amplitude', 'Song Played', 1_700_000_004_000],
      ['amplitude', '$identify', 1_700_000_005_000],
      ['amplitude', 'Opened', 1_700_000_006_000],
    ],
  )
  assert.deepEqual(rows[0].properties, { genre: 'jazz' })
  assert.deepEqual(rows[1].userProperties, { $set: { plan: 'pro' } })
  assert.deepEqual(rows[2].properties, { from: 'push' })
})

test('filters events by SDK and app', () => {
  const list = [
    exchange({ id: 'a', host: 'app-measurement.com', path: '/a', requestBytes: MEASUREMENT }),
    exchange({ id: 'b', host: 'app.adjust.com', path: '/session', requestBody: 'a=1', app: 'com.other' }),
  ]
  assert.deepEqual(new Set(decodeEvents(list, { sdk: 'adjust' }).map((r) => r.sdk)), new Set(['adjust']))
  assert.deepEqual(new Set(decodeEvents(list, { app: 'com.other' }).map((r) => r.exchangeId)), new Set(['b']))
})

const RC_PATH = '/v1/projects/123456/namespaces/firebase:fetch'

test('decodes Firebase Remote Config fetches: values, experiments and rollouts; the latest value wins', () => {
  const first = exchange({
    id: 'r1',
    host: 'firebaseremoteconfig.googleapis.com',
    path: RC_PATH,
    startedAt: 1,
    status: 200,
    responseBody: JSON.stringify({
      entries: { welcome: 'Hi', paywall_variant: 'a' },
      state: 'UPDATE',
      templateVersion: '7',
      experimentDescriptions: [{ experimentId: '_exp_3', variantId: '2', experimentStartTime: '2026-11-01T00:00:00Z', triggerTimeoutMillis: '1' }],
      rolloutMetadata: [{ rolloutId: 'rollout_1', variantId: '1', affectedParameterKeys: ['paywall_variant'] }],
    }),
  })
  const second = exchange({
    id: 'r2',
    host: 'firebaseremoteconfig.googleapis.com',
    path: RC_PATH,
    startedAt: 2,
    status: 200,
    responseBody: JSON.stringify({ entries: { welcome: 'Hello' }, state: 'UPDATE' }),
  })
  const unchanged = exchange({ id: 'r3', host: 'firebaseremoteconfig.googleapis.com', path: RC_PATH, startedAt: 3, status: 200, responseBody: '{"state":"NO_CHANGE"}' })
  const fetches = decodeConfigFetches([unchanged, second, first])
  assert.deepEqual(
    fetches.map((f) => [f.exchangeId, f.state, f.entries.length]),
    [
      ['r1', 'UPDATE', 2],
      ['r2', 'UPDATE', 1],
      ['r3', 'NO_CHANGE', 0],
    ],
  )
  assert.match(fetches[2].note ?? '', /cached/)
  const view = configView(fetches)
  assert.deepEqual(
    view.values.map((v) => [v.key, v.value, v.exchangeId]),
    [
      ['paywall_variant', 'a', 'r1'],
      ['welcome', 'Hello', 'r2'],
    ],
  )
  assert.deepEqual(
    view.experiments.map((x) => [x.kind, x.id, x.variant, x.keys]),
    [
      ['experiment', '_exp_3', '2', undefined],
      ['rollout', 'rollout_1', '1', ['paywall_variant']],
    ],
  )
  assert.equal(view.experiments[0].startedAt, '2026-11-01T00:00:00Z')
  assert.deepEqual(
    view.fetches.map((f) => f.keys),
    [2, 1, 0],
  )
})

test('decodes Amplitude Experiment flag assignments as config and experiments', () => {
  const fetches = decodeConfigFetches([
    exchange({
      id: 'x',
      method: 'GET',
      host: 'api.lab.amplitude.com',
      path: '/v1/vardata',
      responseBody: JSON.stringify({ 'new-onboarding': { key: 'treatment', payload: { steps: 3 } }, 'dark-mode': { key: 'on' } }),
    }),
  ])
  const view = configView(fetches)
  assert.deepEqual(
    view.values.map((v) => [v.source, v.key, v.value]),
    [
      ['amplitude-experiment', 'dark-mode', 'on'],
      ['amplitude-experiment', 'new-onboarding', '{"steps":3}'],
    ],
  )
  assert.deepEqual(
    view.experiments.map((x) => [x.kind, x.id, x.variant]),
    [
      ['flag', 'new-onboarding', 'treatment'],
      ['flag', 'dark-mode', 'on'],
    ],
  )
})

test('app-measurement hosts keep their raw bytes', () => {
  assert.ok(needsBytes('app-measurement.com'))
  assert.ok(needsBytes('region1.app-measurement.com:443'))
  assert.ok(!needsBytes('example.com'))
})
