/**
 * Email-drop diagnosis MCP adapter: "why are local email replies not
 * flowing?" answered through one shared read, so a Comms agent can
 * diagnose the email leg without a shell or mail access. The saved
 * email-drop config and reply outbox are read at the server-owned runs
 * dir (never a caller-supplied directory, root or cwd) and the diagnosis
 * delegates to the same `diagnoseEmailDrop` `phm comms diagnose` uses —
 * never a second classifier. The result carries its fixed-code config,
 * polling, sendReplies, outbox and replies states, observed counts and
 * checks plus the local-evidence-only coverage marker — never paths,
 * addresses, subjects, bodies or exception text. A collector failure is
 * fixed unavailable evidence, never an invented healthy diagnosis. The
 * tool never sends, drafts, retries or writes comms config: sendReplies
 * and confirmedByMason stay exactly as saved.
 *
 * Served twice off this one implementation: `fleet_email_diagnosis` on
 * the isolated phantom-fleet server (through the
 * `src/mcp/fleet-email-diagnosis.ts` shim) and
 * `ashlr_comms_email_diagnosis` on the native `phm mcp` gateway
 * (`handleCommsEmailDiagnosisTool`), so the two surfaces can never
 * disagree on the argument rule or a leg's verdict.
 *
 * `ashlr_comms_diagnose` rolls the same email-drop evidence up inside
 * the comms-wide fixed-code check list, `ashlr_comms_email_outbox`
 * reports the whole reply-outbox census and `ashlr_comms_inbox`'s email
 * sources itemize only the pending/stuck slices — none answers "why are
 * local email replies not flowing" as the dedicated fixed-code email
 * diagnosis in one call, so an MCP-connected agent on the native
 * gateway had to shell out to `phm` or reach for the isolated fleet
 * server.
 *
 * No arguments: every store root stays server-owned — the email-drop
 * runs dir resolves at `~/.ashlr-runs` exactly as the fleet tool and
 * `phm comms diagnose` resolve it — and every key, caller root, path,
 * cwd or send option is refused before any filesystem read. Read-only:
 * the projection joins existing reads, writes nothing, sends nothing,
 * drafts nothing, retries nothing and alters no comms configuration;
 * this is local config/outbox observation only — never proof of Gmail
 * triage, LinkedIn coverage, sending or end-to-end delivery. The tool
 * grants no send, pair, setup, cycle, dispatch or delivery authority.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { diagnoseEmailDrop, type EmailDiagnosis } from './email-diagnosis.js';

export type CommsEmailDiagnosisSourceState = 'ok' | 'unavailable';

export interface CommsEmailDiagnosisReport {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
  /** 'ok' once the shared collector ran; 'unavailable' when it could not. */
  sourceState: CommsEmailDiagnosisSourceState;
  /** Scope marker survives even an unavailable read: local evidence only. */
  coverage: 'local-evidence-only-not-gmail-triage-or-proof-of-delivery';
  /** The shared fixed-code diagnosis; null when the collector could not run. */
  diagnosis: EmailDiagnosis | null;
}

export interface CommsEmailDiagnosisDeps {
  /** Email-drop runs root; default ~/.ashlr-runs (test seam). */
  runsDir?: string;
  /** Diagnosis collector; default diagnoseEmailDrop (test seam). */
  diagnose?: (runsDir: string) => Promise<EmailDiagnosis>;
}

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so each surface re-validates on every call. This
 * tool takes no arguments — a caller-supplied dir, root, cwd, path or
 * send option is an argument error, rejected before any filesystem read.
 */
export function parseCommsEmailDiagnosisArgs(args: Record<string, unknown>): Record<string, never> | null {
  return Object.keys(args).length === 0 ? {} : null;
}

/**
 * Delegates to diagnoseEmailDrop at the server-owned runs dir and returns
 * its diagnosis verbatim: every state and reason inside is already a fixed
 * code, so nothing private can leave through it. A throwing collector — a
 * broken dependency, not a classifiable state — degrades to
 * sourceState 'unavailable' with a null diagnosis rather than healthy empty
 * counts or raw error text. Only read paths are touched: no send, draft,
 * retry or comms-config write of any kind.
 */
export async function readCommsEmailDiagnosis(
  deps: CommsEmailDiagnosisDeps = {},
): Promise<CommsEmailDiagnosisReport> {
  const base = {
    schemaVersion: 1 as const,
    snapshotKind: 'local-persisted' as const,
    authority: 'none' as const,
    generatedAt: new Date().toISOString(),
    coverage: 'local-evidence-only-not-gmail-triage-or-proof-of-delivery' as const,
  };
  try {
    const diagnosis = await (deps.diagnose ?? diagnoseEmailDrop)(deps.runsDir ?? join(homedir(), '.ashlr-runs'));
    return { ...base, sourceState: 'ok', diagnosis };
  } catch {
    return { ...base, sourceState: 'unavailable', diagnosis: null };
  }
}

/**
 * Execute one `ashlr_comms_email_diagnosis` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * diagnosis report verbatim — a throwing collector keeps its own
 * `unavailable` sourceState and null diagnosis rather than an invented
 * healthy report.
 */
export async function handleCommsEmailDiagnosisTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseCommsEmailDiagnosisArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readCommsEmailDiagnosis();
}
