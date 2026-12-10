/**
 * Agent-bus bot-definition MCP adapter: the PhantomBot roster and detail
 * reads — `listPhantomBots`, `readPhantomBot` and `explainPhantomBot`, the
 * same projections `phm bots list|show|explain` serve. The seat roster
 * (`fleet_bot_seats`/`ashlr_agent_bus_bot_seats`) reports which seats are
 * running and their lifecycle state; the handoff plan
 * (`fleet_seat_handoffs`/`ashlr_agent_bus_seat_handoffs`) reports pending
 * handoff records — but no bus read answers "what is this bot configured
 * to do" — its outcome, repos, triggers, lane policy, memory pointer,
 * channels and needs-you declarations — so an MCP-connected agent
 * planning a handoff or checking whether a seat's configured outcome
 * matches the work it would receive had to shell out to `phm bots
 * list|show|explain`.
 *
 * Served twice off this one implementation: `fleet_bots`/`fleet_bot` on
 * the isolated phantom-fleet server (through the
 * `src/mcp/fleet-bots.ts` shim) and `ashlr_agent_bus_bots`/
 * `ashlr_agent_bus_bot` on the native `phm mcp` gateway
 * (`handleAgentBusBotsTool`/`handleAgentBusBotTool`), so the two
 * surfaces can never disagree on the argument rule, the stripped
 * fields or the honest verdicts.
 *
 * `fleet_bots` takes no arguments — the whole verified roster answers
 * exactly as `phm bots list` prints it. `fleet_bot` takes `id`
 * (required — the bot id `BOT_ID_PATTERN` enforces, the same grammar
 * `phm bots show|explain <id>` applies) and optional `explain` (boolean,
 * default false): false returns the stored `phantom-bot.v1` record
 * verbatim; true returns `explainPhantomBot`'s joined read — the record
 * plus its deterministic routing explanation (lane decision, fallback
 * chain, rejected candidates, tier ceiling and posture evidence) and
 * field-semantics primitives. The explain read never calls a model
 * backend: `explainPhantomBot` passes `backends: []` to `decideRoute`,
 * so the decision is always the deterministic fallback path — no
 * network, no spend.
 *
 * Every key outside the tool's own argument set is refused before any
 * store read — caller roots, paths, working directories and every other
 * tool's arguments. The bot store (`~/.phantom/bots`), the runs dir and
 * the route-sources root all stay server-owned at the real account
 * home; `home` is a test seam only, never an MCP argument. Read-only:
 * `listPhantomBots`/`readPhantomBot`/`explainPhantomBot` take no writer
 * lock and write nothing — unlike `writePhantomBot`, this surface never
 * creates, mutates or deletes a bot definition, plans a creation or
 * dispatches a trigger. A throwing store read — an unsafe directory, an
 * oversized file, invalid JSON, a schema violation or a mismatched id —
 * reports `unavailable`, never an invented empty roster or a partial
 * record passed off as fact. Bot ids, repo names, profile names, channel
 * names and needs-you titles are caller- or owner-authored data —
 * routing labels and configuration text, never authenticated identity,
 * presence or authority; the roster grants no claim, dispatch, merge or
 * execution authority.
 */
import { BOT_ID_PATTERN } from './bot-templates.js';
import {
  explainPhantomBot, listPhantomBots, readPhantomBot,
  type PhantomBot,
} from './phantom-bot.js';

/** The printable-label bound shared by the roster's own id grammar —
 * `BOT_ID_PATTERN` already bounds ids to 24 chars, so the MCP `id`
 * argument validates the same grammar `phm bots show|explain` applies. */
const BOT_ID = BOT_ID_PATTERN;

/** `fleet_bots` takes no arguments — the whole roster answers. */
const BOTS_KEYS: ReadonlySet<string> = new Set();

/** `fleet_bot` arguments: `id` required, `explain` optional boolean. */
const BOT_KEYS: ReadonlySet<string> = new Set(['id', 'explain']);

/** `fleet_bots` takes no arguments — the whole roster answers. */
export type AgentBusBotsArgs = Record<string, never>;

export interface AgentBusBotArgs {
  /** The bot id `BOT_ID_PATTERN` enforces — the same exact match `phm bots show|explain <id>` applies. */
  id: string;
  /** Include `explainPhantomBot`'s routing explanation beside the record — default false returns the stored `phantom-bot.v1` record verbatim. */
  explain?: boolean;
}

/**
 * Runtime argument validation for `fleet_bots`/`ashlr_agent_bus_bots`:
 * every key is refused — the roster read takes no filters, so any
 * argument (caller roots, paths, working directories, other tools'
 * arguments) is malformed before the store is touched.
 */
export function parseAgentBusBotsArgs(args: Record<string, unknown>): AgentBusBotsArgs | null {
  return Object.keys(args).every(key => BOTS_KEYS.has(key)) ? {} : null;
}

/**
 * Runtime argument validation for `fleet_bot`/`ashlr_agent_bus_bot`:
 * `id` is required and takes the `BOT_ID_PATTERN` grammar every bots
 * store id satisfies; `explain` is an optional JSON boolean. Every
 * other key — caller roots, paths, working directories and every other
 * tool's arguments — is refused before the store read runs.
 */
export function parseAgentBusBotArgs(args: Record<string, unknown>): AgentBusBotArgs | null {
  if (Object.keys(args).some(key => !BOT_KEYS.has(key))) return null;
  const id = args.id;
  if (typeof id !== 'string' || !BOT_ID.test(id)) return null;
  const parsed: AgentBusBotArgs = { id };
  const explain = args.explain;
  if (explain !== undefined) {
    if (typeof explain !== 'boolean') return null;
    parsed.explain = explain;
  }
  return parsed;
}

export interface AgentBusBotsDeps {
  /** Bot-store home seam — tests point this at a temp dir; never an MCP argument. */
  home?: string;
  /** Roster reader seam; defaults to `listPhantomBots` over `home`. */
  list?: (home?: string) => Promise<PhantomBot[]>;
  /** Detail reader seam; defaults to `readPhantomBot` over `home`. */
  read?: (name: string, home?: string) => Promise<PhantomBot>;
  /** Explain reader seam; defaults to `explainPhantomBot` over the record. */
  explain?: (bot: PhantomBot) => Promise<unknown>;
}

interface AgentBusBotsMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

/** The shared roster union with the MCP envelope metadata on every member. */
export type AgentBusBotsResult = AgentBusBotsMeta & (
  | { schema: 'phantom-bots.v1'; persisted: false; bots: PhantomBot[] }
  | { status: 'unavailable'; reason: 'bot-roster-unreadable' }
);

/** The shared detail union with the MCP envelope metadata on every member. */
export type AgentBusBotResult = AgentBusBotsMeta & (
  | { schema: 'phantom-bot.v1'; persisted: false; bot: PhantomBot }
  | { schema: 'phantom-bot-explain.v1'; persisted: false; bot: PhantomBot; explanation: unknown }
  | { status: 'unavailable'; reason: 'bot-unreadable' }
);

/**
 * One fleet-wide PhantomBot roster through the shared `listPhantomBots`
 * read — the identical verified-bot list `phm bots list` prints, minus
 * the persist-on-read lifecycle write the seat roster keeps (bot
 * definitions are static files; nothing persists). A throwing store
 * read reports `unavailable` with its own reason — never an invented
 * empty roster or a partial list passed off as fact.
 */
export async function readAgentBusBots(
  _args: AgentBusBotsArgs = {},
  deps: AgentBusBotsDeps = {},
): Promise<AgentBusBotsResult> {
  const list = deps.list ?? listPhantomBots;
  const meta: AgentBusBotsMeta = {
    schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
    generatedAt: new Date().toISOString(),
  };
  try {
    const bots = await list(deps.home);
    return { ...meta, schema: 'phantom-bots.v1' as const, persisted: false as const, bots };
  } catch {
    return { ...meta, status: 'unavailable' as const, reason: 'bot-roster-unreadable' as const };
  }
}

/**
 * One PhantomBot definition through the shared `readPhantomBot` read —
 * the identical record `phm bots show <id>` prints — or, with
 * `explain: true`, the `explainPhantomBot` join `phm bots explain <id>`
 * serves: the record plus its deterministic routing explanation and
 * field-semantics primitives. The explain path never calls a model
 * backend (`explainPhantomBot` passes `backends: []`), so the decision
 * is always the deterministic fallback. A throwing store read or a
 * missing/mismatched id reports `unavailable` — never an invented
 * record.
 */
export async function readAgentBusBot(
  args: AgentBusBotArgs,
  deps: AgentBusBotsDeps = {},
): Promise<AgentBusBotResult> {
  const read = deps.read ?? readPhantomBot;
  const explain = deps.explain ?? explainPhantomBot;
  const meta: AgentBusBotsMeta = {
    schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
    generatedAt: new Date().toISOString(),
  };
  try {
    const bot = await read(args.id, deps.home);
    if (args.explain !== true) {
      return { ...meta, schema: 'phantom-bot.v1' as const, persisted: false as const, bot };
    }
    const explanation = await explain(bot);
    return { ...meta, schema: 'phantom-bot-explain.v1' as const, persisted: false as const, bot, explanation };
  } catch {
    return { ...meta, status: 'unavailable' as const, reason: 'bot-unreadable' as const };
  }
}

/**
 * Execute one `ashlr_agent_bus_bots` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * roster verbatim — `persisted: false` stays the explicit contract and
 * a throwing store read keeps its own `unavailable` verdict rather
 * than an invented empty list.
 */
export async function handleAgentBusBotsTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseAgentBusBotsArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readAgentBusBots(parsed);
}

/**
 * Execute one `ashlr_agent_bus_bot` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload; a
 * well-formed call returns the bot record or its explain join — a
 * throwing store read keeps its own `unavailable` verdict rather than
 * an invented record.
 */
export async function handleAgentBusBotTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseAgentBusBotArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readAgentBusBot(parsed);
}
