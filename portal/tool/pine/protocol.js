// INX script bridge protocol v1: tv_chart <-> sandbox iframe <-> Worker.
// Frozen in docs/pine-bridge.md § 3 (2026-12-08);
// keep this file byte-for-byte equivalent to that schema. Shared with the server sandbox (SB).
//
// SPDX-License-Identifier: AGPL-3.0-only (ships together with PineTS)
import * as z from 'zod'

export const PROTOCOL = 1
export const ENGINE = { name: 'pinets', version: '0.13.1' }

export const LIMITS = Object.freeze({ bars: 5000, plots: 32, shapes: 5000, signals: 2000, errors: 20, text: 200, codeBytes: 65536 })

const finite = z.number().finite()
const nullableNum = finite.nullable()
const ms = z.number().int().nonnegative()
const short = z.string().max(LIMITS.text)
const color = z.string().regex(/^#[0-9A-Fa-f]{6}([0-9A-Fa-f]{2})?$/).nullable()

export const Bar = z.object({
  openTime: ms, open: finite, high: finite, low: finite, close: finite, volume: finite.nonnegative(), closeTime: ms,
}).strict()

export const PineRun = z.object({
  type: z.literal('pine.run'), protocol: z.literal(1), nonce: z.string().uuid(),
  code: z.string().min(1).refine((s) => new TextEncoder().encode(s).length <= LIMITS.codeBytes, 'code too large'),
  bars: z.array(Bar).min(1).max(LIMITS.bars),
  inputs: z.record(short, z.union([finite, z.boolean(), short])).optional()
    .refine((o) => !o || Object.keys(o).length <= 50, 'too many inputs'),
  timeoutMs: z.number().int().min(1000).max(10000).default(10000),
}).strict()

export const PineCancel = z.object({ type: z.literal('pine.cancel'), protocol: z.literal(1), nonce: z.string().uuid() }).strict()

export const PineReady = z.object({
  type: z.literal('pine.ready'), protocol: z.literal(1),
  engine: z.object({ name: z.literal('pinets'), version: short }).strict(),
}).strict()

export const ERROR_CODES = ['syntax', 'runtime', 'timeout', 'cancelled', 'too_large', 'invalid_input', 'engine_unavailable', 'forbidden_call']

export const PineError = z.object({
  code: z.enum(ERROR_CODES),
  message: short, line: z.number().int().positive().optional(), column: z.number().int().positive().optional(),
}).strict()

export const PLOT_KINDS = ['line', 'histogram', 'area', 'columns', 'circles', 'cross', 'stepline']
export const SHAPES = ['triangleup', 'triangledown', 'arrowup', 'arrowdown', 'circle', 'cross', 'xcross', 'diamond', 'square', 'flag', 'labelup', 'labeldown', 'char']
export const LOCATIONS = ['abovebar', 'belowbar', 'top', 'bottom', 'absolute']

export const PineResult = z.object({
  type: z.literal('pine.result'), protocol: z.literal(1), nonce: z.string().uuid(), ok: z.boolean(),
  plots: z.array(z.object({
    id: short, title: short, kind: z.enum(PLOT_KINDS),
    color, pane: z.enum(['overlay', 'separate']), values: z.array(nullableNum).max(LIMITS.bars),
  }).strict()).max(LIMITS.plots),
  shapes: z.array(z.object({
    time: ms, title: short,
    shape: z.enum(SHAPES),
    location: z.enum(LOCATIONS), color, text: short.nullable(),
  }).strict()).max(LIMITS.shapes),
  signals: z.array(z.object({
    side: z.enum(['long', 'short']), entryTime: ms, entryPrice: finite.positive(),
    exitTime: ms.nullable(), exitPrice: finite.positive().nullable(),
  }).strict()).max(LIMITS.signals),
  errors: z.array(PineError).max(LIMITS.errors),
  stats: z.object({ ms, bars: z.number().int().min(0).max(LIMITS.bars) }).strict(),
}).strict()

/** A failed `pine.result` with one error (message clipped to the schema limit). */
export function failure(nonce, code, message, bars = 0, elapsed = 0, line, column) {
  const error = { code, message: String(message == null ? '' : message).slice(0, LIMITS.text) }
  if (Number.isInteger(line) && line > 0) error.line = line
  if (Number.isInteger(column) && column > 0) error.column = column
  return {
    type: 'pine.result', protocol: PROTOCOL, nonce, ok: false, plots: [], shapes: [], signals: [],
    errors: [error], stats: { ms: Math.max(0, Math.round(elapsed)), bars: Math.min(Math.max(0, bars | 0), LIMITS.bars) },
  }
}

/** "... at 3:14" in a PineTS transpile error → {line, column}. */
export function position(message) {
  const at = /\bat (\d+):(\d+)\b/.exec(String(message || ''))
  return at ? { line: Number(at[1]), column: Number(at[2]) } : {}
}

/**
 * Per-signal return for the 5 basic statistics (pine-bridge § 2.4):
 * (exit − entry) / entry × (long ? 1 : −1); open signals are not counted. No fees, no slippage.
 */
export function signalReturns(signals) {
  const out = []
  for (const s of signals || []) {
    if (!s || s.exitPrice == null || !(s.entryPrice > 0)) continue
    const r = (s.exitPrice - s.entryPrice) / s.entryPrice * (s.side === 'short' ? -1 : 1)
    if (Number.isFinite(r)) out.push(r)
  }
  return out
}
