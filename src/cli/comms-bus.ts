import { countGroupMatches, groupPresence, publishGroupMessage, publishGroupPresence, subscribeGroup } from '../core/fleet/bus-group.js';
import { countGroupExchangeMatches, subscribeGroupExchange } from '../core/fleet/bus-group-exchange.js';
import { failedBusBatch, MAX_BUS_BATCH_BYTES, postBusBatch } from '../core/fleet/bus-batch-post.js';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import { readStableRegularFile } from '../core/util/stable-file-read.js';
import { BUS_PRIORITIES, parseBusEnvelope, validateBusEnvelope, MAX_BUS_ENVELOPE_BYTES, type BusPriority } from '../core/fleet/bus-envelope.js';
import { appendBusInbox, inspectBusInbox, listBusInboxAfter, scanBusInboxPage, BUS_INBOX_MAX_MESSAGES, BUS_INBOX_MAX_READ, type BusInboxOptions, type BusInboxPage, type BusInboxPost, type BusInboxReceipt } from '../core/fleet/bus-inbox.js';
import { openBusCheckpoint } from './comms-bus-checkpoint.js';
import { busStatusExitCode } from './comms-bus-exit.js';
import { cmdCommsBusClaim, COMMS_BUS_CLAIM_HELP } from './comms-bus-claim.js';
import { withCodexPeersSession, type LocusPeersEndpoint } from '../core/fleet/adapters/codex-peers.js';
import { BUS_PROTOCOL_KINDS, BUS_PROTOCOL_VERSION, isTopicPattern } from '../core/fleet/bus-protocol.js';
import { agentChannelNameSchema, BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameCommsBusPeers, frameCommsBusRead } from '../core/agents/bus-cli-adapters.js';
import { WORK_RESULT_OUTCOMES } from '../core/agents/bus-v2-schema.js';
import { busReadContains } from '../core/agents/bus-unified.js';
import { localWriteGate } from '../core/agents/send-gate.js';
import { protocolOf, topicMatches } from '../core/fleet/bus-protocol.js';
import { agentRefAddressMatcher, readAgentRegistry } from '../core/agents/bus-identity.js';
import { busBodyResultOutcome, busBodyThread } from '../core/agents/bus-v2-schema.js';
import { busBodyInReplyToMatch, busBodyJobMatch, busReadContainsMatch } from '../core/agents/bus-unified.js';

import { busBodyKind } from '../core/agents/bus-v2-schema.js';

import { type WorkResultOutcome } from '../core/agents/bus-v2-schema.js';

import { parseSince } from '../core/fleet/agent-messages.js';
import { busPageAddressMatchers, busPageRowMatch, countBusPageMatches, filterBusInboxPage, type BusPageAddressRefs, type BusPageFilters, type BusPageMatchers } from '../core/fleet/bus-page-filters.js';

const HELP = `phm comms bus group read <room> <topic> <cursor> [--frame <cli>] [--matched] [--from <address>] [--exclude-from <address>] [--with <address>] [--id <id>] [--in-reply-to <id>] [--priority <P0|P1|P2|P3>] [--kind <task|result|review|status|question>] [--thread <label>] [--job <id>] [--body-kind <kind>] [--result <reserved|admitted|complete|failed>] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--contains <text>]
phm comms bus group presence <room> <topic> [--member <label>]
phm comms bus group heartbeat <room> <topic> <id> <member> <online|offline>
phm comms bus group publish <room> <topic> <id> <from> <ttl-ms> <json-body>
Group labels are local routing labels, not identities; group read advances the shared bus cursor.
group read filters apply the shared bus page rules on top of the room+topic address: --from and
--exclude-from resolve sender labels through the identity registry like every bus read, --with keeps
the peer's side of an exchange in the room — posts the peer authored under any registered label plus
posts whose body cites through its own inReplyTo field a retained envelope the peer authored, the
room analog of agents bus channel read --with since a subscription has no addressed agent for the
pairwise to/peer rule — --id and
--in-reply-to are exact matches on the envelope id and the body's own inReplyTo citation, --priority
one P0..P3 band, --kind the protocol-v1 kind a topic-less protocol envelope carries, --thread the v2
thread label on note/context bodies, --job one job id the body names, --body-kind the body's own kind
discriminator (group.message payloads vs group.presence heartbeats vs channel-post kinds), --result
the work.result outcome code, --since/--before the [since, before) window on receivedAt, and
--contains the scrubbed one-line summary substring. The room+topic address already fixes the
to/channel scope and the protocol topic — a protocol body's topic must equal --to and
group:<room>:<topic> is never a protocol topic name — so those filters are not offered; filters
narrow shown rows, never the scan — keep reading nextCursor until it stops advancing.
--frame <cli> attaches the same bounded untrusted block the read verb's --frame produces to the
page's framed field, so a group subscription page fed to a next turn is marked untrusted data
exactly like every other retained-envelope bus read.
--matched adds a matched field to the read page: the true filtered total across every live
retained receipt after the page's cursor addressed to this room+topic — the same count
comms bus read --matched reports, scoped to the subscription's own address — plus
matchedSkipped, the damaged-row coverage the count's own page walk proved. Like read's
--matched it is a pure addition: it never alters the page, nextCursor still resumes the scan,
and an unprovable count reports null, never an invented 0. presence, heartbeat and publish
take no --matched. presence takes --member <label> to keep only the online members one
sender label resolves to — the same identity-label rule every bus read's --from applies,
an unresolvable ref or unreadable registry keeping exact-label matching — so "is this
member online in the room" is one filtered read on a room that need not be a registered
channel; heartbeat and publish take no --member.
phm comms bus post --file <envelope.json|->
phm comms bus post --reply-to <id> --id <new-id> --from <address> --text <text> [--ttl-ms <ms>]
phm comms bus post-batch --file <batch.json|->
phm comms bus status
phm comms bus read [--after <cursor> | --checkpoint <absolute-path>] [--limit <n>] [--matched] [--id <id>] [--in-reply-to <id>] [--to <address>] [--from <address>] [--exclude-from <address>] [--with <address>] [--priority <P0|P1|P2|P3>] [--kind <task|result|review|status|question>] [--topic <name|ns.*>] [--group-topic <topic>] [--thread <label>] [--job <id>] [--channel <name>] [--body-kind <kind>] [--result <reserved|admitted|complete|failed>] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--contains <text>] [--frame <cli>]
phm comms bus watch [--after <cursor> | --checkpoint <absolute-path>] [--limit <n>] [--id <id>] [--in-reply-to <id>] [--to <address>] [--from <address>] [--exclude-from <address>] [--with <address>] [--priority <P0|P1|P2|P3>] [--kind <task|result|review|status|question>] [--topic <name|ns.*>] [--group-topic <topic>] [--thread <label>] [--job <id>] [--channel <name>] [--body-kind <kind>] [--result <reserved|admitted|complete|failed>] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--contains <text>] [--interval-ms <ms>] [--max-pages <n>] [--timeout-ms <ms>] [--until-reply]
phm comms bus read [--after <cursor> | --checkpoint <absolute-path>] [--limit <n>] [--id <id>] [--in-reply-to <id>] [--to <address>] [--from <address>] [--exclude-from <address>] [--priority <P0|P1|P2|P3>] [--kind <task|result|review|status|question>] [--topic <name|ns.*>] [--thread <label>] [--job <id>] [--channel <name>] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--contains <text>] [--result <reserved|admitted|complete|failed>]
phm comms bus watch [--after <cursor> | --checkpoint <absolute-path>] [--limit <n>] [--id <id>] [--in-reply-to <id>] [--to <address>] [--from <address>] [--exclude-from <address>] [--priority <P0|P1|P2|P3>] [--kind <task|result|review|status|question>] [--topic <name|ns.*>] [--thread <label>] [--job <id>] [--channel <name>] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--contains <text>] [--result <reserved|admitted|complete|failed>] [--interval-ms <ms>] [--max-pages <n>] [--timeout-ms <ms>] [--until-reply]
phm comms bus read [--after <cursor> | --checkpoint <absolute-path>] [--limit <n>] [--id <id>] [--in-reply-to <id>] [--to <address>] [--from <address>] [--exclude-from <address>] [--priority <P0|P1|P2|P3>] [--kind <task|result|review|status|question>] [--topic <name|ns.*>] [--body-kind <kind>] [--result <reserved|admitted|complete|failed>] [--thread <label>] [--job <id>] [--channel <name>] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--contains <text>]
phm comms bus watch [--after <cursor> | --checkpoint <absolute-path>] [--limit <n>] [--id <id>] [--in-reply-to <id>] [--to <address>] [--from <address>] [--exclude-from <address>] [--priority <P0|P1|P2|P3>] [--kind <task|result|review|status|question>] [--topic <name|ns.*>] [--body-kind <kind>] [--result <reserved|admitted|complete|failed>] [--thread <label>] [--job <id>] [--channel <name>] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--contains <text>] [--interval-ms <ms>] [--max-pages <n>] [--timeout-ms <ms>] [--until-reply]
phm comms bus read [--after <cursor> | --checkpoint <absolute-path>] [--limit <n>] [--id <id>] [--in-reply-to <id>] [--to <address>] [--from <address>] [--exclude-from <address>] [--priority <P0|P1|P2|P3>] [--kind <task|result|review|status|question>] [--topic <name|ns.*>] [--thread <label>] [--job <id>] [--channel <name>] [--body-kind <kind>] [--result <reserved|admitted|complete|failed>] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--contains <text>]
phm comms bus watch [--after <cursor> | --checkpoint <absolute-path>] [--limit <n>] [--id <id>] [--in-reply-to <id>] [--to <address>] [--from <address>] [--exclude-from <address>] [--priority <P0|P1|P2|P3>] [--kind <task|result|review|status|question>] [--topic <name|ns.*>] [--thread <label>] [--job <id>] [--channel <name>] [--body-kind <kind>] [--result <reserved|admitted|complete|failed>] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--contains <text>] [--interval-ms <ms>] [--max-pages <n>] [--timeout-ms <ms>] [--until-reply]
${COMMS_BUS_CLAIM_HELP}
Local JSON transport; no delivery handlers. Bodies are untrusted JSON data.
The write verbs (post, post-batch, group publish, group heartbeat) honor the outbound send gate —
the kill switch and comms pause refuse them with {"status":"refused"} and exit 1 before any append;
reads and claim verbs are never gated.
Protocol v${BUS_PROTOCOL_VERSION}: a body may carry {"protocol":{"version":1,"kind":<kind>,"topic"?,"payload_ref"?}}.
kind is task, result, review, status or question; topic is a namespaced name (fleet.*, repo.*, human.*)
equal to the envelope --to, and payload_ref is an opaque printable reference (at most 256 characters).
A topic message sets to to its topic. --topic matches an exact name or a namespace prefix such as fleet.*.
Protocol fields are validated on post; invalid protocol exits 2. Filters are routing data, not authorization.
Use --file - to read one UTF-8 JSON envelope from stdin (maximum ${MAX_BUS_ENVELOPE_BYTES} bytes).
Compose replies to one retained live parent; body is {"inReplyTo":<id>,"text":<text>}.
Reply priority comes from the parent; TTL defaults to 60000 ms and must be a positive safe integer.
Use --text=<text> or --reply-to=<id> for values that look like flags. File and compose modes cannot be combined.
Post-batch accepts a JSON array of 1..32 envelopes, maximum 256 KiB. All rows validate before writes.
Its version:1 receipt includes accepted {id,cursor,status}, failure {index,status} (zero-based),
unattempted IDs and complete. Appends are sequential, not atomic; durable messages are never rolled back.
Retry the suffix starting at failure.index; exact replay dedupes, changed content with the same ID conflicts.
No internal retries, TTL renewal, skipped failures or external publication. Exit 0 complete, 1 storage/transport, 2 invalid.
--to, --from and --exclude-from match the literal routing label or any other label of the same registered agent identity (handle, agent: address, stable id or alias), resolved once when the read starts; an unresolvable label or unreadable registry keeps exact matching; routing labels do not confer authenticated identity.
--exclude-from omits envelopes with that sender routing label or any other label of the same registered identity.
--with keeps only the two-way exchange the --to agent and one peer name — the same pairwise rule
fleet bus-follow --with, agents bus inbox --with and phm messages --with apply: an envelope's to must
match the --to agent's registered labels and its from the --with peer's, so "the mail the reviewer sent
the author" is one filtered read; --with requires --to (with no addressed agent there is no exchange to
bind) and resolves both refs through the same identity registry, an unresolvable ref or unreadable
registry keeping exact-label matching.
ID filters match envelope IDs exactly and case-sensitively; IDs are transport data, not authentication.
--in-reply-to matches an object's own string body.inReplyTo exactly and case-sensitively.
This is an application convention, not an envelope field or authenticated identity.
--thread matches the v2 thread label on note/context bodies only; every other body kind never matches.
--job keeps only envelopes naming one job: a work.post/work.status/work.result/wake body declaring that jobId, a worker-handoff assigning that fleet job id through taskId, or a note/context body carrying the job:<id> thread label — the same match agents bus inbox --job and channel read --job apply.
--body-kind keeps only envelopes whose body carries that exact kind discriminator — the same busBodyKind own-field match agents bus inbox --body-kind, channel read --body-kind, wakes --body-kind, agents conversations --body-kind, phm messages --body-kind and fleet bus-follow --body-kind apply: the v2 kind field, else a v1 protocol.kind, else the type/schema a kindless notice keys on, exact and case-sensitive, so a body carrying no discriminator never matches and an unrecognized but printable value is an honest empty page.
--result keeps only work.result bodies whose own outcome strictly equals the code — the same busBodyResultOutcome match and WORK_RESULT_OUTCOMES vocabulary phm messages --result, agents messages --result, fleet messages, bus recent, agents bus inbox --result and fleet bus-follow --result share, so a work.release outcome, every other body kind and a result carrying no outcome never match; a value outside the vocabulary is invalid.
--channel keeps only envelopes addressed to group:<name>:* — the room's whole traffic under every topic, the same raw address prefix channel read, wakes --channel, phm messages --channel, fleet bus-follow --channel and fleet_bus_inbox's channel match (the addressed agents bus inbox --channel resolves the same prefix only across channels the agent belongs to), decided on the to label with no registry dependence; the value takes the strict channel-name grammar.
--group-topic matches the topic in a well-formed group:<room>:<topic> address. It composes with --channel and with the protocol-v1 body filter --topic.
--since keeps only rows received at or after the cutoff — the same inclusive receivedAt >= since match agents bus inbox --since, channel read --since, wakes --since and phm messages --since apply; the value is 15m, 2h, 1d, epoch ms or an ISO time, resolved once when the read starts.
--before keeps only rows received strictly before the cutoff — the exclusive receivedAt < before match fleet bus-follow --before and fleet_bus_inbox's before apply; the same 15m, 2h, 1d, epoch ms or ISO grammar, resolved once when the read starts, composing with --since into one [since, before) window where a row stamped exactly at either bound never matches.
--contains keeps only envelopes whose scrubbed one-line summary — the same text agents bus inbox --contains, channel read --contains, phm messages --contains and fleet bus-follow --contains match — carries the needle as a case-insensitive substring, whitespace collapsed on both sides; matching runs over the rendered summary, never the raw body, so a secret-shaped value stays unfindable, and protocol-v1 payloads stay opaque to it. The value is bounded free text (up to 512 characters); --contains=<text> also works for values that look like flags.
--body-kind keeps only envelopes whose body carries that exact kind discriminator — the same busBodyKind own-field match agents bus inbox --body-kind, channel read --body-kind, wakes --body-kind, agents conversations --body-kind, phm messages --body-kind and fleet bus-follow --body-kind apply: the v2 kind field, else a bus-transport v1 protocol.kind, else the type/schema a kindless notice keys on, matched exactly and case-sensitively; a body carrying no discriminator never matches and an unrecognized but printable value is an honest empty page.
--result keeps only work.result bodies whose own outcome strictly equals the code — the same busBodyResultOutcome own-field match and WORK_RESULT_OUTCOMES vocabulary phm messages --result, agents messages --result, fleet messages, bus recent, fleet_bus_inbox's result, fleet_agent_messages' result and the work feed's --result share; every other body kind — including a work.release body's own released/completed outcome, a different vocabulary — and a work.result carrying no outcome never match, so "which retained result receipts failed" is one filtered read of the raw store; a value outside the vocabulary is invalid.
--frame <cli> adds a framed field to the read's, group read's and session peers read's JSON page: the same bounded block every agents bus read's --frame produces — BEGIN/END UNTRUSTED AGENT BUS MESSAGES markers, per-envelope priority/id/from/to bracket and scrubbed one-line summary, identical for every CLI — so a comms bus page or group subscription page fed to a next turn is marked untrusted data exactly like the agents bus reads it complements; the value is one of ${BUS_CLIS.join(', ')} and the stream/write verbs — watch, presence, heartbeat and publish — take no frame; peers takes it only beside --session-id, the one mode that returns messages.
--result keeps only work.result bodies whose own outcome strictly equals the code — the same busBodyResultOutcome own-field match and WORK_RESULT_OUTCOMES vocabulary phm messages --result, agents messages --result, fleet messages, bus recent, fleet bus-follow --result, fleet_bus_inbox's result and the work feed's --result share; every other body kind — including a work.release body's own released/completed outcome — and a work.result carrying no outcome never match, and a value outside the vocabulary exits 2.
--body-kind keeps only envelopes whose body carries that exact kind discriminator — the same busBodyKind own-field match agents bus inbox --body-kind, channel read --body-kind, wakes --body-kind, agents conversations --body-kind, phm messages --body-kind, bus recent --body-kind, phm bus inbox --body-kind and fleet bus-follow --body-kind apply: the v2 kind field, a worker-handoff assignment, a notice kind, a v1 protocol.kind or a type/schema discriminator, so a body carrying none never matches. It is distinct from --kind, which narrows only the protocol-v1 body kind.
--result keeps only work.result bodies whose own outcome strictly equals the code — the same busBodyResultOutcome match and WORK_RESULT_OUTCOMES vocabulary phm messages --result, agents bus inbox --result, fleet bus-follow --result, bus recent --result, phm bus inbox --result and the work feed's --result share, so a work.release outcome, every other body kind and a result carrying no outcome never match.
All supplied filters must match. Limit applies before filtering; it counts scanned live records, not matches.
--matched adds a matched field to the read page: the true filtered total across every live retained
receipt after the page's cursor — the same count agents bus inbox --matched, channel read --matched,
fleet_agent_inbox, fleet_bus_channel and fleet_bus_inbox's matched report — plus matchedSkipped,
the damaged-row coverage the count's own page walk proved beside the page's skipped. Unlike those addressed
reads it never alters the page: limit still counts scanned records and nextCursor still resumes the
scan, so matched is a pure addition — null when the count could not be proven, never an invented 0.
Expired records advance the cursor but do not count toward the limit.
Priority is a routing attribute; it does not establish identity or authority.
Example: phm comms bus watch --to worker --from coordinator --priority P0
Request/reply example: a reply body {"inReplyTo":"request-1"} matches phm comms bus read --in-reply-to request-1
Use --id=<id>, --in-reply-to=<id>, --to=<address>, --from=<address> or --exclude-from=<address> for values that look like command flags.
Post: {status,id,cursor}; read: {status,messages:[{cursor,receivedAt,envelope}],nextCursor[,matched,matchedSkipped]}.
Cursor is a persistent integer, initially 0; resume using nextCursor (also skips expired records).
--checkpoint stores only version, scan cursor and canonical filters in an existing private directory.
Missing state starts at zero; corrupt state or changed filters fail. Use one consumer per checkpoint.
Checkpoint advances after stdout delivery, including empty filtered pages. A crash between stdout
and persistence can replay a page: at-least-once delivery, without handler acknowledgements.
Limit: 1..100 (default 50). Store: 1 MiB / 1024 records, then full; no eviction.
Status reports metadata only; expired records still occupy retained capacity. It never resets cursors.
Missing or unavailable stores have unknown counts and bytes (null); unavailable exits 1.
TTL milliseconds from original receipt; receivedAt is epoch milliseconds. Read never renews TTL.
Watch polls immediately, then every interval (100..60000 ms, default 1000); each successful poll
emits one JSON page, including empty pages, and resumes from its emitted nextCursor.
Use --max-pages 1..10000 to stop after that many successful pages (default: unlimited).
Use --timeout-ms 1..3600000 to bound observation time (default: unlimited). Reaching the
deadline completes observation successfully; it does not guarantee a reply.
--until-reply requires --in-reply-to and --timeout-ms and rejects --max-pages. In this mode
watch emits no ordinary pages: it keeps scanning until a page contains an envelope passing
every supplied filter, emits that filtered page, and exits 0 only after stdout delivery and
any checkpoint save succeed. The checkpoint still tracks scan position; a matching cursor
persists only after its delivery, so a crash or failed sink replays it (at-least-once).
Deadline or cancellation without a delivered match exits 1. This is observation over
routing labels only: nothing is consumed, deleted, published or dispatched, and exit 0
asserts a filter match, not an authenticated reply.
Watch retries retryable contention after the interval; other failures emit their status and exit 1.
SIGINT, SIGTERM or an injected AbortSignal stops watch with exit 0 (1 under --until-reply). Invalid options exit 2.
An already-started delivery must settle before watch stops; cancellation cannot undo delivered data.
Rejected asynchronous delivery stops watch with exit 1 without advancing its cursor.
Failures: {status:invalid|unavailable|retryable|full|conflict}; retryable means writer contention.
phm comms bus peers [--session-id <id>] [--frame <cli>]
peers reports the Codex peers transport behind the Locus peers contract: 'unavailable'
when the locus CLI is missing and on any session failure; child output is never echoed.
With --session-id it registers, relays one untrusted inbox snapshot and unregisters;
nothing posts to the bus and no engine runs. --frame <cli> (${BUS_CLIS.join(', ')})
adds a framed field to the session read's JSON result: the snapshot's messages as one
bounded block under BEGIN/END UNTRUSTED LOCUS PEERS SESSION markers — each row its
array index and the shared scrubbed one-line summary, identical for every CLI — so a
peers snapshot fed to a next turn is marked untrusted data exactly like every bus
read; it is refused without --session-id, the only mode that returns messages, and an
unavailable read frames nothing. Peers reads exit 0 ok, 1 unavailable, 2 invalid.`;

export interface CommsBusPeersDeps {
  /** Locus CLI presence probe; defaults to the canonical `locusAvailableAsync` check. */
  available?: () => boolean | Promise<boolean>;
  /** Locus peers endpoint; defaults to the `locus` CLI transport. */
  endpoint?: LocusPeersEndpoint;
}
export interface CommsBusDependencies {
  signal?: AbortSignal;
  stdin?: Readable;
  list?: typeof listBusInboxAfter;
  emit?: (json: string) => void | Promise<void>;
  peers?: CommsBusPeersDeps;
}

type BusFilters = { id?: string; inReplyTo?: string; to?: string; from?: string; excludeFrom?: string; with?: string; priority?: string; kind?: string; topic?: string; groupTopic?: string; thread?: string; job?: string; channel?: string; bodyKind?: string; result?: string; since?: string; before?: string; contains?: string };
type BusFilters = { id?: string; inReplyTo?: string; to?: string; from?: string; excludeFrom?: string; priority?: string; kind?: string; topic?: string; thread?: string; job?: string; channel?: string; since?: string; before?: string; contains?: string; result?: string };
type BusFilters = { id?: string; inReplyTo?: string; to?: string; from?: string; excludeFrom?: string; priority?: string; kind?: string; topic?: string; bodyKind?: string; result?: string; thread?: string; job?: string; channel?: string; since?: string; before?: string; contains?: string };
type BusFilters = { id?: string; inReplyTo?: string; to?: string; from?: string; excludeFrom?: string; priority?: string; kind?: string; topic?: string; thread?: string; job?: string; channel?: string; bodyKind?: string; result?: string; since?: string; before?: string; contains?: string };

/** Resolved address predicates; each is present exactly when its filter is. */
type BusAddressMatchers = { to?: (value: string) => boolean; from?: (value: string) => boolean; excludeFrom?: (value: string) => boolean };

/**
 * The outbound send gate every agent-facing bus write honors — the
 * kill-switch sentinel and the comms soft-pause flag `localWriteGate`
 * consults, the same check `agents bus` applies before `dm`, `post`,
 * `channel post`, `handoff`, `wake` and the work verbs append. The gate
 * lives at this CLI seam, not inside `appendBusInbox`/`postBusBatch`/
 * `publishGroup*`: those primitives also carry system bookkeeping (inbound
 * bridges, notices, work-request delivery) that must keep writing while a
 * pause or kill is engaged, so only the agent-facing verbs consult it.
 * Returns the refusal result, or null when the send may proceed.
 */
function sendGateRefusal(): { status: 'refused'; reason: string } | null {
  const blocked = localWriteGate();
  return blocked === null ? null : { status: 'refused', reason: blocked.reason };
}

function composeReply(values: Map<string, string>, options: BusInboxOptions, deps: CommsBusDependencies): BusInboxPost {
  const parentId = values.get('--reply-to')!, id = values.get('--id')!, from = values.get('--from')!;
  const ttl = Number(values.get('--ttl-ms') ?? 60000), text = values.get('--text')!;
  // Validate all caller-supplied fields before inspecting the inbox.
  if (!validateBusEnvelope({ id, from, to: parentId, priority: 'P3', ttl, body: { inReplyTo: parentId, text } }).ok) return { status: 'invalid' };
  const list = deps.list ?? listBusInboxAfter;
  let after = 0, parent: BusInboxReceipt | undefined;
  for (let pageNumber = 0; pageNumber <= Math.ceil(BUS_INBOX_MAX_MESSAGES / BUS_INBOX_MAX_READ); pageNumber++) {
    const page = list(after, BUS_INBOX_MAX_READ, options);
    if (page.status !== 'ok') return { status: page.status };
    for (const row of page.messages) {
      if (row.envelope.id === parentId) {
        if (parent) return { status: 'invalid' };
        parent = row;
      }
    }
    if (page.messages.length < BUS_INBOX_MAX_READ) {
      if (!parent) return { status: 'invalid' };
      return appendBusInbox({ id, from, to: parent.envelope.from, priority: parent.envelope.priority, ttl, body: { inReplyTo: parentId, text } }, options);
    }
    if (page.nextCursor <= after) return { status: 'unavailable' };
    after = page.nextCursor;
  }
  return { status: 'unavailable' };
}

async function readStdin(stdin: Readable, maxBytes = MAX_BUS_ENVELOPE_BYTES, signal?: AbortSignal, onReadError?: () => void): Promise<string | null> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  const stop = (): void => { stdin.destroy(new Error('Cancelled')); };
  if (signal?.aborted) return null;
  signal?.addEventListener('abort', stop, { once: true });
  try {
    for await (const chunk of stdin) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > maxBytes) return null;
      chunks.push(buffer);
    }
    if (!onReadError) return Buffer.concat(chunks, bytes).toString('utf8');
    try { return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes)); }
    catch { return null; }
  } catch {
    onReadError?.();
    return null;
  } finally { signal?.removeEventListener('abort', stop); }
}

// The stable reader returns decoded text. Compare bounded raw bytes as well so
// malformed UTF-8 cannot silently become replacement characters in a batch.
function batchFileUtf8Matches(file: string, text: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    if (!fstatSync(fd).isFile()) return false;
    const expected = Buffer.from(text, 'utf8');
    if (expected.length > MAX_BUS_BATCH_BYTES) return false;
    const actual = Buffer.alloc(expected.length + 1);
    let size = 0;
    while (size < actual.length) {
      const count = readSync(fd, actual, size, actual.length - size, size);
      if (count === 0) break;
      size += count;
    }
    return size === expected.length && actual.subarray(0, size).equals(expected);
  } catch { return false; }
  finally { if (fd !== undefined) { try { closeSync(fd); } catch { /* best-effort close */ } } }
}

async function postBatch(args: string[], options: BusInboxOptions, deps: CommsBusDependencies): Promise<number> {
  let receipt = failedBusBatch('invalid');
  if (args.length === 2 && args[0] === '--file' && args[1] && (args[1] === '-' || !args[1].startsWith('-'))) {
    // Arg shape validated above; the send gate refuses before any stdin/file read.
    const refusal = sendGateRefusal();
    if (refusal !== null) {
      try { await deliver(JSON.stringify(refusal), deps); } catch { return 1; }
      return busStatusExitCode('refused');
    }
    const controller = new AbortController(), stop = (): void => controller.abort();
    deps.signal?.addEventListener('abort', stop, { once: true });
    process.on('SIGINT', stop); process.on('SIGTERM', stop);
    try {
      if (deps.signal?.aborted) stop();
      let text: string | null = null;
      if (!controller.signal.aborted) {
        if (args[1] === '-') text = await readStdin(deps.stdin ?? process.stdin, MAX_BUS_BATCH_BYTES, controller.signal, () => { receipt = failedBusBatch('unavailable'); });
        else {
          const file = resolve(args[1]);
          const read = readStableRegularFile(file, { anchorPath: dirname(file), maxFileBytes: MAX_BUS_BATCH_BYTES, remainingBytes: MAX_BUS_BATCH_BYTES });
          if (read.ok) {
            if (batchFileUtf8Matches(file, read.text)) text = read.text;
          }
          else if (read.reason !== 'per-file-byte-limit' && read.reason !== 'byte-limit') receipt = failedBusBatch('unavailable');
        }
      }
      if (controller.signal.aborted) receipt = failedBusBatch('unavailable');
      else if (text !== null) receipt = postBusBatch(text, options);
    } finally {
      deps.signal?.removeEventListener('abort', stop);
      process.off('SIGINT', stop); process.off('SIGTERM', stop);
    }
  }
  try { await deliver(JSON.stringify(receipt), deps); } catch { return 1; }
  return receipt.complete ? 0 : receipt.status === 'invalid' ? 2 : 1;
}

function filterPage(page: BusInboxPage, filters: BusFilters, addresses: BusAddressMatchers, sinceMs?: number, beforeMs?: number, containsNeedle?: string): BusInboxPage {
  if (page.status !== 'ok' || Object.values(filters).every(value => value === undefined)) return page;
  const channelPrefix = filters.channel === undefined ? undefined : `group:${filters.channel}:`;
  return { ...page, messages: page.messages.filter(({ envelope, receivedAt }) =>
    (filters.id === undefined || envelope.id === filters.id) &&
    (filters.inReplyTo === undefined || busBodyInReplyToMatch(envelope.body, filters.inReplyTo)) &&
    (addresses.to === undefined || addresses.to(envelope.to)) &&
    (channelPrefix === undefined || envelope.to.startsWith(channelPrefix)) &&
    (addresses.from === undefined || addresses.from(envelope.from)) &&
    (addresses.excludeFrom === undefined || !addresses.excludeFrom(envelope.from)) &&
    (filters.priority === undefined || envelope.priority === filters.priority) &&
    (filters.kind === undefined || protocolOf(envelope.body)?.kind === filters.kind) &&
    (filters.topic === undefined || topicMatches(filters.topic, protocolOf(envelope.body)?.topic ?? '')) &&
    (filters.bodyKind === undefined || busBodyKind(envelope.body) === filters.bodyKind) &&
    (filters.result === undefined || busBodyResultOutcome(envelope.body) === filters.result) &&
    (filters.thread === undefined || busBodyThread(envelope.body) === filters.thread) &&
    (filters.job === undefined || busBodyJobMatch(envelope.body, filters.job)) &&
    (filters.bodyKind === undefined || busBodyKind(envelope.body) === filters.bodyKind) &&
    (filters.result === undefined || busBodyResultOutcome(envelope.body) === filters.result) &&
    (sinceMs === undefined || receivedAt >= sinceMs) &&
    (beforeMs === undefined || receivedAt < beforeMs) &&
    (containsNeedle === undefined || busReadContainsMatch(envelope.body, containsNeedle)) &&
    (filters.result === undefined || busBodyResultOutcome(envelope.body) === filters.result)) };
}

function waitForPoll(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) { resolve(); return; }
    const done = (): void => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

function deliver(json: string, deps: CommsBusDependencies, checkpoint?: ReturnType<typeof openBusCheckpoint>): void | Promise<void> {
  if (deps.emit) return deps.emit(json);
  if (!checkpoint) { console.log(json); return; }
  return new Promise<void>((resolve, reject) => {
    const fail = (error: Error): void => { reject(error); };
    process.stdout.once('error', fail);
    try {
      process.stdout.write(json + '\n', error => {
        if (error) reject(error); else resolve();
        // Keep the error listener through the write error event.
        setImmediate(() => process.stdout.off('error', fail));
      });
    } catch (error) {
      process.stdout.off('error', fail);
      reject(error);
    }
  });
}

async function watch(after: number, limit: number, interval: number, maxPages: number | undefined, timeout: number | undefined, pageFilters: BusPageFilters, pageMatchers: BusPageMatchers, options: BusInboxOptions, deps: CommsBusDependencies, checkpoint: ReturnType<typeof openBusCheckpoint> | undefined, untilReply: boolean): Promise<number> {
  const controller = new AbortController(), stop = (): void => controller.abort();
  const list = deps.list ?? scanBusInboxPage;
  const deliverPage = (json: string): void | Promise<boolean> => {
    const pending = deliver(json, deps, checkpoint);
    if (pending && typeof pending.then === 'function') {
      return pending.then(() => true, () => { console.error('bus watch: delivery failed'); return false; });
    }
  };
  const deadline = timeout === undefined ? undefined : performance.now() + timeout;
  const expired = (): boolean => deadline !== undefined && performance.now() >= deadline;
  const timer = timeout === undefined ? undefined : setTimeout(stop, timeout);
  let pages = 0;
  deps.signal?.addEventListener('abort', stop, { once: true });
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
  try {
    if (deps.signal?.aborted) stop();
    while (!controller.signal.aborted && !expired()) {
      const page = list(after, limit, options);
      if (controller.signal.aborted) break;
      if (page.status !== 'ok' && page.status !== 'retryable') {
        if (!expired()) {
          const pending = deliverPage(JSON.stringify(page));
          if (pending) await pending;
        }
        return 1;
      }
      if (expired()) break;
      if (page.status === 'ok') {
        const filtered = filterBusInboxPage(page, pageFilters, pageMatchers);
        if (untilReply && filtered.status === 'ok' && filtered.messages.length === 0) {
          // Unrelated page: advance the scan position without emitting output.
          checkpoint?.save(page.nextCursor);
          after = page.nextCursor;
        } else {
          const output = JSON.stringify(filtered);
          if (expired()) break;
          const pending = deliverPage(output);
          if (pending && !await pending) return 1;
          checkpoint?.save(page.nextCursor);
          after = page.nextCursor;
          if (untilReply || ++pages === maxPages) return 0;
        }
      }
      await waitForPoll(interval, controller.signal);
    }
    return untilReply ? 1 : 0;
  } finally {
    clearTimeout(timer);
    deps.signal?.removeEventListener('abort', stop);
    process.off('SIGINT', stop); process.off('SIGTERM', stop);
  }
}

/** Session ids are bounded before any I/O — the same limit the peers adapter enforces. */
const PEERS_SESSION_ID = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;

/**
 * `phm comms bus peers [--session-id <id>]` — read-only Codex peers visibility
 * through the Locus peers contract. The choice is off when the locus CLI is
 * missing; every failure fails closed as 'unavailable' and child output is
 * never echoed. With a session id the adapter registers, relays one untrusted
 * inbox snapshot and always unregisters; nothing posts to the bus and no engine
 * action runs. Never throws.
 */
async function peers(args: string[], deps: CommsBusDependencies): Promise<number> {
  const emit = async (result: Record<string, unknown>, code: number): Promise<number> => {
    try { await deliver(JSON.stringify(result), deps); } catch { return 1; }    return code;
  };
  let sessionId: string | undefined;
  let frame: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    const sessionInline = /^--session-id=(.*)$/s.exec(token);
    const frameInline = /^--frame=(.*)$/s.exec(token);
    const key = sessionInline ? '--session-id' : frameInline ? '--frame' : token;
    if (key !== '--session-id' && key !== '--frame') return emit({ status: 'invalid' }, 2);
    const value = sessionInline ? sessionInline[1]! : frameInline ? frameInline[1]! : args[++i];
    if (value === undefined || value === '') return emit({ status: 'invalid' }, 2);
    if (key === '--session-id') {
      if (sessionId !== undefined) return emit({ status: 'invalid' }, 2);
      sessionId = value;
    } else {
      // The same --frame rule every bus read applies: one of the five
      // session CLIs, never a flag-looking, missing or repeated value.
      if (frame !== undefined || !(BUS_CLIS as readonly string[]).includes(value)) return emit({ status: 'invalid' }, 2);
      frame = value;
    }
  }
  if (sessionId !== undefined && !PEERS_SESSION_ID.test(sessionId)) return emit({ status: 'invalid' }, 2);
  // --frame renders the session snapshot's untrusted messages; the
  // availability probe carries none, so the flag is refused without
  // --session-id — the only mode that returns messages.
  if (frame !== undefined && sessionId === undefined) return emit({ status: 'invalid' }, 2);
  const identity = { client: 'codex', transport: 'locus-peers' } as const;
  let available = false;
  try {
    const probe = deps.peers?.available ?? (await import('../core/integrations/locus.js')).locusAvailableAsync;
    available = await probe();
  } catch { /* A probe failure is indistinguishable from a missing CLI: stay off. */ }
  if (!available) return emit({ status: 'unavailable', peers: { ...identity, locus: 'missing' } }, 1);
  if (sessionId === undefined) {
    return emit({ status: 'ok', peers: { ...identity, locus: 'present', contract: 'unverified' }, read: 'peers --session-id <id>' }, 0);
  }
  try {
    let messages: unknown[] = [];
    await withCodexPeersSession({
      sessionId,
      endpoint: deps.peers?.endpoint,
      relay: async (inbox) => { messages = JSON.parse(inbox.data) as unknown[]; },
      run: async () => undefined,
    });
    // The framed block marks the snapshot's untrusted rows exactly like
    // every bus read; an unavailable read answers its own status and
    // frames nothing.
    const result: Record<string, unknown> = { status: 'ok',
      peers: { ...identity, source: 'locus-peers', trust: 'untrusted', sessionId, messages } };
    if (frame !== undefined) result.framed = frameCommsBusPeers(frame as BusCli, messages);
    return emit(result, 0);
  } catch {
    return emit({ status: 'unavailable', peers: { ...identity } }, 1);
  }
}

/** The shared bus page filters `group read` accepts; the room/topic address already fixes to/channel and the protocol topic. */
const GROUP_READ_FLAGS = ['--from', '--exclude-from', '--with', '--id', '--in-reply-to', '--priority', '--kind', '--thread', '--job', '--body-kind', '--result', '--since', '--before', '--contains'] as const;
type GroupReadFlag = (typeof GROUP_READ_FLAGS)[number];
/** The printable routing-label bound every bus id/address field shares. */
const GROUP_READ_LABEL = /^[\x21-\x7e]{1,128}$/;

/**
 * Parse the `group read` filter tail into the shared bus page row rule. The
 * room+topic address is the subscription's own scope, so the address-implied
 * filters (`to`, `channel` and the protocol `topic` — a protocol body's topic
 * must equal `--to`, and `group:<room>:<topic>` is never a protocol topic
 * name) are not offered. Every other shared filter can match a row the
 * subscription returns: `group.message`/`group.presence` bodies never carry
 * the body citations, but the same `group:<room>:<topic>` address also holds
 * unified channel posts and raw envelopes whose note/context, work and
 * topic-less protocol bodies do, so `--in-reply-to`, `--kind`, `--thread`, `--job` and
 * `--result` apply the identical `busPageRowMatch` fields `comms bus read`
 * offers. `--body-kind` stays the discriminator separating `group.message`
 * payloads from `group.presence` heartbeats; `--from`/`--exclude-from`
 * resolve through the same identity registry every bus read's sender filter
 * uses, and `--with` names the peer half of the room exchange — resolved
 * through the same registry by the exchange read, since a subscription has
 * no `to` anchor for the pairwise `to`↔peer rule. Returns null on any
 * invalid value — a malformed filter is an argument error, never a widened
 * page.
 */
function parseGroupReadFilters(args: string[], options: BusInboxOptions): { match: (row: BusInboxReceipt) => boolean; withPeer?: string } | null {
  const values = new Map<GroupReadFlag, string>();
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    const inline = /^--(from|exclude-from|with|id|in-reply-to|priority|kind|thread|job|body-kind|result|since|before|contains)=(.*)$/s.exec(token);
    const key = (inline ? `--${inline[1]}` : token) as GroupReadFlag;
    if (!(GROUP_READ_FLAGS as readonly string[]).includes(key) || values.has(key)) return null;
    const value = inline ? inline[2] : args[++i];
    if (value === undefined || value === '' || (!inline && value.startsWith('--'))) return null;
    values.set(key, value);
  }
  const refs: BusPageAddressRefs = {};
  const filters: BusPageFilters = {};
  const from = values.get('--from'), excludeFrom = values.get('--exclude-from'), withPeer = values.get('--with');
  for (const value of [from, excludeFrom, withPeer]) {
    if (value !== undefined && !validateBusEnvelope({ id: value, from: value, to: value, priority: 'P3', ttl: 1, body: null }).ok) return null;
  }
  if (from !== undefined) refs.from = from;
  if (excludeFrom !== undefined) refs.excludeFrom = excludeFrom;
  const id = values.get('--id');
  if (id !== undefined) {
    if (!GROUP_READ_LABEL.test(id)) return null;
    filters.id = id;
  }
  const inReplyTo = values.get('--in-reply-to');
  if (inReplyTo !== undefined) {
    if (!GROUP_READ_LABEL.test(inReplyTo)) return null;
    filters.inReplyTo = inReplyTo;
  }
  const priority = values.get('--priority');
  if (priority !== undefined) {
    if (!(BUS_PRIORITIES as readonly string[]).includes(priority)) return null;
    filters.priority = priority as BusPriority;
  }
  const kind = values.get('--kind');
  if (kind !== undefined) {
    if (!(BUS_PROTOCOL_KINDS as readonly string[]).includes(kind)) return null;
    filters.kind = kind as BusPageFilters['kind'];
  }
  const thread = values.get('--thread');
  if (thread !== undefined) {
    if (!GROUP_READ_LABEL.test(thread)) return null;
    filters.thread = thread;
  }
  const job = values.get('--job');
  if (job !== undefined) {
    if (!GROUP_READ_LABEL.test(job)) return null;
    filters.job = job;
  }
  const bodyKind = values.get('--body-kind');
  if (bodyKind !== undefined) {
    if (!GROUP_READ_LABEL.test(bodyKind)) return null;
    filters.bodyKind = bodyKind;
  }
  const result = values.get('--result');
  if (result !== undefined) {
    if (!(WORK_RESULT_OUTCOMES as readonly string[]).includes(result)) return null;
    filters.result = result as BusPageFilters['result'];
  }
  const now = (options.now ?? Date.now)();
  for (const flag of ['--since', '--before'] as const) {
    const raw = values.get(flag);
    if (raw === undefined) continue;
    const resolved = parseSince(raw, now);
    if (resolved === null || !Number.isSafeInteger(resolved) || resolved < 0) return null;
    filters[flag === '--since' ? 'since' : 'before'] = resolved;
  }
  const contains = values.get('--contains');
  if (contains !== undefined) {
    const needle = busReadContains(contains);
    if (needle === null || needle === undefined) return null;
    filters.contains = needle;
  }
  const bare = Object.keys(refs).length === 0 && Object.values(filters).every(value => value === undefined);
  const matchers: BusPageMatchers = bare ? {} : busPageAddressMatchers(refs, { root: options.root });
  const match = bare ? () => true : (row: BusInboxReceipt) => busPageRowMatch(row, filters, matchers);
  return { match, ...(withPeer === undefined ? {} : { withPeer }) };
}

/**
 * Pull the `--frame <cli>` and `--matched` page options out of a `group read`
 * flag tail. `--frame` takes the same `--frame <cli>`/`--frame=<cli>`
 * spellings and the same BUS_CLIS vocabulary `read --frame` validates;
 * `--matched` is the bare no-value flag `read --matched` takes, reporting the
 * room+topic subscription's true filtered total through `countGroupMatches`.
 * Every other token stays for the shared page-filter parser. Returns null on
 * a missing, repeated or unknown value — an argument error, never a widened
 * page. The options are only legal after the positional cursor, inside this
 * tail; `group read <room> <topic> --frame …` keeps failing the cursor rule.
 */
function takeGroupReadOptions(args: string[]): { frame?: BusCli; matched: boolean; rest: string[] } | null {
  const rest: string[] = [];
  let frame: BusCli | undefined, matched = false;
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    const inline = /^--frame=(.*)$/s.exec(token);
    if (inline === null && token !== '--frame' && token !== '--matched') { rest.push(token); continue; }
    if (token === '--matched') {
      if (matched) return null;
      matched = true;
      continue;
    }
    if (frame !== undefined) return null;
    const value = inline ? inline[1] : args[++i];
    if (value === undefined || value === '' || (inline === null && value.startsWith('--'))) return null;
    if (!(BUS_CLIS as readonly string[]).includes(value)) return null;
    frame = value as BusCli;
  }
  return { frame, matched, rest };
}

async function groupCommand(args: string[], options: BusInboxOptions, deps: CommsBusDependencies): Promise<number> {
  const [verb, room, topic, ...rest] = args;
  let result: { status: string; reason?: string; framed?: string; matched?: number | null; matchedSkipped?: number | null } = { status: 'invalid' };
  if (room && topic) {
    if (verb === 'read' && rest.length >= 1 && /^(0|[1-9][0-9]*)$/.test(rest[0]!)) {
      const tail = takeGroupReadOptions(rest.slice(1));
      const parsed = tail === null ? null : parseGroupReadFilters(tail.rest, options);
      const page = parsed === null ? { status: 'invalid' as const }
        : parsed.withPeer === undefined
          ? subscribeGroup(room, topic, Number(rest[0]), 100, options, parsed.match)
          : subscribeGroupExchange(room, topic, parsed.withPeer, Number(rest[0]), 100, options, parsed.match);
      result = tail?.frame !== undefined && page.status === 'ok'
        ? { ...page, framed: frameCommsBusRead(tail.frame, page.messages) }
        : page;
      // --matched reports the room+topic subscription's true filtered total —
      // the same count comms bus read --matched adds, scoped to this address —
      // without touching the page: nextCursor still resumes the scan and an
      // unprovable count reports null, never an invented 0. matchedSkipped is
      // the damaged-row coverage the count's own page walk proved — the same
      // store-wide figure the page's skipped reports, kept honest when the
      // count scan saw damage the shown page's scan did not.
      if (tail?.matched === true && page.status === 'ok' && parsed !== null) {
        const count = parsed.withPeer === undefined
          ? countGroupMatches(room, topic, Number(rest[0]), parsed.match, options)
          : countGroupExchangeMatches(room, topic, parsed.withPeer, Number(rest[0]), parsed.match, options);
        result = { ...result, matched: count.status === 'ok' ? count.matched : null,
          matchedSkipped: count.status === 'ok' ? count.skipped ?? null : null };
      }
    } else if (verb === 'presence') {
      // presence takes one optional --member <label> filter; every other
      // spelling — a bare positional, a valued or repeated --member, any
      // other flag — is an argument error, never a silently ignored option.
      let member: string | undefined, memberBad = false;
      for (let i = 0; i < rest.length; i++) {
        const token = rest[i]!;
        const inline = /^--member=(.*)$/s.exec(token);
        if (token !== '--member' && inline === null) { memberBad = true; break; }
        if (member !== undefined) { memberBad = true; break; }
        const value = inline !== null ? inline[1]! : rest[++i];
        // The same value rule parseGroupReadFilters applies: empty is missing,
        // and a separate-token value that itself starts with '--' is a flag,
        // never a member label.
        if (value === undefined || value === '' || (inline === null && value.startsWith('--')) ||
            !validateBusEnvelope({ id: value, from: value, to: value, priority: 'P3', ttl: 1, body: null }).ok) {
          memberBad = true; break;
        }
        member = value;
      }
      result = memberBad ? { status: 'invalid' }
        : groupPresence(room, topic, options,
          member === undefined ? undefined
            : busPageAddressMatchers({ from: member }, { root: options.root }).from);
    } else if (verb === 'heartbeat' && rest.length === 3 && (rest[2] === 'online' || rest[2] === 'offline')) {
      result = sendGateRefusal() ?? publishGroupPresence({ room, topic, id: rest[0]!, member: rest[1]!, state: rest[2] }, options);
    } else if (verb === 'publish' && rest.length === 4 && /^[1-9][0-9]*$/.test(rest[2]!)) {
      const refusal = sendGateRefusal();
      if (refusal !== null) result = refusal;
      else {
        try { result = publishGroupMessage({ room, topic, id: rest[0]!, from: rest[1]!, ttl: Number(rest[2]), body: JSON.parse(rest[3]!) }, options); } catch { /* invalid JSON */ }
      }
    }
  }
  await deliver(JSON.stringify(result), deps);
  return busStatusExitCode(result.status);
}

export async function cmdCommsBus(args: string[], options: BusInboxOptions = {}, deps: CommsBusDependencies = {}): Promise<number> {
  if (args.length === 0 || args.length === 1 && ['--help', '-h'].includes(args[0]!) ||
    args.length === 2 && ['post', 'post-batch', 'read', 'watch', 'status', 'peers', 'next', 'claim'].includes(args[0]!) && ['--help', '-h'].includes(args[1]!)) {
    console.log(HELP); return 0;
  }
  if (args[0] === 'group') return groupCommand(args.slice(1), options, deps);
  if (args[0] === 'post-batch') return postBatch(args.slice(1), options, deps);
  if (args[0] === 'next' || args[0] === 'claim') return cmdCommsBusClaim(args[0], args.slice(1), options.root);
  const [verb, ...rest] = args, values = new Map<string, string>();
  const invalid = (): number => { console.log(JSON.stringify({ status: 'invalid' })); return 2; };
  if (verb === 'status') {
    if (rest.length !== 0) return invalid();
    const inspection = inspectBusInbox(options);
    console.log(JSON.stringify(inspection));
    return inspection.source === 'unavailable' ? 1 : 0;
  }
  if (verb === 'peers') return peers(rest, deps);
  if (verb !== 'post' && verb !== 'read' && verb !== 'watch') return invalid();
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!, inline = /^(--id|--in-reply-to|--reply-to|--to|--from|--exclude-from|--with|--text|--contains)=(.*)$/s.exec(token);
    const key = inline?.[1] ?? token;
    const label = key === '--id' || key === '--in-reply-to' || key === '--reply-to' || key === '--to' || key === '--from' || key === '--exclude-from' || key === '--with' || key === '--text' || key === '--contains';
    const flags = verb === 'post' ? ['--file', '--reply-to', '--id', '--from', '--text', '--ttl-ms'] : verb === 'watch' ? ['--checkpoint', '--after', '--limit', '--interval-ms', '--max-pages', '--timeout-ms', '--until-reply', '--id', '--in-reply-to', '--to', '--from', '--exclude-from', '--with', '--priority', '--kind', '--topic', '--group-topic', '--thread', '--job', '--channel', '--body-kind', '--result', '--since', '--before', '--contains'] : ['--checkpoint', '--after', '--limit', '--matched', '--id', '--in-reply-to', '--to', '--from', '--exclude-from', '--with', '--priority', '--kind', '--topic', '--group-topic', '--thread', '--job', '--channel', '--body-kind', '--result', '--since', '--before', '--contains', '--frame'];
    const label = key === '--id' || key === '--in-reply-to' || key === '--reply-to' || key === '--to' || key === '--from' || key === '--exclude-from' || key === '--text' || key === '--contains';
    const flags = verb === 'post' ? ['--file', '--reply-to', '--id', '--from', '--text', '--ttl-ms'] : verb === 'watch' ? ['--checkpoint', '--after', '--limit', '--interval-ms', '--max-pages', '--timeout-ms', '--until-reply', '--id', '--in-reply-to', '--to', '--from', '--exclude-from', '--priority', '--kind', '--topic', '--thread', '--job', '--channel', '--since', '--before', '--contains', '--result'] : ['--checkpoint', '--after', '--limit', '--id', '--in-reply-to', '--to', '--from', '--exclude-from', '--priority', '--kind', '--topic', '--thread', '--job', '--channel', '--since', '--before', '--contains', '--result'];
    const flags = verb === 'post' ? ['--file', '--reply-to', '--id', '--from', '--text', '--ttl-ms'] : verb === 'watch' ? ['--checkpoint', '--after', '--limit', '--interval-ms', '--max-pages', '--timeout-ms', '--until-reply', '--id', '--in-reply-to', '--to', '--from', '--exclude-from', '--priority', '--kind', '--topic', '--body-kind', '--result', '--thread', '--job', '--channel', '--since', '--before', '--contains'] : ['--checkpoint', '--after', '--limit', '--id', '--in-reply-to', '--to', '--from', '--exclude-from', '--priority', '--kind', '--topic', '--body-kind', '--result', '--thread', '--job', '--channel', '--since', '--before', '--contains'];
    const flags = verb === 'post' ? ['--file', '--reply-to', '--id', '--from', '--text', '--ttl-ms'] : verb === 'watch' ? ['--checkpoint', '--after', '--limit', '--interval-ms', '--max-pages', '--timeout-ms', '--until-reply', '--id', '--in-reply-to', '--to', '--from', '--exclude-from', '--priority', '--kind', '--topic', '--thread', '--job', '--channel', '--body-kind', '--result', '--since', '--before', '--contains'] : ['--checkpoint', '--after', '--limit', '--id', '--in-reply-to', '--to', '--from', '--exclude-from', '--priority', '--kind', '--topic', '--thread', '--job', '--channel', '--body-kind', '--result', '--since', '--before', '--contains'];
    if (!flags.includes(key) || values.has(key)) return invalid();
    if (key === '--until-reply' || key === '--matched') { values.set(key, 'true'); continue; }
    const value = inline ? inline[2] : rest[++i];
    if (!value || (label ? !inline && (flags.includes(value) || /^(--id|--in-reply-to|--reply-to|--to|--from|--exclude-from|--with|--text|--contains)=/.test(value)) : value.startsWith('-') && !(verb === 'post' && key === '--file' && value === '-'))) return invalid();
    values.set(key, value);
  }
  if (verb === 'post' && (values.has('--file') ? values.size !== 1 : !['--reply-to', '--id', '--from', '--text'].every(key => values.has(key)))) return invalid();
  for (const key of ['--after', '--limit', '--interval-ms', '--max-pages', '--timeout-ms', '--ttl-ms']) {
    const value = values.get(key);
    if (value !== undefined && (!/^(0|[1-9][0-9]*)$/.test(value) || !Number.isSafeInteger(Number(value)))) return invalid();
  }
  const filters: BusFilters = { id: values.get('--id'), inReplyTo: values.get('--in-reply-to'), to: values.get('--to'), from: values.get('--from'), excludeFrom: values.get('--exclude-from'), with: values.get('--with'), priority: values.get('--priority'), kind: values.get('--kind'), topic: values.get('--topic'), groupTopic: values.get('--group-topic'), thread: values.get('--thread'), job: values.get('--job'), channel: values.get('--channel'), bodyKind: values.get('--body-kind'), result: values.get('--result'), since: values.get('--since'), before: values.get('--before'), contains: values.get('--contains') };
  const filters = { id: values.get('--id'), inReplyTo: values.get('--in-reply-to'), to: values.get('--to'), from: values.get('--from'), excludeFrom: values.get('--exclude-from'), priority: values.get('--priority'), kind: values.get('--kind'), topic: values.get('--topic'), thread: values.get('--thread'), job: values.get('--job'), channel: values.get('--channel'), since: values.get('--since'), before: values.get('--before'), contains: values.get('--contains'), result: values.get('--result') };
  const filters = { id: values.get('--id'), inReplyTo: values.get('--in-reply-to'), to: values.get('--to'), from: values.get('--from'), excludeFrom: values.get('--exclude-from'), priority: values.get('--priority'), kind: values.get('--kind'), topic: values.get('--topic'), bodyKind: values.get('--body-kind'), result: values.get('--result'), thread: values.get('--thread'), job: values.get('--job'), channel: values.get('--channel'), since: values.get('--since'), before: values.get('--before'), contains: values.get('--contains') };
  const filters = { id: values.get('--id'), inReplyTo: values.get('--in-reply-to'), to: values.get('--to'), from: values.get('--from'), excludeFrom: values.get('--exclude-from'), priority: values.get('--priority'), kind: values.get('--kind'), topic: values.get('--topic'), thread: values.get('--thread'), job: values.get('--job'), channel: values.get('--channel'), bodyKind: values.get('--body-kind'), result: values.get('--result') as WorkResultOutcome | undefined, since: values.get('--since'), before: values.get('--before'), contains: values.get('--contains') };
  if (filters.priority !== undefined && !BUS_PRIORITIES.includes(filters.priority as BusPriority)) return invalid();
  if (filters.kind !== undefined && !(BUS_PROTOCOL_KINDS as readonly string[]).includes(filters.kind)) return invalid();
  if (filters.result !== undefined && !(WORK_RESULT_OUTCOMES as readonly string[]).includes(filters.result)) return invalid();
  if (filters.topic !== undefined && !isTopicPattern(filters.topic)) return invalid();
  if (filters.bodyKind !== undefined && !/^[\x21-\x7e]{1,128}$/.test(filters.bodyKind)) return invalid();
  if (filters.result !== undefined && !(WORK_RESULT_OUTCOMES as readonly string[]).includes(filters.result)) return invalid();
  if (filters.thread !== undefined && !/^[\x21-\x7e]{1,128}$/.test(filters.thread)) return invalid();
  if (filters.job !== undefined && !/^[\x21-\x7e]{1,128}$/.test(filters.job)) return invalid();
  if (filters.bodyKind !== undefined && !/^[\x21-\x7e]{1,128}$/.test(filters.bodyKind)) return invalid();
  if (filters.result !== undefined && !(WORK_RESULT_OUTCOMES as readonly string[]).includes(filters.result)) return invalid();
  if (filters.channel !== undefined && !agentChannelNameSchema.safeParse(filters.channel).success) return invalid();
  if (filters.groupTopic !== undefined && !agentChannelNameSchema.safeParse(filters.groupTopic).success) return invalid();
  if (filters.bodyKind !== undefined && !/^[\x21-\x7e]{1,128}$/.test(filters.bodyKind)) return invalid();
  if (filters.result !== undefined && !(WORK_RESULT_OUTCOMES as readonly string[]).includes(filters.result)) return invalid();
  const containsNeedle = busReadContains(filters.contains);
  if (containsNeedle === null) return invalid();
  const sinceMs = filters.since === undefined ? undefined : parseSince(filters.since, (options.now ?? Date.now)());
  if (sinceMs !== undefined && (sinceMs === null || !Number.isSafeInteger(sinceMs) || sinceMs < 0)) return invalid();
  const beforeMs = filters.before === undefined ? undefined : parseSince(filters.before, (options.now ?? Date.now)());
  if (beforeMs !== undefined && (beforeMs === null || !Number.isSafeInteger(beforeMs) || beforeMs < 0)) return invalid();
  for (const label of [filters.id, filters.inReplyTo, filters.to, filters.from, filters.excludeFrom, filters.with]) {
    if (label !== undefined && !validateBusEnvelope({ id: label, from: label, to: label, priority: 'P3', ttl: 1, body: null }).ok) return invalid();
  }
  // `with` names the peer half of the `to`↔peer exchange; with no `to`
  // anchor there is no exchange for it to bind — the same refusal
  // `fleet bus-follow --with` and `phm messages --with` apply.
  if (filters.with !== undefined && filters.to === undefined) return invalid();
  // The read/watch row rule is the shared bus page filter set every raw-page
  // consumer applies — fleet_bus_inbox, the verse agent-bus API and group
  // read already run it; this resolves the argv spellings into the same
  // BusPageFilters/BusPageMatchers once so a page can never disagree about
  // what a filter keeps. Address refs resolve through the same registry rule.
  const pageFilters: BusPageFilters = {
    id: filters.id, inReplyTo: filters.inReplyTo,
    priority: filters.priority as BusPageFilters['priority'],
    kind: filters.kind as BusPageFilters['kind'],
    topic: filters.topic, thread: filters.thread, job: filters.job,
    channel: filters.channel, groupTopic: filters.groupTopic, bodyKind: filters.bodyKind,
    result: filters.result as BusPageFilters['result'],
    since: sinceMs, before: beforeMs, contains: containsNeedle,
  };
  const pageMatchers = busPageAddressMatchers(
    { to: filters.to, from: filters.from, excludeFrom: filters.excludeFrom, with: filters.with }, { root: options.root });
  const frame = values.get('--frame');
  if (frame !== undefined && !(BUS_CLIS as readonly string[]).includes(frame)) return invalid();
  if (values.has('--checkpoint') && values.has('--after')) return invalid();
  let after = Number(values.get('--after') ?? 0);
  const limit = Number(values.get('--limit') ?? 50);
  if (limit < 1 || limit > 100) return invalid();
  let checkpoint: ReturnType<typeof openBusCheckpoint> | undefined;
  try {
    if (values.has('--checkpoint')) {
      checkpoint = openBusCheckpoint(values.get('--checkpoint')!, filters);
      after = checkpoint.cursor;
    }
    if (verb === 'watch') {
      const interval = Number(values.get('--interval-ms') ?? 1000);
      if (interval < 100 || interval > 60000) return invalid();
      const maxPages = values.has('--max-pages') ? Number(values.get('--max-pages')) : undefined;
      if (maxPages !== undefined && (maxPages < 1 || maxPages > 10000)) return invalid();
      const timeout = values.has('--timeout-ms') ? Number(values.get('--timeout-ms')) : undefined;
      if (timeout !== undefined && (timeout < 1 || timeout > 3600000)) return invalid();
      const untilReply = values.has('--until-reply');
      if (untilReply && (filters.inReplyTo === undefined || timeout === undefined || maxPages !== undefined)) return invalid();
      return await watch(after, limit, interval, maxPages, timeout, pageFilters, pageMatchers, options, deps, checkpoint, untilReply);
    }
    let result;
    if (verb === 'post') {
      const refusal = sendGateRefusal();
      if (refusal !== null) {
        result = refusal;
      } else if (!values.has('--file')) {
        result = composeReply(values, options, deps);
      } else {
        const input = values.get('--file')!;
        let text: string | null;
        if (input === '-') text = await readStdin(deps.stdin ?? process.stdin);
        else {
          const file = resolve(input);
          const read = readStableRegularFile(file, { anchorPath: dirname(file), maxFileBytes: MAX_BUS_ENVELOPE_BYTES, remainingBytes: MAX_BUS_ENVELOPE_BYTES });
          text = read.ok ? read.text : null;
        }
        const parsed = text === null ? null : parseBusEnvelope(text);
        result = parsed?.ok ? appendBusInbox(parsed.value, options) : { status: 'invalid' };
      }
    } else {
      result = filterBusInboxPage((deps.list ?? scanBusInboxPage)(after, limit, options), pageFilters, pageMatchers);
      if (verb === 'read' && values.has('--matched') && result.status === 'ok') {
        const count = countBusPageMatches(after, pageFilters, pageMatchers,
          { list: deps.list ?? scanBusInboxPage, root: options.root, now: options.now });
        // matchedSkipped is the damaged-row coverage the count's own page
        // walk proved — a separate scan from the shown page's, so it can
        // differ from the page's skipped under churn; null when the count
        // cannot prove coverage, never an invented 0.
        result = { ...result, matched: count.status === 'ok' ? count.matched : null,
          matchedSkipped: count.status === 'ok' ? count.skipped ?? null : null };
      }
    }
    if (verb === 'read' && frame !== undefined && result.status === 'ok' && Array.isArray(result.messages)) {
      result = { ...result, framed: frameCommsBusRead(frame as BusCli, result.messages) };
    }
    await deliver(JSON.stringify(result), deps, checkpoint);
    if (result.status === 'ok' && verb === 'read') checkpoint?.save((result as BusInboxPage & { status: 'ok' }).nextCursor);
    return busStatusExitCode(result.status);
  } catch (error) {
    if (!values.has('--checkpoint')) throw error;
    console.error(`bus checkpoint: ${error instanceof Error ? error.message : 'delivery or persistence failed'}`);
    return 1;
  } finally { checkpoint?.close(); }
}
