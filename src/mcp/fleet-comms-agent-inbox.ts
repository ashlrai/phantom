/**
 * `fleet_comms_agent_inbox` MCP adapter: the Comms role's pending-mail read —
 * `commsInbox`, the same `comms-agent.inbox.v1` projection
 * `phm comms-agent inbox --json` and the native `ashlr_comms_agent_inbox`
 * tool serve. `fleet_comms_inbox` flattens comms-agent mail into ranked
 * unified-inbox items and `fleet_comms_agent_status` reports only the
 * pending depth — neither lists the pending messages themselves with
 * their triage class, labels, receivedAt stamp and scrubbed excerpt, so an
 * MCP-connected agent had to shell out to `phm comms-agent inbox` for "what
 * mail is the Comms role holding, and how would it classify it".
 *
 * Arguments are the native tool's own set — transport, class, from, id,
 * contains, since, before and limit — parsed by the shared
 * `parseCommsAgentInboxArgs` rule both surfaces run, so a value the native
 * gateway accepts means exactly the same filter here and a malformed one
 * is refused before any store read runs. The runs root resolves
 * server-side exactly as `phm comms-agent` resolves it (`ASHLR_RUNS_DIR`
 * or `~/.ashlr-runs` under the process home) and the standing-approvals
 * file stays at its fixed owner path; every key outside the read's
 * argument set — caller root, path, cwd or environment override — is
 * refused. Read-only: the projection joins the existing inbox and
 * owner-approvals reads, writes nothing, sends nothing, drafts nothing
 * and runs no pass; a store that cannot be read reports `unavailable`,
 * never an invented empty or healthy list. Message bodies stay behind the
 * excerpt contract and approval/owner handles never leave the
 * standing-approvals file — `standingApprovals` carries the trust verdict
 * (accepted, fixed reason, entry counts), never the lists — and the tool
 * grants no run, intake, send, draft-approval, dispatch or delivery
 * authority.
 */
import { commsRunsRoot } from '../core/comms-agent/store.js';
import {
  commsInbox, parseCommsAgentInboxArgs,
  type CommsInboxFilter, type CommsInboxResult,
} from '../core/comms-agent/run.js';

/** Map the shared argument rule to the fleet contract: a parsed filter, or null on any refusal. */
export function parseFleetCommsAgentInboxArgs(args: Record<string, unknown>): CommsInboxFilter | null {
  const parsed = parseCommsAgentInboxArgs(args);
  return parsed.ok ? parsed.filter : null;
}

/** The parsed filter the tool hands its reader — the shared comms-agent inbox filter. */
export type FleetCommsAgentInboxArgs = CommsInboxFilter;

export interface FleetCommsAgentInboxDeps {
  /** Comms runs root resolver; defaults to `commsRunsRoot()` — the same root `phm comms-agent` reads. */
  runsDir?: () => string;
  /** Inbox read; defaults to the shared `commsInbox` projection. Tests inject a bound read or a spy. */
  inbox?: (runsDir: string, filter: CommsInboxFilter) => Promise<CommsInboxResult>;
}

interface FleetCommsAgentInboxMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

/** The shared inbox union with the MCP envelope metadata on every member. */
export type FleetCommsAgentInboxResult = FleetCommsAgentInboxMeta & (
  | CommsInboxResult
  | { status: 'unavailable'; reason: 'comms-agent-inbox-unreadable' }
);

/**
 * One pending Comms-mail page through the shared `commsInbox` projection —
 * the identical read `phm comms-agent inbox --json` and
 * `ashlr_comms_agent_inbox` run under the same parsed filter, so
 * transport, class, from, id, contains, window and limit semantics can
 * never diverge between surfaces. `pending` keeps the store's full depth,
 * `matched` the filtered total and `truncated` marks a clipped page; the
 * projection's own fields stay beside the envelope's `generatedAt`. A
 * throwing read reports `unavailable` — never an invented empty or
 * all-clear page passed off as fact.
 */
export async function readFleetCommsAgentInbox(
  filter: CommsInboxFilter,
  deps: FleetCommsAgentInboxDeps = {},
): Promise<FleetCommsAgentInboxResult> {
  const root = deps.runsDir ?? (() => commsRunsRoot());
  const inbox = deps.inbox ?? ((dir: string, inboxFilter: CommsInboxFilter) => commsInbox(dir, {}, inboxFilter));
  const meta: FleetCommsAgentInboxMeta = {
    schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
    generatedAt: new Date().toISOString(),
  };
  try {
    return { ...meta, ...(await inbox(root(), filter)) };
  } catch {
    return { ...meta, status: 'unavailable' as const, reason: 'comms-agent-inbox-unreadable' as const };
  }
}
