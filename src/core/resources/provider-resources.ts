/**
 * Provider-grouped resource rows for the Resources sidebar, built from the
 * fleet's own state files (all read-only, display fields only):
 *
 *   queue/pool-usage.json     pool-usage.v1, launchd ai.ashlr.pool-usage, ~180 s.
 *                             Per-pool window readings with the writer's own
 *                             per-reading `stale` verdict, plus `lane_health`.
 *   state/pools-balance.json  pools-balance.v1, org_credit_ingest.py, cadence_s
 *                             (600 s). Org promo credit balances with read_at.
 *   state/resource-pool.json  ai.ashlr.resource-pool. Liveness for agents and
 *                             runtimes that have no quota (Instinct, Dot).
 *
 * Plus the readings in provider-readings.ts, from readers the app already
 * runs: the Codex personal session reader, the resource-live sidecar's
 * verified readings, metrics/claude-quota.json, the account collector's
 * routing/capacity.json seat, and Dot's iMessage teammate/ack logs. A window
 * row shows the FRESHEST verified candidate across every source (a live one
 * beats a stale one), so a pool-usage gap no longer hides a reading another
 * reader already has.
 *
 * WHY THESE FILES. Before this view the sidebar's glance came from
 * state/resource-live.json, written only by the in-daemon capacity publisher.
 * With the daemon unloaded that file froze (2026-12-15: 10:46Z) and every row
 * aged into "stale 9h" while the launchd writers above kept refreshing every
 * few minutes. Freshness here is the reading's own time against its SOURCE's
 * cadence (3 × cadence, clamped 5–30 min, the pool gate's rule), never the
 * age of some other snapshot.
 *
 * Never throws; a missing or malformed file drops its rows and is reported in
 * `sources`. Account identifiers (emails, org ids) never cross into the view.
 */
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import {
  BURN_FRESH_MS, DOT_LIVE_WINDOW_MS, EMPTY_PROVIDER_READINGS, readProviderReadingsShared,
  type ProviderReadings, type WindowReading,
} from './provider-readings.js';
import {
  PROVIDER_RESOURCES_SCHEMA,
  type ProviderGroupId, type ProviderResourceGroup, type ProviderResourceRow, type ProviderResourcesSource,
  type ProviderResourcesView, type ResourceFreshness, type ResourceMeter, type ResourcePace, type ResourceStatus,
} from './provider-resources-types.js';

const MAX_BYTES = 1024 * 1024;
const CADENCE_FACTOR = 3;
const MIN_AGE_S = 1800;
const MAX_AGE_S = 7200;
/** pool_usage.py runs every 180 s (its generated_by says so; the doc has no cadence_s field). */
const POOL_USAGE_CADENCE_S = 180;
/** resource_pool.py's launchd interval. */
const RESOURCE_POOL_CADENCE_S = 300;
const POOLS_BALANCE_CADENCE_S = 600;
/** Org credits are re-read from the admin APIs about every 15 minutes: live for three reads. */
const ORG_CREDIT_FRESH_S = 45 * 60;
/**
 * How old a reading may be before it is stale, per pool, from each reader's real refresh
 * cadence (pool_usage.py's own fresh_s where it sets one). Age is measured from the reading's
 * own observed_at; the 3-minute document stamp says nothing about when a number was read.
 */
const DEFAULT_POOL_FRESH_S = 30 * 60;
const POOL_FRESH_S: Readonly<Record<string, number>> = {
  'claude-max': 2 * 3600,         // broker rate-limit headers, refreshed when the broker runs; a weekly limit moves slowly
  codex: 2 * 3600,                // codex app-server rate limits, read per session
  'claude-duet': 90 * 60,         // duet_usage_reader.py fresh_s 5400 (claude.ai usage OCR)
  'google-ultra': 30 * 60,        // agy usage, each pool-usage tick
  'antigravity-claude-gpt': 30 * 60,
  'anthropic-org': ORG_CREDIT_FRESH_S,
  'openai-org': ORG_CREDIT_FRESH_S,
  devin: 2 * 3600,                // devin_local_reader.py fresh_s 7200
  'glm-lite': 3600,
  'grok-bot': 6 * 3600,
  local: 30 * 60,
};
export function poolFreshS(poolId: string): number {
  return POOL_FRESH_S[poolId] ?? DEFAULT_POOL_FRESH_S;
}
function poolStaleAfter(pool: { id: string; observedAt: string | null; writerStale: boolean }): string | null {
  if (pool.writerStale || !pool.observedAt) return null;
  return new Date(Date.parse(pool.observedAt) + poolFreshS(pool.id) * 1000).toISOString();
}
/**
 * Claude Duet's weekly promotional credit. The live spend, the 24-hour cap and the
 * reset come from pool_usage.py (duet_usage_reader.py reads claude.ai Settings >
 * Usage); this constant is only the stated budget shown until that first reading.
 */
export const CLAUDE_DUET_WEEKLY_BUDGET_USD = 500;

type Json = Record<string, unknown>;

export interface ProviderResourceInputs {
  poolUsage: unknown;
  poolsBalance: unknown;
  resourcePool: unknown;
  /** Readings from the app's other readers; absent = none (pure builds, older callers). */
  readings?: ProviderReadings | null;
}

const record = (value: unknown): Json | null => value && typeof value === 'object' && !Array.isArray(value) ? value as Json : null;
const num = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) ? value : null;
const str = (value: unknown, max = 240): string | null => typeof value === 'string' && value.trim() !== '' && value.length <= max ? value : null;
function iso(value: unknown): string | null {
  const text = str(value, 64);
  if (!text) return null;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}
const clampPct = (value: number): number => Math.min(100, Math.max(0, value));

/**
 * Max reading age for a source cadence: 3 × cadence, clamped to 30 min–2 h. The floor is
 * 30 minutes, not the 3-minute writer's 9: launchd writers run late on a loaded Mac, and a
 * reading that is 8 minutes old must never read as stale.
 */
export function maxReadingAgeS(cadenceS: number | null): number {
  const cadence = cadenceS !== null && cadenceS > 0 ? cadenceS : POOL_USAGE_CADENCE_S;
  return Math.min(MAX_AGE_S, Math.max(MIN_AGE_S, CADENCE_FACTOR * cadence));
}

function balanceStaleAfter(readAt: string | null, cadenceS: number | null): string | null {
  if (!readAt) return null;
  return new Date(Date.parse(readAt) + Math.max(ORG_CREDIT_FRESH_S, maxReadingAgeS(cadenceS)) * 1000).toISOString();
}

function staleAfterOf(at: string | null, cadenceS: number | null): string | null {
  if (!at) return null;
  return new Date(Date.parse(at) + maxReadingAgeS(cadenceS) * 1000).toISOString();
}

/** live while now ≤ staleAfter; a reading with no staleAfter is stale; none at all is awaiting. */
export function freshnessAt(hasReading: boolean, staleAfter: string | null, nowMs: number): ResourceFreshness {
  if (!hasReading) return 'awaiting';
  return staleAfter !== null && nowMs <= Date.parse(staleAfter) ? 'live' : 'stale';
}

function docSource(doc: Json | null, cadenceS: number | null): ProviderResourcesSource {
  if (!doc) return { state: 'missing', generatedAt: null, cadenceS: null };
  return { state: 'ok', generatedAt: iso(doc['generated_at']), cadenceS };
}

/* ── pool-usage.v1 ─────────────────────────────────────────────────────── */

interface PoolReading {
  id: string;
  label: string | null;
  state: string | null;
  remainingPct: number | null;
  remainingUsd: number | null;
  limitUsd: number | null;
  /** Dollars spent of limitUsd (Claude Duet's weekly credit, read from claude.ai Settings > Usage). */
  spentUsd: number | null;
  dailyUsedUsd: number | null;
  dailyLimitUsd: number | null;
  dailyResetAt: string | null;
  resetAt: string | null;
  observedAt: string | null;
  /** The writer's own per-reading verdict. */
  writerStale: boolean;
  running: number;
  reason: string | null;
  note: string | null;
  source: string | null;
  plan: string | null;
}

function poolReadings(doc: Json | null): Map<string, PoolReading> {
  const out = new Map<string, PoolReading>();
  const pools = doc && Array.isArray(doc['pools']) ? doc['pools'] as unknown[] : [];
  for (const raw of pools) {
    const pool = record(raw);
    const id = str(pool?.['id'], 80);
    if (!pool || !id) continue;
    const lanes = record(pool['lanes']) ?? {};
    const running = Object.values(lanes).reduce<number>((sum, lane) => sum + (num(record(lane)?.['running']) ?? 0), 0);
    out.set(id, {
      id,
      label: str(pool['label'], 120),
      state: str(pool['state'], 24),
      remainingPct: num(pool['remaining_pct']),
      remainingUsd: num(pool['remaining_usd']),
      limitUsd: num(pool['limit_usd']),
      spentUsd: num(pool['spent_usd']),
      dailyUsedUsd: num(pool['daily_used_usd']),
      dailyLimitUsd: num(pool['daily_limit_usd']),
      dailyResetAt: iso(pool['daily_reset_at']),
      resetAt: iso(pool['reset_at']),
      observedAt: iso(pool['observed_at']),
      writerStale: pool['stale'] !== false,
      running,
      reason: str(pool['reason'], 400),
      note: str(pool['note'], 400),
      source: str(pool['source'], 240),
      plan: str(pool['plan'], 40),
    });
  }
  return out;
}

interface LaneHealth { healthy: boolean | null; recentJobs: number | null }

function laneHealth(doc: Json | null): Map<string, LaneHealth> {
  const out = new Map<string, LaneHealth>();
  for (const [lane, raw] of Object.entries(record(doc?.['lane_health']) ?? {})) {
    const row = record(raw);
    if (!row) continue;
    out.set(lane, { healthy: typeof row['healthy'] === 'boolean' ? row['healthy'] : null, recentJobs: num(row['recent_jobs']) });
  }
  return out;
}

/* ── pools-balance.v1 ──────────────────────────────────────────────────── */

interface BalanceRow { pool: string; remaining: number | null; limit: number | null; unit: string | null; expiresAt: string | null; resetAt: string | null; readAt: string | null }

function balanceRows(doc: Json | null): Map<string, BalanceRow> {
  const out = new Map<string, BalanceRow>();
  if (!doc || doc['schema'] !== 'pools-balance.v1') return out;
  const raw = doc['pools'];
  const rows: Array<[string | null, unknown]> = Array.isArray(raw)
    ? raw.map(row => [str(record(row)?.['pool'], 80), row])
    : Object.entries(record(raw) ?? {}).map(([key, row]) => [key, row]);
  for (const [pool, value] of rows) {
    const row = record(value);
    if (!pool || !row) continue;
    out.set(pool, {
      pool,
      remaining: num(row['remaining']),
      limit: num(row['hard_limit']),
      unit: str(row['unit'], 16),
      expiresAt: iso(row['expires_at']),
      resetAt: iso(row['reset_at']),
      readAt: iso(row['read_at']) ?? iso(doc['generated_at']),
    });
  }
  return out;
}

/* ── resource-pool.json (liveness only) ────────────────────────────────── */

interface PoolEntry { verified: boolean | null; stale: boolean; observedAt: string | null; reason: string | null; source: string | null }

function poolEntries(doc: Json | null): Map<string, PoolEntry> {
  const out = new Map<string, PoolEntry>();
  const entries = doc && Array.isArray(doc['entries']) ? doc['entries'] as unknown[] : [];
  for (const raw of entries) {
    const entry = record(raw);
    const id = str(entry?.['entry'], 80) ?? str(entry?.['id'], 80);
    if (!entry || !id) continue;
    const login = record(entry['login_state']);
    out.set(id, {
      verified: typeof login?.['verified'] === 'boolean' ? login['verified'] as boolean : null,
      stale: entry['stale'] !== false,
      observedAt: iso(entry['observed_at']) ?? iso(entry['measured_at']),
      reason: str(entry['reason'], 400),
      source: str(entry['source'], 240),
    });
  }
  return out;
}

/* ── rows ──────────────────────────────────────────────────────────────── */

interface Ctx {
  now: number;
  poolUsageAt: string | null;
  pools: Map<string, PoolReading>;
  health: Map<string, LaneHealth>;
  balances: Map<string, BalanceRow>;
  balanceCadence: number;
  entries: Map<string, PoolEntry>;
  entriesAt: string | null;
  readings: ProviderReadings;
}

function base(id: string, brand: string, title: string, subtitle: string): Omit<ProviderResourceRow, 'kind' | 'meter' | 'status' | 'freshness'> {
  return { id, brand, title, subtitle, sharesWith: null, resetsAt: null, expiresAt: null, observedAt: null, staleAfter: null, note: null, source: null };
}

/**
 * A pool-usage window as a meter row. The writer re-derives every pool each
 * 180 s and keeps `stale:false` only while the underlying reading is inside
 * its own cadence, so "live" needs both: the writer's verdict and a current
 * pool-usage document. When the document stops refreshing the row goes stale
 * on the 3 × cadence rule instead of trusting an old verdict forever.
 */
interface WindowCandidate { leftPercent: number; resetsAt: string | null; observedAt: string | null; staleAfter: string | null; source: string | null }

const atMs = (at: string | null): number => {
  const ms = at ? Date.parse(at) : NaN;
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
};
const isLive = (staleAfter: string | null, now: number): boolean => staleAfter !== null && now <= atMs(staleAfter);

/** A live candidate beats a stale one; among equals the newest observation wins. */
export function freshestCandidate<T extends { observedAt: string | null; staleAfter: string | null }>(candidates: readonly T[], now: number): T | null {
  const live = candidates.filter(c => isLive(c.staleAfter, now) && atMs(c.observedAt) <= now + 60_000);
  const pool = live.length ? live : candidates;
  return [...pool].sort((a, b) => atMs(b.observedAt) - atMs(a.observedAt))[0] ?? null;
}

function windowRow(ctx: Ctx, poolId: string, id: string, brand: string, title: string, subtitle: string, extra: readonly WindowReading[] = []): ProviderResourceRow | null {
  const pool = ctx.pools.get(poolId);
  const weekly = extra.filter(reading => reading.window === 'weekly');
  if (!pool && !weekly.length) return null;
  const candidates: WindowCandidate[] = weekly.map(reading => ({ leftPercent: clampPct(100 - reading.usedPercent), resetsAt: reading.resetsAt,
    observedAt: reading.observedAt, staleAfter: reading.staleAfter, source: reading.source }));
  if (pool && pool.remainingPct !== null) {
    candidates.push({ leftPercent: clampPct(pool.remainingPct), resetsAt: pool.resetAt, observedAt: pool.observedAt,
      staleAfter: poolStaleAfter(pool), source: pool.source });
  }
  const best = freshestCandidate(candidates, ctx.now);
  const meter: ResourceMeter | null = best ? { unit: 'percent', leftPercent: best.leftPercent, remaining: null, limit: null } : null;
  // The 5-hour window rides along in the tooltip when a live reading has it.
  const short = freshestCandidate(extra.filter(reading => reading.window === '5h' && isLive(reading.staleAfter, ctx.now)), ctx.now);
  const running = pool?.running ?? 0;
  const notes = [
    running > 0 ? `${running} running on this allowance.` : null,
    short ? `5-hour window: ${Math.round(clampPct(100 - short.usedPercent))}% left.` : null,
  ].filter((line): line is string => line !== null);
  const resetsAt = best?.resetsAt ?? pool?.resetAt ?? null;
  return {
    ...base(id, brand, title, subtitle),
    kind: 'meter', meter, status: null,
    resetsAt: resetsAt && Date.parse(resetsAt) > ctx.now ? resetsAt : null,
    observedAt: best?.observedAt ?? pool?.observedAt ?? null,
    staleAfter: best?.staleAfter ?? null,
    freshness: freshnessAt(best !== null, best?.staleAfter ?? null, ctx.now),
    note: best ? (notes.join(' ') || null) : 'Awaiting the first verified reading from this account.',
    source: best?.source ?? pool?.source ?? null,
  };
}

/** An org promo grant: pools-balance first (it is the direct admin-API read), pool-usage as the fallback. */
function creditRow(ctx: Ctx, balanceId: string, poolId: string, id: string, brand: string, title: string, subtitle: string): ProviderResourceRow | null {
  const balance = ctx.balances.get(balanceId);
  const pool = ctx.pools.get(poolId);
  if (!balance && !pool) return null;
  const remaining = balance?.remaining ?? pool?.remainingUsd ?? null;
  const limit = balance?.limit ?? pool?.limitUsd ?? null;
  const hasReading = remaining !== null && limit !== null && limit > 0;
  const observedAt = balance ? balance.readAt : pool?.observedAt ?? null;
  const staleAfter = !hasReading ? null : balance
    ? balanceStaleAfter(balance.readAt, ctx.balanceCadence)
    : pool ? poolStaleAfter(pool) : null;
  const expiresAt = balance?.expiresAt ?? null;
  const resetsAt = balance?.resetAt ?? pool?.resetAt ?? null;
  return {
    ...base(id, brand, title, subtitle),
    kind: 'meter',
    meter: hasReading ? { unit: 'usd', leftPercent: clampPct(remaining! / limit! * 100), remaining: Math.max(0, remaining!), limit } : null,
    status: null,
    resetsAt: resetsAt && Date.parse(resetsAt) > ctx.now ? resetsAt : null,
    expiresAt: expiresAt && Date.parse(expiresAt) > ctx.now ? expiresAt : null,
    observedAt,
    staleAfter,
    freshness: freshnessAt(hasReading, staleAfter, ctx.now),
    note: balance ? 'Read from the org admin API. No card on file, so it can never bill past the grant.' : pool?.reason ?? null,
    source: balance ? 'state/pools-balance.json (org admin API)' : pool?.source ?? null,
  };
}

function statusRow(row: Omit<ProviderResourceRow, 'kind' | 'meter' | 'freshness' | 'staleAfter'> & { status: ResourceStatus }, cadenceS: number, now: number, seen: boolean): ProviderResourceRow {
  const staleAfter = seen ? staleAfterOf(row.observedAt, cadenceS) : null;
  return { ...row, kind: 'status', meter: null, staleAfter, freshness: freshnessAt(seen && row.observedAt !== null, staleAfter, now) };
}

function openaiRows(ctx: Ctx): ProviderResourceRow[] {
  const rows: Array<ProviderResourceRow | null> = [
    windowRow(ctx, 'codex', 'openai:codex-cli', 'codex', 'Codex CLI', 'ChatGPT plan · weekly limit', ctx.readings.codex),
  ];
  const api = ctx.health.get('openai-api');
  if (api) {
    rows.push(statusRow({
      ...base('openai:api-key', 'codex', 'OpenAI API', 'API key · no subscription limit'),
      status: { connected: true, verified: api.healthy, running: (api.recentJobs ?? 0) > 0, activeJobs: null },
      observedAt: ctx.poolUsageAt,
      note: api.recentJobs !== null ? `${api.recentJobs} recent jobs on the openai-api lane. Billed to the org credits below.` : 'Billed to the org credits below.',
      source: 'queue/pool-usage.json lane_health[openai-api]',
    }, POOL_USAGE_CADENCE_S, ctx.now, true));
  }
  rows.push(creditRow(ctx, 'openai-org-promo', 'openai-org', 'openai:org-credits', 'codex', 'OpenAI credits', 'Org promo grant · monthly'));
  const comms = ctx.readings.dot;
  const dot = ctx.entries.get('dot');
  if (comms) rows.push(dotCommsRow(comms, ctx.now));
  else if (dot) {
    const seen = dot.observedAt !== null && !dot.stale;
    rows.push(statusRow({
      ...base('openai:dot', 'codex', 'Dot', 'Agent on the Codex account · outside the weekly limit'),
      status: { connected: seen, verified: dot.verified, running: seen, activeJobs: null },
      observedAt: dot.observedAt,
      note: seen ? null : 'No Dot status reading on this Mac yet.',
      source: dot.source,
    }, RESOURCE_POOL_CADENCE_S, ctx.now, seen));
  }
  return rows.filter((row): row is ProviderResourceRow => row !== null);
}

/**
 * Dot from its comms evidence: the newest text from Dot (teammate log) or the
 * newest acknowledged reply. Recent evidence reads "Connected · verified ·
 * running"; older evidence goes stale and the row reads "Last seen Xh ago".
 */
function dotCommsRow(comms: NonNullable<ProviderReadings['dot']>, now: number): ProviderResourceRow {
  const last = freshestCandidate([comms.lastInboundAt, comms.lastReplyAt].filter((at): at is string => at !== null)
    .map(at => ({ observedAt: at, staleAfter: null })), now)?.observedAt ?? null;
  const staleAfter = last ? new Date(Date.parse(last) + DOT_LIVE_WINDOW_MS).toISOString() : null;
  const live = isLive(staleAfter, now);
  return {
    ...base('openai:dot', 'codex', 'Dot', 'Agent on the Codex account · outside the weekly limit'),
    kind: 'status', meter: null,
    status: { connected: true, verified: true, running: live, activeJobs: null },
    observedAt: last, staleAfter, freshness: freshnessAt(last !== null, staleAfter, now),
    note: 'From Dot\'s iMessage channel: its newest message or acknowledged reply. Message text is never read here.',
    source: 'imessage teammate log and ack journal',
  };
}

/** Duet's credit is read about every 30 minutes, so its reading goes stale on that cadence, not the 3-minute writer's. */
const DUET_READING_MAX_AGE_S = 90 * 60;

/**
 * Claude Duet has its own weekly credit and a 24-hour cap, separate from the Claude Max
 * limit. With a reading the row is a dollar bar (spent of the weekly credit); without one it
 * waits for the first reading rather than borrowing the Claude Max bar.
 */
function duetRow(duet: PoolReading, ctx: Ctx): ProviderResourceRow {
  const limit = duet.limitUsd !== null && duet.limitUsd > 0 ? duet.limitUsd : CLAUDE_DUET_WEEKLY_BUDGET_USD;
  const spent = duet.spentUsd !== null && duet.limitUsd !== null && duet.limitUsd > 0 ? duet.spentUsd : null;
  const left = spent === null ? null : Math.max(0, limit - spent);
  const staleAfter = spent !== null && !duet.writerStale && duet.observedAt ? new Date(Date.parse(duet.observedAt) + DUET_READING_MAX_AGE_S * 1000).toISOString() : null;
  const resetsAt = duet.resetAt && Date.parse(duet.resetAt) > ctx.now ? duet.resetAt : null;
  const daily = duet.dailyLimitUsd !== null && duet.dailyUsedUsd !== null
    ? `24-hour cap: $${Math.round(duet.dailyUsedUsd * 100) / 100} of $${duet.dailyLimitUsd} used.`
    : '';
  return {
    ...base('anthropic:duet', 'claude', 'Claude Duet', 'Own weekly credit · separate from Claude Max'),
    kind: 'meter',
    meter: left === null ? null : { unit: 'usd', leftPercent: clampPct(left / limit * 100), remaining: left, limit },
    status: null, resetsAt,
    observedAt: duet.observedAt, staleAfter, freshness: freshnessAt(spent !== null, staleAfter, ctx.now), source: duet.source,
    budget: { weeklyUsd: limit, spentUsd: spent, resetsAt },
    // The 24-hour cap only means something beside a current spend reading.
    cap: spent !== null && duet.dailyLimitUsd !== null && duet.dailyLimitUsd > 0 && duet.dailyUsedUsd !== null && duet.dailyUsedUsd >= 0
      ? { label: '24-hour cap', usedUsd: duet.dailyUsedUsd, limitUsd: duet.dailyLimitUsd,
        resetsAt: duet.dailyResetAt && Date.parse(duet.dailyResetAt) > ctx.now ? duet.dailyResetAt : null }
      : null,
    note: spent === null
      ? 'No Duet usage reading yet. Duet has its own weekly credit; it only falls back to Claude Max when that credit or its 24-hour cap is used up.'
      : ('Duet spends its own weekly credit first and falls back to Claude Max only when the credit or the 24-hour cap is used up. ' + daily).trim(),
  };
}

function anthropicRows(ctx: Ctx): ProviderResourceRow[] {
  const max = windowRow(ctx, 'claude-max', 'anthropic:claude-max', 'claude', 'Claude Max', 'Claude Code subscription · weekly limit', ctx.readings.claude);
  const rows: Array<ProviderResourceRow | null> = [max];
  const duet = ctx.pools.get('claude-duet');
  if (duet) rows.push(duetRow(duet, ctx));
  rows.push(creditRow(ctx, 'anthropic-org-promo', 'anthropic-org', 'anthropic:org-credits', 'claude', 'Anthropic credits', 'Org promo grant · monthly'));
  return rows.filter((row): row is ProviderResourceRow => row !== null);
}

function localRows(ctx: Ctx): ProviderResourceRow[] {
  const pool = ctx.pools.get('local');
  if (!pool) return [];
  const seen = pool.state === 'local' && !pool.writerStale;
  return [statusRow({
    ...base('local:models', 'local', 'Local models', 'oMLX / Ollama · no quota'),
    status: { connected: seen, verified: seen ? true : null, running: pool.running > 0, activeJobs: pool.running },
    observedAt: ctx.poolUsageAt,
    note: pool.running > 0 ? `${pool.running} running on this Mac.` : 'Runtime up; nothing running on it right now.',
    source: pool.source,
  }, POOL_USAGE_CADENCE_S, ctx.now, seen)];
}

function agentRows(ctx: Ctx): ProviderResourceRow[] {
  const instinct = ctx.entries.get('instinct');
  if (!instinct) return [];
  const seen = instinct.observedAt !== null && !instinct.stale;
  return [statusRow({
    ...base('agents:instinct', 'instinct', 'Instinct', 'iMessage agent · no quota'),
    status: { connected: seen, verified: instinct.verified, running: seen, activeJobs: null },
    observedAt: instinct.observedAt ?? ctx.entriesAt,
    note: 'Liveness from its launchd job; message data is never read.',
    source: instinct.source,
  }, RESOURCE_POOL_CADENCE_S, ctx.now, seen)];
}

/**
 * Which resource-live allowance's measured burn paces a provider row. The
 * burn only attaches when its reset window is the row's own (same reset, or
 * same expiry for a credit grant, within a few minutes of jitter), so a burn
 * measured on another account or an earlier window never paces this one.
 */
const PACE_ALLOWANCE: Readonly<Record<string, string>> = {
  'openai:codex-cli': 'codex-personal',
  'anthropic:claude-max': 'claude-weekly',
  'cognition:devin': 'devin',
  'zai:glm-coding-lite': 'glm-lite',
  'xai:grok': 'grok-bot',
  'openai:org-credits': 'openai-api',
};
/** Providers restate a reset to the second, minute or hour; a burn within this of the row's reset is the same window. */
const PACE_WINDOW_SLACK_MS = 5 * 60_000;

export function paceFor(row: ProviderResourceRow, burn: ProviderReadings['burn'], nowMs: number): ResourcePace | null {
  const allowance = PACE_ALLOWANCE[row.id];
  const reading = allowance ? burn?.[allowance] : undefined;
  if (!reading || row.kind !== 'meter' || !row.meter) return null;
  const deadline = row.resetsAt ?? row.expiresAt;
  const window = reading.resetsAt === null ? NaN : Date.parse(reading.resetsAt);
  if (!deadline || !Number.isFinite(window) || Math.abs(Date.parse(deadline) - window) > PACE_WINDOW_SLACK_MS) return null;
  const to = Date.parse(reading.to);
  if (!Number.isFinite(to) || to > nowMs + 60_000 || nowMs - to > BURN_FRESH_MS || !Number.isFinite(reading.pctPerHour) || reading.pctPerHour < 0) return null;
  return {
    pctPerHour: Math.round(reading.pctPerHour * 1000) / 1000,
    measuredFrom: reading.from, measuredTo: reading.to,
    staleAfter: new Date(to + BURN_FRESH_MS).toISOString(),
  };
}

/** Pure: parsed documents → the provider view (exported for tests). */
export function buildProviderResources(inputs: ProviderResourceInputs, nowMs: number): ProviderResourcesView {
  const poolUsage = record(inputs.poolUsage);
  const validUsage = poolUsage && poolUsage['schema'] === 'pool-usage.v1' ? poolUsage : null;
  const poolsBalance = record(inputs.poolsBalance);
  const validBalance = poolsBalance && poolsBalance['schema'] === 'pools-balance.v1' ? poolsBalance : null;
  const resourcePool = record(inputs.resourcePool);
  const balanceCadence = num(validBalance?.['cadence_s']) ?? POOLS_BALANCE_CADENCE_S;
  const ctx: Ctx = {
    now: nowMs,
    poolUsageAt: iso(validUsage?.['generated_at']),
    pools: poolReadings(validUsage),
    health: laneHealth(validUsage),
    balances: balanceRows(validBalance),
    balanceCadence,
    entries: poolEntries(resourcePool),
    entriesAt: iso(resourcePool?.['generated_at']),
    readings: inputs.readings ?? EMPTY_PROVIDER_READINGS,
  };
  const groups: Array<[ProviderGroupId, string, string, ProviderResourceRow[]]> = [
    ['openai', 'OpenAI', 'codex', openaiRows(ctx)],
    ['anthropic', 'Anthropic', 'claude', anthropicRows(ctx)],
    ['google', 'Google', 'gemini', [
      windowRow(ctx, 'google-ultra', 'google:ultra', 'gemini', 'Google AI Ultra', 'Gemini · weekly limit'),
      windowRow(ctx, 'antigravity-claude-gpt', 'google:antigravity-claude-gpt', 'gemini', 'Antigravity', 'Claude & GPT models · weekly limit'),
    ].filter((row): row is ProviderResourceRow => row !== null)],
    ['cognition', 'Cognition', 'devin', [
      windowRow(ctx, 'devin', 'cognition:devin', 'devin', 'Devin', `${ctx.pools.get('devin')?.plan ?? 'Subscription'} plan · weekly limit`),
    ].filter((row): row is ProviderResourceRow => row !== null)],
    ['xai', 'xAI', 'grok', [
      windowRow(ctx, 'grok-bot', 'xai:grok', 'grok', 'Grok', 'Ultra plan · weekly limit'),
    ].filter((row): row is ProviderResourceRow => row !== null)],
    ['zai', 'Z.ai', 'zai', [
      windowRow(ctx, 'glm-lite', 'zai:glm-coding-lite', 'zai', 'GLM Coding Lite', 'Z.ai coding plan'),
    ].filter((row): row is ProviderResourceRow => row !== null)],
    ['local', 'This Mac', 'local', localRows(ctx)],
    ['agents', 'Agents', 'generic', agentRows(ctx)],
  ];
  return {
    schema: PROVIDER_RESOURCES_SCHEMA,
    generatedAt: new Date(nowMs).toISOString(),
    sources: {
      poolUsage: poolUsage && !validUsage ? { state: 'invalid', generatedAt: null, cadenceS: null } : docSource(validUsage, POOL_USAGE_CADENCE_S),
      poolsBalance: poolsBalance && !validBalance ? { state: 'invalid', generatedAt: null, cadenceS: null } : docSource(validBalance, balanceCadence),
      resourcePool: docSource(resourcePool, RESOURCE_POOL_CADENCE_S),
    },
    providers: groups.filter(([, , , rows]) => rows.length > 0)
      .map(([id, label, brand, rows]): ProviderResourceGroup => ({ id, label, brand, rows: rows.map(row => {
        const pace = paceFor(row, ctx.readings.burn, nowMs);
        return pace ? { ...row, pace } : row;
      }) })),
  };
}

/* ── file reads ────────────────────────────────────────────────────────── */

/** Bounded, no-follow JSON read. null for missing, oversized, unreadable or malformed. */
export async function readStateJson(path: string): Promise<unknown> {
  try {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > MAX_BYTES) return null;
      const buffer = Buffer.alloc(Math.min(MAX_BYTES + 1, stat.size + 1));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead > MAX_BYTES) return null;
      return JSON.parse(buffer.subarray(0, bytesRead).toString('utf8')) as unknown;
    } finally { await handle.close(); }
  } catch { return null; }
}

export interface ProviderResourcePaths { poolUsage: string; poolsBalance: string; resourcePool: string }

/** Same overrides as the router and the world reader: ASHLR_RUNS_DIR, ASHLR_POOLS_BALANCE. */
export function providerResourcePaths(runsDir: string, env: NodeJS.ProcessEnv = process.env): ProviderResourcePaths {
  const balance = env['ASHLR_POOLS_BALANCE']?.trim();
  return {
    poolUsage: join(runsDir, 'queue', 'pool-usage.json'),
    poolsBalance: balance ? (isAbsolute(balance) ? balance : resolve(balance)) : join(runsDir, 'state', 'pools-balance.json'),
    resourcePool: join(runsDir, 'state', 'resource-pool.json'),
  };
}

/**
 * `readings`: inject for tests and probes; omitted, the app's existing readers
 * run (shared for 20 s per runs directory, each failure dropping only itself).
 */
export async function readProviderResources(runsDir: string, nowMs = Date.now(), env: NodeJS.ProcessEnv = process.env,
  readings?: () => Promise<ProviderReadings>): Promise<ProviderResourcesView> {
  const paths = providerResourcePaths(runsDir, env);
  const [poolUsage, poolsBalance, resourcePool, extra] = await Promise.all([
    readStateJson(paths.poolUsage), readStateJson(paths.poolsBalance), readStateJson(paths.resourcePool),
    (readings ?? (() => readProviderReadingsShared(runsDir, nowMs)))().catch(() => EMPTY_PROVIDER_READINGS),
  ]);
  return buildProviderResources({ poolUsage, poolsBalance, resourcePool, readings: extra }, nowMs);
}
