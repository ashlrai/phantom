/** `phm fleet usage-brief [--pool <name>] [--stored-only] [--json]`: one bounded, public-safe runway briefing from the measured usage history, ready to paste into the shared bus. Thin: core/fleet/usage-history.ts. */
import { isAbsolute } from 'node:path';
import { readUsageHistory, resetWords, type PoolUsageSeries, type UsageHistoryV1 } from '../core/fleet/usage-history.js';
import { readStoredUsageBrief } from '../core/fleet/usage-brief-stored.js';
import { sanitizePublicJson } from '../core/util/public-json.js';

export const USAGE_BRIEF_SCHEMA = 'fleet.usage-brief.v1' as const;
/** Hard bound on pools in one briefing; the report names what was omitted. */
const USAGE_BRIEF_MAX_POOLS = 40;
const POOL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

const usage = `Usage: phm fleet usage-brief [--pool <name>] [--json] [--max-age-seconds <positive integer>] [--stored-only] [--runs-dir <absolute-path>]
One compact, public-safe usage runway briefing from the measured history (phm fleet usage-history is the full series).
Prints the generated time and source state, then one line per pool: used share, reset time, runway verdict,
measured pace and target pace when known. Unknown runway includes a bounded reason; nothing is estimated.
This read may record fresh observations locally (metrics/usage-history.json). Reported usage does not
authorize dispatch and does not certify any provider balance.
--stored-only projects the already-stored history read-only: no provider is probed, no observation is recorded,
and generated time is projection time, never a fresh measurement time.
--runs-dir selects an existing snapshot and requires --stored-only.
At most ${USAGE_BRIEF_MAX_POOLS} pools are shown; the report names the total and the omitted count, and a
truncated briefing exits 1. --pool narrows the read to one pool; a selection with no matching observation exits 1.
--max-age-seconds requires every listed observation to be no older than the budget (inclusive);
missing, invalid or future observations and empty results fail. Freshness failure exits 1.
--json prints ${USAGE_BRIEF_SCHEMA} {schema,v,generated_at,source_state,source_mode?,readOnly?,selection?,
pools:[{pool,used_pct,observed_at,reset_at,verdict,reason,pace_per_hour,pace_6h_per_hour,runway_hours,hours_to_reset,
hours_early,unspent_pct,target_pace_per_hour}],pools_total,pools_omitted,truncated}: an allowlisted summary,
never the stored observation rows or their free-text fields. source_mode and readOnly appear only for --stored-only.
Exit status: 0 on healthy or missing evidence with nothing omitted, 1 on degraded or unavailable evidence,
a missed selection or truncation, 2 on a usage error.`;

type UsageBriefReader = (pool?: string, storedOnly?: boolean, runsDir?: string) => Promise<UsageHistoryV1>;
type BriefPool = {
  pool: string; used_pct: number | null; observed_at: string | null; reset_at: string | null; verdict: string; reason: string | null;
  pace_per_hour: number | null; pace_6h_per_hour: number | null; runway_hours: number | null;
  hours_to_reset: number | null; hours_early: number | null; unspent_pct: number | null; target_pace_per_hour: number | null;
};

const num = (v: unknown): number | null => typeof v === 'number' && Number.isFinite(v) ? v : null;
const text = (v: unknown): string | null => typeof v === 'string' ? v.replace(CONTROL, ' ').trim() || null : null;
const reasons = new Map<string, string>([
  ['no readings yet', 'no_readings'],
  ['reset time unknown', 'reset_time_unknown'],
  ['reset passed; waiting for a new reading', 'reset_passed'],
  ['only one reading', 'only_one_reading'],
  ['latest reading is stale', 'latest_reading_stale'],
  ['readings are identical; no pace yet', 'readings_identical'],
  ['latest usage change is stale', 'latest_usage_change_stale'],
]);

/** Allowlist projection: only measured scalars leave the reader's row; free-text and extra keys never do. */
function briefPool(row: unknown): BriefPool {
  const r = (row ?? {}) as Partial<PoolUsageSeries> & { runway?: unknown };
  const runway = (r.runway ?? {}) as Record<string, unknown>;
  const verdict = text(runway.verdict) ?? 'unknown';
  return {
    pool: text(r.pool) ?? '', used_pct: num(r.used_pct), observed_at: text(r.observed_at), reset_at: text(r.reset_at),
    verdict, reason: verdict === 'unknown' ? reasons.get(typeof runway.reason === 'string' ? runway.reason : '') ?? 'unknown_evidence' : null,
    pace_per_hour: num(runway.pace_per_hour), pace_6h_per_hour: num(runway.pace_6h_per_hour),
    runway_hours: num(runway.runway_hours), hours_to_reset: num(runway.hours_to_reset),
    hours_early: num(runway.hours_early), unspent_pct: num(runway.unspent_pct), target_pace_per_hour: num(runway.target_pace_per_hour),
  };
}

const byPool = (a: BriefPool, b: BriefPool): number => (a.pool < b.pool ? -1 : a.pool > b.pool ? 1 : 0);
const paceText = (v: number | null): string => v === null ? 'unknown' : `${Math.round(v * 100) / 100} pts/h`;
const usedText = (v: number | null): string => v === null ? 'used unknown' : `${Math.round(v * 10) / 10}% used`;

function briefLine(pool: BriefPool, nowMs: number): string {
  return `${pool.pool}: ${usedText(pool.used_pct)} · ${resetWords(pool.reset_at, nowMs)} · verdict ${pool.verdict}`
    + (pool.reason ? ` (${pool.reason.replaceAll('_', ' ')})` : '')
    + ` · pace ${paceText(pool.pace_per_hour)} · target ${paceText(pool.target_pace_per_hour)}`;
}

async function runUsageBrief(args: string[], read: UsageBriefReader): Promise<number> {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) { console.log(usage); return 0; }
  let json = false;
  let storedOnly = false;
  let pool: string | undefined;
  let runsDir: string | undefined;
  let maxAgeSeconds: number | undefined;
  // --json can sit after the flag that fails, so the usage refusal reads it
  // off raw argv; the refusal is one parseable sanitized document on stdout.
  const usageFail = (): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schema: USAGE_BRIEF_SCHEMA, error: usage.split('\n')[0] }));
    console.error(usage); return 2;
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--json' && !json) json = true;
    else if (arg === '--stored-only' && !storedOnly) storedOnly = true;
    else if (arg === '--pool' && pool === undefined && POOL.test(args[i + 1] ?? '')) pool = args[++i]!;
    else if (arg === '--runs-dir' && runsDir === undefined) {
      const value = args[i + 1];
      if (!value || !value.trim() || value.startsWith('-') || !isAbsolute(value) || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) return usageFail();
      runsDir = value; i++;
    }
    else if (arg === '--max-age-seconds' && maxAgeSeconds === undefined && /^[0-9]+$/.test(args[i + 1] ?? '')) {
      const value = Number(args[++i]);
      if (!Number.isSafeInteger(value) || value <= 0) return usageFail();
      maxAgeSeconds = value;
    } else return usageFail();
  }
  if (runsDir !== undefined && !storedOnly) return usageFail();
  let history: UsageHistoryV1;
  try {
    history = runsDir !== undefined ? await read(pool, true, runsDir) : storedOnly ? await read(pool, true) : await read(pool);
  } catch {
    // Fixed diagnostic only: a thrown read can carry paths or account identifiers.
    const error = 'Unable to read the usage briefing. Check the runs dir with `phm doctor`, or drop `--stored-only` to take a fresh reading, then retry.';
    if (json) console.log(JSON.stringify({ schema: USAGE_BRIEF_SCHEMA, error }));
    else console.error(error);
    return 1;
  }
  const rows = Array.isArray(history?.pools) ? history.pools : [];
  const all = rows.map(briefPool).sort(byPool);
  const selected = pool === undefined ? all : all.filter(row => row.pool === pool);
  const shown = selected.slice(0, USAGE_BRIEF_MAX_POOLS);
  const omitted = selected.length - shown.length;
  const state = text(history?.source_state);
  const degraded = state !== 'healthy' && state !== 'missing';
  const selection = pool === undefined ? undefined : { pool, matched: selected.length > 0 };
  const evaluatedMs = maxAgeSeconds === undefined ? undefined : Date.now();
  const freshnessPools = evaluatedMs === undefined ? undefined : shown.map(row => {
    const observed = row.observed_at === null ? NaN : Date.parse(row.observed_at);
    const ageSeconds = Number.isFinite(observed) && observed <= evaluatedMs ? (evaluatedMs - observed) / 1000 : null;
    return { pool: row.pool, ageSeconds, satisfied: ageSeconds !== null && ageSeconds <= maxAgeSeconds! };
  });
  const freshness = freshnessPools === undefined ? undefined : {
    maxAgeSeconds: maxAgeSeconds!, evaluatedAt: new Date(evaluatedMs!).toISOString(),
    satisfied: freshnessPools.length > 0 && freshnessPools.every(row => row.satisfied), pools: freshnessPools,
  };
  const brief = {
    schema: USAGE_BRIEF_SCHEMA, v: 1, generated_at: text(history?.generated_at),
    source_state: state ?? 'degraded',
    ...(storedOnly ? { source_mode: 'stored-only' as const, readOnly: true as const } : {}),
    ...(selection ? { selection } : {}),
    ...(freshness ? { freshness } : {}),
    pools: shown, pools_total: selected.length, pools_omitted: omitted, truncated: omitted > 0,
  };
  const publicBrief = sanitizePublicJson(brief) as typeof brief;
  if (json) {
    console.log(JSON.stringify(publicBrief));
  } else {
    const nowMs = Date.parse(publicBrief.generated_at ?? '') || Date.now();
    const lines = [
      `Usage brief generated ${publicBrief.generated_at || 'unknown'}; source ${publicBrief.source_state}.`,
      storedOnly
        ? 'Stored-only projection: no provider was probed and no history was recorded; generated time is projection time only.'
        : 'This read may record fresh observations locally; reported usage does not authorize dispatch or certify provider balance.',
      ...(publicBrief.source_state === 'degraded' ? ['Evidence is degraded; treat the readings as unverified.'] : []),
      ...(publicBrief.selection ? [publicBrief.selection.matched
        ? `Pool ${publicBrief.selection.pool}: matched.` : `Pool ${publicBrief.selection.pool}: unknown (no matching observation).`] : []),
      ...(publicBrief.truncated ? [`Showing ${publicBrief.pools.length} of ${publicBrief.pools_total} pools; ${publicBrief.pools_omitted} omitted.`] : []),
      ...(publicBrief.pools.length ? publicBrief.pools.map(row => briefLine(row, nowMs)) : ['No readings yet.']),
      ...(publicBrief.freshness ? [
        `Freshness budget ${publicBrief.freshness.maxAgeSeconds}s: ${publicBrief.freshness.satisfied ? 'satisfied' : 'not satisfied'}.`,
        ...publicBrief.freshness.pools.filter(row => !row.satisfied).map(row =>
          `Pool ${row.pool}: freshness ${row.ageSeconds === null ? 'unknown' : 'stale'}.`),
      ] : []),
    ];
    for (const line of lines) console.log(line.replace(CONTROL, ' '));
  }
  return degraded || omitted > 0 || selection?.matched === false || freshness?.satisfied === false ? 1 : 0;
}

// Convention export is deliberately non-async so the generated fleet registry
// (scripts/gen-fleet-registry.mjs) leaves this verb unlisted until a registry
// owner regenerates it; the contract — cmdFleetUsageBrief(args): Promise<number>
// — matches the loader convention.
export function cmdFleetUsageBrief(args: string[], read: UsageBriefReader = (pool, storedOnly, runsDir) => storedOnly
  ? readStoredUsageBrief({ ...(pool === undefined ? {} : { pool }), ...(runsDir === undefined ? {} : { runsDir }) })
  : readUsageHistory(pool === undefined ? {} : { pool })): Promise<number> {
  return runUsageBrief(args, read);
}
