/**
 * Spend-down per resource: will each subscription window, credit and gift be
 * spent before it resets or expires? Reads only the dispatchd status file's
 * `budget` block. Unknown stays unknown (null), never zero.
 *
 * This module is in the Tier-1 import closure (test/fixtures/authority/
 * tier1-closure.json): add no imports here without that review.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { PACE_POOLS, readDispatchStatus } from './pace.js';
import {
  asUsageRecord,
  formatDurationMinutes,
  isUsageRecord,
  parseDispatchStatus,
  parseEpochOrIsoMs,
  roundTo,
} from './resource-usage-types.js';
import { isFiniteNumber } from '../util/is-finite-number.js';

export { readDispatchStatus } from './pace.js';

/** behind = a measured share would go unused at reset; sorted first. */
export type SpendVerdict = 'behind' | 'on-pace' | 'used-up' | 'expired' | 'unknown';
/** The one status word every surface prints. used-up and expired both read exhausted. */
export type SpendStatus = 'on-pace' | 'behind' | 'exhausted' | 'unknown';
export const USAGE_SPEND_SCHEMA = 'usage.spend.v1' as const;
export interface SpendRow {
  pool: string;
  /** 'percent' for a subscription window, 'usd' for a credit or gift balance (`budget.<lane>.gift`). */
  unit: 'percent' | 'usd';
  /** Why the verdict is unknown or expired; null when the reading is complete. */
  reason: string | null;
  /** Measured share used now; may exceed 100 when a provider reports overage. */
  usedPercent: number | null;
  /** Window reset, or the credit's expiry. */
  resetAt: string | null;
  hoursLeft: number | null;
  /** Percent per hour, or USD per hour when unit is 'usd'. */
  burnPerHour: number | null;
  projectedUnusedPercent: number | null;
  /** min(100, used + burn x hours left): the second bar. */
  projectedUsedPercent: number | null;
  /** Unspent USD on a credit or gift; null for percent windows. */
  remainingUsd: number | null;
  /** Projected unspent USD at expiry; null for percent windows or when unknown. */
  projectedUnusedUsd: number | null;
  verdict: SpendVerdict;
  status: SpendStatus;
  /** Plain-words verdict printed as-is by the CLI and the desktop. */
  summary: string;
  /** Countdown to reset or expiry, e.g. "3d 4h"; null when unknown or passed. */
  resetsIn: string | null;
}
export interface SpendSnapshot {
  schema: typeof USAGE_SPEND_SCHEMA; v: 1; asOf: string | null;
  /** One plain sentence: the pool that will waste the most, or why nothing is known. */
  headline: string;
  pools: SpendRow[];
}

const HOUR_MS = 3_600_000;
/** Keep absent pools visible; legacy and additional recorded pools remain supported. */
const SPEND_POOLS = ['codex-personal', 'claude', 'claude-api', 'devin', 'zai', 'local', ...PACE_POOLS];
/** A gift or credit reading older than a day is stale (matches TYPED_MAX_AGE_MS in resources/lane-autopilot.ts). */
const GIFT_MAX_AGE_MS = 24 * HOUR_MS;
/** Overage readings above this are malformed, not measured. */
const MAX_USED_PCT = 1000;
const usd = (v: unknown): number | null => {
  const n = typeof v === 'string' && /^\d+(?:\.\d+)?$/.test(v.trim()) ? Number(v) : v;
  return isFiniteNumber(n) && n >= 0 ? n : null;
};

export function spendCountdown(hours: number | null): string | null {
  if (hours === null || !(hours > 0)) return null;
  return formatDurationMinutes(Math.floor(hours * 60));
}

function blank(pool: string, unit: SpendRow['unit'], reason: string): SpendRow {
  return { pool, unit, reason, usedPercent: null, resetAt: null, hoursLeft: null, burnPerHour: null,
    projectedUnusedPercent: null, projectedUsedPercent: null, remainingUsd: null, projectedUnusedUsd: null,
    verdict: 'unknown', status: 'unknown', summary: `unknown: ${reason}`, resetsIn: null };
}

function percentRow(pool: string, lane: Record<string, unknown>, fresh: boolean, now: number): SpendRow {
  const pace = asUsageRecord(lane.use_it_all);
  const reset = parseEpochOrIsoMs(pace.reset_at);
  const reason = !fresh ? 'status missing or stale' : pace.stale === true ? 'reading stale' : pace.known !== true || pace.stale !== false ? 'reading missing' :
    !isFiniteNumber(pace.used_pct) || pace.used_pct < 0 || pace.used_pct > MAX_USED_PCT || !Number.isFinite(reset) || reset <= now ||
    !isFiniteNumber(pace.burn_pct_per_hour) || pace.burn_pct_per_hour < 0 ? 'reading incomplete or reset passed' : null;
  if (reason !== null) return blank(pool, 'percent', reason);
  const used = pace.used_pct as number; const burn = pace.burn_pct_per_hour as number;
  const hours = (reset - now) / HOUR_MS;
  const burnHours = burn * hours;
  // Extreme recorded burn can overflow burn * hours; only a settled used-up
  // reading keeps its verdict, the rest report unknown rather than Infinity math.
  if (!Number.isFinite(burnHours) && used < 100) {
    return { ...blank(pool, 'percent', 'projection out of range'), usedPercent: used,
      resetAt: new Date(reset).toISOString(), hoursLeft: hours, burnPerHour: burn,
      resetsIn: spendCountdown(hours) };
  }
  const unused = Math.max(0, 100 - used - burnHours);
  const verdict: SpendVerdict = used >= 100 ? 'used-up' : Math.round(unused) >= 1 ? 'behind' : 'on-pace';
  return { ...blank(pool, 'percent', ''), reason: null, usedPercent: used, resetAt: new Date(reset).toISOString(), hoursLeft: hours,
    burnPerHour: burn, projectedUnusedPercent: unused, projectedUsedPercent: Math.min(100, used + burnHours), verdict,
    status: verdict === 'used-up' ? 'exhausted' : verdict,
    summary: verdict === 'behind' ? `behind: ${Math.round(unused)}% would go unused` : verdict === 'used-up' ? 'used up' : 'on pace',
    resetsIn: spendCountdown(hours) };
}

/**
 * `budget.<lane>.gift`: usd_remaining and as_of are required; usd_granted,
 * expires_at and usd_burn_per_hour each fill in more of the row when present.
 */
function giftRow(pool: string, gift: Record<string, unknown>, fresh: boolean, now: number): SpendRow {
  if (!fresh) return blank(pool, 'usd', 'status missing or stale');
  const remaining = usd(gift.usd_remaining); const asOf = parseEpochOrIsoMs(gift.as_of);
  if (remaining === null || !Number.isFinite(asOf) || asOf > now + 60_000) return blank(pool, 'usd', 'reading missing');
  if (now - asOf > GIFT_MAX_AGE_MS) return blank(pool, 'usd', 'reading stale');
  const expires = parseEpochOrIsoMs(gift.expires_at);
  if (Number.isFinite(expires) && expires <= now) {
    return { ...blank(pool, 'usd', 'expired'), resetAt: new Date(expires).toISOString(), verdict: 'expired', status: 'exhausted', summary: 'expired' };
  }
  const grantedRaw = usd(gift.usd_granted);
  const granted = grantedRaw !== null && grantedRaw > 0 && grantedRaw >= remaining ? grantedRaw : null;
  const known = { ...blank(pool, 'usd', ''), remainingUsd: remaining,
    usedPercent: granted === null ? null : roundTo((granted - remaining) / granted * 100, 1) };
  if (remaining === 0) return { ...known, reason: null, verdict: 'used-up', status: 'exhausted', summary: 'used up' };
  if (!Number.isFinite(expires)) return { ...known, reason: 'expiry date missing', summary: 'unknown: expiry date missing' };
  const hours = (expires - now) / HOUR_MS;
  const dated = { ...known, resetAt: new Date(expires).toISOString(), hoursLeft: hours, resetsIn: spendCountdown(hours) };
  const burn = usd(gift.usd_burn_per_hour);
  if (burn === null) return { ...dated, reason: 'no spend rate', summary: 'unknown: no spend rate' };
  const burnHours = burn * hours;
  if (!Number.isFinite(burnHours)) {
    return { ...dated, reason: 'projection out of range', burnPerHour: burn,
      summary: 'unknown: projection out of range' };
  }
  const unusedUsd = Math.max(0, remaining - burnHours);
  const behind = unusedUsd >= 1;
  const unusedPct = granted === null ? null : unusedUsd / granted * 100;
  const roundedUnusedUsd = roundTo(unusedUsd, 1);
  // roundTo's factor multiply overflows past ~1.8e307; the raw value stays finite.
  const projectedUnusedUsd = Number.isFinite(roundedUnusedUsd) ? roundedUnusedUsd : unusedUsd;
  return { ...dated, reason: null, burnPerHour: burn, projectedUnusedUsd, projectedUnusedPercent: unusedPct,
    projectedUsedPercent: unusedPct === null ? null : 100 - unusedPct, verdict: behind ? 'behind' : 'on-pace',
    status: behind ? 'behind' : 'on-pace',
    summary: behind ? `behind: ${Math.round(unusedUsd)} USD would go unused` : 'on pace' };
}

const ORDER: Record<SpendVerdict, number> = { behind: 0, unknown: 1, expired: 2, 'on-pace': 3, 'used-up': 4 };

/** Name shown to people: a credit or gift balance says so. */
export const spendLabel = (row: Pick<SpendRow, 'pool' | 'unit'>): string => row.unit === 'usd' ? `${row.pool} gift` : row.pool;

/** Share of the allowance projected to go unused; a gift with no known grant uses its balance. */
function wasteShare(row: SpendRow): number {
  if (row.projectedUnusedPercent !== null) return row.projectedUnusedPercent;
  return row.projectedUnusedUsd !== null && row.remainingUsd ? row.projectedUnusedUsd / row.remainingUsd * 100 : 0;
}

/** The sentence on top of `phm spend` and the Spend card. `pools` is already sorted. */
export function spendHeadline(pools: readonly SpendRow[]): string {
  const behind = pools.filter(row => row.status === 'behind');
  const unknown = pools.filter(row => row.status === 'unknown').length;
  const top = behind[0];
  if (top === undefined) {
    if (unknown < pools.length) return `Nothing measured will go unused${unknown > 0 ? `; ${unknown} unknown` : ''}.`;
    return pools.length > 0 && pools.every(row => row.reason === 'status missing or stale')
      ? 'Unknown: the dispatcher status is missing or stale.' : 'Unknown: no pool has a complete reading.';
  }
  const gift = top.unit === 'usd';
  const left = gift ? `${top.remainingUsd} USD left` : `${Math.round(100 - (top.usedPercent ?? 0))}% left`;
  const waste = top.burnPerHour === 0 ? 'nothing is using it'
    : gift ? `${Math.round(top.projectedUnusedUsd ?? 0)} USD would go unused` : `${Math.round(top.projectedUnusedPercent ?? 0)}% would go unused`;
  const more = behind.length > 1 ? `; ${behind.length - 1} more behind` : '';
  return `${spendLabel(top)}: ${left}, ${gift ? 'expires' : 'resets'} in ${top.resetsIn}, ${waste}${more}.`;
}

/** Rows sorted behind-first with the largest projected waste on top, then unknown; soonest reset first after that. */
export function projectUsageSpend(raw: unknown, now = Date.now()): SpendSnapshot {
  const { budget, asOf, fresh } = parseDispatchStatus(raw, now);
  const names = [...new Set([...SPEND_POOLS, ...Object.keys(budget).filter(k => k !== 'codex-cmp' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(k))])];
  const pools = names.map(pool => {
    const lane = asUsageRecord(budget[pool]);
    return isUsageRecord(lane.gift) || pool === 'claude-api'
      ? giftRow(pool, asUsageRecord(lane.gift), fresh, now) : percentRow(pool, lane, fresh, now);
  }).sort((a, b) => ORDER[a.verdict] - ORDER[b.verdict] || (a.verdict === 'behind' ? wasteShare(b) - wasteShare(a) : 0)
    || (a.hoursLeft ?? Infinity) - (b.hoursLeft ?? Infinity) || a.pool.localeCompare(b.pool));
  return { schema: USAGE_SPEND_SCHEMA, v: 1, asOf, headline: spendHeadline(pools), pools };
}

export async function readUsageSpend(path = join(process.env.ASHLR_RUNS_DIR ?? join(homedir(), '.ashlr-runs'), 'queue', 'status.json'), now = Date.now()): Promise<SpendSnapshot> {
  return projectUsageSpend(await readDispatchStatus(path), now);
}
