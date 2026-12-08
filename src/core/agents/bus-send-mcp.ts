/**
 * MCP adapter for the unified agent-bus conversational send verbs
 * (`agents bus dm`, `post`, `channel <name> post`, `channel <name>
 * heartbeat`, `handoff` and `wake`, and the `comms`/`fleet` twins of the
 * message verbs). Until this surface existed an MCP-connected agent
 * could read every bus slice, claim envelopes and announce or move feed
 * jobs (`ashlr_agent_bus_claim`, `ashlr_agent_bus_work_write`) but had
 * to shell out to `phm` to say anything to another agent — a direct
 * message, a channel post, a presence heartbeat, a handoff or a wake
 * hint — breaking the converse half of the coordination loop for an
 * agent that only speaks MCP.
 *
 * The adapter is deliberately thin: it validates the wire arguments,
 * builds the same typed inputs the CLI builds, and delegates to the same
 * core send functions (`sendDirectMessage` / `postLabelMessage` /
 * `postChannelMessage` / `postChannelHeartbeat` / `sendHandoff` /
 * `sendWakeRequest`) with default options, so the bus store, identity
 * registry, channel roster, send gate, scrub check and wake queue all
 * resolve server-side exactly as `phm` resolves them (`$ASHLR_HOME/fleet`,
 * `ASHLR_RUNS_DIR`/`~/.ashlr-runs`). No caller root, path, cwd or runs
 * dir is accepted — the per-op key allowlist refuses them outright.
 *
 * Nothing here weakens a gate: `safety: 'append'` on the tool def makes
 * the native pipeline refuse under KILL before the handler runs, and the
 * core post path re-checks KILL plus the comms pause. Every send is
 * untrusted routing data — it grants no authority, executes nothing,
 * and a wake is a hint to read the inbox, never a command. A heartbeat
 * is an expiring `group.presence` observation, never proof of identity,
 * membership or authority — the same read `agents bus channel presence`
 * and `ashlr_agent_bus_presence` fold. Every result keeps its honest
 * status: `posted`/`duplicate` are clean, every refused or failed status
 * carries an `error` field so MCP clients see the failure. Provider
 * send bridges (`agents bus send --provider ...`) stay CLI-side — this
 * tool covers the six message and presence verbs only; the registry
 * writes their `unknown-sender`/`not-member` gates presuppose are
 * `ashlr_agent_bus_join`'s ops.
 */
import {
  postChannelHeartbeat, postChannelMessage, postLabelMessage, sendDirectMessage, sendHandoff,
  sendWakeRequest, type UnifiedSendResult,
} from './bus-unified.js';
import { BUS_PRIORITIES, type BusPriority } from '../fleet/bus-envelope.js';

/** The `op` values `ashlr_agent_bus_send` accepts — the conversational send verbs, bare names. */
export const AGENT_BUS_SEND_OPS = ['dm', 'post', 'channel-post', 'channel-heartbeat', 'handoff', 'wake'] as const;
export type AgentBusSendOp = typeof AGENT_BUS_SEND_OPS[number];

/** The send-envelope fields every op shares — the CLI's `--priority/--ttl/--id/--wake` plus sender and route. */
const SEND_KEYS = ['from', 'to', 'id', 'priority', 'ttlMs', 'wake'] as const;
/** The `note`/`context` body fields the three message ops share — `--text/--kind/--thread/--ref.../--reply-to`. */
const NOTE_KEYS = ['text', 'kind', 'thread', 'refs', 'replyTo'] as const;

/**
 * The exact argument keys each op accepts — the same flags the matching
 * CLI verb takes (`dm`/`post`: --to --text [--kind --thread --ref...
 * --reply-to]; `channel <name> post`: the channel name positional plus
 * --topic and the same body flags; `channel <name> heartbeat`: the
 * channel positional plus --state --topic --id, where priority, ttl and
 * wake do not apply — presence rows are always P3 five-minute
 * observations that wake nobody; `handoff`: --to --task --prompt;
 * `wake`: --to --reason [--job], where the CLI refuses --wake/--no-wake
 * outright so the wire refuses the `wake` key too — a wake request always
 * records its hint). Anything else — a caller `root`, `runsDir`, a clock
 * or a flag the verb does not have — is refused before dispatch, so no
 * send option can be retargeted or smuggled past the CLI's own rules.
 */
const OP_KEYS: Record<AgentBusSendOp, readonly string[]> = {
  dm: ['op', ...SEND_KEYS, ...NOTE_KEYS],
  post: ['op', ...SEND_KEYS, ...NOTE_KEYS],
  'channel-post': ['op', 'from', 'channel', 'topic', 'id', 'priority', 'ttlMs', 'wake', ...NOTE_KEYS],
  'channel-heartbeat': ['op', 'from', 'channel', 'topic', 'state', 'id'],
  handoff: ['op', ...SEND_KEYS, 'task', 'prompt'],
  wake: ['op', 'from', 'to', 'reason', 'job', 'id', 'priority', 'ttlMs'],
};

const BODY_KINDS = ['note', 'context'] as const;
/** The presence states `channel <name> heartbeat --state` takes — the CLI's flag grammar. */
const PRESENCE_STATES = ['online', 'offline'] as const;
/** The v2 body's own refs bound (noteFields) — checked here so a bad list is a call error like the CLI's flag grammar, not a send verdict. */
const REFS_MAX = 32;
const REF_MAX = 256;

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

function optInteger(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) invalid(`${key} must be an integer.`);
  return value;
}

function optBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') invalid(`${key} must be a boolean.`);
  return value;
}

function optEnum<T extends string>(args: Record<string, unknown>, key: string, allowed: readonly T[]): T | undefined {
  const value = optString(args, key);
  if (value === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(value)) invalid(`${key} must be one of: ${allowed.join(', ')}.`);
  return value as T;
}

/** The sender ref: the `from` argument wins, PHM_AGENT_ID is the fallback — the CLI's `actor('--from')`. */
function fromLabel(args: Record<string, unknown>): string {
  const value = optString(args, 'from');
  if (value !== undefined && value.length > 0) return value;
  const self = process.env['PHM_AGENT_ID'];
  if (self !== undefined && self.length > 0) return self;
  return invalid('from is required when PHM_AGENT_ID is not set.');
}

/** The addressed routing ref or label: required on every op but `channel-post`, whose room the `channel`/`topic` pair names. */
function optTo(args: Record<string, unknown>): string | undefined {
  const value = optString(args, 'to');
  return value !== undefined && value.length > 0 ? value : undefined;
}

/**
 * The body's `refs` list: the CLI's repeated `--ref` flag as one array —
 * up to 32 strings of at most 256 chars, the bound `noteFields` enforces,
 * checked here so an over-long list is a call error rather than a generic
 * 'invalid' send result.
 */
function optRefs(args: Record<string, unknown>): string[] | undefined {
  const value = args['refs'];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some(entry => typeof entry !== 'string')) {
    invalid('refs must be an array of strings.');
  }
  if (value.length > REFS_MAX || value.some(entry => entry.length < 1 || entry.length > REF_MAX)) {
    invalid(`refs takes at most ${REFS_MAX} strings of 1-${REF_MAX} chars.`);
  }
  return value as string[];
}

/** The send-envelope fields every op shares, mapped onto SendCommon (`ttlMs` is the wire name for the core's `ttl` milliseconds). */
function sendCommon(args: Record<string, unknown>): {
  from: string; to?: string; id?: string; priority?: BusPriority; ttl?: number; wake?: boolean;
} {
  return {
    from: fromLabel(args),
    to: optTo(args),
    id: optString(args, 'id'),
    priority: optEnum(args, 'priority', BUS_PRIORITIES),
    ttl: optInteger(args, 'ttlMs'),
    wake: optBoolean(args, 'wake'),
  };
}

/** The note/context body fields the three message ops share. */
function noteFields(args: Record<string, unknown>): {
  text: string; kind?: 'note' | 'context'; thread?: string; refs?: string[]; replyTo?: string;
} {
  return {
    text: reqString(args, 'text'),
    kind: optEnum(args, 'kind', BODY_KINDS),
    thread: optString(args, 'thread'),
    refs: optRefs(args),
    replyTo: optString(args, 'replyTo'),
  };
}

/** Send outcomes that are honest successes rather than call failures — a posted send, or a stable-id retry deduplicated. */
const SEND_OK = new Set(['posted', 'duplicate']);

/**
 * Wrap the send receipt: `{schema, op, ...result}` keeps every honest
 * status field (id, cursor, to, wake), and a status outside the
 * posted/duplicate set carries an `error` so MCP clients flag the
 * refused or failed send.
 */
function sendResult(op: AgentBusSendOp, result: UnifiedSendResult): Record<string, unknown> {
  const receipt = { schema: 'agent-bus.send.v1', op, ...(result as unknown as Record<string, unknown>) };
  return SEND_OK.has(result.status) ? receipt : { ...receipt, error: result.status };
}

/**
 * Execute one `ashlr_agent_bus_send` call. Throws on malformed arguments
 * (the native pipeline reports them as call errors); send-level refusals
 * come back as the honest result status with an `error`.
 */
export async function handleAgentBusSendTool(args: Record<string, unknown>): Promise<unknown> {
  const op = args['op'];
  if (typeof op !== 'string' || !(AGENT_BUS_SEND_OPS as readonly string[]).includes(op)) {
    invalid(`op must be one of: ${AGENT_BUS_SEND_OPS.join(', ')}.`);
  }
  const sendOp = op as AgentBusSendOp;
  const allowed = OP_KEYS[sendOp];
  const extra = Object.keys(args).filter(key => !allowed.includes(key));
  if (extra.length > 0) invalid(`Unexpected argument(s) for op ${sendOp}: ${extra.sort().join(', ')}.`);

  const common = sendCommon(args);
  if (sendOp === 'dm') {
    // sendDirectMessage — the one-to-one note/context between two
    // registered identities: both sides resolve through the server-side
    // registry, an unregistered sender or recipient is an honest
    // unknown-* verdict, never a guessed match.
    const result = await sendDirectMessage({
      ...common, to: reqString(args, 'to'), ...noteFields(args),
    }, {});
    return sendResult(sendOp, result);
  }
  if (sendOp === 'post') {
    // postLabelMessage — the note/context to a plain routing label: the
    // reserved agent:/group:/dm:/handoff: prefixes and the transport
    // dead-letter sink are refused inside the core, exactly as the CLI.
    const result = await postLabelMessage({
      ...common, to: reqString(args, 'to'), ...noteFields(args),
    }, {});
    return sendResult(sendOp, result);
  }
  if (sendOp === 'channel-post') {
    // postChannelMessage — the note/context into a registry channel's
    // group:<channel>:<topic> room: the sender must be a current member,
    // the same gate the CLI's `channel <name> post` applies.
    const result = await postChannelMessage({
      ...common, channel: reqString(args, 'channel'), topic: optString(args, 'topic'), ...noteFields(args),
    }, {});
    return sendResult(sendOp, result);
  }
  if (sendOp === 'channel-heartbeat') {
    // postChannelHeartbeat — the sender's own group.presence observation
    // on a registry channel: P3 with the five-minute TTL, member label
    // resolved server-side, and the same registered-sender,
    // channel-exists and membership gates `channel <name> post` applies.
    // priority/ttlMs/wake/to are not in this op's allowlist — presence
    // rows are fixed-shape observations that wake nobody.
    const state = optEnum(args, 'state', PRESENCE_STATES);
    if (state === undefined) invalid('state is required.');
    const result = await postChannelHeartbeat({
      from: common.from, id: common.id,
      channel: reqString(args, 'channel'), topic: optString(args, 'topic'), state,
    }, {});
    return sendResult(sendOp, result);
  }
  if (sendOp === 'handoff') {
    // sendHandoff — the worker-handoff body `phm fleet handoff-receive`
    // reads: P1 by default, wakes by default, and the receiver still runs
    // the task with its own explicit argv — the message selects nothing.
    const result = await sendHandoff({
      ...common, to: reqString(args, 'to'),
      taskId: reqString(args, 'task'), prompt: reqString(args, 'prompt'),
    }, {});
    return sendResult(sendOp, result);
  }
  // sendWakeRequest — the v2 wake body that is itself a request to look
  // at the bus: it always records the routing hint (the `wake` key is not
  // in this op's allowlist, matching the CLI's --wake/--no-wake refusal).
  const result = await sendWakeRequest({
    ...common, to: reqString(args, 'to'),
    reason: reqString(args, 'reason'), jobId: optString(args, 'job'),
  }, {});
  return sendResult(sendOp, result);
}
