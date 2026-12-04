/**
 * Agent-bus room presence MCP adapter: the live `group.presence`
 * snapshot — `groupChannelPresence`, the same whole-store fold
 * `phm comms bus group presence` and `phm agents bus channel presence`
 * serve. Served twice off this one implementation: `fleet_bus_presence`
 * on the isolated phantom-fleet server (through the
 * `src/mcp/fleet-bus-presence.ts` shim) and `ashlr_agent_bus_presence`
 * on the native `phm mcp` gateway (`handleAgentBusPresenceTool`), so the
 * two surfaces can never disagree on an argument rule, a filter's
 * meaning or a snapshot's honest coverage.
 *
 * Every other native bus read answers a slice of the room's traffic —
 * `ashlr_agent_bus_inbox` pages one agent's addressed mail,
 * `ashlr_agent_bus_show` resolves one retained envelope,
 * `ashlr_agent_bus_group` reads an ad-hoc `group:<room>:<topic>`
 * subscription transcript with heartbeats kept as rows,
 * `ashlr_agent_bus_channels` lists who may post and
 * `ashlr_agent_bus_messages`/`ashlr_agent_bus_conversations` classify
 * the fleet-wide timeline — but none answers "which members are
 * heartbeating online in this room right now, and on which topics"
 * without shelling out to `phm` or reaching for the isolated fleet
 * server.
 *
 * `room` is required and takes the channel-name grammar every bus read
 * shares — a registry channel name or any ad-hoc `group:<room>:*`
 * namespace a heartbeat was published under, since presence
 * observations need no registration the way channel membership does.
 * `topic` narrows the fold to one `group:<room>:<topic>` address;
 * absent it snapshots every topic the room carries. `member` narrows
 * each topic's online list to the labels one agent ref resolves to — a
 * handle, `agent:<handle>`, stable id or alias matched through the same
 * `agentRefAddressMatcher` identity-label rule `comms bus group
 * presence --member` and `agents bus channel presence --member` apply,
 * an unresolvable ref or unreadable registry keeping exact-label
 * matching so unknown identity state never widens the filter. Every
 * member row also reports `memberAgent`, the resolved handle beside
 * the raw heartbeat label or null when the label names no registered
 * identity — the same join `agents bus channel presence` prints.
 *
 * Presence stays what it always was: an untrusted, expiring
 * observation — the latest `group.presence` heartbeat per (topic,
 * member) wins, `offline` removes until a later `online`, observations
 * published under a longer TTL than the five-minute window and
 * already-expired ones never count, and a snapshot is never proof of
 * identity, membership or authority. The fold is the tolerant
 * whole-store scan `groupChannelPresence` runs: `asOf` stamps the
 * frozen read instant and `skipped` counts damaged retained rows the
 * scan bypassed, so a partial snapshot never passes as complete; a
 * verified empty topic list means no live heartbeat was observed —
 * whether the room never existed or simply has nobody online is
 * observationally identical, never an invented roster. An unreadable
 * store answers `unavailable`, a malformed room or topic `invalid` —
 * both validated before any store read — and neither is an empty
 * snapshot passed off as "nobody is here". Read-only: no caller root,
 * path or cwd is accepted — the store and registry roots stay
 * server-owned — and the tool never publishes a heartbeat, posts,
 * claims, acks or writes.
 */
import {
  agentRefAddressMatcher, agentChannelNameSchema, readAgentRegistry, resolveAgent,
} from './bus-identity.js';
import { groupChannelPresence } from '../fleet/bus-group.js';

/** The printable routing-label rule `member` shares with every bus read's sender ref. */
const BUS_LABEL = /^[\x21-\x7e]{1,128}$/;

const PRESENCE_KEYS = new Set(['room', 'topic', 'member']);

export interface AgentBusPresenceArgs {
  /** The `group:<room>:*` namespace to snapshot — a registry channel name or an ad-hoc room. */
  room: string;
  /** Keep only this `group:<room>:<topic>` address's members; absent snapshots every topic. */
  topic?: string;
  /** Agent ref whose labels narrow each topic's online-member list. */
  member?: string;
}

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. `room` is
 * required — the snapshot has no meaningful default — and `room`/`topic`
 * take the channel-name grammar the group address shares while `member`
 * takes the printable routing-label rule every bus sender ref applies.
 * Unknown keys, wrong types, caller roots and malformed values are all
 * refused before the store is touched.
 */
export function parseAgentBusPresenceArgs(args: Record<string, unknown>): AgentBusPresenceArgs | null {
  if (Object.keys(args).some(key => !PRESENCE_KEYS.has(key))) return null;
  const room = args.room;
  if (typeof room !== 'string' || !agentChannelNameSchema.safeParse(room).success) return null;
  const topic = args.topic;
  if (topic !== undefined && (typeof topic !== 'string' || !agentChannelNameSchema.safeParse(topic).success)) {
    return null;
  }
  const member = args.member;
  if (member !== undefined && (typeof member !== 'string' || !BUS_LABEL.test(member))) return null;
  return {
    room,
    ...(topic === undefined ? {} : { topic }),
    ...(member === undefined ? {} : { member }),
  };
}

export interface AgentBusPresenceDeps {
  presence?: typeof groupChannelPresence;
  registry?: typeof readAgentRegistry;
}

/** One online member row: the heartbeat's `from` label, its resolved handle and the winning heartbeat's receive time. */
export interface AgentBusPresenceMember {
  member: string;
  /** Registered handle the member label resolves to, or null — a label is never authentication. */
  memberAgent: string | null;
  receivedAt: number;
}

export interface AgentBusPresenceResult {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
  /** The requested room on every verdict. */
  room: string;
  status: 'ok' | 'invalid' | 'unavailable';
  reason?: string;
  /** The frozen read instant the fold stamped — how fresh the snapshot is. */
  asOf?: string;
  /** Damaged retained rows the tolerant scan bypassed — absent only when the store read never ran. */
  skipped?: number;
  /** Per-topic online members, topic-sorted; a topic with no matching member drops out entirely. */
  topics?: Array<{ topic: string; members: AgentBusPresenceMember[] }>;
}

/**
 * One room presence snapshot through the shared `groupChannelPresence`
 * projection — the identical fold `phm comms bus group presence` and
 * `phm agents bus channel presence` run, so latest-heartbeat-wins,
 * offline-removal, TTL and member-grammar rules can never diverge between
 * the CLIs and this tool. The identity registry is read once per call: it
 * builds the `member` ref's address matcher (exact-label fallback on an
 * unresolvable ref or unreadable registry, never a widened match) and
 * resolves each online member label to its handle for `memberAgent` —
 * null when the registry is unreadable or the label names no identity,
 * never a guessed match. Non-ok pages pass through with their own status:
 * `invalid` for a room or topic the group grammar refuses, `unavailable`
 * for a store that cannot be read — never an empty topic list passed off
 * as "nobody is online".
 */
export async function readAgentBusPresence(
  args: AgentBusPresenceArgs,
  deps: AgentBusPresenceDeps = {},
): Promise<AgentBusPresenceResult> {
  const presence = deps.presence ?? groupChannelPresence;
  const readRegistry = deps.registry ?? readAgentRegistry;
  const registryRead = readRegistry({});
  const registry = registryRead.status === 'ok' ? registryRead.registry : undefined;
  const memberMatch = args.member === undefined ? undefined : agentRefAddressMatcher(args.member, registry);
  const page = presence(args.room, args.topic, {}, memberMatch);
  const base = {
    schemaVersion: 1 as const, snapshotKind: 'local-persisted' as const, authority: 'none' as const,
    generatedAt: new Date().toISOString(), room: args.room,
  };
  if (page.status !== 'ok') {
    return {
      ...base, status: page.status,
      reason: page.status === 'invalid' ? 'Invalid room or topic.' : 'Bus store is not readable.',
    };
  }
  return {
    ...base, status: 'ok' as const, asOf: page.asOf, skipped: page.skipped,
    topics: page.topics.map(topic => ({
      topic: topic.topic,
      members: topic.members.map(member => ({
        member: member.member,
        memberAgent: registry === undefined ? null : resolveAgent(registry, member.member)?.handle ?? null,
        receivedAt: member.receivedAt,
      })),
    })),
  };
}

/**
 * Execute one `ashlr_agent_bus_presence` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * presence snapshot — an `invalid` or `unavailable` fold keeps its own
 * status and reason rather than an invented empty snapshot.
 */
export async function handleAgentBusPresenceTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseAgentBusPresenceArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readAgentBusPresence(parsed);
}
