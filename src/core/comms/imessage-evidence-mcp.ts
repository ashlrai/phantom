/**
 * Comms iMessage-evidence MCP adapter: the local iMessage leg's bounded
 * read-only evidence — `checkIMessagePath` and `readImessageAckEvidence`,
 * the same collectors `phm fleet imessage-path`, `phm fleet imessage-acks`
 * and `ashlr fleet imessage-path`/`imessage-acks` run. Served twice off
 * this one implementation: `fleet_imessage_path`/`fleet_imessage_acks` on
 * the isolated phantom-fleet server (through the
 * `src/mcp/fleet-imessage-evidence.ts` shim) and
 * `ashlr_comms_imessage_path`/`ashlr_comms_imessage_acks` on the native
 * `phm mcp` gateway (`handleCommsImessagePathTool`/
 * `handleCommsImessageAcksTool`), so the two surfaces can never disagree
 * on the argument rule, the fixed-code states or the honest coverage.
 *
 * `ashlr_comms_channel_health` reports the iMessage bridge's one
 * LIVE/DEGRADED/BLOCKED/UNKNOWN verdict with its request-coverage proof;
 * `ashlr_comms_channels` folds the same evidence into the owner-channel
 * matrix row; `ashlr_comms_inbox`'s channel-health source ranks a degraded
 * bridge as a pending item — none answers the two deeper iMessage
 * questions in one call: "which fixed-code states does the local path
 * evidence carry — platform, configuration, chat.db readability, cursor
 * baseline, owner-only transport, owner-reply delivery and the
 * unsupported collaborator intake/delivery states — each with its reason
 * and next step" (`imessage-path`) and "which intake acknowledgements did
 * the bounded journal tail actually record — timestamp, rowid, status and
 * delivery per row, the malformed-row count and the
 * matched/omitted/tailTruncated coverage of the scanned window"
 * (`imessage-acks`), so an MCP-connected agent on the native gateway had
 * to shell out to `phm fleet imessage-path`/`imessage-acks` or reach for
 * the isolated fleet server.
 *
 * No caller input beyond `imessage-acks`'s `limit`: every runs root stays
 * server-owned at `~/.ashlr-runs` under the process home — the same root
 * the CLI reads — and unknown keys, caller roots, paths, working
 * directories, configs, probes and send options are refused before any
 * store read. Read-only: the collectors only join existing reads and one
 * bounded `sqlite3`/`chat.db` probe inside `checkIMessagePath` — no
 * sends, polls, cursor writes, AppleScript, Messages access or comms
 * configuration changes. Path evidence keeps its fixed owner-only
 * transport and unsupported collaborator-delivery states verbatim;
 * configuration alone is never delivery proof. Ack evidence keeps its
 * `sourceState` (ok, missing, unreadable), bounded row projection,
 * `malformedRows`, coverage counts and `deliveryProof:false` verbatim —
 * an accepted or duplicate acknowledgement is only a recorded intake
 * receipt and never means a message was sent or delivered. Handles,
 * message text, absolute paths and raw exception text never leave
 * through either read; a throwing collector degrades to fixed
 * `unavailable` evidence — never raw exception text and never an
 * invented healthy result.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { checkIMessagePath, type IMessagePathDeps } from './imessage-path-check.js';
import { readImessageAckEvidence, type AckEvidence } from './imessage-ack-evidence.js';

/** The ack tail cap the fleet server schema and both parsers share. */
export const MAX_COMMS_IMESSAGE_ACKS = 100;
export const DEFAULT_COMMS_IMESSAGE_ACKS = 20;

export type CommsImessageSourceState = 'ok' | 'unavailable';
export type CommsImessagePathEvidence = ReturnType<typeof checkIMessagePath>;

export interface CommsImessageAcksArgs {
  /** Cap on returned acknowledgement rows; the collector keeps the newest. */
  limit: number;
}

export interface CommsImessagePathReport {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
  /** 'ok' once the shared collector ran; 'unavailable' when it could not. */
  sourceState: CommsImessageSourceState;
  /** Scope marker survives even an unavailable read: owner transport only. */
  coverage: 'local-evidence-only-owner-transport-no-collaborator-delivery';
  /** The shared fixed-code path evidence; null when the collector could not run. */
  pathEvidence: CommsImessagePathEvidence | null;
}

export interface CommsImessageAcksReport {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
  limit: number;
  /** 'ok' once the shared collector ran; 'unavailable' when it could not. */
  sourceState: CommsImessageSourceState;
  /** Scope marker survives even an unavailable read: receipts, never sends. */
  coverage: 'local-evidence-only-recorded-acks-never-sent-or-delivered';
  /** Bounded ack tail; null when the collector could not run. */
  ackEvidence: AckEvidence | null;
}

export interface CommsImessagePathDeps {
  /** iMessage runs root; default ~/.ashlr-runs (test seam). */
  runsDir?: string;
  /** Path collector; default checkIMessagePath (test seam). */
  check?: (deps: IMessagePathDeps) => CommsImessagePathEvidence;
}

export interface CommsImessageAcksDeps {
  /** iMessage runs root; default ~/.ashlr-runs (test seam). */
  runsDir?: string;
  /** Ack collector; default readImessageAckEvidence (test seam). */
  readAcks?: (limit: number, runsDir?: string) => Promise<AckEvidence>;
}

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. This tool
 * takes no arguments — a caller-supplied dir, root, cwd, path, config,
 * probe or send option is an argument error, rejected before any
 * filesystem read.
 */
export function parseCommsImessagePathArgs(args: Record<string, unknown>): Record<string, never> | null {
  return Object.keys(args).length === 0 ? {} : null;
}

/**
 * `limit` is the only accepted key: an integer in 1..MAX_COMMS_IMESSAGE_ACKS,
 * defaulting to 20 when omitted. A caller-supplied dir, root, cwd, path or
 * send option is an argument error, rejected before any filesystem read.
 */
export function parseCommsImessageAcksArgs(args: Record<string, unknown>): CommsImessageAcksArgs | null {
  const limit = args['limit'] ?? DEFAULT_COMMS_IMESSAGE_ACKS;
  if (Object.keys(args).some(key => key !== 'limit') || args['limit'] === null ||
    typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > MAX_COMMS_IMESSAGE_ACKS) return null;
  return { limit };
}

/**
 * Delegates to checkIMessagePath at the server-owned runs root and returns
 * its evidence verbatim: every state, reason and nextStep inside is already
 * a fixed code, so nothing private can leave through it — and the owner-only
 * transport plus unsupported collaborator-delivery states stay exactly as
 * reported. A throwing collector degrades to sourceState 'unavailable' with
 * null pathEvidence rather than healthy states or raw error text. Only read
 * paths are touched: no send, poll, cursor write or config change.
 */
export async function readCommsImessagePath(
  deps: CommsImessagePathDeps = {},
): Promise<CommsImessagePathReport> {
  const base = {
    schemaVersion: 1 as const,
    snapshotKind: 'local-persisted' as const,
    authority: 'none' as const,
    generatedAt: new Date().toISOString(),
    coverage: 'local-evidence-only-owner-transport-no-collaborator-delivery' as const,
  };
  try {
    const pathEvidence = (deps.check ?? checkIMessagePath)({ runsRoot: deps.runsDir ?? join(homedir(), '.ashlr-runs') });
    return { ...base, sourceState: 'ok', pathEvidence };
  } catch {
    return { ...base, sourceState: 'unavailable', pathEvidence: null };
  }
}

/**
 * Delegates to readImessageAckEvidence at the server-owned runs root and
 * returns its evidence verbatim — sourceState (ok, missing, unreadable), the
 * bounded row projection, malformedRows, the matched/omitted/tailTruncated
 * coverage of the scanned window and deliveryProof:false. A recorded
 * 'accepted' or 'duplicate' acknowledgement is intake evidence only and never
 * proves a send. A throwing collector degrades to sourceState 'unavailable'
 * with null ackEvidence rather than an invented empty tail or raw error text.
 */
export async function readCommsImessageAcks(
  input: CommsImessageAcksArgs,
  deps: CommsImessageAcksDeps = {},
): Promise<CommsImessageAcksReport> {
  const base = {
    schemaVersion: 1 as const,
    snapshotKind: 'local-persisted' as const,
    authority: 'none' as const,
    generatedAt: new Date().toISOString(),
    limit: input.limit,
    coverage: 'local-evidence-only-recorded-acks-never-sent-or-delivered' as const,
  };
  try {
    const ackEvidence = await (deps.readAcks ?? readImessageAckEvidence)(
      input.limit, deps.runsDir ?? join(homedir(), '.ashlr-runs'));
    return { ...base, sourceState: 'ok', ackEvidence };
  } catch {
    return { ...base, sourceState: 'unavailable', ackEvidence: null };
  }
}

/**
 * Execute one `ashlr_comms_imessage_path` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * path evidence read verbatim — its own fixed-code states or the
 * `unavailable` sourceState, never an invented healthy path.
 */
export async function handleCommsImessagePathTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseCommsImessagePathArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readCommsImessagePath();
}

/**
 * Execute one `ashlr_comms_imessage_acks` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * bounded ack-tail read verbatim — its own sourceState, coverage counts
 * and `deliveryProof:false`, never an invented receipt list.
 */
export async function handleCommsImessageAcksTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseCommsImessageAcksArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readCommsImessageAcks(parsed);
}
