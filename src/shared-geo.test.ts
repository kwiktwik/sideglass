import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compareCountries, geoCountry, parseGeoExits, type CountryResult } from './shared-geo'

const result = (country: string, body: unknown, patch: Partial<CountryResult> = {}): CountryResult => ({ country, status: 200, error: null, body, exitIp: null, ...patch })

test('geoCountry accepts listed countries in any case and nothing else', () => {
  assert.equal(geoCountry('de'), 'DE')
  assert.equal(geoCountry(' jp '), 'JP')
  assert.equal(geoCountry('XX'), null)
  assert.equal(geoCountry('__proto__'), null)
  assert.equal(geoCountry(5), null)
})

test('the exit catalog drops unknown countries and non-string values', () => {
  assert.deepEqual(parseGeoExits('{"de":"socks5h://h:1","XX":"x","JP":5}'), { DE: 'socks5h://h:1' })
  assert.deepEqual(parseGeoExits('nope'), {})
  assert.deepEqual(parseGeoExits('[1]'), {})
  assert.deepEqual(parseGeoExits(undefined), {})
})

test('a comparison lists what differs between countries, price fields first', () => {
  const diffs = compareCountries([
    result('IN', { title: 'Pro', price: { amount: 199, currency: 'INR' }, tags: ['a'] }),
    result('US', { title: 'Pro', price: { amount: 2.99, currency: 'USD' }, tags: ['a'] }),
    result('DE', { title: 'Pro Plus', price: { amount: 2.99, currency: 'USD' }, tags: ['a'] }),
  ])
  assert.deepEqual(diffs.map((d) => [d.path, d.price]), [['price.amount', true], ['price.currency', true], ['title', false]])
  assert.deepEqual(diffs[0].values, { IN: 199, US: 2.99, DE: 2.99 })
  assert.equal(diffs.some((d) => d.path.startsWith('tags')), false)
})

test('a path missing in one country is a difference, and a failed country is left out', () => {
  const diffs = compareCountries([
    result('IN', { offer: 'half price', id: 1 }),
    result('US', { id: 1 }),
    result('DE', null, { status: null, error: 'timed out' }),
  ])
  assert.deepEqual(diffs.map((d) => d.path), ['offer'])
  assert.deepEqual(diffs[0].values, { IN: 'half price', US: null })
})

test('ignored keys are not reported and identical answers have no differences', () => {
  assert.deepEqual(compareCountries([result('IN', { ts: 1, a: 1 }), result('US', { ts: 2, a: 1 })], new Set(['ts'])), [])
  assert.deepEqual(compareCountries([result('IN', 'same text'), result('US', 'same text')]), [])
  assert.deepEqual(compareCountries([result('IN', 'text a'), result('US', 'text b')]).map((d) => d.path), ['$'])
})
