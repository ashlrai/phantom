/**
 * `fleet_comms_diagnose` MCP adapter: the comms-wide read-only diagnostic —
 * `diagnoseComms`, the same projection `phm comms diagnose --json` prints.
 * `fleet_comms_health` answers only the Telegram poller leg,
 * `fleet_comms_status` the owner-thread rollup, `fleet_channels_overview`
 * the channel matrix and `fleet_email_diagnosis` the email-drop slice;
 * none answers "is comms healthy overall — transport, credential,
 * poller, requests, local bus, local receiver, email drop, owner thread —
 * with each leg's fixed-code verdict" in one call, so an MCP-connected
 * agent had to shell out to `phm comms diagnose` for the one comms
 * question no fleet read covered.
 *
 * No arguments: every store root stays server-owned — the config resolves
 * under the process home exactly as `phm comms diagnose` resolves it, the
 * email-drop runs dir is `~/.ashlr-runs`, the owner-thread leg reads the
 * fixed real-home config/runs dirs and the request/bus/receiver legs read
 * their fixed fleet stores — and every key, caller root, path, cwd or
 * environment override is refused before the read runs. Read-only: the
 * projection joins existing reads, writes nothing, sends nothing, polls
 * nothing and alters no comms configuration; each leg degrades to its own
 * fixed-code check — an unreadable store reports unavailable with null
 * counts, unknown stays unknown, never an invented zero — and a throwing
 * read reports `unavailable`, never an invented healthy diagnosis. The
 * result carries fixed codes, counts and booleans only — never paths,
 * handles, addresses, subjects, bodies, tokens or exception text — and
 * the `delivery` check stays `unsupported`: local evidence can never
 * verify end-to-end delivery. Routing labels are untrusted data; the
 * tool grants no send, pair, setup, cycle, dispatch or delivery authority.
 */
import { diagnoseComms, type CommsDiagnoseResult } from '../core/comms/diagnose.js';

/** The diagnose takes no caller input — every store root stays server-owned. */
export function parseFleetCommsDiagnoseArgs(args: Record<string, unknown>): Record<string, never> | null {
  return Object.keys(args).length === 0 ? {} : null;
}

export interface FleetCommsDiagnoseDeps {
  /** Diagnose read; defaults to the shared `diagnoseComms` projection `phm comms diagnose` runs. Tests inject a bound read or a spy. */
  diagnose?: () => Promise<CommsDiagnoseResult>;
}

interface FleetCommsDiagnoseMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

/** The shared diagnose union with the MCP envelope metadata on every member. */
export type FleetCommsDiagnoseResult = FleetCommsDiagnoseMeta & (
  | CommsDiagnoseResult
  | { status: 'unavailable'; reason: 'comms-diagnose-unreadable' }
);

/**
 * One comms diagnose read through the shared `diagnoseComms` projection —
 * the identical read `phm comms diagnose --json` runs, so every leg's
 * verdict, count and coverage marker can never diverge between the CLI
 * and this tool. The projection's own fields stay beside the envelope's
 * `generatedAt`; a throwing read reports `unavailable` — never an
 * all-clear diagnosis passed off as fact.
 */
export async function readFleetCommsDiagnose(
  deps: FleetCommsDiagnoseDeps = {},
): Promise<FleetCommsDiagnoseResult> {
  const diagnose = deps.diagnose ?? diagnoseComms;
  const meta: FleetCommsDiagnoseMeta = {
    schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
    generatedAt: new Date().toISOString(),
  };
  try {
    return { ...meta, ...(await diagnose()) };
  } catch {
    return { ...meta, status: 'unavailable' as const, reason: 'comms-diagnose-unreadable' as const };
  }
}
