// Pine message schema, copied verbatim from the protocol contract
// docs/pine-bridge.md §3 (portal sandbox and SB share it).
// SB-only additions are at the bottom (socket requests `pine.compile` / `pine.ping`).
import { z } from 'zod';

export const LIMITS = { bars: 5000, plots: 32, shapes: 5000, signals: 2000, errors: 20, text: 200, codeBytes: 65536 };

const finite = z.number().finite();
const nullableNum = finite.nullable();
const ms = z.number().int().nonnegative();
const short = z.string().max(LIMITS.text);
const color = z.string().regex(/^#[0-9A-Fa-f]{6}([0-9A-Fa-f]{2})?$/).nullable();
const code = z.string().min(1).refine((s) => new TextEncoder().encode(s).length <= LIMITS.codeBytes, 'code too large');

export const Bar = z.object({
    openTime: ms, open: finite, high: finite, low: finite, close: finite, volume: finite.nonnegative(), closeTime: ms,
}).strict();

export const PineRun = z.object({
    type: z.literal('pine.run'), protocol: z.literal(1), nonce: z.string().uuid(),
    code,
    bars: z.array(Bar).min(1).max(LIMITS.bars),
    inputs: z.record(short, z.union([finite, z.boolean(), short])).optional()
        .refine((o) => !o || Object.keys(o).length <= 50, 'too many inputs'),
    timeoutMs: z.number().int().min(1000).max(10000).default(10000),
}).strict();

export const PineCancel = z.object({ type: z.literal('pine.cancel'), protocol: z.literal(1), nonce: z.string().uuid() }).strict();

export const PineReady = z.object({
    type: z.literal('pine.ready'), protocol: z.literal(1),
    engine: z.object({ name: z.literal('pinets'), version: short }).strict(),
}).strict();

export const PineError = z.object({
    code: z.enum(['syntax', 'runtime', 'timeout', 'cancelled', 'too_large', 'invalid_input', 'engine_unavailable', 'forbidden_call']),
    message: short, line: z.number().int().positive().optional(), column: z.number().int().positive().optional(),
}).strict();

export const PineResult = z.object({
    type: z.literal('pine.result'), protocol: z.literal(1), nonce: z.string().uuid(), ok: z.boolean(),
    plots: z.array(z.object({
        id: short, title: short, kind: z.enum(['line', 'histogram', 'area', 'columns', 'circles', 'cross', 'stepline']),
        color, pane: z.enum(['overlay', 'separate']), values: z.array(nullableNum).max(LIMITS.bars),
    }).strict()).max(LIMITS.plots),
    shapes: z.array(z.object({
        time: ms, title: short,
        shape: z.enum(['triangleup', 'triangledown', 'arrowup', 'arrowdown', 'circle', 'cross', 'xcross', 'diamond', 'square', 'flag', 'labelup', 'labeldown', 'char']),
        location: z.enum(['abovebar', 'belowbar', 'top', 'bottom', 'absolute']), color, text: short.nullable(),
    }).strict()).max(LIMITS.shapes),
    signals: z.array(z.object({
        side: z.enum(['long', 'short']), entryTime: ms, entryPrice: finite.positive(),
        exitTime: ms.nullable(), exitPrice: finite.positive().nullable(),
    }).strict()).max(LIMITS.signals),
    errors: z.array(PineError).max(LIMITS.errors),
    stats: z.object({ ms, bars: z.number().int().min(0).max(LIMITS.bars) }).strict(),
}).strict();

// --- SB socket only -------------------------------------------------------------------------
// `pine.compile`: parse + whitelist + PineTS transpile, no execution; answered with a PineResult
// (empty plots/shapes/signals, stats.bars 0). `pine.ping`: answered with PineReady.
export const PineCompile = z.object({
    type: z.literal('pine.compile'), protocol: z.literal(1), nonce: z.string().uuid(), code,
}).strict();
export const PinePing = z.object({ type: z.literal('pine.ping'), protocol: z.literal(1) }).strict();
export const SbRequest = z.discriminatedUnion('type', [PineRun, PineCompile, PinePing]);
