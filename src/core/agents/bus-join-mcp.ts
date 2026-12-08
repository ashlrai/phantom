/**
 * MCP adapter for the unified agent-bus registry writes (`ashlr agents bus`
 * `id register` and `channel create|join|leave`). Until this surface
 * existed an MCP-connected agent could read every bus slice and, through
 * `ashlr_agent_bus_send`, claim envelopes and announce or move feed jobs —
 * but every one of those verbs sits behind the identity registry: every
 * send refuses `unknown-sender` for a `from` that resolves to no
 * registered identity, and `channel-post`/`channel-heartbeat` additionally
 * refuse `not-member` for a sender the channel roster does not carry. The
 * only way to satisfy those gates was `phm agents bus id register` and
 * `phm agents bus channel join|create|leave` — so an agent that speaks
 * only MCP could never become a registered identity or channel member at
 * all, and the converse half of the coordination loop `ashlr_agent_bus_send`
 * was built to close stayed gated on a shell-out for its two prerequisites.
 *
 * The adapter is deliberately thin: it validates the wire arguments,
 * builds the same typed inputs the CLI builds, and delegates to the same
 * core registry mutations (`registerAgentIdentity`,
 * `attachBusCliSession`, `createAgentChannel`, `joinAgentChannel`,
 * `leaveAgentChannel`) with default options, so the registry store,
 * writer lock, private-storage checks, schema validation and atomic
 * replace all resolve server-side exactly as `phm` resolves them
 * (`$ASHLR_HOME/fleet/agent-identities`). No caller root, path, cwd or
 * runs dir is accepted — the per-op key allowlist refuses them outright.
 *
 * Nothing here weakens a gate: `safety: 'append'` on the tool def makes
 * the native pipeline refuse under KILL before the handler runs. A
 * registered identity is a routing name, never authentication — it grants
 * no tool, spend, send or execution authority, and channel membership is
 * a routing label set (who may post), not proof of presence or authority.
 * Every result keeps its honest status: `created`/`updated`/`unchanged`
 * are clean, every refused or failed status carries an `error` field so
 * MCP clients see the failure, and like every native result it still
 * passes the shared secret scrub.
 */
import { attachBusCliSession } from './bus-cli-adapters.js';
import {
  BUS_CLIS,
  createAgentChannel,
  joinAgentChannel,
  leaveAgentChannel,
  registerAgentIdentity,
  type ChannelResult,
  type RegisterAgentResult,
} from './bus-identity.js';
import { PROVIDERS } from './bus-v2-schema.js';

/** The `op` values `ashlr_agent_bus_join` accepts — the registry write verbs, kebab-cased. */
export const AGENT_BUS_JOIN_OPS = [
  'register', 'channel-create', 'channel-join', 'channel-leave',
] as const;
export type AgentBusJoinOp = typeof AGENT_BUS_JOIN_OPS[number];

/**
 * The exact argument keys each op accepts — the same flags the matching
 * CLI verb takes (`id register`: the handle positional plus --alias
 * (repeatable), --display, --cli, --provider, --model; `channel create`:
 * the name positional plus --from and --member (repeatable);
 * `channel join|leave`: the name positional plus --agent). Anything else —
 * a caller `root`, `runsDir`, a clock or a flag the verb does not have —
 * is refused before dispatch, so no registry option can be retargeted or
 * smuggled past the CLI's own rules. The runtime triple `cli`/`provider`/
 * `model` belongs to `register` alone: it records which bus CLI, provider
 * and model label the identity runs on, the same attach the CLI's runtime
 * flags trigger.
 */
const OP_KEYS: Record<AgentBusJoinOp, readonly string[]> = {
  register: ['op', 'handle', 'displayName', 'aliases', 'cli', 'provider', 'model'],
  'channel-create': ['op', 'channel', 'from', 'members'],
  'channel-join': ['op', 'channel', 'agent'],
  'channel-leave': ['op', 'channel', 'agent'],
};

function invalid(message: string): never {
  throw new Error(message);
}

function optString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') invalid(`${key} must be a string.`);
  return value;
}

function reqString(args: Record<string, unknown>, key: string): string {
  const value = optString(args, key);
  if (value === undefined || value.length === 0) invalid(`${key} is required.`);
  return value;
}

/** A repeated CLI flag as one array — `aliases` on register, `members` on channel-create. */
function optStringList(args: Record<string, unknown>, key: string): string[] | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some(entry => typeof entry !== 'string')) {
    invalid(`${key} must be an array of strings.`);
  }
  return value as string[];
}

function optEnum<T extends string>(args: Record<string, unknown>, key: string, allowed: readonly T[]): T | undefined {
  const value = optString(args, key);
  if (value === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(value)) invalid(`${key} must be one of: ${allowed.join(', ')}.`);
  return value as T;
}

/**
 * The acting ref for the ops that mutate as one agent — `handle` on
 * register, `from` on channel-create, `agent` on channel-join/leave: the
 * argument wins, PHM_AGENT_ID is the fallback — the CLI's `actor(...)`/
 * positional-default rule. A missing both is a call error, the same
 * refusal the CLI's UsageError gives.
 */
function actorLabel(args: Record<string, unknown>, key: string): string {
  const value = optString(args, key);
  if (value !== undefined && value.length > 0) return value;
  const self = process.env['PHM_AGENT_ID'];
  if (self !== undefined && self.length > 0) return self;
  return invalid(`${key} is required when PHM_AGENT_ID is not set.`);
}

type JoinResult = RegisterAgentResult | ChannelResult | { status: string; reason?: string };

/** Registry-write outcomes that are honest successes rather than call failures — created, merged or a verified no-op. */
const JOIN_OK = new Set(['created', 'updated', 'unchanged']);

/**
 * Wrap the registry receipt: `{schema, op, ...result}` keeps every honest
 * status field (the `identity` or `channel` row verbatim, the failure
 * `reason`), and a status outside the created/updated/unchanged set
 * carries an `error` so MCP clients flag the refused or failed write.
 */
function joinResult(op: AgentBusJoinOp, result: JoinResult): Record<string, unknown> {
  const receipt = { schema: 'agent-bus.join.v1', op, ...(result as Record<string, unknown>) };
  const status = (result as { status?: unknown }).status;
  return typeof status === 'string' && JOIN_OK.has(status)
    ? receipt
    : { ...receipt, error: typeof status === 'string' ? status : 'join-failed' };
}

/**
 * Execute one `ashlr_agent_bus_join` call. Throws on malformed arguments
 * (the native pipeline reports them as call errors); registry-level
 * refusals come back as the honest result status with an `error`.
 */
export async function handleAgentBusJoinTool(args: Record<string, unknown>): Promise<unknown> {
  const op = args['op'];
  if (typeof op !== 'string' || !(AGENT_BUS_JOIN_OPS as readonly string[]).includes(op)) {
    invalid(`op must be one of: ${AGENT_BUS_JOIN_OPS.join(', ')}.`);
  }
  const joinOp = op as AgentBusJoinOp;
  const allowed = OP_KEYS[joinOp];
  const extra = Object.keys(args).filter(key => !allowed.includes(key));
  if (extra.length > 0) invalid(`Unexpected argument(s) for op ${joinOp}: ${extra.sort().join(', ')}.`);

  if (joinOp === 'register') {
    // registerAgentIdentity / attachBusCliSession — the `agents bus id
    // register` upsert: handle, display name, aliases and, when a runtime
    // triple is given, the {cli, provider, model} the identity runs on.
    // The CLI takes the attach path whenever a runtime flag or marker is
    // present; over MCP there is no session marker to detect, so the
    // attach path is exactly "cli was passed" — provider defaults to the
    // cli's first provider and model stays null like the CLI's defaults.
    // provider/model without cli cannot name a runtime, so they are a
    // call error rather than a silently dropped record.
    const handle = actorLabel(args, 'handle');
    const displayName = optString(args, 'displayName');
    const aliases = optStringList(args, 'aliases');
    const cli = optEnum(args, 'cli', BUS_CLIS);
    const provider = optEnum(args, 'provider', PROVIDERS);
    const model = optString(args, 'model');
    if (cli === undefined && (provider !== undefined || model !== undefined)) {
      invalid('cli is required when provider or model is given.');
    }
    const result = cli === undefined
      ? registerAgentIdentity({ handle, displayName, aliases })
      : attachBusCliSession({
        handle, cli, provider, model: model ?? null, aliases, displayName,
      }, {});
    return joinResult(joinOp, result as JoinResult);
  }

  const channel = reqString(args, 'channel');
  if (joinOp === 'channel-create') {
    // createAgentChannel — the `agents bus channel create` write: the
    // creator ref is always a member, every --member ref must resolve to
    // a registered identity, and re-creating an existing channel under a
    // different creator is an honest conflict.
    const result = createAgentChannel({
      name: channel, createdBy: actorLabel(args, 'from'), members: optStringList(args, 'members'),
    });
    return joinResult(joinOp, result);
  }
  // joinAgentChannel / leaveAgentChannel — the `agents bus channel
  // join|leave` writes: the member ref resolves through the same
  // identity-label rule every bus read applies, an unresolvable ref is an
  // honest not-found, and leaving a channel the agent is not in is a
  // verified 'unchanged' no-op rather than an invented error.
  const agent = actorLabel(args, 'agent');
  const result = joinOp === 'channel-join'
    ? joinAgentChannel(channel, agent)
    : leaveAgentChannel(channel, agent);
  return joinResult(joinOp, result);
}
