/** `phm fleet usage-history [--pool <name>] [--stored-only] [--json]`: each plan's used share over its current window. Thin: core/fleet/usage-history.ts. */
import { isAbsolute } from 'node:path';
import { readUsageHistory, USAGE_HISTORY_ROUTE, USAGE_HISTORY_SCHEMA, usageHistoryText, type UsageHistoryV1 } from '../core/fleet/usage-history.js';
import { readStoredUsageBrief } from '../core/fleet/usage-brief-stored.js';
import { sanitizePublicJson } from '../core/util/public-json.js';

const usage = `Usage: phm fleet usage-history [--pool <name>] [--stored-only] [--json]
How each plan's usage is spent down over its current window, against the straight line from 0% at window start
to 100% at reset. Pace is one word: ahead (spending faster than the line), on pace, behind (some would go unused
at reset) or unknown (fewer than two readings, no reset time, or the window already reset).
The first lines say, per pool, whether it runs dry before its reset or leaves usage unspent, from the two most recent
distinct readings, with the pace to slow or speed up to: "Claude: 23% used, 45 h to reset, running dry 28 h early at
this pace; slow to 1.7 points per hour". One reading, a stale reading or no reset time reads unknown.
Takes a fresh resource-ledger reading and keeps it in metrics/usage-history.json (14 days, unchanged readings skipped).
--stored-only reads stored history only; no fresh provider reading was taken or recorded.
--runs-dir <absolute-path> selects an existing snapshot and requires --stored-only; generated_at is projection time, not measurement time.
The desktop Resources > Spend down chart shows exactly this, read from GET ${USAGE_HISTORY_ROUTE}[?pool=<name>].
--json prints fleet.usage-history.v1 {schema,v,generated_at,source_state,pools:[{pool,pace,reason,used_pct,observed_at,
reset_at,window_start,points,ideal,ideal_pct,resets,runway:{verdict,pace_per_hour,pace_6h_per_hour,runway_hours,hours_to_reset,
hours_early,unspent_pct,target_pace_per_hour,advice,reason,sentence}}]}. Unknown is null, never 0.
With --pool, a selection object identifies a requested pool with no matching observation.
Exit status: 0 when source_state is healthy or missing, 1 when degraded, 2 on a usage error; the report prints either way.
An explicit pool selection with no matching observation also exits 1.`;

export async function cmdFleetUsageHistory(args: string[],
  read: (pool?: string, storedOnly?: boolean, runsDir?: string) => Promise<UsageHistoryV1> = (pool, storedOnly, runsDir) => runsDir === undefined
    ? readUsageHistory({ pool, storedOnly }) : readStoredUsageBrief({ pool, runsDir })): Promise<number> {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) { console.log(usage); return 0; }
  let json = false;
  let storedOnly = false;
  let pool: string | undefined;
  let runsDir: string | undefined;
  // --json can sit after the flag that fails, so the usage refusal reads it
  // off raw argv — the same rule the unfed/lane-starve report family
  // follows. The envelope carries the report schema but no readOnly marker:
  // the read records the fresh ledger reading into metrics/usage-history.json.
  const usageFail = (): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schema: USAGE_HISTORY_SCHEMA, error: usage.split('\n')[0] }));
    console.error(usage); return 2;
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--json' && !json) json = true;
    else if (arg === '--stored-only' && !storedOnly) storedOnly = true;
    else if (arg === '--pool' && pool === undefined && /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(args[i + 1] ?? '')) pool = args[++i]!;
    else if (arg === '--runs-dir' && runsDir === undefined) {
      const value = args[i + 1];
      if (!value || !value.trim() || value.startsWith('-') || !isAbsolute(value) || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) return usageFail();
      runsDir = value; i++;
    }
    else return usageFail();
  }
  if (runsDir !== undefined && !storedOnly) return usageFail();
  let report: UsageHistoryV1;
  try {
    report = runsDir === undefined ? await read(pool, storedOnly) : await read(pool, true, runsDir);
  } catch {
    const error = 'Unable to read usage history.';
    if (json) console.log(JSON.stringify({ schema: USAGE_HISTORY_SCHEMA, error }));
    else console.error(error);
    return 1;
  }
  const selection = pool !== undefined && !report.pools.some(row => row.pool === pool)
    ? { pool, matched: false as const }
    : undefined;
  const snapshot = sanitizePublicJson({ ...report, ...(runsDir === undefined ? {} : { source_mode: 'stored-only', readOnly: true }), ...(selection ? { selection } : {}) }) as UsageHistoryV1 & {
    selection?: { pool: string; matched: false };
  };
  if (json) {
    console.log(JSON.stringify(snapshot, null, 2));
  } else {
    const lines = usageHistoryText(snapshot, Date.parse(snapshot.generated_at));
    if (storedOnly) lines.unshift('Stored history only; no fresh provider reading was taken. generated_at is projection time, not measurement time.');
    if (snapshot.selection) lines.push(`Pool ${snapshot.selection.pool}: unknown (no matching observation).`);
    console.log(lines.join('\n'));
  }
  return snapshot.source_state === 'degraded' || selection ? 1 : 0;
}
