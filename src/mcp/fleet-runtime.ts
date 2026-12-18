/** Joined runtime and coordination evidence for the isolated fleet MCP server. */
import { defaults, readRuntimeSnapshot, type FleetRuntimeDeps, type RuntimeSnapshot } from '../core/fleet/runtime-snapshot.js';

const NOTE = 'Read-only sanitized runtime and coordination evidence with one asOf, the same snapshot as `ashlr fleet runtime`. Evidence only; it grants no dispatch, claim or merge authority. An MCP server on another computer reads that computer\'s state. Takes no arguments; no caller root, path or cwd is accepted, and the tool never writes anything.';

// The inner execution join carries its own deadline but the state scan ahead
// of it does not, so the whole snapshot read gets one fixed outer bound: a
// stalled host read still produces a bounded UNKNOWN receipt instead of
// losing the status request. The race stops waiting for the read; it does
// not cancel the underlying scan.
export const FLEET_RUNTIME_READ_DEADLINE_MS = 5_000;
const READ_DEADLINE_REASON = 'fleet runtime: read deadline exceeded';
const READER_FAILED_REASON = 'fleet runtime: reader failed';

/** Reject every caller key before reading any host state. */
export function parseFleetRuntimeArgs(args: Record<string, unknown>): Record<string, never> | null {
  return Object.keys(args).length === 0 ? {} : null;
}

/** Test seam only: an injected snapshot reader and/or read bound, never tool input. */
export interface FleetRuntimeReadSeam {
  read?: (deps: FleetRuntimeDeps) => Promise<RuntimeSnapshot>;
  deadlineMs?: number;
}

type ReadOutcome =
  | { kind: 'snapshot'; snapshot: RuntimeSnapshot }
  | { kind: 'rejected' }
  | { kind: 'timeout' };

/** Every evidence field UNKNOWN under the fixed reason — no fabricated host
 * identity, clock, state read, coordination counts or execution evidence,
 * and never raw exception text. */
function unknownRuntime(reason: string) {
  return {
    schemaVersion: 1 as const,
    authority: 'none' as const,
    note: NOTE,
    host: 'UNKNOWN',
    tailnetName: 'UNKNOWN',
    installedVersion: 'UNKNOWN',
    sourceVersion: 'UNKNOWN',
    pid: 'UNKNOWN',
    uptimeSeconds: 'UNKNOWN',
    platform: 'UNKNOWN',
    arch: 'UNKNOWN',
    stateRoot: 'UNKNOWN',
    lastFleetStateRead: { mtime: 'UNKNOWN', ageSeconds: 'UNKNOWN' },
    coordination: { state: 'UNKNOWN', activeClaims: 'UNKNOWN', newestReturnAgeSeconds: 'UNKNOWN' },
    execution: { state: 'UNKNOWN' as const, running: 0, claimedNoWorker: 0, unknown: 0, reason },
    asOf: 'UNKNOWN',
    reasons: [reason],
  };
}

/** One bounded snapshot read behind the fixed deadline. A read that never
 * settles or throws degrades to the UNKNOWN envelope — the caller learns the
 * evidence is missing instead of waiting on a stalled host scan forever. */
export async function readFleetRuntime(deps: FleetRuntimeDeps = defaults, seam: FleetRuntimeReadSeam = {}) {
  const read = seam.read ?? readRuntimeSnapshot;
  const deadlineMs = seam.deadlineMs ?? FLEET_RUNTIME_READ_DEADLINE_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let outcome: ReadOutcome;
  try {
    outcome = await Promise.race<ReadOutcome>([
      // Handlers stay attached after the deadline wins, so a late rejection is
      // consumed and can never surface as an unhandled rejection or raw error.
      Promise.resolve().then(() => read(deps)).then(
        snapshot => ({ kind: 'snapshot' as const, snapshot }),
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
  return outcome.kind === 'snapshot'
    ? { schemaVersion: 1 as const, authority: 'none' as const, note: NOTE, ...outcome.snapshot }
    : unknownRuntime(outcome.kind === 'timeout' ? READ_DEADLINE_REASON : READER_FAILED_REASON);
}
