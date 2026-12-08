/**
 * `phm usage pools` reads every pool and writes state/pools-balance.json.
 * The router (POOL-GATE-1, pull request 12542) polls that file.
 */
import { isAbsolute } from 'node:path';
import { runsDirFrom, readAndWritePoolsBalance, type PoolsBalanceIo } from '../core/usage/pools-balance-read.js';
import type { PoolBalanceRow } from '../core/usage/pools-balance.js';

const USAGE = 'Usage: phm usage pools [--json] [--runs-dir <abs>]';

function fail(): number {
  console.error(USAGE);
  return 2;
}

function render(row: PoolBalanceRow): void {
  const remaining = row.remaining === null ? 'unknown' : `${row.remaining} ${row.unit}`;
  const limit = row.hard_limit === undefined ? '' : ` hard_limit=${row.hard_limit}`;
  console.log(`${row.pool} remaining=${remaining} hard_limit_confirmed=${row.hard_limit_confirmed} confidence=${row.confidence}${limit}`);
  if (row.reason) console.log(`  ${row.reason}`);
}

export async function cmdUsagePools(args: string[], io: Partial<PoolsBalanceIo> = {}): Promise<number> {
  let json = false;
  let runsDir = io.runsDir;
  const env = io.env ?? process.env;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--json') json = true;
    else if (arg === '--help' || arg === '-h') {
      console.log(USAGE);
      return 0;
    } else if (arg === '--runs-dir') {
      const value = args[i + 1];
      if (!value || value.startsWith('-') || !isAbsolute(value)) return fail();
      runsDir = value;
      i += 1;
    } else return fail();
  }
  const root = runsDir ?? runsDirFrom(env);
  try {
    const { document } = await readAndWritePoolsBalance({ ...io, env, runsDir: root });
    if (json) console.log(JSON.stringify(document));
    else for (const row of document.pools) render(row);
    return 0;
  } catch {
    console.error('pools balance was not written');
    return 1;
  }
}
