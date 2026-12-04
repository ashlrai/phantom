/**
 * Agent-bus identity MCP adapter: one agent's bus identity card —
 * `busAgentView`, the same read `phm agents bus id show <ref>` serves.
 * Served twice off this one implementation: `fleet_agent_identity` on the
 * isolated phantom-fleet server (through the
 * `src/mcp/fleet-agent-identity.ts` shim) and
 * `ashlr_agent_bus_identity` on the native `phm mcp` gateway
 * (`handleAgentBusIdentityTool`), so the two surfaces can never disagree
 * on an argument rule, a ref verdict or a card's fields.
 *
 * Every other native bus read resolves its agent/from/to/owner refs
 * through the server-owned identity registry —
 * `ashlr_agent_bus_inbox`/`fleet_agent_inbox`,
 * `ashlr_agent_bus_work`/`fleet_agent_work`,
 * `ashlr_agent_bus_wakes`/`fleet_agent_wakes`,
 * `ashlr_agent_bus_messages`/`fleet_agent_messages` and the channel,
 * claims, thread and feed reads each consume a resolved identity inside
 * their own slice — but none answered "what is this ref" in one call:
 * an MCP-connected agent that saw a from/to/owner label, claim owner or
 * channel member list in a row had no read that turned it into the
 * canonical `agt_` id, handle, display name, aliases and runtimes — plus
 * the `agent:<handle>` address mail to it carries and the registry
 * channels whose member list names its handle — without shelling out to
 * `phm`. `ashlr_agent_bus_identities` serves the roster side of the same
 * registry; this tool resolves the one ref a row names.
 *
 * `agent` is required — a handle, `agent:<handle>`, stable `agt_` id or
 * alias under the printable-label rule every bus read shares — because
 * the shared servers have no per-caller PHM_AGENT_ID, so the self path
 * `agents bus id show` with no ref would answer for the server, never
 * the caller. A ref that resolves to no identity answers `unknown` — on
 * a missing registry that is every ref, the same verified-empty verdict
 * the CLI read reports — a malformed one `invalid`, an unreadable
 * registry `unavailable` and a missing PHM_AGENT_ID on the self path
 * `unset`: unknown identity state is reported, never guessed, and every
 * other key is refused before the registry is touched.
 *
 * Read-only: no caller root, path or cwd is accepted — the registry root
 * stays server-owned — and the tool never registers, aliases, joins
 * channels or writes. An identity is a routing name and the labels it
 * answers to — never authentication, presence or authority.
 */
import { busAgentView, type BusAgentView } from './bus-cli-adapters.js';
import type { AgentIdentity } from './bus-identity.js';

/** The printable-label rule `agent` shares with the other bus reads. */
const BUS_LABEL = /^[\x21-\x7e]{1,128}$/;

const IDENTITY_KEYS = new Set(['agent']);

export interface AgentBusIdentityArgs {
  /**
   * Agent ref — handle, `agent:<handle>`, stable `agt_` id or alias —
   * resolved through the server-side registry; the card answers for
   * exactly this ref.
   */
  agent: string;
}

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. `agent` is
 * required — the shared servers cannot resolve a caller's PHM_AGENT_ID —
 * and unknown keys, caller roots, wrong types and malformed labels are
 * all refused before the registry is touched.
 */
export function parseAgentBusIdentityArgs(args: Record<string, unknown>): AgentBusIdentityArgs | null {
  if (Object.keys(args).some(key => !IDENTITY_KEYS.has(key))) return null;
  const agent = args.agent;
  if (typeof agent !== 'string' || !BUS_LABEL.test(agent)) return null;
  return { agent };
}

export interface AgentBusIdentityDeps {
  view?: typeof busAgentView;
}

export interface AgentBusIdentityResult {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
  /** The card's own status: ok, unknown, invalid, unavailable or unset — passed through untouched. */
  status: BusAgentView['status'];
  reason?: string;
  /** The requested ref on every variant that names one. */
  ref?: string;
  /** Always false on this tool — `agent` is required, so the PHM_AGENT_ID self path never runs. */
  self?: boolean;
  identity?: {
    id: string;
    handle: string;
    displayName: string;
    aliases: string[];
    runtimes: AgentIdentity['runtimes'];
    createdAt: number;
  };
  /** The `agent:<handle>` address mail to this identity carries. */
  address?: string;
  /** Registry channel names whose member list names the handle, in registry order. */
  channels?: string[];
}

/**
 * One identity-card read through the shared `busAgentView` projection —
 * the identical read `phm agents bus id show <ref>` runs, so ref
 * validation, `resolveAgent` exact-label matching, member-channel
 * membership, the `agent:<handle>` address and every status verdict can
 * never diverge between the CLI, the fleet tool and this one. Non-ok
 * results pass through untouched with their own status, ref, self and
 * reason: an unregistered ref answers `unknown`, a malformed one
 * `invalid` (unreachable — the parser applies the same label rule
 * first), an unreadable registry `unavailable` and a missing
 * PHM_AGENT_ID on the self path `unset` — never a guessed match — while
 * `ok` carries the resolved identity's id, handle, display name, aliases,
 * runtimes and creation time, its member channels and its
 * `agent:<handle>` address. Routing labels are data, never authenticated
 * identity.
 */
export async function readAgentBusIdentity(
  args: AgentBusIdentityArgs,
  deps: AgentBusIdentityDeps = {},
): Promise<AgentBusIdentityResult> {
  const view = deps.view ?? busAgentView;
  const card = view(args.agent);
  const base = {
    schemaVersion: 1 as const, snapshotKind: 'local-persisted' as const, authority: 'none' as const,
    generatedAt: new Date().toISOString(),
  };
  if (card.status !== 'ok') {
    return {
      ...base, status: card.status, reason: card.reason,
      ...('ref' in card ? { ref: card.ref, self: card.self } : {}),
    };
  }
  return {
    ...base, status: 'ok' as const, ref: card.ref, self: card.self,
    identity: {
      id: card.identity.id, handle: card.identity.handle,
      displayName: card.identity.displayName, aliases: [...card.identity.aliases],
      runtimes: card.identity.runtimes.map(runtime => ({ ...runtime })),
      createdAt: card.identity.createdAt,
    },
    address: card.address, channels: [...card.channels],
  };
}

/**
 * Execute one `ashlr_agent_bus_identity` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * identity card — `unknown`/`invalid`/`unavailable`/`unset` stay the
 * projection's own verdicts with their own reason rather than an
 * invented match.
 */
export async function handleAgentBusIdentityTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseAgentBusIdentityArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readAgentBusIdentity(parsed);
}
