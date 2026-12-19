/** Advisory projection of measured usage history; the default reader may record local observations. */
import { isAbsolute } from 'node:path';
import { readUsageHistory, type UsageHistoryV1 } from '../core/fleet/usage-history.js';
import { readStoredUsageBrief } from '../core/fleet/usage-brief-stored.js';
import { sanitizePublicJson } from '../core/util/public-json.js';

const SCHEMA = 'fleet.usage-attention.v1';
const POOL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const usage = `Usage: phm fleet usage-attention [--pool <exact-id>] [--json] [--max-age-seconds <positive integer>] [--stored-only] [--runs-dir <absolute-path>]
Advisory measured runway attention. The default history read may record observations locally.
JSON attention rows include reason: a bounded code for unknown runway, otherwise null.
--stored-only reads stored history without probing providers or recording observations; generated_at is projection time.
--runs-dir selects an existing snapshot and requires --stored-only.
This does not change routing or authorize dispatch. Target pace is measured advice, not admission authority.
--max-age-seconds requires every selected observation to be recent, including on-pace and omitted pools.
Exit 0: healthy evidence with no attention; 1: attention or incomplete evidence; 2: invalid arguments or unavailable reader.`;
type Reader = (pool?: string, storedOnly?: boolean, runsDir?: string) => Promise<UsageHistoryV1>;
type Verdict = 'runs dry early' | 'will leave usage unspent' | 'unknown' | 'on pace';
const rank: Record<Verdict, number> = { 'runs dry early': 0, 'will leave usage unspent': 1, unknown: 2, 'on pace': 3 };
const reasons = new Map<string, string>([
  ['no readings yet', 'no_readings'],
  ['reset time unknown', 'reset_time_unknown'],
  ['reset passed; waiting for a new reading', 'reset_passed'],
  ['only one reading', 'only_one_reading'],
  ['latest reading is stale', 'latest_reading_stale'],
  ['readings are identical; no pace yet', 'readings_identical'],
  ['latest usage change is stale', 'latest_usage_change_stale'],
]);
const number = (v: unknown): number | null => typeof v === 'number' && Number.isFinite(v) ? v : null;
const timestamp = (v: unknown): string | null => typeof v === 'string' && v.length <= 40 && Number.isFinite(Date.parse(v)) && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(v) ? v : null;

function project(row: UsageHistoryV1['pools'][number]) {
  const runway = row?.runway;
  const used = number(row?.used_pct);
  const observed = timestamp(row?.observed_at);
  const reset = timestamp(row?.reset_at);
  const invalidPace = runway?.verdict === 'on pace' && (used === null || used < 0 || used > 100 || observed === null || reset === null || Date.parse(reset) <= Date.parse(observed));
  const verdict: Verdict = invalidPace ? 'unknown' : runway && Object.hasOwn(rank, runway.verdict) ? runway.verdict : 'unknown';
  return {
    pool: typeof row?.pool === 'string' && POOL.test(row.pool) ? row.pool : 'unknown', verdict,
    reason: invalidPace ? 'invalid_measurement_evidence' : verdict === 'unknown' ? reasons.get(runway?.reason ?? '') ?? 'unknown_evidence' : null,
    used_pct: used, observed_at: observed, reset_at: reset,
    pace_per_hour: number(runway?.pace_per_hour), pace_6h_per_hour: number(runway?.pace_6h_per_hour),
    runway_hours: number(runway?.runway_hours), hours_to_reset: number(runway?.hours_to_reset),
    hours_early: number(runway?.hours_early), unspent_pct: number(runway?.unspent_pct),
    target_pace_per_hour: number(runway?.target_pace_per_hour),
  };
}

async function run(args: string[], read: Reader, now: () => number): Promise<number> {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) { console.log(usage); return 0; }
  const fail = (message: string): number => {
    const receipt = sanitizePublicJson({ schema: SCHEMA, error: message });
    if (args.includes('--json')) console.log(JSON.stringify(receipt)); else console.error(message);
    return 2;
  };
  let json = false;
  let storedOnly = false;
  let pool: string | undefined;
  let runsDir: string | undefined;
  let maxAgeSeconds: number | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--json' && !json) json = true;
    else if (args[i] === '--stored-only' && !storedOnly) storedOnly = true;
    else if (args[i] === '--pool' && pool === undefined && POOL.test(args[i + 1] ?? '')) pool = args[++i];
    else if (args[i] === '--runs-dir' && runsDir === undefined) {
      const value = args[i + 1];
      if (!value || !value.trim() || value.startsWith('-') || !isAbsolute(value) || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) return fail('Invalid arguments.');
      runsDir = value; i++;
    }
    else if (args[i] === '--max-age-seconds' && maxAgeSeconds === undefined && /^[0-9]+$/.test(args[i + 1] ?? '')) {
      const value = Number(args[++i]);
      if (!Number.isSafeInteger(value) || value <= 0) return fail('Invalid arguments.');
      maxAgeSeconds = value;
    }
    else return fail('Invalid arguments.');
  }
  if (runsDir !== undefined && !storedOnly) return fail('Invalid arguments.');
  let history: UsageHistoryV1;
  try { history = runsDir !== undefined ? await read(pool, true, runsDir) : storedOnly ? await read(pool, true) : await read(pool); } catch { return fail('Usage history unavailable.'); }
  const rows = Array.isArray(history?.pools) ? history.pools.map(project) : [];
  const selected = pool === undefined ? rows : rows.filter(row => row.pool === pool);
  const evaluatedMs = maxAgeSeconds === undefined ? undefined : now();
  const freshnessRows = evaluatedMs === undefined ? undefined : selected.map(row => {
    const observed = row.observed_at === null ? NaN : Date.parse(row.observed_at);
    const ageSeconds = Number.isFinite(observed) && observed <= evaluatedMs ? (evaluatedMs - observed) / 1000 : null;
    return { pool: row.pool, ageSeconds, satisfied: ageSeconds !== null && ageSeconds <= maxAgeSeconds! };
  });
  const freshness = freshnessRows === undefined ? undefined : {
    evaluatedAt: new Date(evaluatedMs!).toISOString(), maxAgeSeconds: maxAgeSeconds!,
    satisfied: freshnessRows.length > 0 && freshnessRows.every(row => row.satisfied),
    pools: freshnessRows.slice(0, 40), pools_total: freshnessRows.length, pools_omitted: Math.max(0, freshnessRows.length - 40),
  };
  const counts = { dryEarly: 0, unspent: 0, unknown: 0, onPace: 0 };
  for (const row of selected) {
    if (row.verdict === 'runs dry early') counts.dryEarly++;
    else if (row.verdict === 'will leave usage unspent') counts.unspent++;
    else if (row.verdict === 'on pace') counts.onPace++;
    else counts.unknown++;
  }
  const attention = selected.filter(row => row.verdict !== 'on pace').sort((a, b) => rank[a.verdict] - rank[b.verdict] || (a.pool < b.pool ? -1 : a.pool > b.pool ? 1 : 0));
  const source_state = ['healthy', 'missing', 'degraded'].includes(history?.source_state) ? history.source_state : 'degraded';
  const report = sanitizePublicJson({ schema: SCHEMA, generated_at: timestamp(history?.generated_at), source_state,
    ...(storedOnly ? { source_mode: 'stored-only', readOnly: true } : {}),
    ...(pool === undefined ? {} : { selection: { pool, matched: selected.length > 0 } }), counts,
    ...(freshness === undefined ? {} : { freshness }),
    attention: attention.slice(0, 40), total: attention.length, omitted: Math.max(0, attention.length - 40),
  }) as { counts: typeof counts; attention: typeof attention; total: number; omitted: number; source_state: string };
  if (json) console.log(JSON.stringify(report));
  else {
    const lines = [`Usage attention: ${counts.dryEarly} dry early, ${counts.unspent} unspent, ${counts.unknown} unknown, ${counts.onPace} on pace; source ${report.source_state}.`,
      ...(storedOnly ? ['Stored-only: generated_at is projection time, not fresh measurement time.'] : []),
      ...report.attention.map(row => `${row.pool}: ${row.verdict}${row.reason ? ` (${row.reason.replaceAll('_', ' ')})` : ''}; measured target pace ${row.target_pace_per_hour === null ? 'unknown' : `${row.target_pace_per_hour} points/hour`}.`),
      ...(report.omitted ? [`${report.omitted} attention rows omitted.`] : []),
      ...(freshness ? [`Freshness budget ${freshness.maxAgeSeconds}s: ${freshness.satisfied ? 'satisfied' : 'not satisfied'}.`] : []),
      ...(pool !== undefined && !selected.length ? ['Selected pool has no matching evidence.'] : []),
      ...(!selected.length ? ['Usage evidence is unavailable.'] : [])];
    console.log(String(sanitizePublicJson(lines.join('\n'))).replace(CONTROL, char => char === '\n' ? '\n' : ' '));
  }
  return source_state !== 'healthy' || !selected.length || attention.length > 0 || freshness?.satisfied === false ? 1 : 0;
}

// Non-async export follows the convention loader without changing generated registries.
export function cmdFleetUsageAttention(args: string[], read: Reader = (pool, storedOnly, runsDir) => storedOnly
  ? readStoredUsageBrief({ ...(pool === undefined ? {} : { pool }), ...(runsDir === undefined ? {} : { runsDir }) })
  : readUsageHistory(pool === undefined ? {} : { pool }), now: () => number = Date.now): Promise<number> {
  return run(args, read, now);
}
