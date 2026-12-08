/**
 * Read side of the pools-balance.v1 router gate.
 *
 * contrib/mac/pool_balance.py `blocked_lanes` decides which lanes the
 * shared-pool router refuses on a dispatchd tick; this module mirrors that
 * verdict so `phm pool gate` can show it without shelling out to Python.
 * Same fail-closed promo rules, same fail-open rules for other pools, same
 * freshness clamps (cadence_s -> max_age, clock_skew_s). One bounded file
 * read; no network, no writes, no secrets.
 */
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { POOLS_BALANCE_MAX_AGE_S, POOLS_BALANCE_SCHEMA } from './pools-balance.js';
import { poolsBalancePath, runsDirFrom } from './pools-balance-read.js';

export const POOL_GATE_SCHEMA = 'pool.gate.v1' as const;
/** pool_balance.MAX_BYTES: a larger file is refused before it is parsed. */
export const POOL_GATE_MAX_BYTES = 1 << 20;
const CLOCK_SKEW_S = 60;
const CLOCK_SKEW_MAX_S = 60;
const CADENCE_FACTOR = 3;
const CADENCE_MIN_AGE_S = 300;
const CADENCE_MAX_AGE_S = 1800;

/** pool_balance.PROMO_POOLS: promo pool name -> router lane. */
const PROMO_POOLS: Record<string, string> = {
  'anthropic-org-promo': 'claude-api',
  'openai-org-promo': 'codex-api',
};
/** pool_balance.PROMO_LANES, in declaration order for stable output. */
const PROMO_LANES = ['claude-api', 'codex-api'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** pool_balance._num: a finite JSON number; bools and numeric strings do not count. */
function numValue(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** pool_balance._ts: epoch seconds from a finite number or an ISO-8601 string; null otherwise. */
function tsValue(value: unknown): number | null {
  if (typeof value === 'boolean' || value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms / 1000 : null;
}

/** pool_balance._clamp_max_age. */
function clampMaxAge(value: unknown): number {
  const n = numValue(value);
  if (n === null) return POOLS_BALANCE_MAX_AGE_S;
  return Math.min(CADENCE_MAX_AGE_S, Math.max(CADENCE_MIN_AGE_S, n));
}

/** pool_balance._clamp_skew: missing, negative or non-numeric falls back to 60; stated values cap at 60. */
function clampSkew(value: unknown): number {
  const n = numValue(value);
  if (n === null || n < 0) return CLOCK_SKEW_S;
  return Math.min(CLOCK_SKEW_MAX_S, n);
}

/** pool_balance._fresh: the timestamp sits within [-skew, +max_age] seconds of now. */
function freshAt(readAt: unknown, nowS: number, maxAge: number, skew: number): boolean {
  const t = tsValue(readAt);
  if (t === null) return false;
  const age = nowS - t;
  return age >= -clampSkew(skew) && age <= clampMaxAge(maxAge);
}

/** pool_balance.freshness: (max_age_s, skew_s) derived from the document's cadence_s and clock_skew_s. */
function docFreshness(doc: Record<string, unknown> | null): { maxAge: number; skew: number } {
  let maxAge = POOLS_BALANCE_MAX_AGE_S;
  let skew = CLOCK_SKEW_S;
  if (doc !== null) {
    const cadence = numValue(doc['cadence_s']);
    if (cadence !== null && cadence > 0) maxAge = clampMaxAge(CADENCE_FACTOR * cadence);
    skew = clampSkew(doc['clock_skew_s']);
  }
  return { maxAge, skew };
}

/** pool_balance.read's filesystem half: bounded stat, then a utf-8 read. */
export type PoolGateFileState = 'missing' | 'oversized' | 'unreadable' | 'bad-schema';
export type PoolGateRead = { state: 'ok'; text: string } | { state: PoolGateFileState };

async function defaultReadFile(path: string): Promise<PoolGateRead> {
  let size: number;
  try {
    size = (await stat(path)).size;
  } catch (error) {
    return { state: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable' };
  }
  if (size > POOL_GATE_MAX_BYTES) return { state: 'oversized' };
  try {
    return { state: 'ok', text: await readFile(path, 'utf8') };
  } catch {
    return { state: 'unreadable' };
  }
}

/** pool_balance._rows: a list of row objects, or an object keyed by pool name (pool key wins). */
function poolRows(doc: Record<string, unknown>): Record<string, unknown>[] {
  const rows = doc['pools'];
  if (Array.isArray(rows)) {
    return rows.filter((row): row is Record<string, unknown> => isRecord(row) && typeof row['pool'] === 'string');
  }
  if (isRecord(rows)) {
    return Object.entries(rows)
      .filter((entry): entry is [string, Record<string, unknown>] => isRecord(entry[1]))
      .map(([pool, row]) => ({ ...row, pool }));
  }
  return [];
}

/** pool_balance._lane: the row's lane field, else the promo map, else the pool name. */
function laneOf(row: Record<string, unknown>): string {
  const lane = row['lane'];
  if (typeof lane === 'string' && lane.length > 0) return lane;
  const pool = row['pool'];
  if (typeof pool !== 'string') return '';
  return Object.hasOwn(PROMO_POOLS, pool) ? PROMO_POOLS[pool]! : pool;
}

interface RowVerdict {
  reason: string | null;
  hard: boolean;
}

/** pool_balance._verdict for one row: promo lanes fail closed, other pools fail open until reset_at. */
function rowVerdict(row: Record<string, unknown>, lane: string, nowS: number, maxAge: number, skew: number): RowVerdict {
  const pool = row['pool'];
  const promo = row['kind'] === 'promo'
    || (typeof pool === 'string' && Object.hasOwn(PROMO_POOLS, pool))
    || (PROMO_LANES as readonly string[]).includes(lane);
  const remaining = numValue(row['remaining']);
  const fresh = freshAt(row['read_at'], nowS, maxAge, skew);
  if (promo) {
    if (!fresh) return { reason: 'promo reading missing or stale', hard: true };
    if (remaining === null) return { reason: 'promo balance unknown', hard: true };
    if (remaining <= 0) return { reason: 'promo balance exhausted', hard: true };
    if (row['hard_limit_confirmed'] !== true) return { reason: 'promo hard limit not confirmed', hard: true };
    return { reason: null, hard: true };
  }
  if (!fresh || remaining === null || remaining > 0) return { reason: null, hard: false };
  const reset = tsValue(row['reset_at']);
  if (reset !== null && reset <= nowS) return { reason: null, hard: false };
  return { reason: 'exhausted until reset', hard: false };
}

export interface PoolGateBlock {
  lane: string;
  reason: string;
  /** Promo credit: the router refuses the lane even for pinned jobs. */
  hard: boolean;
}

export interface PoolGateComputation {
  /** 'ok' only when a fresh, schema-valid document was evaluated; 'stale' when it parsed but generated_at aged out. */
  file: 'ok' | PoolGateFileState | 'stale';
  doc: Record<string, unknown> | null;
  maxAge: number;
  skew: number;
  /** Pool rows the gate evaluated; 0 when the file could not be trusted. */
  rows: number;
  blocked: PoolGateBlock[];
}

function promoDefaults(why: string): PoolGateBlock[] {
  return PROMO_LANES.map(lane => ({ lane, reason: `pools-balance ${why}`, hard: true }));
}

/**
 * pool_balance.blocked_lanes without the file read: given the parsed document
 * (or the read failure) and the current time in epoch seconds, return the
 * lanes the router must not use this tick. Promo lanes start blocked
 * ("no promo row") and are cleared only by a row whose verdict passes; any
 * blocked row beats a clear one for the same lane, and the last blocked
 * verdict wins.
 */
export function evaluatePoolGate(
  input: { doc: Record<string, unknown>; nowS: number } | { file: PoolGateFileState; nowS: number },
): PoolGateComputation {
  if (!('doc' in input)) {
    const { maxAge, skew } = docFreshness(null);
    return { file: input.file, doc: null, maxAge, skew, rows: 0, blocked: promoDefaults(input.file) };
  }
  const doc = input.doc;
  const { maxAge, skew } = docFreshness(doc);
  if (!freshAt(doc['generated_at'], input.nowS, maxAge, skew)) {
    return { file: 'stale', doc: null, maxAge, skew, rows: 0, blocked: promoDefaults('stale') };
  }
  const out = new Map<string, RowVerdict>();
  for (const lane of PROMO_LANES) out.set(lane, { reason: 'no promo row', hard: true });
  const seen = new Set<string>();
  const rows = poolRows(doc);
  for (const row of rows) {
    const lane = laneOf(row);
    const verdict = rowVerdict(row, lane, input.nowS, maxAge, skew);
    if (verdict.reason === null) {
      if (seen.has(lane)) continue;
      out.delete(lane);
    } else {
      out.set(lane, { reason: verdict.reason, hard: verdict.hard });
    }
    seen.add(lane);
  }
  const blocked = [...out.entries()]
    .map(([lane, verdict]) => ({ lane, reason: verdict.reason as string, hard: verdict.hard }))
    .sort((a, b) => (a.lane < b.lane ? -1 : a.lane > b.lane ? 1 : 0));
  return { file: 'ok', doc, maxAge, skew, rows: rows.length, blocked };
}

export interface PoolGateIo {
  nowMs?: number;
  env?: NodeJS.ProcessEnv;
  /** Runs root; default $ASHLR_RUNS_DIR or ~/.ashlr-runs. */
  runsDir?: string;
  home?: string;
  /** Explicit pools-balance.json path; wins over env and runsDir resolution. */
  path?: string;
  readFile?: (path: string) => Promise<PoolGateRead>;
}

export interface PoolGateReport {
  schema: typeof POOL_GATE_SCHEMA;
  asOf: string;
  path: string;
  file: 'ok' | PoolGateFileState | 'stale';
  /** The document's generated_at stamp, kept verbatim (ISO string or epoch seconds become ISO). */
  generatedAt: string | null;
  /** True only when the document itself passed the generated_at freshness check. */
  documentFresh: boolean | null;
  maxAgeSeconds: number;
  clockSkewSeconds: number;
  rows: number;
  blocked: PoolGateBlock[];
  /** Promo lanes (claude-api, codex-api) the gate leaves eligible this tick. */
  eligiblePromoLanes: string[];
}

function generatedAtOf(doc: Record<string, unknown> | null): string | null {
  if (doc === null) return null;
  const raw = doc['generated_at'];
  if (typeof raw === 'string') return raw;
  const t = numValue(raw);
  return t === null ? null : new Date(t * 1000).toISOString();
}

export async function readPoolGate(io: PoolGateIo = {}): Promise<PoolGateReport> {
  const env = io.env ?? process.env;
  const runsDir = io.runsDir ?? runsDirFrom(env, io.home ?? homedir());
  const path = io.path ?? poolsBalancePath(runsDir, env);
  const nowMs = io.nowMs ?? Date.now();
  const nowS = nowMs / 1000;
  const content = await (io.readFile ?? defaultReadFile)(path);
  let doc: Record<string, unknown> | null = null;
  let fileState: PoolGateFileState = 'unreadable';
  if (content.state === 'ok') {
    try {
      const parsed: unknown = JSON.parse(content.text);
      if (isRecord(parsed) && parsed['schema'] === POOLS_BALANCE_SCHEMA) doc = parsed;
      else fileState = 'bad-schema';
    } catch {
      fileState = 'unreadable';
    }
  } else {
    fileState = content.state;
  }
  const result = doc === null
    ? evaluatePoolGate({ file: fileState, nowS })
    : evaluatePoolGate({ doc, nowS });
  const generatedAt = generatedAtOf(doc);
  const eligiblePromoLanes = PROMO_LANES.filter(lane => !result.blocked.some(block => block.lane === lane));
  return {
    schema: POOL_GATE_SCHEMA,
    asOf: new Date(nowMs).toISOString(),
    path,
    file: result.file,
    generatedAt,
    documentFresh: result.file === 'ok' ? true : result.file === 'stale' ? false : null,
    maxAgeSeconds: result.maxAge,
    clockSkewSeconds: result.skew,
    rows: result.rows,
    blocked: result.blocked,
    eligiblePromoLanes: [...eligiblePromoLanes],
  };
}

/** One plain-text rendering of the gate verdict for `phm pool gate`. */
export function formatPoolGateText(report: PoolGateReport): string {
  const freshness = report.file === 'ok'
    ? `generated ${report.generatedAt ?? 'unknown'} (fresh; max age ${report.maxAgeSeconds}s, skew ${report.clockSkewSeconds}s)`
    : report.file === 'stale'
      ? `generated ${report.generatedAt ?? 'unknown'} (stale; max age ${report.maxAgeSeconds}s, skew ${report.clockSkewSeconds}s)`
      : `file ${report.file} — promo lanes fail closed`;
  const lines = [
    `pool gate (pools-balance.v1): ${freshness}`,
    `path: ${report.path}`,
    report.rows > 0 ? `pool rows evaluated: ${report.rows}` : null,
    'blocked lanes this tick (the router marks them used_frac=1.0):',
    ...(report.blocked.length === 0
      ? ['  none — every pool row\'s lane stays eligible']
      : report.blocked.map(block => `  ${block.lane} — ${block.reason}${block.hard ? ' [hard]' : ''}`)),
    `eligible promo lanes: ${report.eligiblePromoLanes.length === 0 ? 'none' : report.eligiblePromoLanes.join(', ')}`,
  ];
  return lines.filter((line): line is string => line !== null).join('\n');
}
