/**
 * `ashlr fleet claim-execution [--json]` — the claim×worker evidence join on
 * the fleet surface: which live advisory coordination claims have a worker
 * process actually running them (RUNNING with pid, lane, tier and age),
 * CLAIMED_NO_WORKER, or UNKNOWN when the evidence cannot prove either. The
 * fleet spelling of the `fleet_claim_execution`/`ashlr_fleet_claim_execution`
 * MCP reads and the Verse claim-execution API — every surface serves the one
 * shared `readFleetClaimExecution` adapter in
 * src/core/fleet/claim-execution-mcp.ts, so they can never disagree on the
 * bound, the freshness verdict or a degraded read. `fleet runtime` reports
 * only the execution counts inside its composite snapshot; this verb is the
 * row-level read that names which claims are staffed. Read-only: no
 * arguments beyond --json, the coordination ledger, process table and clocks
 * stay server-owned, a missing or unreadable board yields no rows, a stale,
 * future or malformed process snapshot marks every row UNKNOWN and a read
 * that never settles degrades to the bounded unavailable report — never an
 * invented RUNNING or CLAIMED_NO_WORKER row. A RUNNING row is observed
 * process evidence on this computer, never proof of progress, merge or
 * delivery; claims are advisory coordination and grant no authority.
 */
import { readFleetClaimExecution } from '../core/fleet/claim-execution-mcp.js';
import type { ClaimExecutionDeps, ClaimExecutionReport } from '../core/fleet/claim-execution-evidence.js';

const usage = 'Usage: ashlr fleet claim-execution [--json]';

export async function cmdFleetClaimExecution(args: string[], deps: ClaimExecutionDeps = {}): Promise<number> {
  if (args.some(arg => !['--json', '--help', '-h'].includes(arg))) {
    console.error(usage);
    return 2;
  }
  if (args.includes('--help') || args.includes('-h')) {
    console.log(`${usage}\nRead-only claim execution evidence: which live advisory coordination\nclaims have a matching worker process on this computer — RUNNING with\npid/lane/tier/age, CLAIMED_NO_WORKER, or UNKNOWN when the evidence cannot\nprove either. The same fleet.claim-execution.v1 report the fleet_claim_execution\nand ashlr_fleet_claim_execution MCP reads and the Verse claim-execution API\nserve; no arguments beyond --json, the ledger and process table stay\nserver-owned, unknown stays unknown.`);
    return 0;
  }
  // The shared adapter returns the sanitized fleet.claim-execution.v1 report
  // verbatim plus its note line; sanitizePublicJson's unknown return type is
  // the only reason the cast is needed — the shape is the report contract.
  const report = await readFleetClaimExecution(deps) as ClaimExecutionReport & { note: string };
  if (args.includes('--json')) {
    console.log(JSON.stringify(report, null, 2));
    return 0;
  }
  console.log([
    `claim-execution as of ${report.asOf}; authority: ${report.authority}`,
    `ledger: ${report.ledger}; processes: ${report.processes}`,
    `counts: running ${report.counts.running}; claimed-no-worker ${report.counts.claimedNoWorker}; unknown ${report.counts.unknown}`,
    ...(report.reasons.length > 0 ? [`reasons: ${report.reasons.join('; ')}`] : []),
    ...(report.rows.length > 0 ? ['rows (newest first):', ...report.rows.map(row => {
      const worker = row.worker === null ? '' :
        ` worker pid=${row.worker.pid} lane=${row.worker.lane} tier=${row.worker.tier}${row.worker.ageSeconds === null ? '' : ` age=${row.worker.ageSeconds}s`}`;
      return `  ${row.claimId} ${row.agent}@${row.repo} job=${row.jobId ?? '-'} ${row.state} expiresIn=${row.expiresInSeconds}s${worker}`;
    })] : ['rows: none']),
  ].join('\n'));
  return 0;
}
