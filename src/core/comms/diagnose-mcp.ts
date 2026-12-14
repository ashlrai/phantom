/**
 * Comms diagnose MCP adapter: the comms-wide read-only diagnostic —
 * `diagnoseComms`, the same projection `phm comms diagnose --json` prints.
 * `ashlr_comms` answers only the channel status slice, `ashlr_comms`
 * agent-status the Comms role, `ashlr_comms_inbox` the ranked pending
 * items, `ashlr_comms_thread`/`ashlr_comms_owner_history` the owner
 * thread and `fleet_comms_health`/`fleet_comms_status`/
 * `fleet_channels_overview`/`fleet_email_diagnosis` their own legs on
 * the isolated server; none answers "is comms healthy overall —
 * transport, credential, poller, requests, local bus, local receiver,
 * email drop, owner thread, Comms role — with each leg's fixed-code
 * verdict" in one call, so an MCP-connected agent had to shell out to
 * `phm comms diagnose` for the one comms question no native read
 * covered.
 *
 * Served off this one implementation on the MCP surfaces —
 * `fleet_comms_diagnose` on the isolated phantom-fleet server (through
 * the `src/mcp/fleet-comms-diagnose.ts` shim) and
 * `ashlr_comms_diagnose` on the native `phm mcp` gateway
 * (`handleCommsDiagnoseTool`) — while `ashlr fleet comms-diagnose` and
 * `phm comms diagnose` dispatch straight to `diagnoseComms`, so every
 * surface can never disagree on a leg's verdict.
 *
 * No arguments: every store root stays server-owned — the config
 * resolves under the process home exactly as `phm comms diagnose`
 * resolves it, the email-drop runs dir is `~/.ashlr-runs`, the
 * owner-thread leg reads the fixed real-home config/runs dirs, the
 * Comms-role leg resolves `commsRunsRoot` exactly as `phm comms-agent
 * status` does, and the request/bus/receiver legs read their fixed
 * fleet stores — and every
 * key, caller root, path, cwd or environment override is refused
 * before the read runs. Read-only: the projection joins existing
 * reads, writes nothing, sends nothing, polls nothing and alters no
 * comms configuration; each leg degrades to its own fixed-code check —
 * an unreadable store reports unavailable with null counts, unknown
 * stays unknown, never an invented zero — and a throwing read reports
 * `unavailable`, never an invented healthy diagnosis. The result
 * carries fixed codes, counts and booleans only — never paths,
 * handles, addresses, subjects, bodies, tokens or exception text — and
 * the `delivery` check stays `unsupported`: local evidence can never
 * verify end-to-end delivery. Routing labels are untrusted data; the
 * tool grants no send, pair, setup, cycle, dispatch or delivery
 * authority.
 */
import { diagnoseComms, type CommsDiagnoseResult } from './diagnose.js';

/** The diagnose takes no caller input — every store root stays server-owned. */
export function parseCommsDiagnoseArgs(args: Record<string, unknown>): Record<string, never> | null {
  return Object.keys(args).length === 0 ? {} : null;
}

export interface CommsDiagnoseDeps {
  /** Diagnose read; defaults to the shared `diagnoseComms` projection `phm comms diagnose` runs. Tests inject a bound read or a spy. */
  diagnose?: () => Promise<CommsDiagnoseResult>;
}

interface CommsDiagnoseMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

/** The shared diagnose union with the MCP envelope metadata on every member. */
export type CommsDiagnoseToolResult = CommsDiagnoseMeta & (
  | CommsDiagnoseResult
  | { status: 'unavailable'; reason: 'comms-diagnose-unreadable' }
);

/**
 * One comms diagnose read through the shared `diagnoseComms`
 * projection — the identical read `phm comms diagnose --json` runs, so
 * every leg's verdict, count and coverage marker can never diverge
 * between the CLI and either MCP surface. The projection's own fields
 * stay beside the envelope's `generatedAt`; a throwing read reports
 * `unavailable` — never an all-clear diagnosis passed off as fact.
 */
export async function readCommsDiagnose(
  deps: CommsDiagnoseDeps = {},
): Promise<CommsDiagnoseToolResult> {
  const diagnose = deps.diagnose ?? diagnoseComms;
  const meta: CommsDiagnoseMeta = {
    schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
    generatedAt: new Date().toISOString(),
  };
  try {
    return { ...meta, ...(await diagnose()) };
  } catch {
    return { ...meta, status: 'unavailable' as const, reason: 'comms-diagnose-unreadable' as const };
  }
}

/**
 * Execute one `ashlr_comms_diagnose` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * diagnose report verbatim — a throwing read keeps its own
 * `unavailable` status and reason rather than an invented healthy
 * diagnosis.
 */
export async function handleCommsDiagnoseTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseCommsDiagnoseArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readCommsDiagnose();
}
