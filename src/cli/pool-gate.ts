/** `phm pool gate`: read-only view of the verdict the router's pools-balance gate applies this tick. */
import { formatPoolGateText, readPoolGate, type PoolGateIo, type PoolGateReport } from '../core/usage/pool-gate.js';

export const POOL_GATE_USAGE = `Usage: phm pool gate [--json] [--runs-dir <abs>]

Which lanes the shared-pool router refuses this tick under
state/pools-balance.json (pools-balance.v1, written by 'phm usage pools').
Mirrors contrib/mac/pool_balance.py blocked_lanes: promo lanes fail closed
when the file or their row is missing, stale, unreadable or unconfirmed; a
fresh exhausted subscription lane waits for its reset_at. Read-only — it
never refreshes balances and never writes. JSON is pool.gate.v1. The file
path is ASHLR_POOLS_BALANCE, else <runs>/state/pools-balance.json under
ASHLR_RUNS_DIR or ~/.ashlr-runs.`;

export interface PoolGateDeps {
  readGate?: (io: PoolGateIo) => Promise<PoolGateReport>;
}

export async function cmdPoolGate(args: string[], deps: PoolGateDeps = {}): Promise<number> {
  if (args.includes('--help') || args.includes('-h') || args[0] === 'help') {
    console.log(POOL_GATE_USAGE);
    return 0;
  }
  let json = false;
  let runsDir: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--json') {
      json = true;
    } else if (arg === '--runs-dir') {
      const value = args[++i];
      if (value === undefined || value.startsWith('--')) {
        console.error(POOL_GATE_USAGE);
        return 2;
      }
      runsDir = value;
    } else {
      console.error(POOL_GATE_USAGE);
      return 2;
    }
  }
  const report = await (deps.readGate ?? readPoolGate)({ runsDir });
  console.log(json ? JSON.stringify(report, null, 2) : formatPoolGateText(report));
  return 0;
}
