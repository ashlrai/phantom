/**
 * `fleet_comms_agent_drafts` MCP adapter: the Comms role's reply-draft read —
 * `commsDrafts`, the same drafts projection
 * `phm comms-agent drafts --json` and the native `ashlr_comms_agent_drafts`
 * tool serve. `fleet_comms_agent_status` reports only the pending-draft
 * count, `fleet_comms_inbox`'s drafts source flattens only PENDING
 * comms-agent drafts into ranked items and `fleet_drafts` reads the cos
 * store — which `rememberDraft` mirrors into only for email recipients —
 * so an MCP-connected agent on the fleet surface had to shell out to
 * `phm comms-agent drafts` for "which reply drafts is the Comms role
 * holding, which were sent, over which transport and to whom".
 *
 * Arguments are the native tool's own set — status, transport, to,
 * contains, since, before, id, messageId and limit — parsed by the shared
 * `parseCommsAgentDraftsArgs` rule both surfaces run, so a value the native
 * gateway accepts means exactly the same filter here and a malformed one
 * is refused before any store read runs. The runs root resolves
 * server-side exactly as `phm comms-agent` resolves it (`ASHLR_RUNS_DIR`
 * or `~/.ashlr-runs` under the process home); every key outside the read's
 * argument set — caller root, path, cwd or environment override — is
 * refused. Read-only: the projection joins the existing drafts-log read,
 * writes nothing, sends nothing, approves or rejects nothing and runs no
 * pass; a store that cannot be read reports `unavailable`, never an
 * invented empty or healthy list. Draft bodies are agent-authored reply
 * text — untrusted data the caller interprets — and the server's uniform
 * private-text scrub redacts addresses and secret-shaped strings on the
 * wire; the tool grants no run, intake, send, draft-approval, dispatch or
 * delivery authority.
 */
import { commsRunsRoot } from '../core/comms-agent/store.js';
import {
  commsDrafts, parseCommsAgentDraftsArgs,
  type CommsDraftsFilter, type CommsDraftsResult,
} from '../core/comms-agent/run.js';

/** Map the shared argument rule to the fleet contract: a parsed filter, or null on any refusal. */
export function parseFleetCommsAgentDraftsArgs(args: Record<string, unknown>): CommsDraftsFilter | null {
  const parsed = parseCommsAgentDraftsArgs(args);
  return parsed.ok ? parsed.filter : null;
}

/** The parsed filter the tool hands its reader — the shared comms-agent drafts filter. */
export type FleetCommsAgentDraftsArgs = CommsDraftsFilter;

export interface FleetCommsAgentDraftsDeps {
  /** Comms runs root resolver; defaults to `commsRunsRoot()` — the same root `phm comms-agent` reads. */
  runsDir?: () => string;
  /** Drafts read; defaults to the shared `commsDrafts` projection. Tests inject a bound read or a spy. */
  drafts?: (runsDir: string, filter: CommsDraftsFilter) => Promise<CommsDraftsResult>;
}

interface FleetCommsAgentDraftsMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

/** The shared drafts union with the MCP envelope metadata on every member. */
export type FleetCommsAgentDraftsResult = FleetCommsAgentDraftsMeta & (
  | CommsDraftsResult
  | { status: 'unavailable'; reason: 'comms-agent-drafts-unreadable' }
);

/**
 * One page of the Comms reply-draft log through the shared `commsDrafts`
 * projection — the identical read `phm comms-agent drafts --json` and
 * `ashlr_comms_agent_drafts` run under the same parsed filter, so the
 * status/transport/to/contains/id/messageId selectors, the createdAt
 * [since, before) window and the limit page can never diverge between
 * surfaces. `matched` keeps the true filtered total before `limit` clips
 * the page, `truncated` marks a clipped page and `skipped` counts the
 * damaged `drafts.jsonl` rows the tolerant fold could not use; the
 * projection's own fields stay beside the envelope's `generatedAt`. A
 * throwing read reports `unavailable` — never an invented empty or
 * all-clear page passed off as fact.
 */
export async function readFleetCommsAgentDrafts(
  filter: CommsDraftsFilter,
  deps: FleetCommsAgentDraftsDeps = {},
): Promise<FleetCommsAgentDraftsResult> {
  const root = deps.runsDir ?? (() => commsRunsRoot());
  const drafts = deps.drafts ?? ((dir: string, draftsFilter: CommsDraftsFilter) => commsDrafts(dir, draftsFilter));
  const meta: FleetCommsAgentDraftsMeta = {
    schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
    generatedAt: new Date().toISOString(),
  };
  try {
    return { ...meta, ...(await drafts(root(), filter)) };
  } catch {
    return { ...meta, status: 'unavailable' as const, reason: 'comms-agent-drafts-unreadable' as const };
  }
}
