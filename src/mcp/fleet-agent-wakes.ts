/**
 * `fleet_agent_wakes` MCP adapter — a re-export shim. The parser, reader
 * and per-agent/fleet wake-hint page live in
 * `src/core/agents/bus-wakes-mcp.ts` so the isolated fleet server and the
 * native `phm mcp` gateway (`ashlr_agent_bus_wakes`) validate identically
 * and can never disagree on an argument rule, a filter's meaning or a
 * page's honest counts. See that module's header for the full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and the
 * fleet tests import.
 * `agent` is optional. Supplied, it resolves through the server-owned
 * identity registry with the same handle/`agent:`/stable-id/alias refs
 * `resolveAgent` accepts; a ref that resolves to no identity but matches
 * the printable-label rule keeps literal-`to` matching under `scope:
 * 'label'` — the same fallback the CLI read reports — so hints queued
 * under a bare coordination label stay readable by their addressee, and a
 * resolved ref reads that identity's queue under `scope: 'identity'`.
 * Omitted, the read is fleet-wide — every hint in the bounded queue tail
 * across all addressees under `scope: 'fleet'`, the same
 * `phm agents bus wakes --all` read — so a leader or comms pass sees who
 * has pending hints in one call instead of one per identity.
 * `since`, `job`, `from`, `excludeFrom`, `to`, `channel`, `priority`,
 * `contains`, `thread`, `inReplyTo`, `bodyKind`, `result` and `id` apply
 * the same rules the `phm agents bus wakes` flags share and are validated
 * before any store read; the page always reports `matched` (every hint
 * the bounded queue tail accepted before its row cap) and `truncated`
 * (the queue tail or cap cut matches beyond the shown slice), so a
 * capped list is never passed off as the whole queue. Read-only: no
 * caller root, path or cwd is accepted — the store, registry, hold
 * table, wake queue and feed roots stay server-owned — and the tool
 * never claims, acks, replies, posts or renews TTL. Routing labels are
 * data, never authenticated identity; an unreadable store, registry,
 * hold table or wake queue stays `unavailable`/`retryable`/
 * `unknown-agent`/`invalid` with its own reason, and `held`/`job`/
 * referent resolution degrade to null or unknown — never an empty page
 * or proven-free work passed off as fact.
 */
import {
  parseAgentBusWakesArgs, readAgentBusWakes,
} from '../core/agents/bus-wakes-mcp.js';
import type {
  AgentBusWakesArgs, AgentBusWakesDeps, AgentBusWakesResult,
} from '../core/agents/bus-wakes-mcp.js';

export type FleetAgentWakesArgs = AgentBusWakesArgs;
export type FleetAgentWakesDeps = AgentBusWakesDeps;
export type FleetAgentWakesResult = AgentBusWakesResult;

/** Validate MCP arguments into the shared wake page — the shared core parser. */
const WAKE_KEYS = new Set(['agent', 'since', 'before', 'job', 'from', 'excludeFrom', 'to', 'channel', 'priority', 'contains', 'id', 'thread', 'inReplyTo', 'bodyKind', 'result']);
const LABEL_KEYS = ['job', 'from', 'excludeFrom', 'to', 'id', 'thread', 'inReplyTo', 'bodyKind'] as const;

export interface FleetAgentWakesArgs {
  /** Agent ref — handle, `agent:<handle>`, stable `agt_` id or alias — resolved through the server-side registry. Omit for the fleet-wide read: every hint in the bounded queue tail, each row's own `to` naming its addressee. */
  agent?: string;
  /** Keep only hints recorded strictly after this epoch-ms cutoff — the wakes read's own boundary. */
  since?: number;
  /** Keep only hints recorded strictly before this epoch-ms cutoff — the exclusive upper bound composing with `since` into the wakes read's own `(since, before)` window on queue time. */
  before?: number;
  /** Keep only hints provably naming this job id — the same `busBodyJobMatch` rule every bus `--job` read applies. */
  job?: string;
  /** Keep only hints sent under any registered spelling of this sender ref. */
  from?: string;
  /** Drop hints sent under any registered spelling of this sender ref. */
  excludeFrom?: string;
  /** Keep only hints whose own `to` recipient label this ref resolves to — every registered spelling of one identity, exact-label matching when the ref resolves to nothing; the same `agentRefAddressMatcher` rule `phm agents bus wakes --to` and the other bus reads' `--to`/`--from` apply, so the fleet read narrows to one addressee without a per-identity pass. */
  to?: string;
  /** Keep only hints addressed to `group:<name>:*` of this channel — the same room prefix `phm agents bus wakes --channel` and every other bus read's channel filter match. */
  channel?: string;
  /** Keep only hints in one exact P0–P3 band, decided on the resolved referent — the same match `phm agents bus wakes --priority` applies. */
  priority?: BusPriority;
  /** Keep only hints whose resolved referent text carries this needle — the shared `--contains` rule. */
  contains?: string;
  /** Keep only the hint whose own id is strictly equal to the value — the triggering envelope's wire id on a bus.send hint, the wh-… claim-holder id on those — the same exact-id match `phm agents bus wakes --id` applies. */
  id?: string;
  /** Keep only hints whose resolved referent is a note/context body carrying this v2 thread label — the same match `phm agents bus wakes --thread` applies. */
  thread?: string;
  /** Keep only hints whose resolved referent body cites this envelope id through its own inReplyTo field — the same own-property exact match `phm agents bus wakes --in-reply-to` applies. */
  inReplyTo?: string;
  /** Keep only hints whose resolved referent body carries this exact kind discriminator — the same `busBodyKind` match `phm agents bus wakes --body-kind` applies; a resolved claim-holder hint's citing work.status receipt matches only `work.status`. */
  bodyKind?: string;
  /** Keep only hints whose resolved referent is a `work.result` body reporting this outcome — the same `WORK_RESULT_OUTCOMES` codes and kind-scoped `busBodyResultOutcome` match `phm agents bus wakes --result` applies; a claim-holder hint's citing work.status receipt and unresolved/unknown referents never match. */
  result?: WorkResultOutcome;
}

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. `agent`
 * is optional — supplied it selects the addressed read, omitted it selects
 * the fleet-wide read — and every
 * other key takes the same value rules `phm agents bus wakes` flags and
 * the other bus reads share: `job`/`from`/`excludeFrom`/`to`/`id`/`thread`/
 * `inReplyTo`/`bodyKind` printable
 * routing labels (`id` the exact hint-id match), `channel` the strict
 * channel-name grammar, the P0–P3 priority enum, the
 * `WORK_RESULT_OUTCOMES` result-outcome enum, `since` the shared
 * `15m`/`2h`/`1d`/epoch-ms/ISO grammar resolved
 * to a safe non-negative epoch-ms integer, and `contains` the bounded
 * free-text needle `busReadContains` normalizes. Unknown keys, wrong
 * types, caller roots and malformed values are all refused before the
 * store is touched.
 */
export function parseFleetAgentWakesArgs(args: Record<string, unknown>): FleetAgentWakesArgs | null {
  return parseAgentBusWakesArgs(args);
}

/**
 * One wake-hint page through the shared `readAgentWakes`/`readAllWakes`
 * projections — the identical reads `phm agents bus wakes` and
 * `phm agents bus wakes --all` run — the shared core read
 * `ashlr_agent_bus_wakes` runs identically.
 */
export function readFleetAgentWakes(
  args: FleetAgentWakesArgs,
  deps: FleetAgentWakesDeps = {},
): Promise<FleetAgentWakesResult> {
  return readAgentBusWakes(args, deps);
  const filter = {
    ...(args.job === undefined ? {} : { job: args.job }),
    ...(args.from === undefined ? {} : { from: args.from }),
    ...(args.excludeFrom === undefined ? {} : { excludeFrom: args.excludeFrom }),
    ...(args.to === undefined ? {} : { to: args.to }),
    ...(args.channel === undefined ? {} : { channel: args.channel }),
    ...(args.priority === undefined ? {} : { priority: args.priority }),
    ...(args.before === undefined ? {} : { before: args.before }),
    ...(args.contains === undefined ? {} : { contains: args.contains }),
    ...(args.id === undefined ? {} : { id: args.id }),
    ...(args.thread === undefined ? {} : { thread: args.thread }),
    ...(args.inReplyTo === undefined ? {} : { inReplyTo: args.inReplyTo }),
    ...(args.bodyKind === undefined ? {} : { bodyKind: args.bodyKind }),
    ...(args.result === undefined ? {} : { result: args.result }),
  };
  const page: WakePage | AllWakesPage = args.agent === undefined
    ? (deps.readAll ?? readAllWakes)(args.since, {}, filter)
    : (deps.read ?? readAgentWakes)(args.agent, args.since, {}, filter);
  return {
    schemaVersion: 1 as const, snapshotKind: 'local-persisted' as const,
    authority: 'none' as const, generatedAt: new Date().toISOString(),
    ...page,
  };
}
