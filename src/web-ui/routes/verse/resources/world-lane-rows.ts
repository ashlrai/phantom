/**
 * Map ashlr.world-model/v1 JSON onto one resource-bar row per lane.
 *
 * Numbers come only from a fresh field. A missing key, a null, a stale
 * freshness, or an observedAt past the usage-sensor staleness window is
 * unknown. Reset and the exhaustion verdict are read when the lane carries
 * them (pacing rows) and otherwise from the same document's observe window.
 * This module does not fetch, and it does not fill a gap with zero.
 */
import { laneBar, sameLaneBar, type LaneBar } from './world-lane-bar.js';
import { USAGE_SENSOR_STALE_MS } from '../../../../core/usage/sensor-reading.js';
import { relativeTime } from '../../../lib/relative-time.js';

/** Same bound as usage.sensors.v1. A reading this old is not current. */
export const WORLD_LANE_STALE_MS = USAGE_SENSOR_STALE_MS;

export type LaneFreshness = 'fresh' | 'stale' | 'unknown';
export type LaneForecast = 'early' | 'on-pace' | 'underuse' | 'unknown';
export type LaneEngine = 'claude' | 'codex' | 'grok' | 'local' | 'devin' | 'cursor' | 'gemini' | 'dot' | 'other';

export interface WorldLaneRow {
  history: { points: { t: number; fraction: number; gapBefore: boolean }[];
    exhaustAt: string | null; resetAt: string | null; burnPerHour: number | null } | null;
  key: string;
  lane: string;
  label: string;
  engine: LaneEngine;
  usage: string;
  limit: string;
  billing: string;
  remaining: string;
  reset: string;
  resetAt: string | null;
  /** Countdown to the fresh reset, e.g. "resets in 3h 12m"; null when the reset is unknown. */
  resetIn: string | null;
  burn: string;
  forecast: LaneForecast;
  forecastText: string;
  /** Hours-from-now of exhaustion, divided by hours-to-reset. Null when either time is unknown. */
  exhaustFraction: number | null;
  /** Measured usage and projected shares of the lane limit. */
  bar: LaneBar;
  source: string;
  observedAt: string | null;
  freshness: LaneFreshness;
  age: string;
  summary: string;
}

interface Signal {
  present: boolean;
  value: number | string | null;
  source: string | null;
  observedAt: string | null;
  freshness: LaneFreshness;
}

interface LaneSpec {
  lane: string;
  label: string;
  engine: LaneEngine;
  match: readonly string[];
}

const CANONICAL: readonly LaneSpec[] = [
  { lane: 'claude-max', label: 'Claude subscription', engine: 'claude', match: ['claude-max', 'claude', 'claude-subscription'] },
  { lane: 'claude-api', label: 'Claude API', engine: 'claude', match: ['claude-api'] },
  { lane: 'codex-personal', label: 'Codex personal', engine: 'codex', match: ['codex-personal'] },
  { lane: 'codex-cmp', label: 'Codex CMP', engine: 'codex', match: ['codex-cmp'] },
  { lane: 'devin', label: 'Devin', engine: 'devin', match: ['devin'] },
  { lane: 'devin-swe-flash', label: 'Devin Flash', engine: 'devin', match: ['devin-swe-flash', 'devin-flash'] },
  { lane: 'dot', label: 'Dot', engine: 'dot', match: ['dot'] },
  { lane: 'instinct', label: 'Instinct', engine: 'other', match: ['instinct'] },
  { lane: 'grok-ultra', label: 'Grok', engine: 'grok', match: ['grok-ultra', 'grok'] },
  { lane: 'cursor-cloud', label: 'Cursor cloud', engine: 'cursor', match: ['cursor-cloud', 'cursor'] },
  { lane: 'local', label: 'Local / oMLX', engine: 'local', match: ['local', 'omlx', 'ollama'] },
];

const EXTRA: Readonly<Record<string, { label: string; engine: LaneEngine }>> = {
  'claude:fable': { label: 'Fable 5.2 · planning and orchestration', engine: 'claude' },
  'devin-swe-flash': { label: 'Devin SWE Flash', engine: 'devin' },
  'devin-weekly': { label: 'Devin weekly', engine: 'devin' },
  'grok-bot': { label: 'Grok Bot', engine: 'grok' },
  terra: { label: 'Terra', engine: 'other' },
  zai: { label: 'GLM Lite', engine: 'other' },
  gemini: { label: 'Gemini', engine: 'gemini' },
  agy: { label: 'Antigravity', engine: 'gemini' },
  instinct: { label: 'Instinct', engine: 'other' },
  omlx: { label: 'oMLX', engine: 'local' },
  ollama: { label: 'Ollama', engine: 'local' },
};

const ABSENT: Signal = { present: false, value: null, source: null, observedAt: null, freshness: 'unknown' };

/** The canonical lane a seat or lane id belongs to, by the same aliases the bar uses. */
export function canonicalLaneFor(id: string): string | null {
  return CANONICAL.find((spec) => spec.match.includes(id))?.lane ?? null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function isFreshness(value: unknown): value is LaneFreshness {
  return value === 'fresh' || value === 'stale' || value === 'unknown';
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function clock(nowMs: number): number {
  return Number.isFinite(nowMs) ? nowMs : Date.now();
}

function quantity(value: number): string {
  const digits = Math.abs(value) >= 100 ? 0 : 2;
  return value.toFixed(digits).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
}

function unitSuffix(unit: string | null, perHour: boolean): string {
  const suffix = unit === 'percent' ? '%' : unit === 'acu' ? ' ACU' : unit ? ` ${unit}` : '';
  if (!perHour) return suffix;
  if (unit === 'percent') return '%/h';
  if (unit === 'acu') return ' ACU/h';
  if (unit) return ` ${unit}/h`;
  return '/h';
}

function safeUnit(value: string): string | null {
  return /^[A-Za-z%][A-Za-z0-9%._-]{0,24}$/.test(value) ? value : null;
}

export function observationAge(observedAt: string | null, nowMs: number): string {
  const reading = relativeTime(observedAt, clock(nowMs));
  return reading ? reading.seconds < 60 ? 'just now' : reading.text : 'unknown';
}

function isoLabel(value: string): string | null {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  const date = new Date(ms);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;
  const hours = date.getUTCHours();
  const h12 = hours % 12 === 0 ? 12 : hours % 12;
  const minutes = String(date.getUTCMinutes()).padStart(2, '0');
  return `${months[date.getUTCMonth()]} ${date.getUTCDate()}, ${h12}:${minutes} ${hours < 12 ? 'AM' : 'PM'} UTC`;
}

export function resetCountdown(resetAt: string | null, nowMs: number): string | null {
  if (!resetAt) return null;
  const left = Date.parse(resetAt) - clock(nowMs);
  if (!Number.isFinite(left)) return null;
  if (left <= 0) return 'reset due';
  const minutes = Math.ceil(left / 60_000);
  if (minutes < 60) return `resets in ${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `resets in ${hours}h${minutes % 60 ? ` ${minutes % 60}m` : ''}`;
  const days = Math.floor(hours / 24);
  return `resets in ${days}d${hours % 24 ? ` ${hours % 24}h` : ''}`;
}

function forecastText(verdict: LaneForecast): string {
  switch (verdict) {
    case 'early':
      return 'exhausts before reset';
    case 'on-pace':
      return 'meets reset';
    case 'underuse':
      return 'allowance left at reset';
    case 'unknown':
      return 'unknown';
    default: {
      const never: never = verdict;
      return never;
    }
  }
}

function laneFreshness(lane: Record<string, unknown>): LaneFreshness {
  if (isFreshness(lane['freshness'])) return lane['freshness'];
  if (lane['stale'] === true) return 'stale';
  if (lane['status'] === 'fresh') return 'fresh';
  if (lane['status'] === 'unknown') return 'unknown';
  return 'unknown';
}

function readWrapped(raw: unknown): Signal {
  const record = asRecord(raw);
  if (!record || !isFreshness(record['freshness']) || !('value' in record)) return ABSENT;
  const source = typeof record['source'] === 'string' && record['source'].length > 0 ? record['source'] : null;
  const observedAt = typeof record['observedAt'] === 'string' && Number.isFinite(Date.parse(record['observedAt'])) ? record['observedAt'] : null;
  const freshness = record['freshness'];
  if (freshness !== 'fresh') return { present: true, value: null, source, observedAt, freshness };
  const numeric = finiteNumber(record['value']);
  if (numeric !== null) return { present: true, value: numeric, source, observedAt, freshness };
  if (typeof record['value'] === 'string') return { present: true, value: record['value'], source, observedAt, freshness };
  if (record['value'] === null) return { present: true, value: null, source, observedAt, freshness: 'unknown' };
  return { present: true, value: null, source, observedAt, freshness: 'unknown' };
}

function readLaneSignal(lane: Record<string, unknown>, key: string): Signal {
  if (!(key in lane)) return ABSENT;
  const wrapped = readWrapped(lane[key]);
  if (wrapped.present) return wrapped;
  const raw = lane[key];
  const freshness = laneFreshness(lane);
  const source = typeof lane['source'] === 'string' && lane['source'].length > 0 ? lane['source'] : null;
  const observedAt = typeof lane['observedAt'] === 'string' && Number.isFinite(Date.parse(lane['observedAt'])) ? lane['observedAt'] : null;
  if (raw === null) return { present: true, value: null, source, observedAt, freshness: freshness === 'fresh' ? 'unknown' : freshness };
  const numeric = finiteNumber(raw);
  const text = typeof raw === 'string' ? raw : null;
  if (numeric === null && text === null) return { present: true, value: null, source, observedAt, freshness: 'unknown' };
  if (freshness !== 'fresh') return { present: true, value: null, source, observedAt, freshness };
  return { present: true, value: numeric ?? text, source, observedAt, freshness: 'fresh' };
}

function windowFor(windows: readonly Record<string, unknown>[], lane: string): Record<string, unknown> | null {
  return windows.find((window) => window['lane'] === lane) ?? null;
}

function fromWindow(window: Record<string, unknown> | null, key: string): Signal {
  if (!window || !(key in window)) return ABSENT;
  const source = typeof window['source'] === 'string' && window['source'].length > 0 ? window['source'] : null;
  const observedAt = typeof window['observedAt'] === 'string' && Number.isFinite(Date.parse(window['observedAt'])) ? window['observedAt'] : null;
  const status = window['status'];
  const freshness: LaneFreshness = status === 'fresh' ? 'fresh' : 'unknown';
  const raw = window[key];
  if (freshness !== 'fresh') return { present: true, value: null, source, observedAt, freshness };
  if (raw === null) return { present: true, value: null, source, observedAt, freshness: 'unknown' };
  const numeric = finiteNumber(raw);
  if (numeric !== null) return { present: true, value: numeric, source, observedAt, freshness };
  if (typeof raw === 'string') return { present: true, value: raw, source, observedAt, freshness };
  return { present: true, value: null, source, observedAt, freshness: 'unknown' };
}

function ageOut(signal: Signal, nowMs: number, staleAfter: string | null): Signal {
  if (!signal.present) return signal;
  const observed = signal.observedAt ? Date.parse(signal.observedAt) : NaN;
  if (Number.isFinite(observed) && observed > nowMs) return { ...signal, value: null, freshness: 'unknown' };
  const deadline = staleAfter ? Date.parse(staleAfter) : NaN;
  const aged = (Number.isFinite(observed) && nowMs >= observed + WORLD_LANE_STALE_MS)
    || (Number.isFinite(deadline) && nowMs >= deadline);
  if (signal.freshness === 'stale' || aged) return { ...signal, value: null, freshness: 'stale' };
  return signal;
}

function measure(lane: Record<string, unknown>, windows: readonly Record<string, unknown>[], key: string, nowMs: number): Signal {
  const own = readLaneSignal(lane, key);
  if (own.present) return ageOut(own, nowMs, typeof lane['staleAfter'] === 'string' ? lane['staleAfter'] : null);
  const laneName = typeof lane['lane'] === 'string' ? lane['lane'] : '';
  const window = windowFor(windows, laneName);
  const deadline = window && typeof window['staleAfter'] === 'string' ? window['staleAfter'] : null;
  return ageOut(fromWindow(window, key), nowMs, deadline);
}

function numberText(signal: Signal, unit: string | null, kind: 'used' | 'remaining' | 'burn'): string {
  if (signal.freshness !== 'fresh' || typeof signal.value !== 'number') return 'unknown';
  const amount = quantity(signal.value);
  if (kind === 'burn') return `${amount}${unitSuffix(unit, true)}`;
  return `${amount}${unitSuffix(unit, false)}`;
}

function usageText(used: Signal, limit: Signal, unit: string | null): string {
  if (used.freshness !== 'fresh' || typeof used.value !== 'number') return 'unknown';
  if (unit !== 'percent' && limit.freshness === 'fresh' && typeof limit.value === 'number') {
    return `${quantity(used.value)} of ${quantity(limit.value)}${unitSuffix(unit, false)}`;
  }
  const suffix = unitSuffix(unit, false);
  return suffix ? `${quantity(used.value)}${suffix}` : `${quantity(used.value)} used`;
}

function verdictOf(signal: Signal): LaneForecast {
  if (signal.freshness !== 'fresh' || typeof signal.value !== 'string') return 'unknown';
  switch (signal.value) {
    case 'early':
    case 'on-pace':
    case 'underuse':
    case 'unknown':
      return signal.value;
    default:
      return 'unknown';
  }
}

function freshNumber(signal: Signal): number | null {
  return signal.freshness === 'fresh' && typeof signal.value === 'number' ? signal.value : null;
}

function unitOf(lane: Record<string, unknown>, windows: readonly Record<string, unknown>[], nowMs: number): string | null {
  const own = measure(lane, windows, 'unit', nowMs);
  if (own.freshness === 'fresh' && typeof own.value === 'string') return safeUnit(own.value);
  if (own.present) return null;
  const laneName = typeof lane['lane'] === 'string' ? lane['lane'] : '';
  const window = windowFor(windows, laneName);
  if (!window || window['status'] !== 'fresh') return null;
  const observed = typeof window['observedAt'] === 'string' ? Date.parse(window['observedAt']) : NaN;
  const deadline = typeof window['staleAfter'] === 'string' ? Date.parse(window['staleAfter']) : NaN;
  if (Number.isFinite(observed) && (observed > nowMs || nowMs >= observed + WORLD_LANE_STALE_MS)) return null;
  if (Number.isFinite(deadline) && nowMs >= deadline) return null;
  if (typeof window['unit'] === 'string') return safeUnit(window['unit']);
  if (typeof window['remainingUnit'] === 'string') return safeUnit(window['remainingUnit']);
  return null;
}

function badgeOf(primary: Signal, nowMs: number): { freshness: LaneFreshness; observedAt: string | null; age: string } {
  const observedAt = primary.observedAt;
  if (primary.freshness === 'stale') return { freshness: 'stale', observedAt, age: observationAge(observedAt, nowMs) };
  if (primary.freshness === 'fresh' && observedAt) return { freshness: 'fresh', observedAt, age: observationAge(observedAt, nowMs) };
  return { freshness: 'unknown', observedAt, age: observationAge(observedAt, nowMs) };
}

function fractionOf(exhaustAt: Signal, resetAt: Signal, nowMs: number): number | null {
  if (exhaustAt.freshness !== 'fresh' || resetAt.freshness !== 'fresh') return null;
  if (typeof exhaustAt.value !== 'string' || typeof resetAt.value !== 'string') return null;
  const exhaust = Date.parse(exhaustAt.value);
  const reset = Date.parse(resetAt.value);
  const span = reset - nowMs;
  if (!Number.isFinite(exhaust) || !Number.isFinite(reset) || !(span > 0)) return null;
  return (exhaust - nowMs) / span;
}

function unknownRow(lane: string, label: string, engine: LaneEngine, key: string): WorldLaneRow {
  const summary = `${label}: usage unknown, remaining unknown, reset unknown, burn unknown, forecast unknown. Source unknown. Observed unknown.`;
  return {
    key, lane, label, engine, history: null, usage: 'unknown', limit: 'unknown', billing: engine === 'local' ? 'local' : 'unknown',
    remaining: 'unknown', reset: 'unknown', resetAt: null, resetIn: null,
    burn: 'unknown', forecast: 'unknown', forecastText: 'unknown', exhaustFraction: null,
    bar: laneBar({ used: null, limit: null, unit: null, burn: null, resetAt: null, verdict: 'unknown', nowMs: 0 }),
    source: 'unknown', observedAt: null, freshness: 'unknown', age: 'unknown', summary,
  };
}

function parseHistory(raw: unknown): WorldLaneRow['history'] {
  const h = asRecord(raw);
  if (!h || !Array.isArray(h['points'])) return null;
  const points = h['points'].flatMap(rawPoint => {
    const p = asRecord(rawPoint);
    const t = typeof p?.['observedAt'] === 'string' ? Date.parse(p['observedAt']) : NaN;
    const used = p?.['used'], limit = p?.['limit'];
    return Number.isFinite(t) && typeof used === 'number' && Number.isFinite(used)
      && typeof limit === 'number' && Number.isFinite(limit) && limit > 0 && Number.isFinite(used / limit)
      ? [{ t, fraction: used / limit, gapBefore: p?.['gapBefore'] === true }] : [];
  });
  const stamp = (v: unknown): string | null => typeof v === 'string' && Number.isFinite(Date.parse(v)) ? v : null;
  const rate = asRecord(h['burn'])?.['perHour'];
  return points.length ? { points, exhaustAt: stamp(h['exhaustAt']), resetAt: stamp(h['resetAt']),
    burnPerHour: typeof rate === 'number' && Number.isFinite(rate) && rate >= 0 ? rate : null } : null;
}

function project(lane: Record<string, unknown>, label: string, engine: LaneEngine, windows: readonly Record<string, unknown>[], nowMs: number, key: string): WorldLaneRow {
  const laneName = typeof lane['lane'] === 'string' ? lane['lane'] : key;
  const used = measure(lane, windows, 'used', nowMs);
  const limit = measure(lane, windows, 'limit', nowMs);
  const remaining = measure(lane, windows, 'remaining', nowMs);
  const burn = measure(lane, windows, 'burnRate', nowMs);
  const reset = measure(lane, windows, 'resetAt', nowMs);
  const exhaust = measure(lane, windows, 'forecastExhaustAt', nowMs);
  const verdict = verdictOf(measure(lane, windows, 'forecastVsReset', nowMs));
  const unit = unitOf(lane, windows, nowMs);
  const primary = used.present ? used : remaining;
  const badge = badgeOf(primary, nowMs);
  const resetAt = reset.freshness === 'fresh' && typeof reset.value === 'string' && isoLabel(reset.value) ? reset.value : null;
  const overall = measure(lane, windows, 'fableOverallWeeklyUsedPercent', nowMs);
  const weekly = measure(lane, windows, 'claudeWeeklyUsedPercent', nowMs);
  const usage = laneName === 'claude:fable'
    ? `${numberText(overall, 'percent', 'used')} of Claude weekly limit · Claude ${numberText(weekly, 'percent', 'used')}`
    : usageText(used, limit, unit);
  const remainingText = numberText(remaining, unit, 'remaining');
  const burnText = numberText(burn, unit, 'burn');
  const resetText = resetAt ? isoLabel(resetAt) ?? 'unknown' : 'unknown';
  const text = forecastText(verdict);
  const source = primary.source ?? 'unknown';
  const summary = `${label}: usage ${usage}, remaining ${remainingText}, reset ${resetText}, burn ${burnText}, forecast ${text}. Source ${source}. Observed ${badge.freshness}${badge.observedAt ? ` ${badge.observedAt}` : ''}.`;
  return {
    key, lane: laneName, label, engine, history: parseHistory(lane['history']), usage,
    limit: numberText(limit, unit, 'used'), billing: engine === 'local' ? 'local' : 'unknown',
    remaining: remainingText, reset: resetText, resetAt,
    resetIn: resetCountdown(resetAt, nowMs), burn: burnText, forecast: verdict, forecastText: text,
    exhaustFraction: fractionOf(exhaust, reset, nowMs),
    bar: laneBar({ used: freshNumber(used), limit: freshNumber(limit), unit, burn: freshNumber(burn), resetAt, verdict, nowMs }),
    source, observedAt: badge.observedAt, freshness: badge.freshness, age: badge.age, summary,
  };
}

function extractLanes(document: unknown): Record<string, unknown>[] {
  const sensors = asRecord(asRecord(document)?.['sensors']);
  const list = sensors?.['lanes'];
  if (!Array.isArray(list)) return [];
  return list.flatMap((item) => {
    const record = asRecord(item);
    return record && typeof record['lane'] === 'string' && record['lane'].length > 0 ? [record] : [];
  });
}

function extractWindows(document: unknown): Record<string, unknown>[] {
  const views = asRecord(asRecord(document)?.['views']);
  const observe = asRecord(views?.['observe']);
  const usage = asRecord(observe?.['usage']);
  const list = usage?.['windows'];
  if (!Array.isArray(list)) return [];
  return list.flatMap((item) => {
    const record = asRecord(item);
    return record && typeof record['lane'] === 'string' ? [record] : [];
  });
}

export function extraIdentity(lane: string): { label: string; engine: LaneEngine } {
  const known = EXTRA[lane] ?? CANONICAL.find((spec) => spec.lane === lane);
  if (known) return { label: known.label, engine: known.engine };
  if (lane.startsWith('claude')) return { label: lane, engine: 'claude' };
  if (lane.startsWith('codex')) return { label: lane, engine: 'codex' };
  if (lane.startsWith('devin')) return { label: lane, engine: 'devin' };
  if (lane.startsWith('grok')) return { label: lane, engine: 'grok' };
  if (lane.startsWith('cursor')) return { label: lane, engine: 'cursor' };
  if (lane === 'dot') return { label: 'Dot', engine: 'dot' };
  return { label: lane, engine: 'other' };
}

function findLane(lanes: readonly Record<string, unknown>[], names: readonly string[], used: ReadonlySet<number>): number {
  for (const name of names) {
    const index = lanes.findIndex((lane, i) => !used.has(i) && lane['lane'] === name);
    if (index !== -1) return index;
  }
  return -1;
}

/** One row per canonical lane, then any other lane the snapshot lists, in document order. */
export function worldLaneRows(document: unknown, nowMs: number): WorldLaneRow[] {
  const now = clock(nowMs);
  const lanes = extractLanes(document);
  const windows = extractWindows(document);
  const used = new Set<number>();
  const seen = new Map<string, number>();
  const keyFor = (lane: string): string => {
    const count = seen.get(lane) ?? 0;
    seen.set(lane, count + 1);
    return count === 0 ? lane : `${lane}:${count}`;
  };
  const rows: WorldLaneRow[] = [];
  for (const spec of CANONICAL) {
    const index = findLane(lanes, spec.match, used);
    if (index === -1) {
      rows.push(unknownRow(spec.lane, spec.label, spec.engine, keyFor(spec.lane)));
      continue;
    }
    used.add(index);
    rows.push(project(lanes[index]!, spec.label, spec.engine, windows, now, keyFor(spec.lane)));
  }
  lanes.forEach((lane, index) => {
    if (used.has(index)) return;
    const id = String(lane['lane']);
    const extra = extraIdentity(id);
    rows.push(project(lane, extra.label, extra.engine, windows, now, keyFor(id)));
  });
  const pool = asRecord(asRecord(document)?.['resourcePool']);
  const entries = Array.isArray(pool?.['entries']) ? pool['entries'] : [];
  const live = asRecord(pool?.['live']);
  const readings = Array.isArray(live?.['readings']) ? live['readings'] : [];
  const aliases: Record<string, string> = { 'claude-weekly': 'claude-max', 'devin-flash': 'devin-swe-flash', grok: 'grok-ultra', cursor: 'cursor-cloud', 'glm-lite': 'zai', antigravity: 'agy' };
  for (const raw of [...entries, ...readings]) {
    const item = asRecord(raw);
    if (!item) continue;
    const id = typeof item['id'] === 'string' ? item['id'] : typeof item['lane'] === 'string' ? item['lane'] : typeof item['name'] === 'string' ? item['name'] : null;
    if (!id) continue;
    const lane = aliases[id] ?? id;
    let index = rows.findIndex(row => row.lane === lane);
    if (index < 0) {
      const identity = extraIdentity(lane);
      rows.push(unknownRow(lane, identity.label, identity.engine, keyFor(lane)));
      index = rows.length - 1;
    }
    const previous = rows[index]!;
    const observedAt = typeof item['observed_at'] === 'string' ? item['observed_at'] : typeof item['measured_at'] === 'string' ? item['measured_at'] : null;
    const observed = observedAt ? Date.parse(observedAt) : NaN;
    const stale = item['stale'] === true || item['stale_over_1h'] === true || (Number.isFinite(observed) && now - observed >= WORLD_LANE_STALE_MS);
    const current = !stale && Number.isFinite(observed) && observed <= now && item['verified'] !== false;
    const billing = typeof item['billing_type'] === 'string' ? item['billing_type'] : previous.billing;
    const oldObserved = previous.observedAt ? Date.parse(previous.observedAt) : NaN;
    if (previous.freshness === 'fresh' && (!current || (Number.isFinite(oldObserved) && oldObserved > observed))) {
      rows[index] = { ...previous, billing };
      continue;
    }
    const unit = typeof item['unit'] === 'string' ? safeUnit(item['unit']) : null;
    const wrapped = (value: unknown): Signal => ({ present: true, value: current && typeof value === 'number' && Number.isFinite(value) ? value : null, source: null, observedAt, freshness: current ? 'fresh' : stale ? 'stale' : 'unknown' });
    const usage = wrapped(item['used'] ?? item['usage'] ?? item['used_pct']);
    const limit = wrapped(item['limit']);
    const remaining = wrapped(item['remaining']);
    const resetRaw = item['reset_at'] ?? item['reset_or_expiry'];
    const resetAt = current && typeof resetRaw === 'string' && isoLabel(resetRaw) ? resetRaw : null;
    const freshness: LaneFreshness = stale ? 'stale' : current ? 'fresh' : 'unknown';
    rows[index] = { ...previous, billing, usage: usageText(usage, limit, unit), limit: numberText(limit, unit, 'used'),
      remaining: numberText(remaining, unit, 'remaining'), resetAt, reset: resetAt ? isoLabel(resetAt)! : 'unknown',
      resetIn: resetCountdown(resetAt, now), observedAt, freshness, age: observationAge(observedAt, now),
      source: typeof item['source'] === 'string' ? item['source'] : 'resource pool',
      summary: `${previous.label}: ${billing}, usage ${usageText(usage, limit, unit)}, limit ${numberText(limit, unit, 'used')}, ${freshness}.` };
  }
  return rows;
}

/** True when two mapped rows would paint the same pixels. */
export function sameWorldLaneRow(left: WorldLaneRow, right: WorldLaneRow): boolean {
  return left.key === right.key && left.lane === right.lane && left.label === right.label
    && left.engine === right.engine && left.usage === right.usage && left.limit === right.limit && left.billing === right.billing && left.remaining === right.remaining
    && left.reset === right.reset && left.resetAt === right.resetAt && left.resetIn === right.resetIn && left.burn === right.burn
    && left.forecast === right.forecast && left.forecastText === right.forecastText
    && left.exhaustFraction === right.exhaustFraction && sameLaneBar(left.bar, right.bar) && left.source === right.source
    && left.observedAt === right.observedAt && left.freshness === right.freshness && left.age === right.age
    && left.summary === right.summary && JSON.stringify(left.history) === JSON.stringify(right.history);
}
