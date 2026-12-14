/**
 * Agent-bus unified health probe MCP adapter: the fleet-wide "is the bus
 * itself healthy" read — `readUnifiedBusStatus`, the same probe
 * `phm agents bus status` serves and the isolated fleet server's
 * `fleet_bus_status` wraps, where every other native bus read answers its
 * own slice — `ashlr_agent_bus_inbox` the addressed page,
 * `ashlr_agent_bus_work` the per-agent digest, `ashlr_agent_bus_page` the
 * raw durable page, `ashlr_agent_bus_show` one envelope,
 * `ashlr_agent_bus_messages` the classified timeline,
 * `ashlr_agent_bus_work_feed` the job projection,
 * `ashlr_agent_bus_claims`/`ashlr_agent_bus_board` the claim tables,
 * `ashlr_agent_bus_dead_letters` the transport failure reports,
 * `ashlr_agent_bus_session_handoffs`/`ashlr_agent_bus_hops` their own
 * journals and `phantom_agent_bus_status` only the legacy inbox-capacity
 * probe — and each keeps its own honest degraded state, but none answers
 * "which dependency the bus verbs touch is down right now" in one call.
 * An MCP-connected agent that wanted the whole-store verdict — message
 * store, identity registry, wake queue, coordination table, claim journal
 * and drift verdict, work feed, mailbox, owner-chat receipts, task board,
 * seat store, peer dispatch/ledger/bindings/policy/inbox, dead letters,
 * the fleet-wide worker-handoff assignment backlog, context-reply spool,
 * session handoffs, fleet coordination, the agent-to-agent conversation
 * backlog, org outbox, the subagent record
 * store, the stigmergy trail store, the dispatch→bus mirror lag, channel
 * adapters, the owner-channel bridge health verdicts, the resumable
 * agent-session store's retained/rescheduling/degraded counts, the
 * Comms role's store health (pending depths, ledger depths, the
 * approvals verdict, the last completed pass and per-store damaged-row
 * counts) and the
 * outbound send gate — had to shell out to
 * `phm agents bus status` or reach for the isolated fleet server.
 *
 * Served twice off this one implementation: `fleet_bus_status` on the
 * isolated phantom-fleet server (through the `src/mcp/fleet-bus-status.ts`
 * shim) and `ashlr_agent_bus_status` on the native `phm mcp` gateway
 * (`handleAgentBusStatusTool`), so the two surfaces can never disagree on
 * the argument rule, the probe or the honest verdicts.
 *
 * No arguments: every probe root — the bus store, runs dir, board and
 * queue overrides, seat home — stays server-owned, so unknown keys,
 * caller roots, paths and working directories are all refused before the
 * probe runs. Read-only: the probe takes no writer lock, writes nothing,
 * makes no network calls and grants nothing; each section reports its own
 * real state and a store that cannot be read reports `unavailable` with
 * null counts, never zero. A throwing probe read — a contract violation
 * the shared projection itself guards against — still reports
 * `unavailable`, never an invented healthy report. Counts and verdicts
 * only — never labels, handles, claim keys, peer names, threads or bodies;
 * routing labels are data, never authenticated identity, and the read
 * grants no claim, post, send, dispatch or execution authority.
 */
import { readUnifiedBusStatusWithChannelHealth } from './bus-status-channels.js';
import type { UnifiedBusStatus } from './bus-status.js';

/** The probe takes no caller input — every store root stays server-owned. */
export type AgentBusStatusArgs = Record<string, never>;

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. Any key —
 * caller roots, filters, limits — is refused before the probe runs.
 */
export function parseAgentBusStatusArgs(args: Record<string, unknown>): AgentBusStatusArgs | null {
  return Object.keys(args).length === 0 ? {} : null;
}

export interface AgentBusStatusDeps {
  /** The shared probe read — sync or async; the default is the
   * `readUnifiedBusStatusWithChannelHealth` composition `phm agents bus
   * status` serves, so this tool and the CLI report the same sections
   * including `channelHealth`, `agentSessions` and `commsAgent`. A synchronous
   * `readUnifiedBusStatus`
   * substitute stays assignable: its result simply lacks the optional
   * sections, the same absent-section contract the sync read keeps. */
  status?: () => UnifiedBusStatus | Promise<UnifiedBusStatus>;
}

interface AgentBusStatusMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

/** The shared probe union with the MCP envelope metadata on every member. */
export type AgentBusStatusResult = AgentBusStatusMeta & (
  | UnifiedBusStatus
  | { status: 'unavailable'; reason: 'bus-status-unreadable' }
);

/**
 * One health probe through the shared `readUnifiedBusStatusWithChannelHealth`
 * read — the identical probe `phm agents bus status` runs, so per-section
 * states, null-count honesty, the owner-channel health verdicts, the
 * agent-session census counts and the send-gate verdict can never
 * diverge between the CLI and this tool. The
 * probe composes its own section reads and never throws by contract;
 * `asOf` stays the probe's internally consistent read time beside the
 * envelope's `generatedAt`.
 */
export async function readAgentBusStatus(
  deps: AgentBusStatusDeps = {},
): Promise<AgentBusStatusResult> {
  const read = deps.status ?? readUnifiedBusStatusWithChannelHealth;
  const meta: AgentBusStatusMeta = {
    schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
    generatedAt: new Date().toISOString(),
  };
  try {
    return { ...meta, ...(await read()) };
  } catch {
    return { ...meta, status: 'unavailable' as const, reason: 'bus-status-unreadable' as const };
  }
}

/**
 * Execute one `ashlr_agent_bus_status` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * probe verbatim — per-section `unavailable`/`unknown` verdicts pass
 * through untouched and a throwing probe read keeps its own
 * `unavailable` verdict rather than an invented healthy report.
 */
export async function handleAgentBusStatusTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseAgentBusStatusArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readAgentBusStatus();
}
