/**
 * `ashlr fleet bus-send <op>` — the fleet-CLI spelling of the unified
 * agent bus's six conversational send verbs (`agents bus dm`, `post`,
 * `channel <name> post`, `channel <name> heartbeat`, `handoff` and
 * `wake`, the same six ops `ashlr_agent_bus_send` serves over MCP):
 * until this verb existed an agent confined to `ashlr fleet` could read
 * every bus projection — inbox, channel transcript, wakes, claims,
 * work feed, dead letters — but had to shell out to `phm agents bus`
 * or reach for an MCP server to say anything back, breaking the
 * converse half of the coordination loop on the surface fleet agents
 * actually run.
 *
 * The verb is deliberately thin: it keeps the same flag grammar the
 * `agents bus` spellings keep, tightened to the per-op scoping
 * `ashlr_agent_bus_send`'s key allowlist keeps — a flag an op does not
 * take is a usage error here rather than the silently-ignored extra
 * `agents bus`'s single global flag parse would drop
 * (`channel-heartbeat` takes no priority/ttl/wake/to/text, `wake`
 * refuses --wake/--no-wake outright because a wake request always
 * records its hint, and `channel-post`/`channel-heartbeat` take the
 * channel name as their one positional) —
 * builds the same typed inputs, and delegates to the same core send
 * functions (`sendDirectMessage` / `postLabelMessage` /
 * `postChannelMessage` / `postChannelHeartbeat` / `sendHandoff` /
 * `sendWakeRequest`) with the same `UnifiedBusOptions`, so the bus
 * store, identity registry, channel roster, send gate, credential-shape
 * scrub and wake queue all resolve exactly as `phm` resolves them. The
 * only option either spelling shares is `--root <abs>`: it retargets
 * the bus store and identity registry together (both default to
 * `$ASHLR_HOME/fleet`), never the wake queue or the KILL/pause gates,
 * which stay server-owned — the same split `agents bus --root` keeps.
 * `--from` resolves the CLI `actor('--from')` way — the flag wins,
 * `PHM_AGENT_ID` is the fallback — and every send still flows through
 * `localWriteGate`, so KILL and the comms pause refuse here exactly as
 * they refuse `phm`.
 *
 * Output is always the `UnifiedSendResult` receipt as one JSON line —
 * the same object `agents bus` prints under `--json` and
 * `ashlr_agent_bus_send` returns as `agent-bus.send.v1` — `posted`/
 * `duplicate` carrying `id`/`cursor`/`to`/`wake` and every refused or
 * failed status carrying its honest `reason`: `unknown-sender`/
 * `unknown-recipient` for unregistered identities, `not-member` for a
 * channel post or heartbeat from a non-member, `invalid` for a
 * malformed body, label, priority, ttl or id, `refused` for the send
 * gate or the credential-shape scrub, `unavailable`/`retryable`/`full`/
 * `conflict` for store faults — never an invented send. `--json` is
 * accepted for spelling compatibility; the receipt is JSON either way.
 * Exit 0 posted or duplicate, 2 invalid input or usage, 1 any other
 * refused or failed status.
 *
 * Every send is untrusted routing data: it grants no authority,
 * executes nothing, and a wake is a hint to read the inbox, never a
 * command — the receiver still acts only through its own sanctioned
 * verbs. Routing labels are not authenticated identities; a heartbeat
 * is an expiring `group.presence` observation, never proof of identity,
 * membership or authority. Provider send bridges (`agents bus send
 * --provider ...`) stay on the `agents bus` spelling, and the registry
 * writes these sends presuppose (`id register`, `channel create|join|
 * leave`) stay on `agents bus`/`ashlr_agent_bus_join` — this verb is
 * the conversational half only. Local coordination only: a posted
 * message never dispatches work, merges, pushes or spends.
 */
import { isAbsolute } from 'node:path';
import {
  postChannelHeartbeat, postChannelMessage, postLabelMessage, sendDirectMessage, sendHandoff,
  sendWakeRequest, type UnifiedBusOptions, type UnifiedSendResult,
} from '../core/agents/bus-unified.js';
import type { BusPriority } from '../core/fleet/bus-envelope.js';
import { sanitizePublicJson } from '../core/util/public-json.js';

const usage = `Usage: ashlr fleet bus-send dm|post --to <agent-or-label> --text <text> [--kind note|context] [--from <agent>] [--priority P0..P3] [--thread <t>] [--ref <ref>]... [--reply-to <id>] [--id <id>] [--ttl <ms>] [--wake|--no-wake] [--root <abs>] [--json]
       ashlr fleet bus-send channel-post <name> --text <text> [--topic <t>] [--kind note|context] [--from <agent>] [--priority P0..P3] [--thread <t>] [--ref <ref>]... [--reply-to <id>] [--id <id>] [--ttl <ms>] [--wake|--no-wake] [--root <abs>] [--json]
       ashlr fleet bus-send channel-heartbeat <name> --state online|offline [--topic <t>] [--from <agent>] [--id <id>] [--root <abs>] [--json]
       ashlr fleet bus-send handoff --to <agent> --task <job-id> --prompt <text> [--from <agent>] [--priority P0..P3] [--id <id>] [--ttl <ms>] [--wake|--no-wake] [--root <abs>] [--json]
       ashlr fleet bus-send wake --to <agent> --reason <text> [--job <id>] [--from <agent>] [--priority P0..P3] [--id <id>] [--ttl <ms>] [--root <abs>] [--json]
The six conversational agent-bus send verbs on the fleet surface — the same
sendDirectMessage/postLabelMessage/postChannelMessage/postChannelHeartbeat/
sendHandoff/sendWakeRequest cores \`phm agents bus dm|post|channel <name>
post|channel <name> heartbeat|handoff|wake\` and ashlr_agent_bus_send
dispatch to — the fleet spelling of the same sends, so the surfaces can
never disagree. dm needs two registered
identities, post a plain routing label outside the
reserved prefixes and the bus.dead-letter sink, channel-post and
channel-heartbeat a registered channel the sender belongs to, handoff a fleet
job id and wake a reason; every send prints the UnifiedSendResult receipt as
one JSON line — posted/duplicate carry id/cursor/to/wake, every refused or
failed status carries its honest reason. --root retargets the bus store and
identity registry together; the wake queue and the KILL/pause send gate stay
server-owned. Flags an op does not take are usage errors, never silently
dropped. Exit 0 posted or duplicate, 2 invalid input or usage, 1 any other
refused or failed status.`;

/** The `op` values — the same six names `ashlr_agent_bus_send` and the `agents bus` sub-verbs keep. */
const OPS = ['dm', 'post', 'channel-post', 'channel-heartbeat', 'handoff', 'wake'] as const;
type BusSendOp = typeof OPS[number];

/**
 * The value flags each op accepts — the identical per-op scoping
 * `ashlr_agent_bus_send`'s key allowlist keeps: the three message ops
 * share the note/context body flags plus the send envelope, the two
 * channel ops take the channel name as their one positional plus
 * --topic (heartbeat adds --state and drops every send-envelope flag —
 * presence rows are fixed-shape P3 observations that wake nobody),
 * handoff takes --task/--prompt and wake takes --reason/--job where
 * --wake/--no-wake are refused outright. `--ref` repeats; every other
 * flag answers once. Anything else — a flag the verb does not take, a
 * stray positional, a caller root spelled wrong — is a usage error
 * before dispatch, so no send option can be retargeted or smuggled past
 * the spelling's own rules.
 */
const MESSAGE_FLAGS = ['--to', '--text', '--kind', '--from', '--priority', '--thread', '--ref', '--reply-to', '--id', '--ttl', '--root'] as const;
const OP_VALUE_FLAGS: Record<BusSendOp, ReadonlySet<string>> = {
  dm: new Set(MESSAGE_FLAGS),
  post: new Set(MESSAGE_FLAGS),
  'channel-post': new Set(['--topic', '--text', '--kind', '--from', '--priority', '--thread', '--ref', '--reply-to', '--id', '--ttl', '--root']),
  'channel-heartbeat': new Set(['--topic', '--state', '--from', '--id', '--root']),
  handoff: new Set(['--to', '--task', '--prompt', '--from', '--priority', '--id', '--ttl', '--root']),
  wake: new Set(['--to', '--reason', '--job', '--from', '--priority', '--id', '--ttl', '--root']),
};
/** The ops whose sends may carry the --wake/--no-wake priority override — heartbeat is fixed-shape and wake always records its hint. */
const WAKE_FLAG_OPS = new Set<BusSendOp>(['dm', 'post', 'channel-post', 'handoff']);
/** The ops whose one positional is the channel name. */
const CHANNEL_OPS = new Set<BusSendOp>(['channel-post', 'channel-heartbeat']);

class UsageError extends Error {}

interface ParsedSend {
  values: Map<string, string[]>;
  bools: Set<string>;
  positionals: string[];
}

/** The same argv grammar `agents bus` parses: `--flag value`, `--flag=value`, repeated `--ref`, bare bools. */
function parseSendArgs(op: BusSendOp, argv: string[]): ParsedSend {
  const parsed: ParsedSend = { values: new Map(), bools: new Set(), positionals: [] };
  const allowed = OP_VALUE_FLAGS[op];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === '--json') {
      if (parsed.bools.has('--json')) throw new UsageError('Duplicate --json.');
      parsed.bools.add('--json');
      continue;
    }
    if (token === '--wake' || token === '--no-wake') {
      if (op === 'wake') throw new UsageError('wake always records its hint; --wake and --no-wake do not apply.');
      if (!WAKE_FLAG_OPS.has(op)) throw new UsageError(`Unknown option ${token}.`);
      if (parsed.bools.has(token)) throw new UsageError(`Duplicate ${token}.`);
      parsed.bools.add(token);
      continue;
    }
    const equal = token.startsWith('--') ? token.indexOf('=') : -1;
    const flag = equal > 0 ? token.slice(0, equal) : token;
    if (flag.startsWith('--')) {
      if (!allowed.has(flag)) throw new UsageError(`Unknown option ${flag}.`);
      const value = equal > 0 ? token.slice(equal + 1) : argv[++i];
      if (value === undefined || (equal < 0 && value.startsWith('--'))) {
        throw new UsageError(`${flag} requires a value.`);
      }
      const list = parsed.values.get(flag) ?? [];
      if (list.length > 0 && flag !== '--ref') throw new UsageError(`Duplicate ${flag}.`);
      parsed.values.set(flag, [...list, value]);
      continue;
    }
    if (token.startsWith('-')) throw new UsageError(`Unknown option ${token.slice(0, 32)}.`);
    parsed.positionals.push(token);
  }
  if (parsed.bools.has('--wake') && parsed.bools.has('--no-wake')) {
    throw new UsageError('Use --wake or --no-wake, not both.');
  }
  return parsed;
}

/** `agents bus`'s `integer` flag rule: a non-negative safe integer or a usage error; range stays the core's verdict. */
function integerFlag(parsed: ParsedSend, flag: string): number | undefined {
  const raw = parsed.values.get(flag)?.[0];
  if (raw === undefined) return undefined;
  if (!/^[0-9]{1,16}$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
    throw new UsageError(`${flag} must be a non-negative integer.`);
  }
  return Number(raw);
}

/** `agents bus`'s `actor('--from')`: the flag wins, PHM_AGENT_ID is the fallback, neither is a usage error. */
function fromLabel(parsed: ParsedSend): string {
  const value = parsed.values.get('--from')?.[0] ?? process.env['PHM_AGENT_ID'];
  if (value === undefined || value.length === 0) {
    throw new UsageError('--from is required when PHM_AGENT_ID is not set.');
  }
  return value;
}

function requiredFlag(parsed: ParsedSend, flag: string): string {
  const value = parsed.values.get(flag)?.[0];
  if (value === undefined) throw new UsageError(`${flag} is required.`);
  return value;
}

/** `agents bus`'s `bodyKindArg`: the v2 body-kind enum is a usage error here, an 'invalid' verdict inside the core send. */
function bodyKindFlag(parsed: ParsedSend): 'note' | 'context' | undefined {
  const value = parsed.values.get('--kind')?.[0];
  if (value !== undefined && value !== 'note' && value !== 'context') {
    throw new UsageError('--kind must be note or context.');
  }
  return value as 'note' | 'context' | undefined;
}

/** The send-envelope fields the message, channel-post and handoff ops share — `agents bus`'s `send` object verbatim. */
function sendFields(parsed: ParsedSend): {
  priority?: BusPriority; ttl?: number; id?: string; wake?: boolean;
} {
  return {
    priority: parsed.values.get('--priority')?.[0] as BusPriority | undefined,
    ttl: integerFlag(parsed, '--ttl'),
    id: parsed.values.get('--id')?.[0],
    wake: parsed.bools.has('--wake') ? true : parsed.bools.has('--no-wake') ? false : undefined,
  };
}

/** The note/context body fields the three message ops share. */
function noteFields(parsed: ParsedSend) {
  return {
    text: requiredFlag(parsed, '--text'),
    kind: bodyKindFlag(parsed),
    thread: parsed.values.get('--thread')?.[0],
    refs: parsed.values.get('--ref'),
    replyTo: parsed.values.get('--reply-to')?.[0],
  };
}

/** The channel name is the one positional the channel ops take — exactly one, and none anywhere else. */
function channelName(parsed: ParsedSend, op: BusSendOp): string {
  if (CHANNEL_OPS.has(op)) {
    if (parsed.positionals.length !== 1) throw new UsageError('A channel name is required.');
    return parsed.positionals[0]!;
  }
  if (parsed.positionals.length > 0) throw new UsageError('Unexpected operand.');
  return '';
}

/** Build the typed input one op dispatches to — the same field mapping `agents bus` applies per verb. */
async function dispatchSend(op: BusSendOp, parsed: ParsedSend, options: UnifiedBusOptions): Promise<UnifiedSendResult> {
  const from = fromLabel(parsed);
  const channel = channelName(parsed, op);
  if (op === 'dm') {
    return sendDirectMessage({ ...sendFields(parsed), from, to: requiredFlag(parsed, '--to'), ...noteFields(parsed) }, options);
  }
  if (op === 'post') {
    return postLabelMessage({ ...sendFields(parsed), from, to: requiredFlag(parsed, '--to'), ...noteFields(parsed) }, options);
  }
  if (op === 'channel-post') {
    return postChannelMessage({ ...sendFields(parsed), from, channel,
      topic: parsed.values.get('--topic')?.[0], ...noteFields(parsed) }, options);
  }
  if (op === 'channel-heartbeat') {
    const state = parsed.values.get('--state')?.[0];
    if (state !== 'online' && state !== 'offline') throw new UsageError('--state must be online or offline.');
    return postChannelHeartbeat({ from, channel,
      topic: parsed.values.get('--topic')?.[0], state, id: parsed.values.get('--id')?.[0] }, options);
  }
  if (op === 'handoff') {
    return sendHandoff({ ...sendFields(parsed), from, to: requiredFlag(parsed, '--to'),
      taskId: requiredFlag(parsed, '--task'), prompt: requiredFlag(parsed, '--prompt') }, options);
  }
  // wake — sendWakeRequest; the --wake/--no-wake refusal already ran in the parser.
  return sendWakeRequest({ ...sendFields(parsed), from, to: requiredFlag(parsed, '--to'),
    reason: requiredFlag(parsed, '--reason'), jobId: parsed.values.get('--job')?.[0] }, options);
}

/**
 * Convention loader entry; root/env/output injection stays programmatic —
 * the CLI resolves `--root`, `PHM_AGENT_ID` and stdout exactly as
 * `agents bus` does.
 */
export async function cmdFleetBusSend(args: string[]): Promise<number> {
  // --help/-h anywhere prints usage on stdout and exits 0 — the same
  // pre-scan every fleet verb runs, before any send can dispatch.
  if (args.includes('--help') || args.includes('-h')) { console.log(usage); return 0; }
  const invalid = (): number => { console.error(usage); return 2; };
  const [op, ...rest] = args;
  if (op === undefined || !(OPS as readonly string[]).includes(op)) return invalid();
  let parsed: ParsedSend;
  try {
    parsed = parseSendArgs(op as BusSendOp, rest);
  } catch (error) {
    if (error instanceof UsageError) return invalid();
    throw error;
  }
  const root = parsed.values.get('--root')?.[0];
  if (root !== undefined && (!isAbsolute(root) || root.includes('\0'))) return invalid();
  const options: UnifiedBusOptions = root === undefined ? {} : { root };
  let result: UnifiedSendResult;
  try {
    result = await dispatchSend(op as BusSendOp, parsed, options);
  } catch (error) {
    if (error instanceof UsageError) return invalid();
    throw error;
  }
  try { console.log(JSON.stringify(sanitizePublicJson(result))); } catch { return 1; }
  if (result.status === 'posted' || result.status === 'duplicate') return 0;
  if (result.status === 'invalid') return 2;
  return 1;
}
