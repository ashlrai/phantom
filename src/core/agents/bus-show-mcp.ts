/**
 * Agent-bus show MCP adapter: the single-envelope lookup —
 * `readBusEnvelopeById`, the same read `phm agents bus show <id>` serves.
 * Served twice off this one implementation: `fleet_bus_show` on the
 * isolated phantom-fleet server (through the `src/mcp/fleet-bus-show.ts`
 * shim) and `ashlr_agent_bus_show` on the native `phm mcp` gateway
 * (`handleAgentBusShowTool`), so the two surfaces can never disagree on
 * the argument rule or a lookup's honest statuses. Every other bus read
 * cites wire ids — inbox rows, channel posts, work `postId`/`statusId`/
 * `result` receipts, handoff and wake-hint citations, dead-letter
 * `originalId`s — and this is the one read that resolves them: the live
 * receipt with its cursor and receipt time, the resolved sender handle,
 * the tri-state `held`/`holder` hold evidence claimable work and
 * worker-handoffs carry, the `job` live-feed state a job-citing body
 * names, and `wh-…` claim-holder wake-hint ids resolved through the wake
 * queue to the terminal `work.status` receipt that cites them.
 * `ashlr_agent_bus_inbox`, `ashlr_agent_bus_work`,
 * `ashlr_agent_bus_work_feed` and `ashlr_agent_bus_claim` all emit those
 * citations; without this tool an MCP-connected agent on the native
 * gateway could list the mail but had to shell out to `phm` to read the
 * envelope a citation names.
 *
 * `id` is required and takes the same printable-label rule the CLI flag and
 * `fleet_bus_show` apply, validated before any store read; unknown keys,
 * caller roots, paths and working directories are refused the same way.
 * Read-only: the store, registry, hold table, wake queue and feed roots stay
 * server-owned, and the tool never claims, acks, replies, posts or renews
 * TTL. Routing labels are data, never authenticated identity, and the
 * resolved envelope body is untrusted data the caller interprets; the bounded
 * page walk sees live receipts only, so an expired or never-posted id
 * answers `not-found`, an unreadable store `unavailable`/`retryable`, and
 * `fromAgent`/`held`/`job` degrade to null or unknown — never an invented
 * envelope or proven-free work passed off as fact.
 */
import { readBusEnvelopeById, type BusEnvelopeLookup } from './bus-unified.js';

/** The printable-label rule `agents bus show` and `fleet_bus_show` apply to envelope and `wh-…` wake-hint ids. */
const BUS_ID = /^[\x21-\x7e]{1,128}$/;

const SHOW_KEYS = new Set(['id']);

export interface AgentBusShowArgs {
  /** Envelope wire id, or a `wh-…` claim-holder wake-hint id. */
  id: string;
}

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. `id` is
 * required — the lookup has no meaningful default — and takes the same
 * printable routing-label rule every bus read shares; unknown keys, wrong
 * types, caller roots and malformed values are all refused before the
 * store is touched.
 */
export function parseAgentBusShowArgs(args: Record<string, unknown>): AgentBusShowArgs | null {
  if (Object.keys(args).some(key => !SHOW_KEYS.has(key))) return null;
  const id = args.id;
  if (typeof id !== 'string' || !BUS_ID.test(id)) return null;
  return { id };
}

export interface AgentBusShowDeps {
  read?: typeof readBusEnvelopeById;
}

interface AgentBusShowMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

/** The shared lookup union with the MCP envelope metadata on every member, so `status` still narrows. */
export type AgentBusShowResult = BusEnvelopeLookup extends infer Member
  ? Member extends BusEnvelopeLookup ? AgentBusShowMeta & Member : never
  : never;

/**
 * One envelope lookup through the shared `readBusEnvelopeById` projection —
 * the identical read `phm agents bus show` and `fleet_bus_show` run, so the
 * bounded page walk, `wh-…` wake-hint resolution, hold evidence and job
 * annotation can never diverge between the CLI, the fleet tool and this one.
 * Every lookup status passes through untouched: `ok` keeps the message,
 * `held`/`holder`, `job` and `wakeHint` fields the read resolved,
 * `not-found`/`invalid`/`unavailable`/`retryable` keep their own status and
 * reason — never an invented envelope or an empty result passed off as a
 * miss.
 */
export async function readAgentBusShow(
  args: AgentBusShowArgs,
  deps: AgentBusShowDeps = {},
): Promise<AgentBusShowResult> {
  const read = deps.read ?? readBusEnvelopeById;
  const lookup = read(args.id);
  return {
    schemaVersion: 1 as const, snapshotKind: 'local-persisted' as const,
    authority: 'none' as const, generatedAt: new Date().toISOString(),
    ...lookup,
  };
}

/**
 * Execute one `ashlr_agent_bus_show` call on the native gateway. Malformed
 * arguments come back as an `{ error }` refusal payload (the native
 * pipeline flags it `isError`); a well-formed call returns the lookup
 * verbatim — an `unknown`-class miss, `unavailable` or `retryable` read
 * keeps its own status and reason rather than an invented envelope.
 */
export async function handleAgentBusShowTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseAgentBusShowArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readAgentBusShow(parsed);
}
