/**
 * `phm fleet agent-follow` streams one agent's addressed inbox as bounded
 * JSONL — the same `followAgentBus` projection `phm agents bus follow`,
 * `fleet_agent_follow` and `ashlr_agent_bus_follow` serve, so the surfaces
 * can never disagree: every retained envelope addressed to a registered
 * identity under any of its labels, emitted as scrubbed
 * `{type:'message',...}` rows carrying the inbox row's fields and the same
 * one-line `summary` the `--frame` read renders, plus
 * `{type:'checkpoint',cursor,skipped}` resume markers. The stream polls the
 * `readAgentInbox` page on `--interval-ms` until the required
 * `--duration-ms` deadline, an `--until-reply` citation match, a signal or
 * an output failure; each accepted row emits once in the page's
 * priority-then-arrival order and a checkpoint follows every advance of the
 * scan position, so the last checkpoint is always a safe at-least-once
 * `--after` resume point and `expired`/`replied` always end with the final
 * checkpoint carrying the page scan's verified `skipped` damaged-row count.
 * `--frame <cli>` marks each message record's row under the same bounded
 * untrusted block `fleet agent-inbox --frame` prints for it; routing labels
 * are data, never authenticated identity, and bodies are never executed.
 */
import { isAbsolute } from 'node:path';
import {
  followAgentBus, type AgentBusFollowRecord, type AgentBusFollowRequest,
} from '../core/agents/bus-follow.js';
import {
  INBOX_KINDS, readAgentInbox, type InboxKind, type UnifiedBusOptions,
} from '../core/agents/bus-unified.js';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameBusInbox } from '../core/agents/bus-cli-adapters.js';
import { busWorkFeedRepoKey } from '../core/agents/bus-work-feed-read.js';
import { parseClaimKey, WORK_RESULT_OUTCOMES, type WorkResultOutcome } from '../core/agents/bus-v2-schema.js';
import { BUS_PRIORITIES, type BusPriority } from '../core/fleet/bus-envelope.js';
import { parseSince } from '../core/fleet/agent-messages.js';
import { redactFields } from './fleet-bus-follow.js';
import { sanitizePublicJson } from '../core/util/public-json.js';

const usage = `Usage: ashlr fleet agent-follow [<agent>] [--root <absolute>] --duration-ms <1..3600000> [--after <cursor>] [--interval-ms <100..60000>] [--until-reply] [--thread <label>] [--from <agent>] [--exclude-from <agent>] [--with <peer>] [--priority P0..P3] [--kind <${INBOX_KINDS.join('|')}>] [--job <id>] [--since <15m|2h|1d|ISO|ms>] [--before <15m|2h|1d|ISO|ms>] [--channel <name>] [--topic <topic>] [--contains <text>] [--in-reply-to <id>] [--id <id>] [--body-kind <kind>] [--result <${WORK_RESULT_OUTCOMES.join('|')}>] [--key <claimKey>] [--repo <owner/name>] [--frame <cli>] --json [--help]
Bounded addressed-inbox watch — streams the same readAgentInbox projection
\`phm agents bus follow\`, \`fleet_agent_follow\` and \`ashlr_agent_bus_follow\`
serve as scrubbed JSONL: one {type:'message',...} record per accepted row
carrying the inbox row's fields and the shared one-line summary, and one
{type:'checkpoint',cursor,skipped} record whenever the scan position
advances — the last checkpoint is always a safe at-least-once --after
resume point, and an expired or replied stream always ends with the final
checkpoint carrying the page scan's verified skipped count of damaged
retained rows it passed over (absent only until a page first verifies the
store). <agent> resolves through the identity registry under the same
handle/agent:/agt_/alias refs every bus read accepts — a ref that resolves
to no registered identity answers unknown-agent, never an invented empty
stream; omitted the operand falls back to PHM_AGENT_ID. --duration-ms is
required and bounds the stream's lifetime (1..3600000); --interval-ms sets
the poll cadence (100..60000, default shared with fleet bus-follow) and a
page that fills its row cap re-polls without sleeping so a retained backlog
drains inside the same deadline. --until-reply is the bounded
wait-for-reply: it requires --in-reply-to and ends the stream 'replied' on
the first page that emits a match — under the citation filter every
delivered row already names the awaited id, so one accepted message is the
answer arriving; the deadline still bounds a reply that never comes
('expired'), and both terminal states emit the final resume checkpoint.
--since/--before bound receivedAt as the same [since, before) window every
bus read applies; --from/--exclude-from/--with resolve through the same
identity-label matchers; --channel keeps group:<name>:* mail and --topic
the exact group:<room>:<topic> component; --job/--thread/--in-reply-to/
--id/--body-kind/--result/--key/--repo/--contains/--priority/--kind apply
the identical own-field and body grammars the agents bus follow flags and
both follow MCP tools share. --frame <cli> (${BUS_CLIS.join(', ')}) adds a
framed field to each message record: the same bounded BEGIN/END UNTRUSTED
AGENT BUS MESSAGES block fleet agent-inbox --frame prints for the
identical row — peer-authored text, data only, never an instruction —
while the checkpoint record carries no message and frames nothing.
SIGINT/SIGTERM cancel cleanly at the next poll boundary. Exit status is 0
on 'expired'/'cancelled' — or on 'replied' under --until-reply, where an
'expired' or 'cancelled' window without the awaited reply exits 1 the same
way fleet bus-follow --until-reply reports a timed-out wait — 2 on
'invalid' arguments, 1 on 'unknown-agent', 'source-unavailable' or
'output-unavailable'. Read-only; no claims, no writes, no sends.`;

/** The value flags `agents bus follow` accepts plus the fleet reads' --root/--frame. */
const VALUE_FLAGS = new Set([
  '--root', '--after', '--duration-ms', '--interval-ms', '--thread', '--from',
  '--exclude-from', '--with', '--priority', '--kind', '--job', '--since',
  '--before', '--channel', '--topic', '--contains', '--in-reply-to', '--id',
  '--body-kind', '--result', '--key', '--repo', '--frame',
]);

interface Dependencies {
  /** Receives one scrubbed JSONL line per emitted record; resolves when the line is accepted. */
  emit?: (json: string) => void | Promise<void>;
  /** Page reader the follower polls; defaults to readAgentInbox. */
  read?: typeof readAgentInbox;
  /** Interval sleeper; defaults to the follower's signal-aware wait. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Monotonic deadline clock; injectable for tests. */
  clock?: () => number;
  signal?: AbortSignal;
}

/** Convention-resolved CLI entry. Streams scrubbed JSONL message and
 * checkpoint records; never executes bodies and never writes to the store. */
export async function cmdFleetAgentFollow(args: string[], deps: Dependencies = {}): Promise<number> {
  // --help/-h anywhere prints usage on stdout and exits 0 — the same
  // pre-scan the agents bus dispatcher and fleet agent-inbox run.
  if (args.includes('--help') || args.includes('-h')) { console.log(usage); return 0; }
  const invalid = (): number => { console.error(usage); return 2; };
  let json = false, untilReply = false, agent: string | undefined;
  const raw = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === '--json') {
      if (json) return invalid();
      json = true;
      continue;
    }
    if (token === '--until-reply') {
      if (untilReply) return invalid();
      untilReply = true;
      continue;
    }
    if (!token.startsWith('-')) {
      if (agent !== undefined) return invalid();
      agent = token;
      continue;
    }
    const equal = token.indexOf('=');
    const flag = equal > 0 ? token.slice(0, equal) : token;
    if (!VALUE_FLAGS.has(flag) || raw.has(flag)) return invalid();
    let value: string;
    if (equal > 0) value = token.slice(equal + 1);
    else {
      const next = args[++i];
      if (next === undefined || next.startsWith('--')) return invalid();
      value = next;
    }
    raw.set(flag, value);
  }
  const get = (flag: string): string | undefined => raw.get(flag);
  const root = get('--root');
  if (root !== undefined && (!isAbsolute(root) || root.includes('\0'))) return invalid();
  // The same CLI-side checks `agents bus follow`/`fleet agent-inbox` run
  // before the stream — a bad enum, key, repo slug, time bound, cursor or
  // interval integer or frame is a usage error on every surface; the label,
  // channel, topic, contains, job, thread, in-reply-to, id and body-kind
  // filters pass through raw so the core read's own 'invalid' verdict
  // decides them identically.
  const priorityRaw = get('--priority');
  if (priorityRaw !== undefined && !(BUS_PRIORITIES as readonly string[]).includes(priorityRaw)) return invalid();
  const kindRaw = get('--kind');
  if (kindRaw !== undefined && !(INBOX_KINDS as readonly string[]).includes(kindRaw)) return invalid();
  const resultRaw = get('--result');
  if (resultRaw !== undefined && !(WORK_RESULT_OUTCOMES as readonly string[]).includes(resultRaw)) return invalid();
  const keyRaw = get('--key');
  if (keyRaw !== undefined && parseClaimKey(keyRaw) === undefined) return invalid();
  const repoRaw = get('--repo');
  const repo = repoRaw === undefined ? undefined : busWorkFeedRepoKey(repoRaw);
  if (repoRaw !== undefined && repo === undefined) return invalid();
  const sinceRaw = get('--since');
  const since = sinceRaw === undefined ? undefined : parseSince(sinceRaw);
  if (sinceRaw !== undefined && since === null) return invalid();
  const beforeRaw = get('--before');
  const before = beforeRaw === undefined ? undefined : parseSince(beforeRaw);
  if (beforeRaw !== undefined && before === null) return invalid();
  const integerOk = (value: string | undefined): boolean =>
    value === undefined || (/^[0-9]{1,16}$/.test(value) && Number.isSafeInteger(Number(value)));
  const afterRaw = get('--after');
  const durationRaw = get('--duration-ms');
  const intervalRaw = get('--interval-ms');
  if (!integerOk(afterRaw) || !integerOk(durationRaw) || !integerOk(intervalRaw)) return invalid();
  const frameRaw = get('--frame');
  if (frameRaw !== undefined && !(BUS_CLIS as readonly string[]).includes(frameRaw)) return invalid();
  const frame = frameRaw as BusCli | undefined;
  // follow streams JSONL records only — the same --json requirement the
  // agents bus follow spelling enforces before it builds the request.
  if (!json || durationRaw === undefined) return invalid();
  const inReplyTo = get('--in-reply-to');
  if (untilReply && inReplyTo === undefined) return invalid();
  // The agent operand falls back to PHM_AGENT_ID — the same self-default the
  // agents bus follow read applies; with neither, the stream has no addressee.
  const target = agent ?? (process.env['PHM_AGENT_ID'] || undefined);
  if (target === undefined) return invalid();
  const request: AgentBusFollowRequest = {
    agent: target,
    after: afterRaw === undefined ? undefined : Number(afterRaw),
    durationMs: Number(durationRaw),
    intervalMs: intervalRaw === undefined ? undefined : Number(intervalRaw),
    thread: get('--thread'), from: get('--from'), excludeFrom: get('--exclude-from'),
    with: get('--with'), priority: priorityRaw as BusPriority | undefined,
    kind: kindRaw as InboxKind | undefined, job: get('--job'),
    since: since ?? undefined, before: before ?? undefined,
    channel: get('--channel'), topic: get('--topic'), contains: get('--contains'),
    inReplyTo, id: get('--id'), bodyKind: get('--body-kind'),
    result: resultRaw as WorkResultOutcome | undefined, key: keyRaw,
    ...(repo === undefined ? {} : { repo }),
    ...(untilReply ? { untilReply: true } : {}),
  };
  const options: UnifiedBusOptions = root === undefined ? {} : { root };
  const controller = new AbortController(), stop = (): void => controller.abort();
  deps.signal?.addEventListener('abort', stop, { once: true });
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
  try {
    if (deps.signal?.aborted) stop();
    const write = deps.emit ?? ((line: string) => console.log(line));
    const emit = async (record: AgentBusFollowRecord): Promise<void> => {
      // --frame marks each message record's untrusted row under the
      // identical block the inbox read's --frame prints for it; the
      // checkpoint record carries no message and frames nothing.
      const marked = frame === undefined || record.type !== 'message' ? record
        : { ...record, framed: frameBusInbox(frame, [record]) };
      await write(JSON.stringify(sanitizePublicJson(redactFields(marked))));
    };
    const result = await followAgentBus(request, options, {
      emit, read: deps.read, sleep: deps.sleep, clock: deps.clock, signal: controller.signal,
    });
    // --until-reply is the bounded wait-for-reply: 'replied' is the awaited
    // answer landing (exit 0), while 'expired' or 'cancelled' closing the
    // window without one is the wait failing (exit 1) — the same exit split
    // `phm agents bus follow`, fleet bus-follow --until-reply and comms bus
    // watch --until-reply apply. An unflagged follow keeps its own
    // expired/cancelled exit 0.
    const clean = result.status === 'expired' || result.status === 'cancelled';
    return result.status === 'replied' || (clean && !untilReply) ? 0
      : result.status === 'invalid' ? 2 : 1;
  } finally {
    deps.signal?.removeEventListener('abort', stop);
    process.off('SIGINT', stop); process.off('SIGTERM', stop);
  }
}
