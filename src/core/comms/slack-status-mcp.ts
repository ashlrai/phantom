/**
 * Comms Slack-status MCP adapter: the full offline Slack bridge status
 * report — `buildSlackBridgeStatus`, the same projection `phm channels
 * slack status --json` prints. Served twice off this one implementation:
 * `fleet_slack_status` on the isolated phantom-fleet server (through the
 * `src/mcp/fleet-slack-status.ts` shim) and
 * `ashlr_comms_slack_status` on the native `phm mcp` gateway
 * (`handleCommsSlackStatusTool`), so the two surfaces can never
 * disagree on the argument rule, the path projection, the bound or a
 * degraded read's verdict.
 *
 * `ashlr_comms_channel_health` reports only the Slack bridge's one
 * LIVE/DEGRADED/BLOCKED/UNKNOWN verdict with its request-coverage
 * proof, `ashlr_comms_slack_evidence` one thread's durable sent-receipt
 * bundle (its description already named this read) and
 * `ashlr_comms_channels` the owner-channel matrix row — none answers
 * "is the Slack bridge configured and mapped, what did its journal and
 * reply binding record, which work items carry Slack receipts, and what
 * is the one next step" in one call, so an MCP-connected agent on the
 * native gateway had to shell out to `phm channels slack status` or
 * reach for the isolated fleet server.
 *
 * The report keeps the CLI contract verbatim: config parse state, the
 * `[slack]` section state, bridge ids, `phm_` credential reference
 * names (never values), topic-to-channel mappings, team identity
 * counts, comms confirmation, inbound journal state with ignored-reason
 * buckets and projection coverage, outbound journal tallies (per-status
 * delivery outcomes and claim-notice pass halts), reply-binding counters,
 * receipt-backed work items, readiness, the always-unknown transport
 * triple and the next step — with `config.path` reduced to its
 * basename, never an absolute host path. Offline only: no socket, no
 * Web API call, no credential read; `transport.health` stays `unknown`
 * exactly like the CLI status. Unknown stays unknown — a missing or
 * degraded journal stays missing/degraded and unreadable counts stay
 * absent, never an invented zero.
 *
 * No arguments: agent-network.toml, comms.toml, the Slack journal, send
 * receipts and the work board all stay server-owned, so every key,
 * caller root, path, cwd or option is refused before any store read.
 * The read is bounded to five seconds exactly as the fleet server has
 * always run it: a throw or timeout reports `{ status: "unknown",
 * reason }` — `slack-status-timeout`/`slack-status-unavailable` — with
 * no counts and no raw exception text. Read-only: the projection only
 * joins existing reads, writes nothing, sends nothing, enqueues
 * nothing, claims nothing, probes nothing and alters no comms
 * configuration; evidence only — it grants no send, dispatch, claim or
 * merge authority.
 */
import { basename } from 'node:path';
import { buildSlackBridgeStatus, type SlackBridgeStatus } from '../agents/slack-status.js';

/** The status takes no caller input — every store root stays server-owned. */
export function parseCommsSlackStatusArgs(args: Record<string, unknown>): Record<string, never> | null {
  return Object.keys(args).length === 0 ? {} : null;
}

/** Same bound the fleet server has always applied to this read. */
export const COMMS_SLACK_STATUS_TIMEOUT_MS = 5_000;

/**
 * The CLI report with the one host-path field reduced to its basename:
 * the MCP surfaces report which config file state was read, never where
 * the home directory lives. Every other field passes through verbatim.
 */
export function projectCommsSlackBridgeStatus(status: SlackBridgeStatus): SlackBridgeStatus {
  return { ...status, config: { ...status.config, path: basename(status.config.path) } };
}

/** The default evidence read: the offline bridge status, path-projected. */
async function readSlackStatusEvidence(): Promise<SlackBridgeStatus> {
  return projectCommsSlackBridgeStatus(buildSlackBridgeStatus());
}

export interface CommsSlackStatusDeps {
  /**
   * The bounded evidence read; defaults to the offline
   * `buildSlackBridgeStatus` projection `phm channels slack status`
   * runs. Tests inject a bound read or a spy — its result is served
   * verbatim inside the same five-second bound and degradation, so an
   * injected report can never smuggle an unbounded wait or raw detail
   * onto either surface.
   */
  status?: () => Promise<unknown>;
  /** Bound override for tests; the shipped read keeps the five-second bound. */
  timeoutMs?: number;
}

/**
 * Bounded read. A throw or timeout is reported as status `unknown` with
 * a short code — never an invented ready flag, journal count or reply
 * tally, and never raw exception or path text.
 */
export async function readCommsSlackStatus(
  deps: CommsSlackStatusDeps = {},
): Promise<unknown> {
  const read = deps.status ?? readSlackStatusEvidence;
  const timeoutMs = deps.timeoutMs ?? COMMS_SLACK_STATUS_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), timeoutMs);
      }),
    ]);
  } catch (error) {
    return { status: 'unknown', reason: error instanceof Error && error.message === 'timeout' ? 'slack-status-timeout' : 'slack-status-unavailable' };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Execute one `ashlr_comms_slack_status` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * bridge status report — a throwing or over-time read keeps its own
 * `unknown` status and reason rather than an invented healthy report.
 */
export async function handleCommsSlackStatusTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseCommsSlackStatusArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readCommsSlackStatus();
}
