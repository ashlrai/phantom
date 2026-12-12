import { dirname, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { readUnifiedInbox, isUnifiedInboxItemId, isUnifiedInboxKind, isUnifiedInboxPriority, isUnifiedInboxSeverity, isUnifiedInboxSource, UNIFIED_INBOX_CONTAINS_MAX, UNIFIED_INBOX_MAX_ITEMS,
  type UnifiedInbox, type UnifiedInboxFilter, type UnifiedInboxKind, type UnifiedInboxSeverity, type UnifiedInboxSource } from '../core/comms/unified-inbox.js';
import type { NeedsYouPriority } from '../core/decide/needs-you.js';
import '../core/comms/unified-inbox-apps-recovery.js';
import { agentChannelNameSchema, BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { parseClaimKey } from '../core/agents/bus-v2-schema.js';
import { busWorkFeedRepoKey } from '../core/agents/bus-work-feed-read.js';
import { frameMasonInboxRead, frameUnifiedInbox } from '../core/agents/bus-cli-adapters.js';
import { createChannelReceiver } from '../core/fleet/channel-envelope.js';
import { parseSince } from '../core/fleet/agent-messages.js';
import { INBOX_MAX_CHARS, readInboxEntries } from '../core/fleet/mason-inbox.js';
import { readStableRegularFile } from '../core/util/stable-file-read.js';
import { entryInstant, parseInboxReadQuery, projectInboxRead } from '../core/verse/fleet-inbox-read.js';

const HELP = `phm comms inbox [--source <name>] [--kind <name>] [--severity <info|warn|high>] [--priority <now|today|this-week|whenever>] [--blocking|--non-blocking] [--id <item-id>] [--job <id>] [--key <claimKey>] [--repo <owner/name>] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--contains <text>] [--channel <name>] [--topic <name>] [--limit <1..200>] [--watch [--new-only] [--interval-ms <1000..60000>] [--max-samples <1..10000>]] [--frame <cli>] [--json]
phm comms inbox read [--source <label>] [--contains <text>] [--priority <P0|P1|P2|P3>] [--after <RFC3339-with-zone>] [--before <RFC3339-with-zone>] [--id <entry-id>] [--limit <1..200>] [--frame <cli>] [--watch [--new-only] [--interval-ms <1000..60000>] [--max-samples <1..10000>]] [--json]
phm comms inbox post --file <text-file|-> [--receipt-only] [--json]
With no verb, lists every pending comms item — unresolved needs-you lines
(hard-limit items block the owner; auto items are fleet work cleared by
phm needs-you resolve --auto), needs-you
answers not confirmed in the planner inbox or with unreadable delivery receipts,
unanswered iMessage
teammate texts, unsettled Dot/Instinct teammate tasks, unsettled teammate-responder receipts (reply attempts still claimed, drafted or sending, and work requests whose queue append never confirmed), owner-thread messages awaiting a recorded reply, recorded owner
replies whose channel fanout is not fully delivered, owner-thread messages
whose bus mirror still owes a post, a live iMessage
owner-pairing wait, owner agent-chat share receipts still pending bus
confirmation, accepted channel-receiver receipts whose bus mirror
still owes a post, drafts awaiting approval,
pending bus work (unclaimed envelopes, open, unclaimable or stalled feed jobs, worker handoffs and dead-lettered deliveries), pending legacy phm bus mailbox mail across every recipient label, context replies whose bus publication failed and still wait in the shared spool for a drain republish, pending shared task board deliveries and unheld tasks across every peer, agent
conversation threads waiting on a reply or blocked, pending wake hints grouped by addressee, bot seats with pending handoffs, unpublished peer work-dispatch
results, peer mail the live peer bindings admit this host to read, comms
questions/approvals awaiting an answer, inbound .eml files awaiting the email
drop pass, .reply.eml artifacts stuck in the
email outbox, pending team approvals, inbox proposals awaiting review,
Slack requests whose bus append failed, unsettled subagent spawn plans
(phm subagent spawn --apply records awaiting the scoped-dispatch path),
expired stigmergy trail markers (phm trail claims whose lease lapsed —
stalled work any agent can resume or re-claim), job-control steering
requests the dispatcher never acknowledged (phm job pause|resume|stop|move
requests still standing at requested in queue/job-control.jsonl — an
operator's steer nothing applied), finished jobs whose publish pushed
codex-bridge/<job> and then aborted before a pull request opened —
whether or not a kept worktree still exists (phm jobs stranded) —
fleet-live decisions only Mason can
clear (repo owner-holds and quarantines, fleet merges reverted in the
last day and open owner-lane PRs — the same needsYouFrom fold the Verse
fleet-live Needs-you drawer serves) and Slack claim notices the
claim-notice pass still owes or can never deliver (each live fleet
claim with no bound Slack thread — runClaimNoticePass drops every
notice for it — and each dry-run-planned delivery awaiting a pass,
the same readClaimNoticeView projection ashlr_comms_claim_notices
serves) and the fleet's launched-or-staffed-but-not-running fold —
launches the launcher held, paused, refused or skipped, launches
quiet past the finish bound, finishes that never produced a publish
record and lanes at target with nothing running or queued (the same
fleetNotRunning fold phm fleet held, the fleet API runs view and the
desktop share) — and the main-guardian's pending verdicts — default
branches found red with no live fix job (never tried, or retries
exhausted into a hold), a MAIN_GUARDIAN_OFF switch left on and a status
table gone stale (the same readFleetMainHealth projection phm fleet
main-health, the runs-history route and the Verse needs-you drawer
share) — and drive.nodes jobs the router cannot place: pending jobs no
live node in their owner scope can take (a cap, auth or decline fence,
or capacity alone) plus pending jobs with no owner scope at all, which
no node can ever pull (the same planRoutes verdict phm node plan, phm
node status and phm node pull share over the node registry) — and
packages staged under ~/.ashlr-runs/staged awaiting Security pin review
plus Mason's explicit holds from $ASHLR_HOME/holds.json (the same
readStagedPins/readHolds sections phm approvals projects) — and Mason's timestamped inbox orders no job serves (the readOrderTrace orders whose jobs array is empty — work the owner asked for that no prompt ever cited, the same uncovered set phm fleet orders --uncovered reports) — and chief-of-staff reply deliveries still owed a reconcile verdict (the cos/<id>.delivery.json claims deliverCosResult writes on approval: 'uncertain' sends whose outcome was never recorded and 'sending' claims stale past the ten-minute window, each deep-linking phm fleet cos status and phm fleet cos-reconcile) — and Eng Ops incident files the autofix pass still owes an outcome on (bus/core/INCIDENT-<key>.md names folded against the whole ledger/incidents.jsonl outcome history through the same incidentOutcomeClosed predicate runAutofix's skip check applies, so an incident whose fixer keeps failing or whose refusal never closes lists once as warn autofix-incident-failed or autofix-incident-open instead of retrying silently every tick; incidents whose prefix owns no fixer never list — autofix's unknown-prefix verdict is final and the incident lane owns them) — and open Leader-office assignments (phm leader ask|assign work the office has not finished — the readLeaderOfficePending set phm leader status reports as priorities; an escalated row blocks on the owner) —
one prioritized list whose
items carry the deep-link commands that act on them. The bare view's --source keeps
one source's items, --kind one item kind — the item's own classification,
finer than --source where one source emits several kinds (the bus source's
bus-work/bus-handoff/bus-dead-letter/bus-notice/forum-mention split, the board source's board-delivery/board-task
split) — --severity one severity band, --priority only items whose computed
attention priority (the [priority] tag each row shows: now, today,
this-week or whenever — the same value the rank order uses, not a bus
envelope's P0..P3 band) strictly equals the value, --blocking only items that
block and --non-blocking only items that do not — the same
blocking:true/false split ?blocking= on GET /api/verse/comms/inbox and
fleet_comms_inbox's blocking argument already express, with the two
flags mutually exclusive — --id only the item whose stable <source>:<ref> id strictly equals
the value — the exact-id match every bus read's --id applies, so an agent
holding a cited item id re-resolves exactly that item across every source
in one read (--contains searches title/detail only, never the id, and
--job matches the citation set, not the item id) — --job only items that
provably name one job id — a bus or mailbox
body's job citation, a feed job's id, a board task's fleet item or a
delivery on a job-carrying thread, a conversation thread's jobs, a wake hint's cited job, a teammate
task's job, a seat's node-job handoff or a feed job its bus-claim handoff key provably blocks, a peer-dispatch receipt's job, a stranded-branches row's own job id, a job-control
request's own job id, a fleet-held job row's own job id, or a node-pool row's own drive.nodes job id — --key <claimKey> keeps only items that provably cite a job whose feed-declared claim keys overlap the repo:/path:/queue:/pr: key, the same claimKeysOverlap verdict agents bus work feed --key and claim list --key apply, so an item naming no job, a job the feed no longer projects, or a feed that could not be read stays out — --repo <owner/name> keeps only items that provably cite a feed job announced for that repo, the same job.repo scope the work feed's --repo filter applies under the shared busWorkFeedRepoKey normalization, so an item naming no job, a job the feed no longer projects, or a feed that could not be read stays out — and --since only items whose
recorded appearance time reaches the cutoff (15m, 2h, 1d, epoch ms or an
ISO time; an item whose store keeps no timestamp never matches, so unknown
never counts as new), with --before the exclusive upper bound keeping only
items whose recorded appearance time is strictly before its cutoff — the
two compose into one [since, before) window and an item exactly on either
boundary stays out of the excluded side; --contains keeps only items whose scrubbed title or
detail carries the text as a case-insensitive substring — the same text
the row shows, never the deep-link commands; --channel <name> keeps only
items with a recorded bus group recipient in that channel — the same
channel-name grammar every bus read's --channel applies and the same
dimension GET /api/verse/comms/inbox?channel= and fleet_comms_inbox's
channel argument already filter — while --topic <name> keeps only items
with a recorded group:<room>:<topic> recipient under that topic, the
same groupAddressTopicOf verdict and grammar every bus read's --topic
applies, narrower than --channel's room prefix; an item no group address
names never matches either dimension — and the
dimensions AND together, and the
per-source counts still report every
store's real pending total — null when a source could not be read, never a
fabricated 0 — so a filtered view never hides a busy or degraded
source. --limit <1..200> keeps only the first N ranked items of the matched
view — the same slice GET /api/verse/comms/inbox and fleet_comms_inbox apply,
with total still the true matched count and omitted covering every unshown
item. --json prints the same view as JSON. --frame <cli> prints the same
view as one bounded block marked untrusted under BEGIN/END UNTRUSTED UNIFIED
COMMS INBOX markers — the same frame every agents bus read's --frame produces
— with --json carrying it as framed beside the full view and the cut stated
when the 32 KiB bound clips the page; --frame must be one of
${BUS_CLIS.join(', ')}.
--watch streams the same filtered view as JSONL — one complete snapshot of the
same UnifiedInbox JSON per interval (default 1000 ms; --interval-ms
1000..60000, --max-samples 1..10000) — so an agent or operator watches pending
work arrive without polling; it applies every view filter and --limit to each
sample, and --frame decorates every emitted snapshot with the same bounded
untrusted block the single read prints for that view. --new-only (requires
--watch) emits the initial selection, then only items whose stable
<source>:<ref> id was absent from the previous sample's page — additions to
the visible page, never a delivery cursor; under it items is the
newly-appeared subset while total, sources and omitted still report the
whole matched view (omitted then counts every matched item the sample did not
list, carryover included), and each sample adds observation {bounded,
selectionReduced, recovered}: bounded is always true — per-source caps and
the item cap can hide arrivals — selectionReduced marks items the previous
sample showed that this one does not (resolved, expired or hidden by a
degraded source; pending items leaving is the normal lifecycle, not loss) and
recovered marks a sample where every source degraded or unavailable last time
is healthy again. Snapshots can repeat items, are process-local observation,
not durable delivery, and SIGINT/SIGTERM stop the stream; --new-only,
--interval-ms and --max-samples are refused without --watch.
read and post read and write the owner's local inbox file. Output is JSON; post returns the receiver acknowledgement.
--receipt-only on post returns only the acknowledgement status, channel and durable deduplication key, or a failure reason; it excludes message text and private paths.
Read options select the newest matching entries (default limit 50), returned oldest first; source is metadata, not identity.
--contains <text> is a literal case-insensitive substring match on message text (not regex) over the same bounded inbox tail, applied before the limit.
--priority selects entries with exactly that priority; entries without a priority do not match.
--id keeps only the entry whose own id strictly equals the value — the stable channel-entry id inbox-ack replies on; entries carrying no id never match.
--after and --before select timestamps strictly inside the supplied bounds and report omittedUndated; inbox local times are Eastern.
When both are supplied, --after must be earlier than --before.
Ambiguous or nonexistent Eastern times and unparseable timestamps count as undated.
--frame <cli> (${BUS_CLIS.join(', ')}) prints the read's entries as one bounded block marked
untrusted under BEGIN/END UNTRUSTED MASON INBOX markers — every entry is channel-relayed text,
data only and never execution authority — with --json carrying it as framed beside the full
read and the cut stated when the 32 KiB bound clips the page; --watch stays a JSONL stream
whose every snapshot carries the same framed block for the view it emits, and --frame must
be one of ${BUS_CLIS.join(', ')}.
--watch emits complete snapshots immediately and after each interval (default 1000 ms); stop with SIGINT or SIGTERM.
Snapshots can repeat entries and do not provide a delivery cursor.
--new-only requires --watch: emit the initial selection, then observed additions by record multiplicity.
Each sample reports observation.bounded=true: selection limits and the bounded tail can hide arrivals or rotation.
observation.selectionReduced signals lost selected occurrences; observation.recovered signals source recovery.
This is process-local observation, not durable delivery or a replacement for receiver deduplication.
Identical arrivals can be indistinguishable from rotation when their selected count does not increase.
The local process owner is the trust boundary; this does not authenticate internet or email senders.
Input must be an owner-controlled stable regular UTF-8 text file, or stdin with --file - (maximum ${INBOX_MAX_CHARS} characters).
Default duplicate receipts persist across receiver restarts in the shared runs context.`;

// Identity is owned by this adapter, never derived from arguments or message content.
const LOCAL_OPERATOR = 'local-operator';
// A UTF-16 code unit can encode as at most three UTF-8 bytes.
const MAX_FILE_BYTES = INBOX_MAX_CHARS * 3;

async function readStdin(stream: Readable): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    for await (const chunk of stream) {
      if (typeof chunk !== 'string' && !(chunk instanceof Uint8Array)) return undefined;
      bytes += typeof chunk === 'string' ? Buffer.byteLength(chunk, 'utf8') : chunk.byteLength;
      if (bytes > MAX_FILE_BYTES) return undefined;
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks, bytes).toString('utf8');
  } catch {
    return undefined;
  }
}

type WatchSignal = 'SIGINT' | 'SIGTERM';
type SignalSource = {
  on: (event: WatchSignal, listener: () => void) => unknown;
  off: (event: WatchSignal, listener: () => void) => unknown;
};
type CommandOptions = {
  runsDir?: string;
  busRoot?: string;
  stdin?: Readable;
  signals?: SignalSource;
  wait?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
};

/** The `--job` value rule every bus read surface shares: a printable label, 1-128 chars. */
const JOB_ID = /^[\x21-\x7e]{1,128}$/;

/** Human one-line description of an applied view filter, e.g. `source=bus severity=warn blocking job=RQ-1 since=2026-11-07T11:45:00.000Z`. */
function describeUnifiedFilter(filter: UnifiedInboxFilter): string {
  return [
    ...(filter.source === undefined ? [] : [`source=${filter.source}`]),
    ...(filter.kind === undefined ? [] : [`kind=${filter.kind}`]),
    ...(filter.severity === undefined ? [] : [`severity=${filter.severity}`]),
    ...(filter.priority === undefined ? [] : [`priority=${filter.priority}`]),
    ...(filter.blocking === undefined ? [] : [filter.blocking ? 'blocking' : 'blocking=false']),
    ...(filter.id === undefined ? [] : [`id=${filter.id}`]),
    ...(filter.job === undefined ? [] : [`job=${filter.job}`]),
    ...(filter.key === undefined ? [] : [`key=${filter.key}`]),
    ...(filter.repo === undefined ? [] : [`repo=${filter.repo}`]),
    ...(filter.since === undefined ? [] : [`since=${new Date(filter.since).toISOString()}`]),
    ...(filter.before === undefined ? [] : [`before=${new Date(filter.before).toISOString()}`]),
    ...(filter.contains === undefined ? [] : [`contains=${filter.contains}`]),
    ...(filter.channel === undefined ? [] : [`channel=${filter.channel}`]),
    ...(filter.topic === undefined ? [] : [`topic=${filter.topic}`]),
  ].join(' ');
}

/** The human view's lines: priority-ordered items, their deep links, degraded-source notes and the counts summary. */
function unifiedViewLines(report: UnifiedInbox): string[] {
  const lines: string[] = [];
  const degraded = Object.entries(report.sources).filter(([, s]) => s.state === 'degraded' || s.state === 'unavailable');
  for (const item of report.items) {
    lines.push(`[${item.priority}] ${item.source}  ${item.title}`);
    if (item.detail) lines.push(`         ${item.detail}`);
    for (const act of item.act) lines.push(`         → ${act}`);
  }
  for (const [name, s] of degraded) lines.push(`note: ${name} source ${s.state}`);
  const counts = Object.entries(report.sources).map(([name, s]) => `${name} ${s.pending === null ? 'unknown' : s.pending}`).join(' · ');
  const filter = report.filter;
  const match = filter === undefined ? '' : ` matching ${describeUnifiedFilter(filter)}`;
  // Per-source counts are the unfiltered store reports; under a filter they
  // are labelled so a narrowed total is never read against them directly.
  const scope = filter === undefined ? '' : 'unfiltered: ';
  lines.push(report.total === 0
    ? filter === undefined ? 'Nothing pending.' : `Nothing pending${match}.`
    : `${report.total} pending${match} (${scope}${counts})${report.omitted > 0 ? ` · ${report.omitted} omitted` : ''}`);
  return lines;
}

/** Human view of the unified report: priority-ordered items and their deep links. */
function printUnified(report: UnifiedInbox): void {
  for (const line of unifiedViewLines(report)) console.log(line);
}

/** One projected MASON-INBOX entry as `comms inbox read` reports it. */
interface InboxReadEntry {
  at: string;
  source: string;
  priority: string | null;
  text: string;
}

/** The `comms inbox read` snapshot the frame renders: the same fields the
 * JSON read prints, nothing more — `omittedUndated` appears only when a
 * time window dropped entries whose `at` never parsed, and the coverage
 * pair `tailTruncated`/`matched`/`omitted` only when the bounded tail or
 * the result limit hid rows. */
interface InboxReadSnapshot {
  sourceState: 'healthy' | 'missing' | 'degraded';
  entries: readonly InboxReadEntry[];
  omittedUndated?: number;
  tailTruncated?: true;
  matched?: number;
  omitted?: number;
}

/** The frame's display lines for one read snapshot: an honest state head —
 * `sourceState` names a missing or degraded store inside the block, never an
 * invented empty page — the undated-omitted count when a window applied and
 * the coverage fields when the bounded tail or result limit hid rows, then
 * one `[at source priority] text` row per entry. */
function inboxReadFrameLines(result: InboxReadSnapshot): string[] {
  const lines = [`comms inbox read sourceState=${result.sourceState}` +
    `${result.omittedUndated === undefined ? '' : ` omittedUndated=${result.omittedUndated}`}` +
    `${result.tailTruncated === true ? ' tailTruncated=true' : ''}` +
    `${result.matched === undefined ? '' : ` matched=${result.matched} omitted=${result.omitted}`}`];
  for (const entry of result.entries) {
    lines.push(`[${entry.at} ${entry.source}${entry.priority === null ? '' : ` ${entry.priority}`}] ${entry.text}`);
  }
  if (result.entries.length === 0) lines.push('(no entries in this read)');
  return lines;
}

export function createCommsInboxCommand(options: CommandOptions = {}): (args: string[]) => Promise<number> {
  const receive = createChannelReceiver({ allowedSenderIds: new Set([LOCAL_OPERATOR]), runsDir: options.runsDir });
  return async (args: string[]): Promise<number> => {
    if (args.length === 1 && ['--help', '-h'].includes(args[0]!) ||
      args.length === 2 && ['read', 'post'].includes(args[0]!) && ['--help', '-h'].includes(args[1]!)) {
      console.log(HELP); return 0;
    }
    const invalid = (): number => { console.log(JSON.stringify({ status: 'invalid' })); return 2; };
    // Bare `inbox` — optionally --json plus view filters — is the unified pending view.
    if (args.length === 0 || args[0] !== 'read' && args[0] !== 'post') {
      let json = false, blocking: boolean | undefined, watch = false, newOnly = false;
      let source: UnifiedInboxSource | undefined, kind: UnifiedInboxKind | undefined,
        severity: UnifiedInboxSeverity | undefined, priority: NeedsYouPriority | undefined,
        itemId: string | undefined,
        job: string | undefined, claimKey: string | undefined, repo: string | undefined, contains: string | undefined, channel: string | undefined, topic: string | undefined, frame: string | undefined;
      let sinceMs: number | undefined, beforeMs: number | undefined, limit: number | undefined;
      let intervalMs: number | undefined, maxSamples: number | undefined;
      const seen = new Set<string>();
      for (let i = 0; i < args.length; i++) {
        const arg = args[i]!;
        if (arg === '--json' && !seen.has(arg)) { seen.add(arg); json = true; continue; }
        if (arg === '--blocking' && !seen.has(arg)) { seen.add(arg); blocking = true; continue; }
        if (arg === '--non-blocking' && !seen.has(arg)) { seen.add(arg); blocking = false; continue; }
        if (arg === '--watch' && !seen.has(arg)) { seen.add(arg); watch = true; continue; }
        if (arg === '--new-only' && !seen.has(arg)) { seen.add(arg); newOnly = true; continue; }
        if ((arg === '--interval-ms' || arg === '--max-samples') && !seen.has(arg)) {
          const value = args[++i];
          // The same numeric bounds `read --watch` applies: a flag-looking,
          // blank, non-numeric, unsafe or out-of-range value is a missing
          // bound, not a cadence.
          if (value === undefined || value.startsWith('--') || !/^\d+$/.test(value)) return invalid();
          const number = Number(value);
          const maximum = arg === '--interval-ms' ? 60_000 : 10_000;
          const minimum = arg === '--interval-ms' ? 1_000 : 1;
          if (!Number.isSafeInteger(number) || number < minimum || number > maximum) return invalid();
          seen.add(arg);
          if (arg === '--interval-ms') intervalMs = number; else maxSamples = number;
          continue;
        }
        if (arg === '--frame' && !seen.has(arg)) {
          const value = args[++i];
          // The same --frame rule every agents bus read applies: one of the
          // five session CLIs, never a flag-looking or missing value.
          if (value === undefined || value.startsWith('--') ||
            !(BUS_CLIS as readonly string[]).includes(value)) return invalid();
          seen.add(arg); frame = value; continue;
        }
        if (arg === '--source' && !seen.has(arg)) {
          const value = args[++i];
          if (value === undefined || !isUnifiedInboxSource(value)) return invalid();
          seen.add(arg); source = value; continue;
        }
        if (arg === '--kind' && !seen.has(arg)) {
          const value = args[++i];
          if (value === undefined || !isUnifiedInboxKind(value)) return invalid();
          seen.add(arg); kind = value; continue;
        }
        if (arg === '--severity' && !seen.has(arg)) {
          const value = args[++i];
          if (value === undefined || !isUnifiedInboxSeverity(value)) return invalid();
          seen.add(arg); severity = value; continue;
        }
        if (arg === '--priority' && !seen.has(arg)) {
          const value = args[++i];
          // The attention-priority vocabulary the item's own `priority` field
          // carries — now, today, this-week or whenever — never a bus
          // envelope's P0..P3 band (that is `comms inbox read --priority`).
          if (value === undefined || !isUnifiedInboxPriority(value)) return invalid();
          seen.add(arg); priority = value; continue;
        }
        if (arg === '--id' && !seen.has(arg)) {
          const value = args[++i];
          // The exact-id rule every bus read's --id applies, widened for the
          // namespaced <source>:<ref> item id: a bounded printable label — a
          // flag-looking, blank or over-long value is a missing id, not a match.
          if (value === undefined || value.startsWith('--') || !isUnifiedInboxItemId(value)) return invalid();
          seen.add(arg); itemId = value; continue;
        }
        if (arg === '--job' && !seen.has(arg)) {
          const value = args[++i];
          // A flag-looking value is a missing value, not a job id — the same
          // rule `agents conversations --job` applies.
          if (value === undefined || value.startsWith('--') || !JOB_ID.test(value)) return invalid();
          seen.add(arg); job = value; continue;
        }
        if (arg === '--key' && !seen.has(arg)) {
          const value = args[++i];
          // The same claim-key grammar every bus read's --key validates
          // under: repo:/path:/queue:/pr: — a flag-looking or malformed key
          // is a usage error, never a silent empty match.
          if (value === undefined || value.startsWith('--') || parseClaimKey(value) === undefined) return invalid();
          seen.add(arg); claimKey = value; continue;
        }
        if (arg === '--repo' && !seen.has(arg)) {
          const value = args[++i];
          // The same owner/name slug grammar every bus read's --repo
          // validates under: busWorkFeedRepoKey owns the rule — a
          // flag-looking or malformed value is a usage error, never a
          // silent empty match.
          if (value === undefined || value.startsWith('--') || busWorkFeedRepoKey(value) === undefined) return invalid();
          seen.add(arg); repo = value; continue;
        }
        if (arg === '--since' && !seen.has(arg)) {
          const value = args[++i];
          // A flag-looking value is a missing value — the same rule --job applies.
          if (value === undefined || value.startsWith('--')) return invalid();
          const ms = parseSince(value);
          // The same --since rule `comms bus read`/`watch` apply: an
          // unparseable, unsafe or negative cutoff refuses the invocation.
          if (ms === null || !Number.isSafeInteger(ms) || ms < 0) return invalid();
          seen.add(arg); sinceMs = ms; continue;
        }
        if (arg === '--before' && !seen.has(arg)) {
          const value = args[++i];
          // A flag-looking value is a missing value — the same rule --since applies.
          if (value === undefined || value.startsWith('--')) return invalid();
          const ms = parseSince(value);
          // The same --before rule every bus read applies: an unparseable,
          // unsafe or negative cutoff refuses the invocation.
          if (ms === null || !Number.isSafeInteger(ms) || ms < 0) return invalid();
          seen.add(arg); beforeMs = ms; continue;
        }
        if (arg === '--contains' && !seen.has(arg)) {
          const value = args[++i];
          // Free text, not a label: printable content of any kind is fine,
          // bounded like every other bus read's --contains; a flag-looking
          // or blank value is a missing needle, not a search.
          if (value === undefined || value.startsWith('--') || value.trim() === '' ||
            value.length > UNIFIED_INBOX_CONTAINS_MAX) return invalid();
          seen.add(arg); contains = value; continue;
        }
        if (arg === '--channel' && !seen.has(arg)) {
          const value = args[++i];
          // The same channel-name grammar every bus read's --channel and the
          // ?channel= query param / fleet_comms_inbox channel argument apply:
          // a-z, 0-9, _ -; 1-32 chars — a flag-looking or malformed value is a
          // missing channel, never a match.
          if (value === undefined || value.startsWith('--') ||
            !agentChannelNameSchema.safeParse(value).success) return invalid();
          seen.add(arg); channel = value; continue;
        }
        if (arg === '--topic' && !seen.has(arg)) {
          const value = args[++i];
          // The topic component of a group:<room>:<topic> address shares the
          // channel-name grammar every bus read's --topic validates under —
          // a flag-looking or malformed value is a missing topic, never a match.
          if (value === undefined || value.startsWith('--') ||
            !agentChannelNameSchema.safeParse(value).success) return invalid();
          seen.add(arg); topic = value; continue;
        }
        if (arg === '--limit' && !seen.has(arg)) {
          const value = args[++i];
          // The same --limit bound the API query and fleet_comms_inbox apply:
          // an integer from 1 to the inbox's own item cap — a flag-looking,
          // blank, non-numeric or out-of-range value is a missing bound, not
          // a page size.
          if (value === undefined || !/^[0-9]+$/.test(value)) return invalid();
          const bound = Number(value);
          if (!Number.isSafeInteger(bound) || bound < 1 || bound > UNIFIED_INBOX_MAX_ITEMS) return invalid();
          seen.add(arg); limit = bound; continue;
        }
        return invalid();
      }
      // --blocking and --non-blocking name opposite ends of the same
      // tri-state filter — together they ask for nothing.
      if (seen.has('--blocking') && seen.has('--non-blocking')) return invalid();
      if (!watch && (newOnly || intervalMs !== undefined || maxSamples !== undefined)) return invalid();
      const filter: UnifiedInboxFilter | undefined =
        source === undefined && kind === undefined && severity === undefined && priority === undefined && blocking === undefined &&
          itemId === undefined &&
          job === undefined && claimKey === undefined && repo === undefined && sinceMs === undefined && beforeMs === undefined && contains === undefined && channel === undefined && topic === undefined ? undefined
          : { ...(source === undefined ? {} : { source }),
              ...(kind === undefined ? {} : { kind }),
              ...(severity === undefined ? {} : { severity }),
              ...(priority === undefined ? {} : { priority }),
              ...(blocking === undefined ? {} : { blocking }),
              ...(itemId === undefined ? {} : { id: itemId }),
              ...(job === undefined ? {} : { job }),
              ...(claimKey === undefined ? {} : { key: claimKey }),
              ...(repo === undefined ? {} : { repo }),
              ...(sinceMs === undefined ? {} : { since: sinceMs }),
              ...(beforeMs === undefined ? {} : { before: beforeMs }),
              ...(contains === undefined ? {} : { contains }),
              ...(channel === undefined ? {} : { channel }),
              ...(topic === undefined ? {} : { topic }) };
      // One sample of the view: the filtered read with --limit's edge slice —
      // the same slice GET /api/verse/comms/inbox and fleet_comms_inbox apply;
      // total stays the true matched count and omitted covers the unshown
      // tail, so a page never reads as the whole pending set.
      const snapshot = async (): Promise<UnifiedInbox> => {
        const report = await readUnifiedInbox({ runsDir: options.runsDir, busRoot: options.busRoot,
          ...(filter === undefined ? {} : { filter }) });
        const items = limit === undefined ? report.items : report.items.slice(0, limit);
        return limit === undefined ? report
          : { ...report, items, omitted: Math.max(0, report.total - items.length) };
      };
      if (watch) {
        const controller = new AbortController();
        const signals = options.signals ?? process;
        const stop = (): void => controller.abort();
        signals.on('SIGINT', stop);
        signals.on('SIGTERM', stop);
        // Item ids are stable (<source>:<ref>), so --new-only diffs the emitted
        // page by id — an item that leaves the page and re-enters re-emits,
        // the same previous-sample rule `read --watch --new-only` applies.
        let previousIds: Set<string> | undefined;
        let previousDegraded = false;
        try {
          for (let samples = 0; !controller.signal.aborted && (maxSamples === undefined || samples < maxSamples); samples++) {
            const sample = await snapshot();
            if (controller.signal.aborted) break;
            if (newOnly) {
              const currentIds = new Set(sample.items.map(item => item.id));
              const shown = previousIds;
              const fresh = shown === undefined ? sample.items : sample.items.filter(item => !shown.has(item.id));
              const degraded = Object.values(sample.sources)
                .some(source => source.state === 'degraded' || source.state === 'unavailable');
              const observation = {
                bounded: true as const,
                selectionReduced: previousIds !== undefined && [...previousIds].some(id => !currentIds.has(id)),
                recovered: previousDegraded && !degraded,
              };
              previousIds = currentIds;
              previousDegraded = degraded;
              const record = { ...sample, items: fresh,
                omitted: Math.max(0, sample.total - fresh.length), observation };
              // --frame decorates every emitted snapshot with the same
              // bounded block the single read prints for that view — the
              // stream stays JSON-only and each record carries its own
              // untrusted-data marker.
              console.log(JSON.stringify(frame === undefined ? record
                : { ...record, framed: frameUnifiedInbox(frame as BusCli, unifiedViewLines(record)) }));
            } else {
              console.log(JSON.stringify(frame === undefined ? sample
                : { ...sample, framed: frameUnifiedInbox(frame as BusCli, unifiedViewLines(sample)) }));
            }
            if (maxSamples !== undefined && samples + 1 >= maxSamples) break;
            try {
              await (options.wait ?? ((ms, signal) => delay(ms, undefined, { signal })))(intervalMs ?? 1000, controller.signal);
            } catch (error) {
              if (!controller.signal.aborted) throw error;
            }
          }
          return 0;
        } finally {
          signals.off('SIGINT', stop);
          signals.off('SIGTERM', stop);
        }
      }
      const view = await snapshot();
      if (frame !== undefined) {
        const framed = frameUnifiedInbox(frame as BusCli, unifiedViewLines(view));
        if (json) console.log(JSON.stringify({ ...view, framed })); else console.log(framed);
        return 0;
      }
      if (json) console.log(JSON.stringify(view)); else printUnified(view);
      return 0;
    }
    const [verb, ...rest] = args;
    if (verb !== 'read' && verb !== 'post') return invalid();
    let file: string | undefined, json = false, watch = false, newOnly = false, receiptOnly = false;
    let frame: string | undefined;
    let intervalMs: number | undefined, maxSamples: number | undefined;
    const queryParams = new URLSearchParams();
    const valueFlags = ['--source', '--limit', '--contains', '--priority', '--after', '--before', '--id'];
    const flagNames = [...valueFlags, '--watch', '--new-only', '--interval-ms', '--max-samples', '--json', '--receipt-only', '--file', '--frame', '--help', '-h'];
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === '--json' && !json) json = true;
      else if (verb === 'post' && arg === '--receipt-only' && !receiptOnly) receiptOnly = true;
      else if (verb === 'read' && arg === '--watch' && !watch) watch = true;
      else if (verb === 'read' && arg === '--new-only' && !newOnly) newOnly = true;
      else if (verb === 'read' && arg === '--frame' && frame === undefined) {
        const value = rest[++i];
        // The same --frame rule every agents bus read applies: one of the
        // five session CLIs, never a flag-looking or missing value.
        if (value === undefined || value.startsWith('--') ||
          !(BUS_CLIS as readonly string[]).includes(value)) return invalid();
        frame = value;
      }
      else if (verb === 'read' && (arg === '--interval-ms' || arg === '--max-samples')) {
        const value = rest[++i];
        const number = Number(value);
        const maximum = arg === '--interval-ms' ? 60_000 : 10_000;
        const minimum = arg === '--interval-ms' ? 1_000 : 1;
        if (value === undefined || !/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < minimum || number > maximum ||
          (arg === '--interval-ms' ? intervalMs !== undefined : maxSamples !== undefined)) return invalid();
        if (arg === '--interval-ms') intervalMs = number;
        else maxSamples = number;
      }
      else if (arg === '--file' && verb === 'post' && file === undefined) {
        const value = rest[++i];
        if (!value || value !== '-' && value.startsWith('-')) return invalid();
        file = value;
      } else if (verb === 'read' && valueFlags.includes(arg)) {
        const key = arg.slice(2), value = rest[++i];
        if (value === undefined || flagNames.includes(value) || queryParams.has(key)) return invalid();
        queryParams.append(key, value);
      } else return invalid();
    }
    if (verb === 'post' && file === undefined) return invalid();
    if (verb === 'read') {
      if (!watch && (newOnly || intervalMs !== undefined || maxSamples !== undefined)) return invalid();
      const query = parseInboxReadQuery(queryParams);
      if ('error' in query) return invalid();
      // Read the bounded file tail before filtering, so other sources do not consume the requested limit.
      const bounded = query.after !== undefined || query.before !== undefined;
      const readSnapshot = async () => {
        const result = await readInboxEntries({ runsDir: options.runsDir, limit: Number.MAX_SAFE_INTEGER });
        // Entries whose `at` reads as neither Eastern wall time nor RFC3339
        // cannot satisfy a window; the projection excludes them silently, so
        // the count is reported here for the caller.
        let omittedUndated = 0;
        if (bounded) for (const entry of result.entries) {
          if (entryInstant(entry.at) === undefined) omittedUndated++;
        }
        const projected = projectInboxRead(result, query)!;
        // The projection's coverage rides beside the page: tailTruncated is
        // the reader's own bounded-window claim, matched/omitted the rows the
        // query filters kept beyond the result limit — present only when they
        // hide something, like omittedUndated.
        return { ...result, entries: projected.entries,
          ...(bounded ? { omittedUndated } : {}),
          ...(projected.tailTruncated === true ? { tailTruncated: true as const } : {}),
          ...(projected.matched !== undefined && projected.omitted !== undefined
            ? { matched: projected.matched, omitted: projected.omitted } : {}) };
      };
      if (!watch) {
        const result = await readSnapshot();
        if (frame !== undefined) {
          const framed = frameMasonInboxRead(frame as BusCli, inboxReadFrameLines(result));
          console.log(json ? JSON.stringify({ ...result, framed }) : framed);
          return result.sourceState === 'degraded' ? 1 : 0;
        }
        console.log(JSON.stringify(result));
        return result.sourceState === 'degraded' ? 1 : 0;
      }
      const controller = new AbortController();
      const signals = options.signals ?? process;
      const stop = (): void => controller.abort();
      signals.on('SIGINT', stop);
      signals.on('SIGTERM', stop);
      // The projected records have no identity. Keep only the previous healthy
      // selection (at most 200 records), counting identical occurrences.
      let seen = new Map<string, number>();
      let previousState: 'healthy' | 'missing' | 'degraded' | undefined;
      let lastState: 'healthy' | 'missing' | 'degraded' = 'healthy';
      try {
        for (let samples = 0; !controller.signal.aborted && (maxSamples === undefined || samples < maxSamples); samples++) {
          const result = await readSnapshot();
          if (controller.signal.aborted) break;
          lastState = result.sourceState;
          if (newOnly) {
            let selectionReduced = false;
            let entries = result.entries;
            if (result.sourceState === 'healthy') {
              const counts = new Map<string, number>();
              entries = result.entries.filter(entry => {
                const key = JSON.stringify([entry.at, entry.source, entry.priority, entry.text]);
                const count = (counts.get(key) ?? 0) + 1;
                counts.set(key, count);
                return count > (seen.get(key) ?? 0);
              });
              selectionReduced = [...seen].some(([key, count]) => (counts.get(key) ?? 0) < count);
              seen = counts;
            }
            const recovered = result.sourceState === 'healthy' && previousState !== undefined && previousState !== 'healthy';
            const record = { ...result, entries, observation: { bounded: true, selectionReduced, recovered } };
            console.log(JSON.stringify(frame === undefined ? record
              : { ...record, framed: frameMasonInboxRead(frame as BusCli, inboxReadFrameLines(record)) }));
            previousState = result.sourceState;
          } else {
            console.log(JSON.stringify(frame === undefined ? result
              : { ...result, framed: frameMasonInboxRead(frame as BusCli, inboxReadFrameLines(result)) }));
            if (result.sourceState === 'degraded') return 1;
          }
          if (maxSamples !== undefined && samples + 1 >= maxSamples) break;
          try {
            await (options.wait ?? ((ms, signal) => delay(ms, undefined, { signal })))(intervalMs ?? 1000, controller.signal);
          } catch (error) {
            if (!controller.signal.aborted) throw error;
          }
        }
        return lastState === 'degraded' ? 1 : 0;
      } finally {
        signals.off('SIGINT', stop);
        signals.off('SIGTERM', stop);
      }
    }
    let text: string;
    if (file === '-') {
      const input = await readStdin(options.stdin ?? process.stdin);
      if (input === undefined) {
        console.log(JSON.stringify({ ok: false, reason: 'stdin-unavailable' })); return 1;
      }
      text = input;
    } else {
      const path = resolve(file!);
      const input = readStableRegularFile(path, { anchorPath: dirname(path), maxFileBytes: MAX_FILE_BYTES, remainingBytes: MAX_FILE_BYTES });
      if (!input.ok) {
        console.log(JSON.stringify({ ok: false, reason: 'file-unavailable' })); return 1;
      }
      text = input.text;
    }
    const result = await receive({ channel: 'cli', verifiedSenderId: LOCAL_OPERATOR, body: text });
    const output = receiptOnly
      ? result.ok
        ? { ok: true, ack: { channel: result.ack.channel, dedupeKey: result.ack.dedupeKey, status: result.ack.status } }
        : { ok: false, reason: result.reason }
      : result.ok ? { ok: true, ack: result.ack } : result;
    console.log(JSON.stringify(output));
    return result.ok ? 0 : 1;
  };
}

export const cmdCommsInbox = createCommsInboxCommand();
