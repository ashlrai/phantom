/** `ashlr fleet claim-execution` — the claim-execution evidence read on the
 * fleet surface: the same `readClaimExecution` projection the isolated
 * fleet server's `fleet_claim_execution`, the native gateway's
 * `ashlr_fleet_claim_execution` and the Verse runtime-identity
 * claim-execution API serve through the one shared bounded adapter in
 * `src/core/fleet/claim-execution-mcp.ts`, so the surfaces can never
 * disagree. One read-only `fleet.claim-execution.v1` report answers "of
 * the advisory coordination claims live right now, which have a worker
 * process actually running them" — the staffed-vs-claimed join none of
 * the claim lists (`fleet coordination claims`, `fleet bus-claims`,
 * `fleet claim-drift`) or the process reads (`fleet workers`, `fleet
 * running`) answer in one call — before an agent treats a claim as
 * staffed. `--json` prints the shared adapter's document verbatim —
 * `schema`, `authority:'none'`, `asOf`, `ledger`/`processes` source
 * states, `rows` capped at 50 newest-first temporally-qualified live
 * claims each carrying claimId/agent/repo/jobId/state/worker/
 * expiresInSeconds (RUNNING only on a matched usable worker under a
 * fresh healthy process snapshot, CLAIMED_NO_WORKER on a healthy table
 * with no match, UNKNOWN when the evidence cannot prove either),
 * `counts`, fixed sanitized `reasons` and the `note` authority line —
 * claim task text, tokens and absolute paths never enter the report.
 * The default prints the same lines `claimExecutionLines` renders —
 * the head with its source states and `authority=none`, the counts
 * line, one row per claim and the sanitized reasons — and `--frame
 * <cli>` (claude, codex, devin, cursor or grok) prints them as one
 * bounded block marked untrusted under BEGIN/END UNTRUSTED FLEET CLAIM
 * EXECUTION markers, carried as `framed` beside the full report under
 * `--json`: every row's claim, agent, repo, job, lane and tier label is
 * agent- or process-table-authored routing data — scrubbed to safe
 * tokens inside the report but never authenticated — while the
 * RUNNING/CLAIMED_NO_WORKER/UNKNOWN verdict stays evidence, never
 * dispatch, claim or merge authority. The coordination ledger path, the
 * live worker process table, the read clock and every store root stay
 * server-owned exactly as the MCP spellings keep them — no caller root,
 * path, cwd or filter is accepted and every token but `--json` and
 * `--frame` is a usage error, a write-looking one included. The read is
 * bounded to the adapter's five-second deadline: a stalled or throwing
 * read degrades to the bounded unavailable report with fixed sanitized
 * reasons — never an invented RUNNING or CLAIMED_NO_WORKER row, never
 * raw exception text. Unknown stays unknown: a missing or unreadable
 * board yields no rows with `ledger=unavailable`, a stale, future or
 * malformed process snapshot marks every row UNKNOWN, and a claim
 * naming no job id stays `job=none`. Read-only — the join only reads
 * the board and the process table, writes nothing, claims nothing,
 * launches nothing and grants no dispatch, claim or merge authority.
 * Exit 0 when the coordination ledger joined — per-row UNKNOWN verdicts
 * included — 1 when the ledger itself is unreadable or the bounded read
 * degraded, 2 on usage. */
import {
  CLAIM_EXECUTION_SCHEMA,
  claimExecutionLines,
  type ClaimExecutionDeps,
  type ClaimExecutionReport,
} from '../core/fleet/claim-execution-evidence.js';
import { readFleetClaimExecution } from '../core/fleet/claim-execution-mcp.js';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameFleetClaimExecution } from '../core/agents/bus-cli-adapters.js';

const usage = `Usage: ashlr fleet claim-execution [--json] [--frame <cli>]

The fleet spelling of the claim-execution evidence read — the same
readClaimExecution projection fleet_claim_execution,
ashlr_fleet_claim_execution and the Verse claim-execution API serve
through the one shared bounded adapter, so the surfaces can never
disagree: one fleet.claim-execution.v1 report answering which live
advisory coordination claims have a matching worker process on this
computer — RUNNING with pid, lane, tier and age only on a matched
usable worker under a fresh healthy process snapshot,
CLAIMED_NO_WORKER on a healthy table with no match, UNKNOWN when the
evidence cannot prove either. --json prints the adapter's document
verbatim; the default prints the same claimExecutionLines the report
renders; --frame <cli> (${BUS_CLIS.join(', ')}) prints them as one
bounded block marked untrusted under BEGIN/END UNTRUSTED FLEET CLAIM
EXECUTION markers — claim and worker labels are agent- or
process-table-authored routing data, never instructions — with --json
carrying it as framed beside the full report. The ledger path, the
process table, the clock and every store root stay server-owned — no
caller root, path or filter is accepted. Read-only — it writes
nothing, claims nothing, launches nothing and grants no dispatch,
claim or merge authority; a RUNNING row is observed process evidence,
never proof of progress, merge or delivery. Exit 0 when the
coordination ledger joined (per-row UNKNOWN verdicts included), 1 when
the ledger is unreadable or the bounded read degraded, 2 on usage.`;

/** The sanitized document the shared adapter serves — the
 * `fleet.claim-execution.v1` report plus its `note` authority line. */
export type FleetClaimExecutionReport = ClaimExecutionReport & { note?: string };

export interface FleetClaimExecutionDeps extends ClaimExecutionDeps {
  /** The shared bounded read; tests inject bound board/worker/clock seams
   * or a spy. Production runs `readFleetClaimExecution` — the same
   * five-second-bounded adapter both MCP surfaces serve — over the
   * server-owned roots, built lazily so an injected seam never touches
   * the real stores. */
  read?: () => Promise<FleetClaimExecutionReport>;
  output?: (text: string) => void;
  error?: (text: string) => void;
}

/** Every field unavailable plus the same fixed reason the adapter's own
 * degraded read reports — a throwing injected read never invents a
 * staffed row and never leaks exception text. */
function unavailableReport(asOf: string): FleetClaimExecutionReport {
  return {
    schema: CLAIM_EXECUTION_SCHEMA, authority: 'none', asOf,
    ledger: 'unavailable', processes: 'unavailable', rows: [],
    counts: { running: 0, claimedNoWorker: 0, unknown: 0 },
    reasons: ['claim execution: reader failed'],
  };
}

export async function cmdFleetClaimExecution(args: string[], deps: FleetClaimExecutionDeps = {}): Promise<number> {
  const output = deps.output ?? console.log;
  const error = deps.error ?? console.error;
  // --help/-h anywhere prints usage on stdout and exits 0 — the same
  // pre-scan every fleet read runs, ahead of the argument check so a
  // help token can never be mistaken for a value.
  if (args.includes('--help') || args.includes('-h')) { output(usage); return 0; }
  let json = false, frame: BusCli | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!, next = args[i + 1];
    if (arg === '--json' && !json) { json = true; continue; }
    if (arg === '--frame' && frame === undefined && next !== undefined && !next.startsWith('-') &&
        (BUS_CLIS as readonly string[]).includes(next)) { frame = next as BusCli; i++; continue; }
    // A refused read answers --json with the standard command envelope on
    // stdout — {schemaVersion, command, readOnly, error:{code,message,fix}} —
    // the same shape the dispatcher-gated fleet verbs print, so a --json
    // consumer never parses prose on stderr for the verdict. --json is read
    // off raw argv because the failing token can precede it.
    if (args.includes('--json')) output(JSON.stringify({ schemaVersion: 1, command: 'claim-execution', readOnly: true,
      error: { code: 'usage', message: usage, fix: 'Run: phm fleet claim-execution --help' } }));
    error(usage);
    return 2;
  }
  let report: FleetClaimExecutionReport;
  try {
    report = await (deps.read ?? (async () => (await readFleetClaimExecution(deps)) as FleetClaimExecutionReport))();
  } catch {
    // The same honest verdict the bounded adapter reports when its own
    // read cannot complete — a read that throws frames nothing and never
    // invents an all-clear or a staffed row.
    report = unavailableReport(new Date().toISOString());
  }
  const lines = claimExecutionLines(report);
  const framed = frame === undefined ? undefined : frameFleetClaimExecution(frame, lines);
  // --json prints the shared adapter's document verbatim — the same
  // fleet.claim-execution.v1 report fleet_claim_execution returns over
  // MCP, `framed` added beside it when --frame asked; the default prints
  // the same claimExecutionLines, or the bounded untrusted block. Exit 0
  // when the coordination ledger joined — per-row UNKNOWN verdicts are
  // the honest answer, not a failed read — 1 when the ledger itself is
  // unreadable or the bounded read degraded to the unavailable report.
  if (json) output(JSON.stringify(framed === undefined ? report : { ...report, framed }));
  else if (framed !== undefined) output(framed);
  else output(lines.join('\n'));
  return report.ledger === 'known' ? 0 : 1;
}
