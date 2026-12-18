/**
 * `ashlr fleet pools` — per usage pool: will it run dry before reset
 * (starving), leave usage unspent (wasting), or land on pace, and which pool
 * should take the next job. Reads the dispatchd status ledger
 * (`budget.<lane>.use_it_all`), the same readings as the usage-resources API
 * and the desktop Resources list. Missing readings stay unknown. Advisory and
 * read-only: it never changes a target or dispatches.
 */
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { readUsagePace } from '../core/usage/pace.js';
import { POOL_SHARE_SCHEMA, poolSpendLine, type PoolShareSnapshot } from '../core/usage/runway.js';
import { sanitizePublicJson } from '../core/util/public-json.js';

const USAGE = 'Usage: ashlr fleet pools [--json] [--runs-dir <abs>]';

export interface FleetPoolsDeps {
  read?: (statusPath: string) => Promise<{ shares: PoolShareSnapshot }>;
  runsDir?: string;
}

function terminalSafeJson(value: unknown): unknown {
  if (typeof value === 'string') return stripVTControlCharacters(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ');
  if (Array.isArray(value)) return value.map(item => terminalSafeJson(item));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      terminalSafeJson(key) as string,
      terminalSafeJson(item),
    ]));
  }
  return value;
}

function publicPoolShareSnapshot(shares: PoolShareSnapshot): PoolShareSnapshot {
  return terminalSafeJson(sanitizePublicJson(shares)) as PoolShareSnapshot;
}

export async function cmdFleetPools(args: string[], deps: FleetPoolsDeps = {}): Promise<number> {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) { console.log(USAGE); return 0; }
  let runsDir = deps.runsDir ?? process.env.ASHLR_RUNS_DIR ?? join(homedir(), '.ashlr-runs');
  let json = false;
  let hasRunsDir = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--json' && !json) json = true;
    else if (arg === '--runs-dir' && !hasRunsDir && args[i + 1] !== undefined && isAbsolute(args[i + 1]!)) {
      hasRunsDir = true;
      runsDir = args[++i]!;
    }
    // --json still answers with the report envelope — read off raw argv since
    // the failing token can precede the --json flag — so a --json consumer
    // never parses the stderr usage text for the verdict.
    else {
      if (args.includes('--json')) console.log(JSON.stringify({ schema: POOL_SHARE_SCHEMA, readOnly: true, error: 'Invalid pool options.' }));
      console.error(USAGE); return 2;
    }
  }
  let shares: PoolShareSnapshot;
  try {
    ({ shares } = await (deps.read ?? readUsagePace)(join(runsDir, 'queue', 'status.json')));
  } catch {
    // Fixed diagnostic only: a thrown read can carry paths or account identifiers.
    const error = 'Pool usage is unavailable — the dispatcher status ledger could not be read. Check the dispatcher with `phm daemon status` and the runs dir with `phm doctor`, then retry.';
    if (json) console.log(JSON.stringify({ schema: POOL_SHARE_SCHEMA, readOnly: true, error }));
    else console.error(error);
    return 1;
  }
  const safe = publicPoolShareSnapshot(shares);
  if (json) { console.log(JSON.stringify(safe)); return 0; }
  console.log(safe.next_pool === null ? 'Next job: unknown (no pool is known to have room)' : `Next job: ${safe.next_pool}`);
  for (const row of safe.pools) console.log(poolSpendLine(row));
  return 0;
}
