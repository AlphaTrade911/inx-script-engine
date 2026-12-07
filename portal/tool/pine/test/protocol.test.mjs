// BUILD/TEST HOST ONLY: imports third-party packages (pinets / zod) or runs PineTS in a
// browser; do not run on developer machines. `npm ci && node build.mjs && npm test` there.
// Bridge message validation (pine-bridge § 3): the frozen contract mocks pass, malformed or
// over-limit messages fail. Run: node --test test/ (needs node_modules, see build.mjs).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { LIMITS, PineCancel, PineReady, PineResult, PineRun, failure, position, signalReturns } from '../protocol.js'

const fixture = (name) => JSON.parse(readFileSync(new URL('./fixtures/' + name, import.meta.url), 'utf8'))
const NONCE = '6c0e2f9a-1b2c-4d3e-8f4a-5b6c7d8e9f01'
const bar = (i) => ({ openTime: 1791432000000 + i * 3600000, open: 1, high: 2, low: 0.5, close: 1.5, volume: 0, closeTime: 1791432000000 + (i + 1) * 3600000 - 1 })

test('contract mocks validate', () => {
  assert.ok(PineRun.safeParse(fixture('pine.run.json')).success)
  assert.ok(PineCancel.safeParse(fixture('pine.cancel.json')).success)
  assert.ok(PineReady.safeParse(fixture('pine.ready.json')).success)
  for (const f of ['pine.result.ok.json', 'pine.result.syntax_error.json', 'pine.result.timeout.json']) {
    const r = PineResult.safeParse(fixture(f))
    assert.ok(r.success, f + ': ' + (r.error && r.error.message))
  }
})

test('pine.run defaults timeoutMs and rejects bad input', () => {
  const ok = { type: 'pine.run', protocol: 1, nonce: NONCE, code: '//@version=5\nindicator("x")', bars: [bar(0)] }
  assert.equal(PineRun.parse(ok).timeoutMs, 10000)
  const bad = [
    { ...ok, nonce: 'not-a-uuid' },
    { ...ok, protocol: 2 },
    { ...ok, code: '' },
    { ...ok, code: 'x'.repeat(LIMITS.codeBytes + 1) },
    { ...ok, bars: [] },
    { ...ok, bars: Array.from({ length: LIMITS.bars + 1 }, (_, i) => bar(i)) },
    { ...ok, bars: [{ ...bar(0), close: Infinity }] },
    { ...ok, bars: [{ ...bar(0), volume: -1 }] },
    { ...ok, bars: [{ ...bar(0), extra: 1 }] },
    { ...ok, timeoutMs: 60000 },
    { ...ok, token: 'secret' }, // strict: nothing beyond the schema, e.g. no credentials
    { ...ok, inputs: Object.fromEntries(Array.from({ length: 51 }, (_, i) => ['i' + i, i])) },
  ]
  for (const message of bad) assert.equal(PineRun.safeParse(message).success, false, JSON.stringify(Object.keys(message)))
})

test('pine.result rejects forged or over-limit output', () => {
  const ok = fixture('pine.result.ok.json')
  const plot = ok.plots[0]
  const bad = [
    { ...ok, nonce: 'x' },
    { ...ok, extra: true },
    { ...ok, plots: Array.from({ length: LIMITS.plots + 1 }, () => plot) },
    { ...ok, plots: [{ ...plot, color: 'javascript:alert(1)' }] },
    { ...ok, plots: [{ ...plot, values: [Infinity] }] },
    { ...ok, plots: [{ ...plot, title: 'x'.repeat(LIMITS.text + 1) }] },
    { ...ok, shapes: [{ time: 1, title: 't', shape: 'script', location: 'abovebar', color: null, text: null }] },
    { ...ok, signals: [{ side: 'long', entryTime: 1, entryPrice: -1, exitTime: null, exitPrice: null }] },
    { ...ok, errors: [{ code: 'other', message: 'x' }] },
    { ...ok, stats: { ms: 1, bars: LIMITS.bars + 1 } },
  ]
  for (const message of bad) assert.equal(PineResult.safeParse(message).success, false)
})

test('failure() builds a valid pine.result', () => {
  const f = failure(NONCE, 'syntax', 'Unexpected token at 3:14', 500, 3.4, 3, 14)
  assert.ok(PineResult.safeParse(f).success)
  assert.deepEqual(f.errors[0], { code: 'syntax', message: 'Unexpected token at 3:14', line: 3, column: 14 })
  assert.ok(PineResult.safeParse(failure(NONCE, 'runtime', 'y'.repeat(1000))).success, 'long messages are clipped')
  assert.deepEqual(position("Unexpected token RPAREN ')' at 3:14"), { line: 3, column: 14 })
})

test('signal returns: long / short, open signals skipped', () => {
  const r = signalReturns([
    { side: 'long', entryTime: 1, entryPrice: 100, exitTime: 2, exitPrice: 110 },
    { side: 'short', entryTime: 3, entryPrice: 100, exitTime: 4, exitPrice: 110 },
    { side: 'long', entryTime: 5, entryPrice: 100, exitTime: null, exitPrice: null },
  ])
  assert.equal(r.length, 2)
  assert.ok(Math.abs(r[0] - 0.1) < 1e-12)
  assert.ok(Math.abs(r[1] + 0.1) < 1e-12)
})
