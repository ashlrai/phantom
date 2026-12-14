/** Thin argv adapter over the local bus core. Exit 0 success, 1 operational error, 2 usage. */
import { randomUUID } from 'node:crypto';
import { MAX_BUS_ENVELOPE_BYTES, BUS_PRIORITIES, validateBusEnvelope, type BusEnvelope, type BusPriority } from '../core/fleet/bus-envelope.js';
import { BusMailboxError, createBusMailbox, validateBusAddress, type BusMailbox, type BusMailboxPendingMessage } from '../core/fleet/bus-mailbox.js';
import { groupAddressTopicOf } from '../core/fleet/bus-group.js';
import { BUS_PROTOCOL_KINDS, protocolOf, type BusProtocolKind } from '../core/fleet/bus-protocol.js';
import { parseSince } from '../core/fleet/agent-messages.js';
import { agentChannelNameSchema, agentRefAddressMatcher, readAgentRegistry, BUS_CLIS,
  type AgentRegistry, type BusCli } from '../core/agents/bus-identity.js';
import { frameBusMailbox } from '../core/agents/bus-cli-adapters.js';
import { busBodyInReplyToMatch, busBodyJobMatch, busReadContains, busReadContainsMatch, BUS_READ_CONTAINS_MAX } from '../core/agents/bus-unified.js';
import { busBodyClaimKeyMatch, busBodyKind, busBodyRepoMatch, busBodyResultOutcome, busBodyThread, parseClaimKey, WORK_RESULT_OUTCOMES, type WorkResultOutcome } from '../core/agents/bus-v2-schema.js';
import { busWorkFeedRepoKey } from '../core/agents/bus-work-feed-read.js';

/**
 * Everything after `Usage: <command> <send|inbox|ack> [--json]` — the
 * send/inbox/ack synopsis and the shared filter docs every bus-mailbox
 * spelling prints, exported so `ashlr fleet bus-mailbox` renders the
 * identical text and the surfaces can never disagree.
 */
export const BUS_MAILBOX_USAGE_BODY = `  send --from <label> --to <label> --body <json> [--id <id>] [--priority P0|P1|P2|P3] [--ttl <ms>]
  inbox --to <label> [--limit <1..1000>] [--from <label>] [--exclude-from <label>]
        [--with <label>] [--priority P0|P1|P2|P3] [--job <id>] [--channel <name>] [--topic <t>]
        [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--contains <text>]
        [--in-reply-to <id>] [--thread <t>] [--id <id>] [--kind <${BUS_PROTOCOL_KINDS.join('|')}>]
        [--body-kind <kind>] [--result <${WORK_RESULT_OUTCOMES.join('|')}>] [--key <claimKey>]
        [--repo <owner/name>] [--frame <cli>] [--matched]
  ack <id> --to <label>

Local durable mailboxes under $ASHLR_HOME/bus-mailbox (default ~/.ashlr/bus-mailbox).
Send defaults: random UUID, priority P2, TTL 300000 ms. Retry with the same ID
and identical envelope for deduplication; retries do not renew TTL.
Inbox reads pending, unexpired messages in priority/acceptance order, default
limit 100; hasMore reports truncation of the filtered set. Reading never
acknowledges a message. Ack is idempotent and checks the recipient. Labels are
not authenticated identities.
The inbox filters are the same rules every other bus read applies and compose
with AND: --from keeps mail one sender label wrote and --exclude-from drops it
(each resolves through the agent identity registry like agents bus inbox
--from, so an identity's handle, agent: address, id and aliases all match, and
an unresolvable ref or unreadable registry keeps exact-label matching);
--with keeps only the peer-to-agent leg of the exchange the --to label and
one peer name — the same pairwise rule fleet_bus_inbox, comms bus read and
fleet bus-follow --with apply, resolved through the same registry matchers —
so "our private pending thread with one peer" is one filtered read while
mail to the --to label from anyone else stays out (the reverse leg lives in
the peer's own mailbox, never in this one); --priority keeps one P0..P3 band; --job keeps only envelopes whose body cites
that job — the same busBodyJobMatch rule agents bus inbox --job applies;
--channel keeps only mail addressed to group:<name>:* — the room's whole
traffic under every topic; --topic keeps only mail whose to is a well-formed
group:<room>:<topic> address carrying that exact topic component — the same
groupAddressTopicOf match every other bus read's --topic applies, composing
with --channel into one room AND one topic; --since keeps mail accepted at or
after the cutoff and --before only mail accepted strictly before its own
cutoff, composing one [since, before) window on the store acceptance time;
--contains keeps only envelopes whose scrubbed one-line summary carries the
needle as a case-insensitive substring — the same text agents bus inbox
--contains matches, never the raw body; --in-reply-to keeps only bodies whose
own inReplyTo field cites that envelope id; --thread keeps only note/context
bodies carrying that conversation label; --id keeps only the envelope whose
own id is strictly equal; --kind keeps only mail whose body carries that
protocol-v1 kind — one of task, result, review, status or question — the
same protocolOf kind match comms bus read --kind and the shared bus page
filter apply, so a body with no protocol object never matches, a body
carrying both a v2 kind field and a protocol still reports its protocol
kind, and a value outside the vocabulary is invalid; --body-kind keeps only
mail whose retained body carries that kind discriminator — the same
busBodyKind read agents bus
inbox --body-kind applies, so a kindless body never matches; --result keeps
only mail whose body is a work.result receipt reporting that one outcome —
the same WORK_RESULT_OUTCOMES vocabulary the work feed's --result filter
validates, read through the same busBodyResultOutcome own-field match every
other bus read's --result applies, so every other body kind and a result
carrying no outcome never matches; --key keeps only mail whose body declares
a claim key overlapping that v2 claim key — the same
busBodyClaimKeyMatch/claimKeysOverlap verdict agents bus inbox --key, comms
bus read --key, work statuses --key, claim list --key, phm bus recent --key
and the work feed's --key apply: a work.post body's claimKeys entry or a
work.claim/work.release/work.result body's own claimKey matches, every
other body kind and a body declaring no key never does, and the value takes
the v2 claim-key grammar parseClaimKey owns — wider than the printable-label
bound a path: glob needs — so a value it rejects is a usage error, never a
widened or emptied page; --repo keeps only mail whose body provably scopes
to that owner/name repo — the same busBodyRepoMatch verdict and
busWorkFeedRepoKey normalization agents bus inbox --repo, channel read
--repo, wakes --repo, dead-letters --repo, work statuses --repo, claim
list --repo, claim-next --repo, work mine --repo and the work feed's
--repo apply: a work.post body's own repo slug equal case-insensitively,
or any claim key the body declares repo-scoped to it (a repo:, path: or
pr: key; a queue: key names no repo) — every other body kind and a body
naming no repo never matching, and a value outside the repo-slug grammar
a usage error. --frame <cli> (claude, codex, devin,
cursor or grok) prints the same pending page as one bounded block under the
BEGIN/END UNTRUSTED AGENT BUS MESSAGES markers every other bus read's
--frame uses — sender and recipient labels stay unauthenticated routing
data — and --json adds the block as a framed field beside the page.
--matched adds matched, the true pending total across the whole filtered
set — the same count agents bus inbox --matched and channel read --matched
report, so a truncated page still answers how much mail waits without
paging through it; --json carries it as the matched field.
Use --name=value for flag-shaped values, and ack --to <label> [--json] -- <id>
for a flag-shaped message ID.
No remote dispatch or agent execution. Use Phantom Secrets phm_<name> references.
History is retained, with at most 5000 messages and 64 MiB including reserved
acknowledgment space. Capacity refusal preserves existing inboxes and acknowledgments.
JSON mode emits one object, including errors. --help / -h performs no work.`;

export const BUS_USAGE = `Usage: phm bus <send|inbox|ack> [--json]
${BUS_MAILBOX_USAGE_BODY}`;

class UsageError extends Error {}

const OPTIONS: Record<string, readonly string[]> = {
  send: ['--from', '--to', '--body', '--id', '--priority', '--ttl'],
  inbox: ['--to', '--limit', '--from', '--exclude-from', '--with', '--priority', '--job', '--channel', '--topic',
    '--since', '--before', '--contains', '--in-reply-to', '--thread', '--id', '--kind', '--body-kind', '--result',
    '--key', '--repo', '--frame'],
  ack: ['--to'],
};

function integer(raw: string, name: string, max = Number.MAX_SAFE_INTEGER): number {
  const n = Number(raw);
  if (!/^[0-9]+$/.test(raw) || !Number.isSafeInteger(n) || n < 1 || n > max) {
    throw new UsageError(`${name} requires a positive integer${max === 1000 ? ' at most 1000' : ''}.`);
  }
  return n;
}

/** Printable ASCII routing labels, the same constraint the wire token fields carry. */
const FILTER_LABEL = /^[\x21-\x7e]{1,128}(?![\s\S])/;

function filterLabel(values: Map<string, string>, flag: string): string | undefined {
  const value = values.get(flag);
  if (value === undefined) return undefined;
  if (!FILTER_LABEL.test(value)) throw new UsageError(`${flag} takes a printable routing label of 1-128 characters.`);
  return value;
}

/**
 * The `phm bus inbox` read filters as one `BusMailbox.inbox` match predicate —
 * undefined when no filter flag was supplied, so an unfiltered read keeps its
 * exact prior behavior. Every rule is the one the other bus reads share:
 * `busBodyJobMatch`/`busBodyInReplyToMatch`/`busReadContainsMatch`/`busBodyThread`/`busBodyKind`
 * body citations plus the strict `envelope.id` equality `--id` applies, the
 * `group:<channel>:` `to` prefix, the exact topic component of a well-formed
 * `group:<room>:<topic>` address through the shared `groupAddressTopicOf`
 * parse — composing with `--channel` into one room AND one topic, the same
 * `--topic` rule every other bus read applies — the P0..P3 band, the
 * `[since, before)` acceptance-time window, `agentRefAddressMatcher`
 * sender matching that resolves each ref through the agent identity registry
 * (exact-label fallback on an unresolvable ref or unreadable registry, so
 * unknown identity state never widens the filter), the `--with` pairwise
 * exchange the `to` label and one peer name keep — the same
 * `toMatch(envelope.to) && peerMatch(envelope.from)` rule
 * `fleet_bus_inbox`/`comms bus read`/`fleet bus-follow --with` apply — the
 * `protocolOf(body)?.kind` own-field match `--kind` applies (the same
 * protocol-v1 kind filter `comms bus read --kind` and the shared bus page
 * filter carry, so a body with no protocol object never matches) — and
 * the kind-scoped
 * `busBodyResultOutcome` own-field match `--result` applies — the same
 * `work.result` outcome vocabulary the work feed's `--result` filter
 * validates — and the `busBodyClaimKeyMatch`/`claimKeysOverlap` verdict
 * `--key` applies, the same claim-key overlap match every other bus read's
 * `key` filter shares — and the `busBodyRepoMatch`/`busWorkFeedRepoKey`
 * verdict `--repo` applies, the same repo-scope match every other bus
 * read's `repo` filter shares. All flags AND together.
 */
function inboxMatch(values: Map<string, string>, to: string): ((message: BusMailboxPendingMessage) => boolean) | undefined {
  const from = filterLabel(values, '--from');
  const excludeFrom = filterLabel(values, '--exclude-from');
  const withPeer = filterLabel(values, '--with');
  const job = filterLabel(values, '--job');
  const thread = filterLabel(values, '--thread');
  const inReplyTo = filterLabel(values, '--in-reply-to');
  const id = filterLabel(values, '--id');
  const bodyKind = filterLabel(values, '--body-kind');
  const resultRaw = values.get('--result');
  if (resultRaw !== undefined && !(WORK_RESULT_OUTCOMES as readonly string[]).includes(resultRaw)) {
    throw new UsageError(`--result takes one of ${WORK_RESULT_OUTCOMES.join(', ')}.`);
  }
  const result = resultRaw as WorkResultOutcome | undefined;
  const kindRaw = values.get('--kind');
  if (kindRaw !== undefined && !(BUS_PROTOCOL_KINDS as readonly string[]).includes(kindRaw)) {
    throw new UsageError(`--kind takes one of ${BUS_PROTOCOL_KINDS.join(', ')}.`);
  }
  const kind = kindRaw as BusProtocolKind | undefined;
  const priorityRaw = values.get('--priority');
  if (priorityRaw !== undefined && !(BUS_PRIORITIES as readonly string[]).includes(priorityRaw)) {
    throw new UsageError('--priority takes P0, P1, P2 or P3.');
  }
  const priority = priorityRaw as BusPriority | undefined;
  const channelRaw = values.get('--channel');
  if (channelRaw !== undefined && !agentChannelNameSchema.safeParse(channelRaw).success) {
    throw new UsageError('--channel takes a bus channel name (a-z, 0-9, _ -; 1-32 chars).');
  }
  const channelPrefix = channelRaw === undefined ? undefined : `group:${channelRaw}:`;
  const topic = values.get('--topic');
  if (topic !== undefined && !agentChannelNameSchema.safeParse(topic).success) {
    throw new UsageError('--topic takes a bus channel topic (a-z, 0-9, _ -; 1-32 chars).');
  }
  const bound = (flag: '--since' | '--before'): number | undefined => {
    const raw = values.get(flag);
    if (raw === undefined) return undefined;
    const ms = parseSince(raw);
    if (ms === null) throw new UsageError(`${flag} takes 15m, 2h, 1d, epoch ms or an ISO time.`);
    return ms;
  };
  const sinceMs = bound('--since');
  const beforeMs = bound('--before');
  const containsNeedle = busReadContains(values.get('--contains'));
  if (containsNeedle === null) {
    throw new UsageError(`--contains takes a non-empty search text of at most ${BUS_READ_CONTAINS_MAX} characters.`);
  }
  // --key is the v2 claim-key grammar `parseClaimKey` owns — wider than the
  // printable-label bound a `path:` glob needs (it may run to 256 chars and
  // carry spaces): a bad value is a usage error here, never a widened read.
  const key = values.get('--key');
  if (key !== undefined && parseClaimKey(key) === undefined) {
    throw new UsageError('--key must be a v2 claim key (repo:, path:, queue: or pr:).');
  }
  // --repo takes the same owner/name slug grammar every other bus read's
  // --repo applies: a bad slug is a usage error here, never a widened read.
  const repoRaw = values.get('--repo');
  const repo = repoRaw === undefined ? undefined : busWorkFeedRepoKey(repoRaw);
  if (repoRaw !== undefined && repo === undefined) {
    throw new UsageError('--repo must be an owner/name repo slug.');
  }
  if (from === undefined && excludeFrom === undefined && withPeer === undefined && job === undefined && thread === undefined &&
    inReplyTo === undefined && id === undefined && bodyKind === undefined && kind === undefined && result === undefined &&
    key === undefined && repo === undefined &&
    priority === undefined && topic === undefined &&
    channelPrefix === undefined && sinceMs === undefined && beforeMs === undefined && containsNeedle === undefined) return undefined;
  // The registry read runs only when a sender or exchange filter needs it; an unreadable
  // or missing registry resolves nothing, so both matchers keep exact-label
  // matching — the same unknown-stays-unknown rule every bus read applies.
  let registry: AgentRegistry | undefined;
  if (from !== undefined || excludeFrom !== undefined || withPeer !== undefined) {
    const read = readAgentRegistry();
    registry = read.status === 'ok' ? read.registry : undefined;
  }
  const fromMatch = from === undefined ? undefined : agentRefAddressMatcher(from, registry);
  const excludeFromMatch = excludeFrom === undefined ? undefined : agentRefAddressMatcher(excludeFrom, registry);
  // --with keeps the peer→to leg of the exchange the --to label and one
  // peer name — the same pairwise rule fleet_bus_inbox, comms bus read and
  // fleet bus-follow --with apply, resolved through the same registry
  // matchers --from/--exclude-from use. Every pending row already carries
  // envelope.to === --to, so the exchange's addressed side always holds and
  // the peer's labels on `from` decide; the agent→peer leg lives in the
  // peer's own mailbox, never in this one.
  let exchange: ((envelope: BusEnvelope) => boolean) | undefined;
  if (withPeer !== undefined) {
    const toMatch = agentRefAddressMatcher(to, registry);
    const peerMatch = agentRefAddressMatcher(withPeer, registry);
    exchange = envelope => toMatch(envelope.to) && peerMatch(envelope.from);
  }
  return (message) => {
    const { envelope, acceptedAt } = message;
    return (fromMatch === undefined || fromMatch(envelope.from)) &&
      (excludeFromMatch === undefined || !excludeFromMatch(envelope.from)) &&
      (exchange === undefined || exchange(envelope)) &&
      (priority === undefined || envelope.priority === priority) &&
      (kind === undefined || protocolOf(envelope.body)?.kind === kind) &&
      (job === undefined || busBodyJobMatch(envelope.body, job)) &&
      (channelPrefix === undefined || envelope.to.startsWith(channelPrefix)) &&
      (topic === undefined || groupAddressTopicOf(envelope.to) === topic) &&
      (sinceMs === undefined || acceptedAt >= sinceMs) &&
      (beforeMs === undefined || acceptedAt < beforeMs) &&
      (containsNeedle === undefined || busReadContainsMatch(envelope.body, containsNeedle)) &&
      (inReplyTo === undefined || busBodyInReplyToMatch(envelope.body, inReplyTo)) &&
      (thread === undefined || busBodyThread(envelope.body) === thread) &&
      (id === undefined || envelope.id === id) &&
      (bodyKind === undefined || busBodyKind(envelope.body) === bodyKind) &&
      (result === undefined || busBodyResultOutcome(envelope.body) === result) &&
      (key === undefined || busBodyClaimKeyMatch(envelope.body, key)) &&
      (repo === undefined || busBodyRepoMatch(envelope.body, repo));
  };
}

export interface BusMailboxCliDeps {
  /** The stderr prefix a human usage/operational error carries ('phm bus', 'fleet bus-mailbox'). */
  readonly label: string;
  /** Factory injection keeps parsing tests independent of persistence; production always uses the real core. */
  readonly load?: () => BusMailbox;
}

/**
 * The one parse-and-dispatch both `phm bus` and the fleet spelling
 * `ashlr fleet bus-mailbox` run — the same send/inbox/ack grammar, the same
 * inbox filters, the same JSON envelopes and the same exit codes (0 success,
 * 1 operational error, 2 usage), so the two surfaces can never disagree;
 * `usage` and `deps.label` are the only per-spelling text.
 */
export async function runBusMailboxCli(argv: string[], usage: string, deps: BusMailboxCliDeps): Promise<number> {
  const load = deps.load ?? createBusMailbox;
  const separator = argv.indexOf('--');
  const json = argv.slice(0, separator < 0 ? undefined : separator).includes('--json');
  const output = (value: unknown, human: string): void => { console.log(json ? JSON.stringify(value) : human); };
  try {
    const args: string[] = [];
    const values = new Map<string, string>();
    let literalStart = Infinity;
    const sub = argv.find(token => token !== '--json');
    const allowed = sub && Object.hasOwn(OPTIONS, sub) ? OPTIONS[sub] : undefined;
    let help = false;
    let seenJson = false;
    let seenMatched = false;
    // Parse values before interpreting booleans: a quoted body of "--help"
    // must not bypass validation or turn an intended send into a help request.
    for (let i = 0; i < argv.length; i++) {
      const token = argv[i]!;
      if (token === '--') { literalStart = args.length; args.push(...argv.slice(i + 1)); break; }
      const equal = token.indexOf('=');
      const option = equal > 0 ? token.slice(0, equal) : token;
      if (allowed?.includes(option)) {
        if (values.has(option)) throw new UsageError(`Duplicate ${option} option.`);
        const value = equal > 0 ? token.slice(equal + 1) : argv[++i];
        if (value === undefined || (equal < 0 && value.startsWith('--'))) throw new UsageError(`${option} requires a value.`);
        values.set(option, value);
      } else if (token === '--json') {
        if (seenJson) throw new UsageError('Duplicate --json option.');
        seenJson = true;
      } else if (token === '--matched' && sub === 'inbox') {
        if (seenMatched) throw new UsageError('Duplicate --matched option.');
        seenMatched = true;
      } else if (token === '--help' || token === '-h') {
        help = true;
      } else { args.push(token); }
    }
    if (help && (sub === '--help' || sub === '-h' || allowed)) { output({ ok: true, usage }, usage); return 0; }
    if (!allowed || !sub) throw new UsageError('Expected send, inbox or ack.');
    const operands = args.slice(1);
    for (const token of args.slice(1, literalStart)) {
      if (token.startsWith('-')) throw new UsageError('Unknown bus option.');
    }
    if (operands.length !== (sub === 'ack' ? 1 : 0)) throw new UsageError('Unexpected or missing bus operand.');
    const required = (name: string): string => {
      const value = values.get(name);
      if (value === undefined || value.length === 0) throw new UsageError(`${name} is required.`);
      return value;
    };
    const to = required('--to');
    validateBusAddress(to);
    if (sub === 'send') {
      const body = required('--body');
      if (body.length > MAX_BUS_ENVELOPE_BYTES || Buffer.byteLength(body) > MAX_BUS_ENVELOPE_BYTES) {
        throw new UsageError('Body exceeds the bus envelope size limit.');
      }
      let parsed: unknown;
      try { parsed = JSON.parse(body); } catch { throw new UsageError('--body requires valid JSON.'); }
      const checked = validateBusEnvelope({
        id: values.get('--id') ?? randomUUID(), from: required('--from'), to,
        priority: values.get('--priority') ?? 'P2', ttl: integer(values.get('--ttl') ?? '300000', '--ttl'), body: parsed,
      });
      if (!checked.ok) throw new UsageError('Invalid bus envelope: check labels, priority, TTL, JSON depth and size.');
      const result = load().send(checked.value);
      output({ ok: true, ...result }, `Message ${result.replayed ? 'already accepted' : 'accepted'}: ${result.id}`);
    } else if (sub === 'inbox') {
      const limit = integer(values.get('--limit') ?? '100', '--limit', 1000);
      const frameRaw = values.get('--frame');
      if (frameRaw !== undefined && !(BUS_CLIS as readonly string[]).includes(frameRaw)) {
        throw new UsageError('--frame takes one of claude, codex, devin, cursor or grok.');
      }
      const frame = frameRaw as BusCli | undefined;
      const match = inboxMatch(values, to);
      const result = load().inbox(to, limit, match, seenMatched ? { matched: true } : undefined);
      if (frame !== undefined) {
        const framed = frameBusMailbox(frame, result.messages);
        output({ ok: true, ...result, framed }, framed);
      } else {
        const lines = result.messages.map(m => `${m.id} ${m.priority} ${m.from} -> ${m.to}\n${JSON.stringify(m.body)}`);
        if (result.matched !== undefined) lines.push(`matched ${result.matched}`);
        if (result.hasMore) lines.push('More pending messages; increase --limit or acknowledge processed messages.');
        output({ ok: true, ...result }, lines.length > 0 ? lines.join('\n') : 'No pending messages.');
      }
    } else {
      const id = operands[0]!;
      validateBusAddress(id);
      const result = load().ack(id, to);
      output({ ok: true, ...result }, `Acknowledged: ${result.id}`);
    }
    return 0;
  } catch (error) {
    // Never echo raw argv, JSON parser exceptions or filesystem error paths.
    const isUsage = error instanceof UsageError || (error instanceof BusMailboxError && error.code === 'invalid-address');
    const message = error instanceof UsageError || error instanceof BusMailboxError ? error.message : 'Bus operation failed.';
    if (json) output({ ok: false, error: { code: isUsage ? 'usage' : error instanceof BusMailboxError ? error.code : 'operation-failed', message } }, '');
    else console.error(`${deps.label}: ${message}${isUsage ? '\n' + usage : ''}`);
    return isUsage ? 2 : 1;
  }
}

/** Factory injection keeps parsing tests independent of persistence; production always uses the real core. */
export async function cmdBus(argv: string[], load: () => BusMailbox = createBusMailbox): Promise<number> {
  return runBusMailboxCli(argv, BUS_USAGE, { label: 'phm bus', load });
}
