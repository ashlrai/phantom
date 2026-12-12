/**
 * Agent-bus identities MCP adapter: the identity roster —
 * `readAgentRegistry` joined with `seatParticipants`, the same read
 * `phm agents bus id list` serves. Served twice off this one
 * implementation: `fleet_agent_identities` on the isolated
 * phantom-fleet server (through the `src/mcp/fleet-agent-identities.ts`
 * shim) and `ashlr_agent_bus_identities` on the native `phm mcp`
 * gateway (`handleAgentBusIdentitiesTool`), so the two surfaces can
 * never disagree on the roster's shape or its honesty rules.
 *
 * Every other native bus read consumes a resolved identity inside its
 * own slice — `ashlr_agent_bus_identity` answers "what is this one
 * ref", the inbox/work/wakes/messages/channel/claims/thread/feed reads
 * each resolve their agent/from/to/owner refs through the registry —
 * but none answered the directory question an agent asks before it
 * addresses anyone: "which identities are registered on this bus, under
 * which handles, aliases and runtimes, and which seat participants
 * answer alongside them" — without shelling out to `phm`.
 *
 * `provider`, `cli` and `contains` are the only arguments, all
 * optional — one PROVIDERS member under the same `phm agents bus id
 * list --provider` rule, one BUS_CLIS member under the same
 * `phm agents bus id list --cli` rule and one bounded name needle
 * under the same `--contains` rule every bus read shares: `provider`
 * keeps only the identities whose recorded runtimes include that
 * provider and the seat participants reporting it, `cli` narrows
 * identities alone — a seat participant carries no cli to match, so it
 * stays whole context exactly like the registry channels either way —
 * and `contains` keeps only the roster entries whose names carry the
 * needle, every section narrowing by the names it carries — while the
 * first two compose conjunctively on identities and all three echo the
 * applied filter on ok. Every store root stays
 * server-owned — the shared servers have no per-caller scope the roster
 * could narrow to — and every other key is refused before either store
 * is read. `identities` reports each
 * registered identity's stable `agt_` id, handle, display name, aliases,
 * runtimes and creation time; `channels` the registry channel names,
 * creators, creation times and member handles; `participants` the
 * bot-seat participant projection `id list` joins (participantId,
 * provider, displayName, capabilities, wake, status — the routing
 * labels seats answer under). `source` keeps registry provenance honest:
 * `missing` is a verified-empty registry while an unreadable one stays
 * `unavailable`, never an invented empty roster. A throwing
 * seat-participant read reports `unavailable` with its own reason — the
 * same honesty the fleet roster applies — never an empty participant
 * list passed off as fact.
 *
 * Read-only: no caller root, path or cwd is accepted, and the tool
 * never registers, aliases, joins channels or writes. An identity is a
 * routing name and the labels it answers to — never authentication,
 * presence or authority.
 */
import {
  agentIdentityContainsMatch, agentIdentityRunsOnCli, agentIdentityRunsOnProvider,
  agentParticipantContainsMatch, readAgentRegistry,
  BUS_CLIS,
  type AgentChannel, type AgentIdentity, type BusCli, type BusProvider,
} from './bus-identity.js';
import { busReadContains } from './bus-unified.js';
import { seatParticipants } from '../bots/seats.js';
import { PROVIDERS, type Participant } from './bus-v2-schema.js';

const IDENTITIES_KEYS = new Set(['provider', 'cli', 'contains']);

export interface AgentBusIdentitiesArgs {
  /**
   * Optional provider narrowing — the `phm agents bus id list
   * --provider` parity: keeps only the identities whose recorded
   * runtimes include this provider and the seat participants reporting
   * it; registry channels stay whole context either way.
   */
  provider?: BusProvider;
  /**
   * Optional cli narrowing — the `phm agents bus id list --cli`
   * parity: keeps only the identities whose recorded runtimes include
   * this cli; seat participants carry no cli and stay whole context,
   * composing conjunctively with `provider` on identities.
   */
  cli?: BusCli;
  /**
   * Optional name needle — the `phm agents bus id list --contains`
   * parity, already normalized by `busReadContains`: keeps only the
   * roster entries whose names carry it — an identity's labels and
   * display name, a participant's participantId and displayName, a
   * channel's name — composing conjunctively with `provider`/`cli`.
   */
  contains?: string;
}

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. `provider`
 * is one PROVIDERS member under the same `providerSchema` rule `id list
 * --provider` applies and `cli` one BUS_CLIS member under the same
 * `id list --cli` rule — and unknown keys, caller roots, wrong types and
 * non-member values are all refused before either store is read.
 */
export function parseAgentBusIdentitiesArgs(args: Record<string, unknown>): AgentBusIdentitiesArgs | null {
  if (Object.keys(args).some(key => !IDENTITIES_KEYS.has(key))) return null;
  const provider = args.provider;
  if (provider !== undefined && (typeof provider !== 'string' || !(PROVIDERS as readonly string[]).includes(provider))) return null;
  const cli = args.cli;
  if (cli !== undefined && (typeof cli !== 'string' || !(BUS_CLIS as readonly string[]).includes(cli))) return null;
  const contains = busReadContains(args.contains);
  if (contains === null) return null;
  return {
    ...(provider === undefined ? {} : { provider: provider as BusProvider }),
    ...(cli === undefined ? {} : { cli: cli as BusCli }),
    ...(contains === undefined ? {} : { contains }),
  };
}

export interface AgentBusIdentitiesDeps {
  registry?: typeof readAgentRegistry;
  participants?: typeof seatParticipants;
}

export interface AgentBusIdentitiesResult {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
  /** `ok` on a complete read; `unavailable` when the registry or the seat-participant read cannot be verified — never an invented roster; `invalid` when a direct caller's `contains` fails the shared `busReadContains` rule the parser already enforces. */
  status?: 'ok' | 'unavailable' | 'invalid';
  reason?: string;
  /** Registry provenance on ok: `missing` is a verified-empty registry, `available` a read store. */
  source?: 'missing' | 'available';
  /** The applied provider filter on ok — the same echo `id list --provider` reports. */
  provider?: BusProvider;
  /** The applied cli filter on ok — the same echo `id list --cli` reports. */
  cli?: BusCli;
  /** The applied name needle on ok — the same echo `id list --contains` reports, so a filtered roster never passes as the whole directory. */
  contains?: string;
  /** Registered identities in registry order — id, handle, displayName, aliases, runtimes, createdAt. */
  identities?: AgentIdentity[];
  /** Registry channels in registry order — name, members, createdBy, createdAt. */
  channels?: AgentChannel[];
  /** Bot-seat participant projection in seat order — participantId, provider, displayName, capabilities, wake, status. */
  participants?: Participant[];
}

/**
 * One roster read through the shared `readAgentRegistry` +
 * `seatParticipants` join `phm agents bus id list` runs, so registry
 * parsing, invariant checks, the verified-empty `missing` verdict and
 * the seat participant projection can never diverge between the CLI,
 * the fleet tool and this one. `provider` applies the identical
 * `agentIdentityRunsOnProvider`/`participant.provider` narrowing
 * `id list --provider` runs — an identity with no runtimes on that
 * provider stays out, unknown never widens the read — and `cli` the
 * identical `agentIdentityRunsOnCli` narrowing `id list --cli` runs,
 * composing conjunctively on identities while participants (which
 * carry no cli) and channels stay whole context; both echo back on
 * ok. `contains` applies the identical `agentIdentityContainsMatch`/
 * `agentParticipantContainsMatch`/channel-name narrowing `id list
 * --contains` runs — every section narrows by the names it carries,
 * composing conjunctively with the other filters — re-validated here
 * through `busReadContains` so a direct caller's unnormalized or
 * rejected needle answers `invalid` rather than silently matching
 * nothing; the normalized needle echoes back on ok. An unreadable
 * registry answers
 * `unavailable` with its own reason — the same verdict the CLI read
 * reports — and a throwing seat-participant read answers `unavailable`
 * rather than an empty participant list passed off as fact. Every
 * returned record is deep-copied so the result cannot alias the stores.
 * Routing labels are data, never authenticated identity.
 */
export async function readAgentBusIdentities(
  args: AgentBusIdentitiesArgs,
  deps: AgentBusIdentitiesDeps = {},
): Promise<AgentBusIdentitiesResult> {
  const base = {
    schemaVersion: 1 as const, snapshotKind: 'local-persisted' as const, authority: 'none' as const,
    generatedAt: new Date().toISOString(),
  };
  const contains = busReadContains(args.contains);
  if (contains === null) {
    return { ...base, status: 'invalid', reason: 'Invalid contains filter.' };
  }
  const read = (deps.registry ?? readAgentRegistry)();
  if (read.status !== 'ok') {
    return { ...base, status: 'unavailable', reason: read.reason };
  }
  let participants: Participant[];
  try {
    participants = await (deps.participants ?? seatParticipants)();
  } catch {
    return { ...base, status: 'unavailable', reason: 'Bot seat participant roster is unreadable.' };
  }
  const provider = args.provider;
  const cli = args.cli;
  const identities = read.registry.identities
    .filter(identity => (provider === undefined || agentIdentityRunsOnProvider(identity, provider)) &&
      (cli === undefined || agentIdentityRunsOnCli(identity, cli)) &&
      (contains === undefined || agentIdentityContainsMatch(identity, contains)));
  const roster = (provider === undefined ? participants
    : participants.filter(participant => participant.provider === provider))
    .filter(participant => contains === undefined || agentParticipantContainsMatch(participant, contains));
  const channels = read.registry.channels
    .filter(channel => contains === undefined || channel.name.includes(contains));
  return {
    ...base, status: 'ok', source: read.source,
    ...(provider === undefined ? {} : { provider }),
    ...(cli === undefined ? {} : { cli }),
    ...(contains === undefined ? {} : { contains }),
    identities: identities.map(identity => structuredClone(identity)),
    channels: channels.map(channel => structuredClone(channel)),
    participants: roster.map(participant => structuredClone(participant)),
  };
}

/**
 * Execute one `ashlr_agent_bus_identities` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * roster — `source: 'missing'` stays the projection's own
 * verified-empty verdict and an unreadable registry or seat store stays
 * `unavailable` with its reason rather than an invented empty roster.
 */
export async function handleAgentBusIdentitiesTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseAgentBusIdentitiesArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readAgentBusIdentities(parsed);
}
