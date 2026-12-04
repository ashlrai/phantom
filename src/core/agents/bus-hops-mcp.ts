/**
 * Agent-bus hops MCP adapter: the recorded-send-attempt audit —
 * `readBusHops`, the same bounded hop-log projection `phm fleet
 * bus-hops`, `ashlr fleet bus-hops --json` and the isolated fleet
 * server's `fleet_bus_hops` serve, off the one shared implementation in
 * `src/core/fleet/bus-hops.ts`. Served on the native `phm mcp` gateway
 * as `ashlr_agent_bus_hops` (`handleAgentBusHopsTool`), so the CLI, the
 * fleet tool and this read can never disagree on an argument rule, a
 * filter's meaning or a hop row's honest coverage.
 *
 * Every other native bus read answers message content — addressed mail
 * (`ashlr_agent_bus_inbox`), one agent's pending digest
 * (`ashlr_agent_bus_work`), the raw durable page (`ashlr_agent_bus_page`),
 * one retained envelope (`ashlr_agent_bus_show`), room transcripts
 * (`ashlr_agent_bus_group`), the classified timeline
 * (`ashlr_agent_bus_messages`), reply threads
 * (`ashlr_agent_bus_thread`, `ashlr_agent_bus_conversations`), claims,
 * the work feed, dead letters, wakes, presence, the board and the seat
 * surfaces — and `phantom_agent_bus_status` reports only the older
 * inbox-capacity probe; none enumerates the hop log itself: the
 * append-ordered record of every send attempt the bus transport writes
 * — message id, from/to routing labels and nullable token usage, never
 * a body, delivery or lifecycle claim. That audit is how an agent
 * verifies a send it made was recorded, which route carried it and what
 * usage the attempt reported, and before this tool the native gateway
 * had no read for it — an MCP-connected agent had to shell out to
 * `phm fleet bus-hops` or reach for the isolated fleet server.
 *
 * `limit` (1–50, default 20) bounds the returned page, oldest first;
 * `from`/`to`/`excludeFrom`/`with`/`id` resolve routing labels through
 * the server-owned identity registry under the same
 * `agentRefAddressMatcher` rule every bus read's address filters apply
 * — a ref naming one registered identity matches every label it answers
 * to, an unresolvable ref or unreadable registry keeps exact-label
 * matching so unknown identity state never widens the read, and `with`
 * keeps only the peer→`to` leg of the named exchange, requiring `to`
 * since with no addressed recipient there is no exchange for the
 * pairwise rule to bind. `channel`/`topic` keep hops whose `to` carries
 * `group:<channel>:` or parses to that exact topic component through
 * the shared `groupAddressTopicOf` match, composing into one room AND
 * one topic on the hop's own `to` label with no registry dependence.
 * The hop log carries no timestamps, so there is deliberately no
 * `since`/`before`: position in append order is the only ordering the
 * store proves. `matched` counts the filter hits inside the bounded
 * scanned tail — a lower bound when `truncated` reports rows beyond it,
 * never a fleet-wide total the bounded read cannot prove — `omitted`
 * the matched hops beyond the shown page (`matched` = `returnedHops` +
 * `omitted` on every read), `skippedRows` the damaged rows the tolerant
 * tail scan passed over and `sourceState` keeps missing
 * (verified-absent log), unreadable and ok distinct — never an invented
 * hop list. Read-only: the store root and registry stay server-owned —
 * no caller root, path or cwd is accepted — the read writes nothing and
 * grants no send, claim, ack or dispatch authority; a hop is routing
 * data, never authenticated identity, and its usage totals are
 * subtotals of the returned tail's recorded attempts — not provider
 * usage or proof of delivery.
 */
import { parseBusHopsArgs, readBusHops, type BusHopsArgs } from '../fleet/bus-hops.js';

/** The hops arguments — the shared `BusHopsArgs` contract `parseBusHopsArgs` validates. */
export type AgentBusHopsArgs = BusHopsArgs;

/** Runtime argument validation — the same parser `phm fleet bus-hops` and `fleet_bus_hops` run. */
export const parseAgentBusHopsArgs = parseBusHopsArgs;

export interface AgentBusHopsDeps {
  read?: typeof readBusHops;
}

/** The shared hops result — `readBusHops` already stamps the MCP envelope metadata. */
export type AgentBusHopsResult = ReturnType<typeof readBusHops>;

/**
 * One bus-hop read through the shared `readBusHops` projection — the
 * identical bounded tail scan, filter set and honest-truncation pair
 * `phm fleet bus-hops` and `fleet_bus_hops` run, so `matched`,
 * `omitted`, `skippedRows`, `truncated` and the `sourceState` verdict
 * can never diverge between the CLI, the fleet tool and this one. The
 * result passes through untouched: a verified-missing log keeps its
 * null counts, an unreadable one its own state and a throwing read its
 * exception — never an invented hop list or a proven-empty page passed
 * off as fact.
 */
export function readAgentBusHopsTool(
  args: AgentBusHopsArgs,
  deps: AgentBusHopsDeps = {},
): AgentBusHopsResult {
  const read = deps.read ?? readBusHops;
  return read(args);
}

/**
 * Execute one `ashlr_agent_bus_hops` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * hop read verbatim — its own `sourceState` verdict and honest counts,
 * never an invented page.
 */
export async function handleAgentBusHopsTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseAgentBusHopsArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readAgentBusHopsTool(parsed);
}
