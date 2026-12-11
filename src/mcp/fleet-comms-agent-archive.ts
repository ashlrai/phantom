/**
 * `fleet_comms_agent_archive` MCP adapter: the Comms role's resolved-mail
 * read — `commsArchive`, the same `comms-agent.archive.v1` projection
 * `phm comms-agent archive --json` and the native
 * `ashlr_comms_agent_archive` tool serve. `fleet_comms_agent_inbox` lists
 * only mail still awaiting triage and `fleet_comms_agent_status` reports
 * pending depth alone — neither pages `archive.jsonl`, where a pass files
 * bulk and bot mail and where every message a delivered reply answered
 * moves, so "what mail did the role resolve, and what became of message id
 * X" had no fleet read and an MCP-connected agent had to shell out to
 * `phm`.
 *
 * Arguments are the native tool's own set — transport, class, from, id,
 * contains, since, before and limit — parsed by the shared
 * `parseCommsAgentArchiveArgs` rule both surfaces run (literally the inbox
 * rule, since archive rows are the same inbox-message records), so a value
 * the native gateway accepts means exactly the same filter here and a
 * malformed one is refused before any store read runs. The runs root
 * resolves server-side exactly as `phm comms-agent` resolves it
 * (`ASHLR_RUNS_DIR` or `~/.ashlr-runs` under the process home) and the
 * standing-approvals file stays at its fixed owner path; every key outside
 * the read's argument set — caller root, path, cwd or environment
 * override — is refused. Read-only: the projection joins the existing
 * archive and owner-approvals reads, writes nothing, sends nothing, drafts
 * nothing and runs no pass; a store that cannot be read reports
 * `unavailable`, never an invented empty or healthy page. Rows carry the
 * same scrubbed, body-free projection `inbox` serves — the stored body
 * stays behind the excerpt contract and approval/owner handles never leave
 * the standing-approvals file — and the tool grants no run, intake, send,
 * draft-approval, dispatch or delivery authority.
 */
import { commsRunsRoot } from '../core/comms-agent/store.js';
import {
  commsArchive, parseCommsAgentArchiveArgs,
  type CommsArchiveFilter, type CommsArchiveResult,
} from '../core/comms-agent/run.js';

/** Map the shared argument rule to the fleet contract: a parsed filter, or null on any refusal. */
export function parseFleetCommsAgentArchiveArgs(args: Record<string, unknown>): CommsArchiveFilter | null {
  const parsed = parseCommsAgentArchiveArgs(args);
  return parsed.ok ? parsed.filter : null;
}

/** The parsed filter the tool hands its reader — the shared comms-agent archive filter. */
export type FleetCommsAgentArchiveArgs = CommsArchiveFilter;

export interface FleetCommsAgentArchiveDeps {
  /** Comms runs root resolver; defaults to `commsRunsRoot()` — the same root `phm comms-agent` reads. */
  runsDir?: () => string;
  /** Archive read; defaults to the shared `commsArchive` projection. Tests inject a bound read or a spy. */
  archive?: (runsDir: string, filter: CommsArchiveFilter) => Promise<CommsArchiveResult>;
}

interface FleetCommsAgentArchiveMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

/** The shared archive union with the MCP envelope metadata on every member. */
export type FleetCommsAgentArchiveResult = FleetCommsAgentArchiveMeta & (
  | CommsArchiveResult
  | { status: 'unavailable'; reason: 'comms-agent-archive-unreadable' }
);

/**
 * One page of the Comms resolved-mail journal through the shared
 * `commsArchive` projection — the identical read `phm comms-agent archive
 * --json` and `ashlr_comms_agent_archive` run under the same parsed filter,
 * so transport, class, from, id, contains, window and limit semantics can
 * never diverge between surfaces. `archived` keeps the verified row count,
 * `matched` the filtered total and `truncated` marks a clipped page; the
 * projection's own fields stay beside the envelope's `generatedAt`. A
 * throwing read reports `unavailable` — never an invented empty or
 * all-clear page passed off as fact.
 */
export async function readFleetCommsAgentArchive(
  filter: CommsArchiveFilter,
  deps: FleetCommsAgentArchiveDeps = {},
): Promise<FleetCommsAgentArchiveResult> {
  const root = deps.runsDir ?? (() => commsRunsRoot());
  const archive = deps.archive ?? ((dir: string, archiveFilter: CommsArchiveFilter) => commsArchive(dir, {}, archiveFilter));
  const meta: FleetCommsAgentArchiveMeta = {
    schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
    generatedAt: new Date().toISOString(),
  };
  try {
    return { ...meta, ...(await archive(root(), filter)) };
  } catch {
    return { ...meta, status: 'unavailable' as const, reason: 'comms-agent-archive-unreadable' as const };
  }
}
