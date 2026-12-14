/**
 * Agent-bus channel roster MCP adapter: the registry channel directory —
 * `listBusChannels`, the same read `phm agents bus channel list [--agent]`
 * serves. Served twice off this one implementation: `fleet_agent_channels`
 * on the isolated phantom-fleet server (through the
 * `src/mcp/fleet-agent-channels.ts` shim) and `ashlr_agent_bus_channels` on
 * the native `phm mcp` gateway (`handleAgentBusChannelsTool`), so the two
 * surfaces can never disagree on an argument rule, a ref verdict or a
 * roster's fields.
 *
 * Every other native bus read consumes channels inside its own slice —
 * `ashlr_agent_bus_identities` lists every registry channel's name,
 * creator, creation time and member handles fleet-wide but takes no agent
 * ref, `ashlr_agent_bus_work_feed`'s `channel`/`topic` filters keep jobs
 * announced into one room, and the channel transcript read answers one
 * room's messages — but none answers the directory question an agent asks
 * before it posts to a room or chooses a channel-scoped `to` address:
 * "which `group:` channels exist and which is this identity a member of"
 * without shelling out to `phm`. `agent` narrows the roster through the
 * same `resolveAgent` identity-label rule every bus read shares — a
 * handle, `agent:<handle>`, stable `agt_` id or alias keeps only the
 * channels that identity belongs to; a ref that resolves to no identity
 * answers `unknown-agent`, never a guessed membership. `contains` narrows
 * it to channel names carrying the needle — the same bounded
 * `busReadContains` text every bus read's `--contains` applies, matched
 * here against the name, the roster's only free text, since member
 * handles already narrow through `agent`.
 *
 * `agent` and `contains` are the only keys — the roster read takes no
 * pagination, store or clock arguments — and every other key is refused
 * before the registry is touched. Read-only: no caller root, path or cwd
 * is accepted — the registry root stays server-owned — and the tool never
 * posts, joins, leaves or renames a channel. Routing labels are data,
 * never authenticated identity; membership says who may post, not
 * presence, attention or authority, and an unreadable registry stays
 * `unavailable`, never an invented empty roster.
 */
import { busReadContains, listBusChannels, type ChannelList } from './bus-unified.js';

/** The printable-label rule `agent` shares with the other bus reads. */
const BUS_LABEL = /^[\x21-\x7e]{1,128}$/;

const CHANNEL_KEYS = new Set(['agent', 'contains']);

export interface AgentBusChannelsArgs {
  /**
   * Agent ref — handle, `agent:<handle>`, stable `agt_` id or alias —
   * resolved through the server-side registry; narrows the roster to the
   * channels the identity belongs to. Omitted lists every registry channel.
   */
  agent?: string;
  /**
   * Channel-name substring — the `busReadContains`-normalized needle
   * `phm agents bus channel list --contains` applies; keeps only channels
   * whose name carries it case-insensitively. Omitted lists every name.
   */
  contains?: string;
}

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. `agent`
 * and `contains` are the only keys — the roster read takes no pagination
 * or store arguments — and unknown keys, caller roots, wrong types,
 * malformed labels and a `contains` value `busReadContains` rejects are
 * all refused before the registry is touched.
 */
export function parseAgentBusChannelsArgs(args: Record<string, unknown>): AgentBusChannelsArgs | null {
  if (Object.keys(args).some(key => !CHANNEL_KEYS.has(key))) return null;
  const agent = args.agent;
  if (agent !== undefined && (typeof agent !== 'string' || !BUS_LABEL.test(agent))) return null;
  const contains = busReadContains(args.contains);
  if (contains === null) return null;
  return { ...(agent === undefined ? {} : { agent }), ...(contains === undefined ? {} : { contains }) };
}

export interface AgentBusChannelsDeps {
  read?: typeof listBusChannels;
}

export interface AgentBusChannelsResult {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
  /** The requested agent ref on `unknown-agent`/`unavailable`; the resolved handle on `ok`. */
  status: ChannelList['status'];
  reason?: string;
  /** Registry provenance on `ok`: `missing` is a verified-empty roster, `available` a read one. */
  source?: 'missing' | 'available';
  /** Resolved identity handle, or null on the fleet-wide roster. */
  agent?: string | null;
  /** The applied channel-name needle on `ok`, so a filtered roster never passes as the whole directory. */
  contains?: string;
  channels?: Array<{ name: string; createdBy: string; createdAt: number; members: string[] }>;
}

/**
 * One channel-roster read through the shared `listBusChannels` projection —
 * the identical read `phm agents bus channel list` runs, so name sorting,
 * membership and name filtering, verified-empty `missing` provenance and
 * `unknown-agent`/`unavailable`/`invalid` refusals can never diverge
 * between the CLI, the fleet tool and this one. Non-ok results pass
 * through untouched with their own status and reason: an unregistered
 * `agent` ref answers `unknown-agent`, an unreadable registry `unavailable`
 * and a `contains` value the shared rule rejects `invalid` — never an
 * invented empty roster — while `ok` keeps the registry `source`, the
 * resolved handle (null fleet-wide), the applied name needle and every
 * channel's name, creator, creation time and member handles in join order.
 */
export async function readAgentBusChannels(
  args: AgentBusChannelsArgs,
  deps: AgentBusChannelsDeps = {},
): Promise<AgentBusChannelsResult> {
  const read = deps.read ?? listBusChannels;
  const list = read(args.agent, {}, args.contains);
  const base = {
    schemaVersion: 1 as const, snapshotKind: 'local-persisted' as const, authority: 'none' as const,
    generatedAt: new Date().toISOString(),
  };
  if (list.status !== 'ok') {
    return { ...base, status: list.status, reason: list.reason };
  }
  return {
    ...base, status: 'ok' as const, source: list.source, agent: list.agent,
    ...(list.contains === undefined ? {} : { contains: list.contains }),
    channels: list.channels.map(channel => ({
      name: channel.name, createdBy: channel.createdBy, createdAt: channel.createdAt,
      members: [...channel.members],
    })),
  };
}

/**
 * Execute one `ashlr_agent_bus_channels` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * roster — `unknown-agent`/`unavailable` keep their own status and reason
 * rather than an invented empty list.
 */
export async function handleAgentBusChannelsTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseAgentBusChannelsArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readAgentBusChannels(parsed);
}
