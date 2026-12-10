/**
 * `fleet_comms_agent_sends` MCP adapter: the Comms role's send-log read —
 * `commsSends`, the same `comms-agent.sends.v1` projection
 * `phm comms-agent sends --json` and the native `ashlr_comms_agent_sends`
 * tool serve. `fleet_comms_agent_status` reports only `sendsLogged` — the
 * confirmed-send count — `fleet_comms_agent_runs` keeps per-pass outcome
 * counts and reasons but never the flat per-send ledger of what actually
 * went out, to whom, over which transport and when, and
 * `fleet_comms_agent_drafts` covers the reply-draft store, not the sends —
 * so an MCP-connected agent on the fleet surface had to shell out to
 * `phm comms-agent sends` for the delivery audit.
 *
 * Arguments are the native tool's own set — transport, to, contains,
 * since, before and limit — parsed by the shared
 * `parseCommsAgentSendsArgs` rule both surfaces run, so a value the native
 * gateway accepts means exactly the same filter here and a malformed one
 * is refused before any store read runs. The runs root resolves
 * server-side exactly as `phm comms-agent` resolves it (`ASHLR_RUNS_DIR`
 * or `~/.ashlr-runs` under the process home); every key outside the read's
 * argument set — caller root, path, cwd or environment override — is
 * refused. Read-only: the projection joins the existing send-log read,
 * writes nothing, sends nothing, drafts nothing and runs no pass; a store
 * that cannot be read reports `unavailable`, never an invented empty or
 * healthy page. Send records carry routing metadata only — at, transport,
 * recipient and result — and never a `credentialHandle` or message body;
 * the server's uniform private-text scrub still redacts addresses on the
 * wire, and the tool grants no run, intake, send, draft-approval,
 * dispatch or delivery authority.
 */
import { commsRunsRoot } from '../core/comms-agent/store.js';
import {
  commsSends, parseCommsAgentSendsArgs,
  type CommsSendsFilter, type CommsSendsResult,
} from '../core/comms-agent/run.js';

/** Map the shared argument rule to the fleet contract: a parsed filter, or null on any refusal. */
export function parseFleetCommsAgentSendsArgs(args: Record<string, unknown>): CommsSendsFilter | null {
  const parsed = parseCommsAgentSendsArgs(args);
  return parsed.ok ? parsed.filter : null;
}

/** The parsed filter the tool hands its reader — the shared comms-agent sends filter. */
export type FleetCommsAgentSendsArgs = CommsSendsFilter;

export interface FleetCommsAgentSendsDeps {
  /** Comms runs root resolver; defaults to `commsRunsRoot()` — the same root `phm comms-agent` reads. */
  runsDir?: () => string;
  /** Sends read; defaults to the shared `commsSends` projection. Tests inject a bound read or a spy. */
  sends?: (runsDir: string, filter: CommsSendsFilter) => Promise<CommsSendsResult>;
}

interface FleetCommsAgentSendsMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

/** The shared sends union with the MCP envelope metadata on every member. */
export type FleetCommsAgentSendsResult = FleetCommsAgentSendsMeta & (
  | CommsSendsResult
  | { status: 'unavailable'; reason: 'comms-agent-sends-unreadable' }
);

/**
 * One page of the Comms send log through the shared `commsSends`
 * projection — the identical read `phm comms-agent sends --json` and
 * `ashlr_comms_agent_sends` run under the same parsed filter, so the
 * transport/to/contains selectors, the at [since, before) window and the
 * limit page can never diverge between surfaces. `matched` keeps the true
 * filtered total before `limit` clips the page, `truncated` marks a clipped
 * page and `skipped` counts the damaged `send-log.jsonl` rows the tolerant
 * fold could not use; the projection's own fields stay beside the
 * envelope's `generatedAt`. A throwing read reports `unavailable` — never
 * an invented empty or all-clear page passed off as fact.
 */
export async function readFleetCommsAgentSends(
  filter: CommsSendsFilter,
  deps: FleetCommsAgentSendsDeps = {},
): Promise<FleetCommsAgentSendsResult> {
  const root = deps.runsDir ?? (() => commsRunsRoot());
  const sends = deps.sends ?? ((dir: string, sendsFilter: CommsSendsFilter) => commsSends(dir, sendsFilter));
  const meta: FleetCommsAgentSendsMeta = {
    schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
    generatedAt: new Date().toISOString(),
  };
  try {
    return { ...meta, ...(await sends(root(), filter)) };
  } catch {
    return { ...meta, status: 'unavailable' as const, reason: 'comms-agent-sends-unreadable' as const };
  }
}
