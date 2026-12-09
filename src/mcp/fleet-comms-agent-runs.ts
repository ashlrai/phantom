/**
 * `fleet_comms_agent_runs` MCP adapter: the Comms role's run-journal read —
 * `commsRuns`, the same `comms-agent.runs.v1` projection
 * `phm comms-agent runs --json` and the native `ashlr_comms_agent_runs`
 * tool serve. `fleet_comms_agent_status` reports only `lastRun` — the
 * newest completed pass — so an MCP-connected agent on the fleet surface
 * had to shell out to `phm comms-agent runs` for "which passes completed,
 * when, on which lane, and what did each decide".
 *
 * Arguments are the native tool's own set — since, before and limit —
 * parsed by the shared `parseCommsAgentRunsArgs` rule both surfaces run,
 * so a value the native gateway accepts means exactly the same filter
 * here and a malformed one is refused before any store read runs. The
 * runs root resolves server-side exactly as `phm comms-agent` resolves it
 * (`ASHLR_RUNS_DIR` or `~/.ashlr-runs` under the process home); every key
 * outside the read's argument set — caller root, path, cwd or environment
 * override — is refused. Read-only: the projection joins the existing
 * run-journal read, writes nothing, sends nothing, drafts nothing and
 * runs no pass; a store that cannot be read reports `unavailable`, never
 * an invented empty or healthy page. Per-message triage summaries carry
 * feeder-supplied text inside agent-written summaries — the same
 * untrusted-data class every comms read marks — and the tool grants no
 * run, intake, send, draft-approval, dispatch or delivery authority.
 */
import { commsRunsRoot } from '../core/comms-agent/store.js';
import {
  commsRuns, parseCommsAgentRunsArgs,
  type CommsRunsFilter, type CommsRunsResult,
} from '../core/comms-agent/run.js';

/** Map the shared argument rule to the fleet contract: a parsed filter, or null on any refusal. */
export function parseFleetCommsAgentRunsArgs(args: Record<string, unknown>): CommsRunsFilter | null {
  const parsed = parseCommsAgentRunsArgs(args);
  return parsed.ok ? parsed.filter : null;
}

/** The parsed filter the tool hands its reader — the shared comms-agent runs filter. */
export type FleetCommsAgentRunsArgs = CommsRunsFilter;

export interface FleetCommsAgentRunsDeps {
  /** Comms runs root resolver; defaults to `commsRunsRoot()` — the same root `phm comms-agent` reads. */
  runsDir?: () => string;
  /** Runs read; defaults to the shared `commsRuns` projection. Tests inject a bound read or a spy. */
  runs?: (runsDir: string, filter: CommsRunsFilter) => Promise<CommsRunsResult>;
}

interface FleetCommsAgentRunsMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

/** The shared runs union with the MCP envelope metadata on every member. */
export type FleetCommsAgentRunsResult = FleetCommsAgentRunsMeta & (
  | CommsRunsResult
  | { status: 'unavailable'; reason: 'comms-agent-runs-unreadable' }
);

/**
 * One page of the Comms run journal through the shared `commsRuns`
 * projection — the identical read `phm comms-agent runs --json` and
 * `ashlr_comms_agent_runs` run under the same parsed filter, so the
 * [since, before) window on each record's `at` stamp and the limit page
 * can never diverge between surfaces. `matched` keeps the true filtered
 * total before `limit` clips the page, `truncated` marks a clipped page
 * and `skipped` counts the damaged `runs.jsonl` rows the tolerant fold
 * could not use; the projection's own fields stay beside the envelope's
 * `generatedAt`. A throwing read reports `unavailable` — never an
 * invented empty or all-clear page passed off as fact.
 */
export async function readFleetCommsAgentRuns(
  filter: CommsRunsFilter,
  deps: FleetCommsAgentRunsDeps = {},
): Promise<FleetCommsAgentRunsResult> {
  const root = deps.runsDir ?? (() => commsRunsRoot());
  const runs = deps.runs ?? ((dir: string, runsFilter: CommsRunsFilter) => commsRuns(dir, runsFilter));
  const meta: FleetCommsAgentRunsMeta = {
    schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
    generatedAt: new Date().toISOString(),
  };
  try {
    return { ...meta, ...(await runs(root(), filter)) };
  } catch {
    return { ...meta, status: 'unavailable' as const, reason: 'comms-agent-runs-unreadable' as const };
  }
}
