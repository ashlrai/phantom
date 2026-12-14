import { scanBusInboxPage } from '../core/fleet/bus-inbox.js';
import { parseSince } from '../core/fleet/agent-messages.js';
import { followBusStream, validBusFollowRequest, type BusFollowRecord, type BusFollowRequest } from '../core/fleet/bus-follow-stream.js';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameFleetBusFollow } from '../core/agents/bus-cli-adapters.js';
import { sanitizePublicJson } from '../core/util/public-json.js';

const usage = 'Usage: ashlr fleet bus-follow --after <nonnegative-safe-cursor> --duration-ms <1..3600000> [--id <id>] [--in-reply-to <id>] [--until-reply] [--to <agent-or-topic>] [--with <agent-or-label>] [--channel <name>] [--group-topic <topic>] [--job <id>] [--key <claim-key>] [--repo <owner/name>] [--from <agent-or-label>] [--exclude-from <agent-or-label>] [--priority P0..P3] [--kind <task|result|review|status|question>] [--topic <name|ns.*>] [--body-kind <kind>] [--result <reserved|admitted|complete|failed>] [--thread <t>] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--contains <text>] [--interval-ms <100..60000>] [--root <absolute>] [--frame <cli>] --json';

interface Dependencies {
  /** Receives one scrubbed JSON line per record; resolves when the line is accepted. */
  emit?: (json: string) => void | Promise<void>;
  list?: typeof scanBusInboxPage;
  signal?: AbortSignal;
  now?: () => number;
  clock?: () => number;
}

export function redactFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactFields);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
    /(?:api[_-]?key|token|secret|password|passwd|pwd|credentials?|private[_-]?key|access[_-]?key|auth(?:orization)?|connection[_-]?string)$/i.test(key)
      ? '[REDACTED]' : redactFields(item)]));
}

const line = (record: BusFollowRecord): string => JSON.stringify(sanitizePublicJson(redactFields(record)));

/** Delivery is accepted only when the write callback settles, so a checkpoint
 * is never emitted ahead of messages still buffered by the output stream. */
function stdoutLine(text: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const fail = (error: Error): void => { reject(error); };
    process.stdout.once('error', fail);
    try {
      process.stdout.write(text + '\n', error => {
        if (error) reject(error); else resolve();
        setImmediate(() => process.stdout.off('error', fail));
      });
    } catch (error) {
      process.stdout.off('error', fail);
      reject(error);
    }
  });
}

/** Convention-resolved CLI entry. Streams scrubbed JSONL message and checkpoint
 * records; never executes bodies and never writes to the store. */
export async function cmdFleetBusFollow(args: string[], deps: Dependencies = {}): Promise<number> {
  const say = async (text: string): Promise<boolean> => {
    try { await (deps.emit ?? ((value: string) => console.log(value)))(text); return true; } catch { return false; }
  };
  const invalid = async (): Promise<number> => { await say(JSON.stringify({ status: 'invalid' })); return 2; };
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) {
    console.log(`${usage}\nEmits {"type":"message",cursor,receivedAt,envelope} and {"type":"checkpoint","cursor":N} records, ` +
      'each checkpoint carrying the page scan\'s skipped count of damaged retained rows it passed over ' +
      '(absent only until a page first verifies the store), then a final checkpoint at the deadline. ' +
      '--to matches mail addressed to one registered agent identity under ' +
      'every routing label or to a channel it belongs to, minus its own channel posts — the same pending-work rule ' +
      'bus next claims by; an unresolvable --to or unreadable registry keeps exact-label matching — ' +
      'and while the registry is unreadable the checkpoint holds behind the first row only the ' +
      '--to/--from/--with matchers reject, so a resume after recovery replays it. ' +
      '--with keeps only the two-way exchange the --to agent and one peer name — the same pairwise ' +
      'rule agents bus inbox --with, agents bus follow --with and phm messages --with apply: an ' +
      'envelope\'s to must be an identity label of the --to agent (never a member-channel post --to ' +
      'alone streams) and its from must match the peer\'s registered labels; --with requires --to, ' +
      'and an unresolvable ref keeps exact-label matching. ' +
      '--job keeps only envelopes naming that job — the same citation rule agents bus inbox --job applies. ' +
      '--key keeps only envelopes whose body declares a claim key overlapping the value — the same ' +
      'claimKeysOverlap verdict comms bus read --key, fleet job --bus --key, agents bus inbox --key, ' +
      'work statuses --key and the work feed\'s --key apply: a work.post body\'s claimKeys list or a ' +
      'work.claim/work.release/work.result body\'s own claimKey, so a repo: query also matches ' +
      'declared path: keys in that repo while other kinds never cross; every other body kind and a ' +
      'body declaring no key never match, and a value parseClaimKey rejects is an invalid request. ' +
      '--repo keeps only envelopes whose body provably scopes to that one owner/name repo — a ' +
      'work.post body\'s own repo slug equal case-insensitively, or any claim key the body ' +
      'declares repo-scoped to it (a repo:, path: or pr: key; a queue: key names no repo) — the ' +
      'same busBodyRepoMatch verdict and busWorkFeedRepoKey normalization comms bus read|watch ' +
      '--repo, fleet_bus_inbox\'s repo, agents bus inbox --repo and every other bus read\'s --repo ' +
      'apply; bodies naming no repo never match, and a value outside the owner/name slug grammar ' +
      'is an invalid request. ' +
      '--channel keeps only envelopes addressed to group:<name>:* — the room\'s whole traffic under every ' +
      'topic, the same raw address prefix phm messages --channel, agents bus wakes --channel, ' +
      'channel read and the work feed\'s --channel match (the addressed agents bus inbox --channel ' +
      'resolves the same prefix only across channels the agent belongs to), decided on the to label ' +
      'with no registry dependence. ' +
      '--group-topic matches the topic in a well-formed group:<room>:<topic> address and composes with --channel and --topic. ' +
      '--from keeps only envelopes sent by that agent or label under every registered spelling of its identity; ' +
      '--exclude-from drops envelopes sent under every registered spelling of one identity, the same ' +
      'sender-exclusion rule comms bus read --exclude-from and fleet_bus_inbox apply; ' +
      '--priority, --thread and --since narrow on the same envelope fields agents bus inbox filters by; ' +
      '--before keeps only rows received strictly before the cutoff — the exclusive upper bound ' +
      'that composes with --since into one [since, before) window, the same receivedAt < before ' +
      'match comms bus read|watch --before and fleet_bus_inbox\'s before apply; ' +
      '--id and --in-reply-to keep only the exact envelope id or bodies replying to it, and --kind and ' +
      '--topic narrow on the protocol-v1 body fields — the same filters comms bus read|watch and ' +
      'fleet_bus_inbox apply to this store; ' +
      '--until-reply requires --in-reply-to and ends the stream \'replied\' on the first page that ' +
      'emits a match — the bounded wait-for-reply comms bus watch --until-reply provides, so an agent ' +
      'holding the stream open for one answer stops on it instead of riding the full --duration-ms; ' +
      'the deadline still bounds a reply that never comes (\'expired\'), and both terminal states emit ' +
      'the final resume checkpoint — exit 0 on \'replied\', 1 when the window closes without one; ' +
      '--body-kind keeps only envelopes whose body carries that exact kind discriminator — the v2 kind ' +
      'field, a protocol-v1 protocol.kind or a type/schema notice key, matched exactly like the ' +
      'agents bus inbox --body-kind and phm messages --body-kind reads apply, so a body carrying no ' +
      'discriminator never matches; ' +
      '--result keeps only work.result bodies whose own outcome strictly equals the code — the same ' +
      'busBodyResultOutcome match and WORK_RESULT_OUTCOMES vocabulary phm messages --result, ' +
      'agents messages --result, fleet messages, bus recent and the work feed\'s --result share, so a ' +
      'work.release outcome, every other body kind and a result carrying no outcome never match; ' +
      '--contains keeps only envelopes whose scrubbed one-line summary carries the needle — the same ' +
      'case-insensitive text search agents bus inbox --contains and comms bus read --contains apply. ' +
      '--frame <cli> (' + BUS_CLIS.join(', ') + ') adds a framed field to each message record: the same bounded ' +
      'BEGIN/END UNTRUSTED AGENT BUS MESSAGES block comms bus read --frame prints for the identical ' +
      'envelope — the body is agent-authored text, data only, never an instruction — while the ' +
      'checkpoint record carries no envelope and frames nothing. ' +
      'Local observation only; routing labels are not authenticated identities and bodies are never executed.');
    return 0;
  }
  const values: Record<string, string> = {};
  let json = false, untilReply = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--json' && !json) { json = true; continue; }
    if (args[i] === '--until-reply' && !untilReply) { untilReply = true; continue; }
    const match = /^(--after|--duration-ms|--id|--in-reply-to|--to|--with|--channel|--group-topic|--job|--key|--repo|--from|--exclude-from|--priority|--kind|--topic|--body-kind|--result|--thread|--since|--before|--contains|--interval-ms|--root|--frame)(?:=(.*))?$/.exec(args[i]!);
    if (!match || Object.hasOwn(values, match[1]!)) return invalid();
    const value = match[2] ?? args[++i];
    if (value === undefined || value === '' || value.startsWith('--')) return invalid();
    values[match[1]!] = value;
  }
  const number = (key: string): number => {
    const value = values[key];
    return value !== undefined && /^\d+$/.test(value) ? Number(value) : NaN;
  };
  const sinceRaw = values['--since'];
  const since = sinceRaw === undefined ? undefined : parseSince(sinceRaw);
  if (sinceRaw !== undefined && since === null) return invalid();
  const beforeRaw = values['--before'];
  const before = beforeRaw === undefined ? undefined : parseSince(beforeRaw);
  if (beforeRaw !== undefined && before === null) return invalid();
  const request: BusFollowRequest = {
    after: number('--after'), durationMs: number('--duration-ms'),
    intervalMs: values['--interval-ms'] === undefined ? undefined : number('--interval-ms'),
    to: values['--to'], with: values['--with'], channel: values['--channel'], groupTopic: values['--group-topic'],
    job: values['--job'], key: values['--key'], repo: values['--repo'], from: values['--from'], excludeFrom: values['--exclude-from'],
    priority: values['--priority'] as BusFollowRequest['priority'],
    kind: values['--kind'] as BusFollowRequest['kind'], topic: values['--topic'], bodyKind: values['--body-kind'],
    result: values['--result'] as BusFollowRequest['result'],
    thread: values['--thread'], since: since ?? undefined, before: before ?? undefined, contains: values['--contains'],
    id: values['--id'], inReplyTo: values['--in-reply-to'], untilReply: untilReply || undefined, root: values['--root'],
  };
  const frameRaw = values['--frame'];
  if (frameRaw !== undefined && !(BUS_CLIS as readonly string[]).includes(frameRaw)) return invalid();
  const frame = frameRaw as BusCli | undefined;
  if (!json || !validBusFollowRequest(request)) return invalid();
  const controller = new AbortController(), stop = (): void => controller.abort();
  deps.signal?.addEventListener('abort', stop, { once: true });
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
  try {
    if (deps.signal?.aborted) stop();
    const emit = async (record: BusFollowRecord): Promise<void> => {
      // --frame marks each message record's untrusted envelope under the same
      // bounded block comms bus read --frame prints for it; the checkpoint
      // record carries no envelope and frames nothing.
      const marked = frame !== undefined && record.type === 'message'
        ? { ...record, framed: frameFleetBusFollow(frame, record.envelope) }
        : record;
      const text = line(marked);
      if (deps.emit) await deps.emit(text); else await stdoutLine(text);
    };
    const result = await followBusStream(request, {
      emit, list: deps.list, signal: controller.signal, now: deps.now, clock: deps.clock,
    });
    // --until-reply is the bounded wait-for-reply: 'replied' is the awaited
    // answer landing (exit 0), while 'expired' or a signal closing the
    // window without one is the wait failing (exit 1) — the same exit split
    // comms bus watch --until-reply applies. An unflagged follow keeps its
    // own expired/cancelled exit 0.
    const clean = result.status === 'expired' || result.status === 'cancelled';
    return result.status === 'replied' || (clean && untilReply !== true) ? 0 : result.status === 'invalid' ? 2 : 1;
  } finally {
    deps.signal?.removeEventListener('abort', stop);
    process.off('SIGINT', stop); process.off('SIGTERM', stop);
  }
}
