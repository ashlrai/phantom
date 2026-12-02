/**
 * `fleet_comms_agent_status` MCP adapter: the Comms role's status read —
 * `commsStatus`, the same `comms-agent.status.v1` projection
 * `phm comms-agent status --json` and the native `ashlr_comms_agent_status`
 * tool serve. `fleet_comms_status` reports the owner-thread reply path and
 * `fleet_comms_health` the transport poller; `fleet_comms_inbox` lists the
 * pending owner items and its `comms-mail`/`drafts` sources name counts —
 * but none answers "is the Comms role completing passes, what is pending
 * and is its standing-approvals file trusted" in one call, so an
 * MCP-connected agent had to shell out to `phm comms-agent status` for
 * the one comms-agent question no fleet read covered.
 *
 * No arguments: the runs root resolves server-side exactly as
 * `phm comms-agent` resolves it (`ASHLR_RUNS_DIR` or `~/.ashlr-runs` under
 * the process home) and the standing-approvals file stays at its fixed
 * owner path — every key, caller root, path, cwd or environment override
 * is refused before the read runs. Read-only: the projection joins
 * existing reads, writes nothing, sends nothing, drafts nothing and runs
 * no pass; a store that cannot be read reports `null` — unknown stays
 * unknown, never an invented zero — and a throwing read reports
 * `unavailable`, never an invented healthy status. Approval and owner
 * handles never leave the standing-approvals file — the verdict carries
 * counts only — and message ids and scrubbed summaries in `lastRun` are
 * the pass's own audit record. Routing labels are untrusted data; the
 * tool grants no run, intake, send, draft-approval, dispatch or delivery
 * authority.
 */
import { commsRunsRoot } from '../core/comms-agent/store.js';
import { commsStatus } from '../core/comms-agent/run.js';

/** The status takes no caller input — every store root stays server-owned. */
export function parseFleetCommsAgentStatusArgs(args: Record<string, unknown>): Record<string, never> | null {
  return Object.keys(args).length === 0 ? {} : null;
}

export interface FleetCommsAgentStatusDeps {
  /** Comms runs root resolver; defaults to `commsRunsRoot()` — the same root `phm comms-agent` reads. */
  runsDir?: () => string;
  /** Status read; defaults to the shared `commsStatus` projection. Tests inject a bound read or a spy. */
  status?: typeof commsStatus;
}

interface FleetCommsAgentStatusMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

/** The shared status union with the MCP envelope metadata on every member. */
export type FleetCommsAgentStatusResult = FleetCommsAgentStatusMeta & (
  | Awaited<ReturnType<typeof commsStatus>>
  | { status: 'unavailable'; reason: 'comms-agent-status-unreadable' }
);

/**
 * One Comms-role status read through the shared `commsStatus` projection —
 * the identical read `phm comms-agent status --json` and
 * `ashlr_comms_agent_status` run, so kill/pause verdicts, pending depths,
 * the standing-approvals trust verdict, last-pass record and per-store
 * skipped coverage can never diverge between surfaces. The projection's
 * own fields stay beside the envelope's `generatedAt`; a throwing read
 * reports `unavailable` — never an all-clear status passed off as fact.
 */
export async function readFleetCommsAgentStatus(
  deps: FleetCommsAgentStatusDeps = {},
): Promise<FleetCommsAgentStatusResult> {
  const root = deps.runsDir ?? (() => commsRunsRoot());
  const status = deps.status ?? commsStatus;
  const meta: FleetCommsAgentStatusMeta = {
    schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
    generatedAt: new Date().toISOString(),
  };
  try {
    return { ...meta, ...(await status(root())) };
  } catch {
    return { ...meta, status: 'unavailable' as const, reason: 'comms-agent-status-unreadable' as const };
  }
}
