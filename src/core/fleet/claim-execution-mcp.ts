/**
 * Claim-execution MCP adapter: the read-only sanitized join between the
 * advisory coordination ledger and the live worker process table —
 * `readClaimExecution`, the same `fleet.claim-execution.v1` report the
 * isolated fleet server's `fleet_claim_execution` and the Verse
 * claim-execution API serve. Served twice off this one implementation:
 * `fleet_claim_execution` on the isolated phantom-fleet server (through
 * the `src/mcp/fleet-claim-execution.ts` shim) and
 * `ashlr_fleet_claim_execution` on the native `phm mcp` gateway
 * (`handleFleetClaimExecutionTool`), so the two surfaces can never
 * disagree on the argument rule, the bound or a degraded read's verdict.
 *
 * `ashlr_fleet_coordination_claims` and `ashlr_agent_bus_claims` list the
 * live advisory claim rows and `ashlr_agent_bus_status`'s claim-drift
 * verdict joins the two claim stores — none answers "of the claims that
 * are live right now, which have a worker process actually running them
 * (RUNNING with pid, lane, tier and age), which are CLAIMED_NO_WORKER,
 * and which cannot be proven either way (UNKNOWN)" in one call, so an
 * MCP-connected agent on the native gateway had to shell out or reach
 * for the isolated fleet server before treating a claim as staffed.
 *
 * The report keeps its own contract verbatim: `schema`, `authority:
 * 'none'`, `asOf`, `ledger`/`processes` source states, `rows` capped at
 * 50 newest-first temporally-qualified live claims each carrying
 * claimId/agent/repo/jobId/state/worker/expiresInSeconds — RUNNING only
 * on a matched usable worker under a fresh healthy process snapshot,
 * CLAIMED_NO_WORKER on a healthy table with no match, UNKNOWN when the
 * evidence cannot prove either — `counts`, fixed sanitized `reasons`
 * and the `note` authority line. Claim task text, tokens, pids of
 * non-matching workers and absolute paths never enter the report; a
 * missing or unreadable board yields no rows, a stale/future/malformed
 * process snapshot marks every row UNKNOWN, and a read that never
 * settles or throws degrades to the bounded unavailable report —
 * never an invented RUNNING or CLAIMED_NO_WORKER row.
 *
 * No arguments: the coordination ledger, process snapshot, clocks and
 * every store root stay server-owned, so every key, caller root, path,
 * cwd or option is refused before any store read. The read is bounded
 * to five seconds exactly as the fleet server has always run it: a
 * throw or timeout reports the unavailable report with
 * `claim execution: read deadline exceeded` or
 * `claim execution: reader failed` — never raw exception or path text.
 * Read-only: the join only reads the board and the process table, writes
 * nothing, claims nothing, launches nothing and grants no dispatch,
 * claim or merge authority; evidence only — a RUNNING row is observed
 * process evidence on this computer, never proof of progress, merge or
 * delivery.
 */
import {
  CLAIM_EXECUTION_SCHEMA,
  PROCESS_SNAPSHOT_MAX_AGE_MS,
  readClaimExecution,
  type ClaimExecutionDeps,
  type ClaimExecutionReport,
} from './claim-execution-evidence.js';
import { sanitizePublicJson } from '../util/public-json.js';

const NOTE = "Read-only sanitized claim execution evidence: which live advisory claims have a matching worker process on this computer. RUNNING requires a matched worker; otherwise CLAIMED_NO_WORKER or UNKNOWN. Grants no dispatch, claim or merge authority. Accepts no arguments and never writes.";

// Same bound as the verse claim-execution API (FLEET_CLAIM_EXECUTION_READ_DEADLINE_MS):
// the evidence reader runs `ps` for the worker table, and a stalled host read
// must still produce a bounded answer. The race stops waiting for the read; it
// does not cancel it.
export const CLAIM_EXECUTION_READ_DEADLINE_MS = 5_000;
const READER_FAILED_REASON = 'claim execution: reader failed';
const READ_DEADLINE_REASON = 'claim execution: read deadline exceeded';
const STALE_AS_OF_REASON = 'claim execution report: missing or invalid asOf';
const FUTURE_AS_OF_REASON = 'claim execution report: asOf ahead of response clock';
const OLD_AS_OF_REASON = 'claim execution report: asOf older than freshness bound';

/** Reject every extra key before reading any host state. */
export function parseFleetClaimExecutionArgs(args: Record<string, unknown>): Record<string, never> | null {
  return Object.keys(args).length === 0 ? {} : null;
}

type ReadOutcome =
  | { kind: 'report'; report: ClaimExecutionReport }
  | { kind: 'rejected' }
  | { kind: 'timeout' };

/** Every field unavailable plus a fixed reason; never carries the thrown message. */
function unavailableReport(reason: string, asOf: string): ClaimExecutionReport {
  return {
    schema: CLAIM_EXECUTION_SCHEMA, authority: 'none', asOf,
    ledger: 'unavailable', processes: 'unavailable', rows: [],
    counts: { running: 0, claimedNoWorker: 0, unknown: 0 },
    reasons: [reason],
  };
}

/** Response-observation and degraded-report stamp: the injected clock when it yields a valid instant, else the wall clock. */
function reportStamp(deps: ClaimExecutionDeps): string {
  try {
    const stamp = new Date((deps.now ?? Date.now)());
    if (!Number.isNaN(stamp.getTime())) return stamp.toISOString();
  } catch { /* a throwing clock degrades to the wall clock */ }
  return new Date().toISOString();
}

/**
 * Response-time freshness verdict for a reader-supplied report, applying the
 * same bounded policy the verse claim-execution API and the join itself use:
 * `asOf` must parse to a finite instant at or before the response observation
 * clock and within PROCESS_SNAPSHOT_MAX_AGE_MS of it. A retained report —
 * missing, invalid, future or over-age — is not fresh host evidence, so the
 * tool answer degrades to the bounded unavailable report rather than
 * advertising retained RUNNING rows under a new response timestamp. Raw stamp
 * text never leaves here.
 */
function reportAsOfReason(report: ClaimExecutionReport, observedMs: number): string | null {
  const asOf: unknown =
    report !== null && typeof report === 'object' ? (report as { asOf?: unknown }).asOf : undefined;
  const asOfMs = typeof asOf === 'string' ? Date.parse(asOf) : Number.NaN;
  if (!Number.isFinite(asOfMs) || !Number.isFinite(observedMs)) return STALE_AS_OF_REASON;
  if (asOfMs > observedMs) return FUTURE_AS_OF_REASON;
  if (observedMs - asOfMs > PROCESS_SNAPSHOT_MAX_AGE_MS) return OLD_AS_OF_REASON;
  return null;
}

/**
 * One bounded claim-execution read. A read that never settles degrades to the
 * unavailable report with the deadline reason — never an invented RUNNING or
 * CLAIMED_NO_WORKER row — so an MCP client learns the evidence is missing
 * instead of waiting on the host process reader forever.
 */
export async function readFleetClaimExecution(
  deps: ClaimExecutionDeps = {},
  deadlineMs = CLAIM_EXECUTION_READ_DEADLINE_MS,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let outcome: ReadOutcome;
  try {
    outcome = await Promise.race<ReadOutcome>([
      // Handlers stay attached after the deadline wins, so a late rejection is
      // consumed and can never surface as an unhandled rejection or raw error.
      Promise.resolve().then(() => readClaimExecution(deps)).then(
        report => ({ kind: 'report' as const, report }),
        (): ReadOutcome => ({ kind: 'rejected' as const }),
      ),
      new Promise<ReadOutcome>(resolve => {
        timer = setTimeout(() => resolve({ kind: 'timeout' as const }), deadlineMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  // The observation clock is sampled only after the read settles: the
  // report's asOf is stamped while its reader runs, so a clock taken before
  // the read would see that stamp as future-dated and fail closed. A stamp
  // aged past the freshness bound — e.g. a board read that stalled after the
  // process observation — must not reach the client with RUNNING evidence.
  const observedAt = reportStamp(deps);
  const observedMs = Date.parse(observedAt);
  let report: ClaimExecutionReport;
  if (outcome.kind === 'report') {
    const asOfReason = reportAsOfReason(outcome.report, observedMs);
    report = asOfReason === null ? outcome.report : unavailableReport(asOfReason, observedAt);
  } else {
    report = unavailableReport(
      outcome.kind === 'timeout' ? READ_DEADLINE_REASON : READER_FAILED_REASON,
      observedAt,
    );
  }
  return sanitizePublicJson({ ...report, note: NOTE });
}

/**
 * Execute one `ashlr_fleet_claim_execution` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * claim-execution report — a throwing or over-time read keeps its own
 * degraded unavailable report rather than an invented RUNNING row.
 * `deps` is the test seam: production callers pass nothing and every
 * store root stays server-owned.
 */
export async function handleFleetClaimExecutionTool(
  args: Record<string, unknown>,
  deps: ClaimExecutionDeps = {},
): Promise<unknown> {
  const parsed = parseFleetClaimExecutionArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readFleetClaimExecution(deps);
}
