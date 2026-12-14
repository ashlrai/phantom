/** One thread with Mason, whatever channel he used: `phm mason thread`.
 *
 * Merges what already exists, writes nothing and sends nothing:
 *   - the owner thread (his messages and the leader's replies, every channel),
 *   - the shared inbox MASON-INBOX.md (the keyed channel-line entries the
 *     bridges wrote, plus the `## … ET` heading rows and id-less channel
 *     lines other writers leave — each with every channel it was seen on),
 *   - the order trace (which jobs each inbox entry was routed to),
 *   - the bus reply state (received, assigned, running, blocked, verified).
 *
 * The same request seen on two channels is one item (same text, 10 minutes,
 * a different channel or a different store). A source that cannot be read is
 * named in `gaps`; a state that cannot be known is UNKNOWN, never guessed. */
import { readOwnerThread, type OwnerThreadOptions } from './owner-thread.js';
import { authoritativeBusClaims, deriveBusWorkItemEvidence, readBusClaimAuthority, readBusInboxEvidence,
  type BusClaimAuthority } from './work-item-bus-evidence.js';
import { MASON_THREAD_SCHEMA, type MasonThread, type MasonThreadItem, type MasonThreadState } from './mason-thread-model.js';
import { classifyWorkItem, type WorkItemState } from './work-item-state.js';
import { inspectBusWorkClaims, type BusWorkClaimView } from '../fleet/bus-work-claims.js';
import type { BusInboxReceipt } from '../fleet/bus-inbox.js';
import { handoffAnswerScope } from '../fleet/handoff-body.js';
import { readAgentRegistry } from '../agents/bus-identity.js';
import { CROSS_CHANNEL_WINDOW_MS, normalizeForDedupe } from '../fleet/cross-channel-dedupe.js';
import { readInboxEntries, readRecentChannelEntries } from '../fleet/mason-inbox.js';
import { readOrderTrace, parseOrderAt, type OrderTraceJob, type OrderTraceV1 } from '../fleet/order-trace.js';
import { scrubSecrets } from '../util/scrub.js';

const TEXT_MAX = 500;
/** Channel token the thread's `channel` filter accepts: the same lowercase label grammar every inbox `[src:]`/`[also:]` tag and owner channel satisfies, so a channel that can appear in the data can always be asked for. */
export const MASON_THREAD_CHANNEL = /^[a-z0-9._-]{1,32}$/;
/** Job-id token the thread's `job` filter accepts: the same bounded printable-token grammar `agents bus … --job` applies — order-trace ids are `RQ-…` filename stems, but the filter matches the item's printed `job_ids` exactly, so a well-formed id that links nothing honestly reads empty rather than erroring. */
export const MASON_THREAD_JOB = /^[\x21-\x7e]{1,128}$/;
/** Least to most settled; the thread shows the furthest one any source proves. */
const RANK: readonly WorkItemState[] = ['RECEIVED', 'ASSIGNED', 'RUNNING', 'BLOCKED', 'VERIFIED'];

export interface MasonThreadOptions {
  runsDir: string;
  /** Bus root (reply state); default is the fleet dir under the Ashlr home. */
  busRoot: string;
  owner: OwnerThreadOptions;
  /** Epoch ms; items older than this are left out. */
  sinceMs: number;
  /** Epoch ms; items at or after this are left out — the exclusive recorded-time ceiling pairing with `sinceMs`'s inclusive floor into the same `[since, before)` window every other comms and bus read applies, so a past slice of the thread is one bounded read instead of a page through everything newer. Items are filtered before the cross-channel merge, so a sighting outside the window never joins an item. */
  beforeMs?: number;
  /**
   * Keep only items with a sighting on this channel — the item's own `channel`
   * or any `also_on` entry, so a request seen on two channels stays whole
   * under either name and a reply matches every channel it was sent to. The
   * value is a `MASON_THREAD_CHANNEL` token; an exact match decides on the
   * merged item's channel set, never on raw source rows.
   */
  channel?: string;
  /** Keep only items in this direction — `inbound` for what Mason sent, `outbound` for the leader's replies. */
  direction?: 'inbound' | 'outbound';
  /**
   * Case-insensitive substring over the item's rendered `text` — the same
   * scrubbed, clipped line the read prints — with whitespace collapsed on
   * both sides, the same `--contains` rule `phm comms thread` and every bus
   * read applies. Bounded by `OWNER_THREAD_CONTAINS_MAX`.
   */
  contains?: string;
  /**
   * Keep only items whose order-trace job links name this job id — decided
   * on the merged item's own `job_ids` set, the same citation list the row
   * prints, so an item carrying no linked jobs never matches and the filter
   * can never claim a job the thread does not show. Exact case-sensitive
   * match on the recorded id; validated by callers against
   * `MASON_THREAD_JOB`.
   */
  job?: string;
  now: number;
  /** Seam for tests; default reads the real order trace. */
  trace?: (runsDir: string, now: number) => Promise<OrderTraceV1>;
}

interface Draft {
  at: number;
  dir: 'in' | 'out';
  store: 'owner' | 'inbox';
  channel: string;
  text: string;
  channels: Set<string>;
  jobs: Map<string, OrderTraceJob>;
  busId: string | null;
}

const JOB_STATE: Record<OrderTraceJob['state'], WorkItemState> = { queued: 'ASSIGNED', launched: 'RUNNING', published: 'RUNNING', merged: 'VERIFIED' };
const clip = (text: string): string => scrubSecrets(text.length > TEXT_MAX ? `${text.slice(0, TEXT_MAX - 1)}…` : text);

/** Channel label a `## … ET` heading's source claims: canonical rows already parse to the bare channel (`(Operator, bus)` yields `bus`); dated-fallback rows keep the whole parenthetical, where the tail after the last comma is the channel claim. Anything outside the channel grammar is 'unknown', never a guessed channel. */
function headingChannel(source: string): string {
  const whole = source.trim().toLowerCase();
  const tail = whole.slice(whole.lastIndexOf(',') + 1).trim();
  for (const candidate of [whole, tail]) {
    if (MASON_THREAD_CHANNEL.test(candidate)) return candidate;
  }
  return 'unknown';
}

/** Fold a later sighting into the first when it is the same request. */
function sameRequest(a: Draft, b: Draft): boolean {
  return a.dir === 'in' && b.dir === 'in' && normalizeForDedupe(a.text) === normalizeForDedupe(b.text)
    && Math.abs(a.at - b.at) < CROSS_CHANNEL_WINDOW_MS && (a.store !== b.store || !a.channels.has(b.channel));
}

export async function readMasonThread(opts: MasonThreadOptions): Promise<MasonThread> {
  const gaps: string[] = [];
  const drafts: Draft[] = [];

  // The owner read's own slice dims — the same [since, before) window,
  // direction and contains needle the merged items filter on — apply
  // inside its newest-200 page cap, so in-window matches are not crowded
  // out by newer rows the slice would drop anyway. --channel stays a
  // post-merge filter: a reply's recorded channel is not the fanout set
  // the item match reads, so pushing it down would hide replies sent to
  // the asked channel under another record.
  const owner = readOwnerThread(opts.owner, 200, {
    ...(opts.direction === undefined ? {} : { direction: opts.direction }),
    since: opts.sinceMs,
    ...(opts.beforeMs === undefined ? {} : { beforeAt: opts.beforeMs }),
    ...(opts.contains === undefined ? {} : { contains: opts.contains }),
  });
  if ('unavailable' in owner) {
    gaps.push('Owner thread could not be read: messages from every channel may be missing.');
  } else if (owner.omitted > 0) {
    gaps.push(`The owner-thread read caps at the newest ${owner.messages.length} of ${owner.matched} matching messages: older matches may be missing from this thread.`);
  }
  for (const m of owner.messages) {
    const at = Date.parse(m.at);
    if (!Number.isFinite(at) || at < opts.sinceMs || (opts.beforeMs !== undefined && at >= opts.beforeMs)) continue;
    const inbound = m.direction === 'inbound';
    drafts.push({
      at, dir: inbound ? 'in' : 'out', store: 'owner', channel: m.channel, text: m.text,
      channels: new Set(inbound ? [m.channel] : (m.fanout ?? []).filter(c => c !== m.channel)),
      jobs: new Map(), busId: inbound ? `ot-${m.idempotencyKey}` : null,
    });
  }

  // Inbox entries: precise times and every channel from one read, jobs from the trace.
  const recent = readRecentChannelEntries(opts.runsDir, opts.now, Math.max(1, opts.now - opts.sinceMs), opts.beforeMs);
  const entries = recent.entries;
  const inbox = await readInboxEntries({ runsDir: opts.runsDir, limit: Number.MAX_SAFE_INTEGER });
  if (inbox.sourceState === 'degraded' || recent.sourceState === 'degraded') {
    gaps.push('The shared inbox could not be read: some messages may be missing.');
  }
  // The same bounded tail feeds both inbox reads above; when the file
  // exceeds it, entries older than the window were never observed, so the
  // thread covers only the recent slice — named, never silently partial.
  if (inbox.tailTruncated === true || recent.tailTruncated === true) {
    gaps.push('The shared inbox file exceeds the bounded tail read: older entries may be missing from this thread.');
  }
  let trace: OrderTraceV1 | null = null;
  try { trace = await (opts.trace ?? ((dir, now) => readOrderTrace({ runsDir: dir, now: () => now })))(opts.runsDir, opts.now); } catch { /* named below */ }
  // A tail-truncated trace is degraded coverage, not a failed read: the gap
  // above already names the bounded tail, and the orders it did observe still
  // attach their jobs — only a genuinely unreadable inbox means "unknown".
  if (trace === null || (trace.sources.inbox === 'degraded' && trace.inboxTailTruncated !== true)) gaps.push('Jobs for inbox messages are unknown: the order trace could not be read.');
  for (const e of entries) {
    const entry = inbox.entries.find(x => x.id === e.id);
    const order = trace?.orders.find(o => entry !== undefined && o.at === entry.at && o.source === entry.source && o.requestId === entry.requestId);
    drafts.push({
      at: e.receivedAt, dir: 'in', store: 'inbox', channel: e.channels[0] ?? 'unknown', text: e.text,
      channels: new Set(e.channels), jobs: new Map((order?.jobs ?? []).map(j => [j.id, j])), busId: e.id,
    });
  }

  // The inbox's other record forms never reach `entries`: `## … ET` heading
  // rows — leader-network's owner→leader writes for requests no channel
  // receiver saw (bus composes, peer and handoff deliveries) plus rows that
  // predate the channel-line format — and channel lines without an `id:` tag.
  // parseInbox already returned them in `inbox.entries`; each becomes an
  // inbox sighting under the same window unless a keyed channel-line entry
  // records the same request — same normalized text inside the dedupe window
  // on an overlapping channel — in which case that entry is the same
  // sighting and the heading adds nothing.
  const keyed = new Map<string, { at: number; channels: ReadonlySet<string> }[]>();
  for (const e of entries) {
    const key = normalizeForDedupe(e.text);
    const list = keyed.get(key);
    const sighting = { at: e.receivedAt, channels: new Set(e.channels) };
    if (list) list.push(sighting); else keyed.set(key, [sighting]);
  }
  for (const entry of inbox.entries) {
    if (entry.id !== undefined) continue;
    const at = parseOrderAt(entry.at);
    if (at === null || at < opts.sinceMs || (opts.beforeMs !== undefined && at >= opts.beforeMs)) continue;
    const channel = entry.channel ?? headingChannel(entry.source);
    const channels = entry.channel !== undefined ? [entry.channel, ...(entry.alsoChannels ?? [])] : [channel];
    const covered = (keyed.get(normalizeForDedupe(entry.text)) ?? [])
      .some(s => Math.abs(s.at - at) < CROSS_CHANNEL_WINDOW_MS && channels.some(c => s.channels.has(c)));
    if (covered) continue;
    const order = trace?.orders.find(o => o.at === entry.at && o.source === entry.source && o.requestId === entry.requestId);
    drafts.push({
      at, dir: 'in', store: 'inbox', channel, text: entry.text,
      channels: new Set(channels), jobs: new Map((order?.jobs ?? []).map(j => [j.id, j])), busId: null,
    });
  }

  // One bus read for every item's state.
  let receipts: BusInboxReceipt[] = [];
  let claims: BusWorkClaimView[] = [];
  let busOk = false;
  let busSkipped: number | undefined;
  try {
    const read = readBusInboxEvidence(opts.busRoot);
    busOk = read.status === 'ok';
    receipts = read.receipts;
    busSkipped = read.status === 'ok' ? read.skipped : undefined;
  } catch { /* busOk stays false */ }
  try { claims = inspectBusWorkClaims(opts.busRoot).claims; } catch { /* no claims */ }
  let authority: BusClaimAuthority | undefined;
  try { authority = readBusClaimAuthority(opts.busRoot, opts.now); } catch { /* journal claims unverified */ }
  claims = authoritativeBusClaims(claims, authority, opts.now);
  // Reply evidence resolves participant labels through the same registry
  // read every other bus read binds; an unreadable or absent registry keeps
  // literal-label matching.
  const registryRead = readAgentRegistry({ root: opts.busRoot });
  const answerScope = handoffAnswerScope(registryRead.status === 'ok' ? registryRead.registry : undefined);
  if (!busOk) gaps.push('Reply states are unknown where no job is linked: the bus inbox could not be read.');
  else if (busSkipped !== undefined && busSkipped > 0) {
    gaps.push(`The bus inbox scan skipped ${busSkipped} damaged row${busSkipped === 1 ? '' : 's'}: reply states may be incomplete.`);
  }

  drafts.sort((a, b) => a.at - b.at);
  const kept: Draft[] = [];
  const busIds = new Map<Draft, string[]>();
  for (const d of drafts) {
    const first = kept.find(k => sameRequest(k, d));
    if (!first) { kept.push(d); busIds.set(d, d.busId ? [d.busId] : []); continue; }
    d.channels.forEach(c => first.channels.add(c));
    d.jobs.forEach((job, id) => first.jobs.set(id, job));
    if (d.busId) busIds.get(first)?.push(d.busId);
  }

  const nowIso = new Date(opts.now).toISOString();
  const items = kept.map((d): MasonThreadItem => {
    let state: MasonThreadState | null = null;
    if (d.dir === 'in') {
      const found: WorkItemState[] = [...d.jobs.values()].map(j => JOB_STATE[j.state]);
      for (const id of busIds.get(d) ?? []) {
        const derived = deriveBusWorkItemEvidence(id, receipts, claims, opts.now, authority, answerScope);
        if (derived.inbox === 'found') found.push(classifyWorkItem(derived.evidence, nowIso).state);
      }
      state = found.length > 0 ? found.reduce((a, b) => (RANK.indexOf(b) > RANK.indexOf(a) ? b : a))
        : busOk ? 'RECEIVED' : 'UNKNOWN';
    }
    const channels = [...d.channels].filter(c => c !== d.channel);
    return { at: new Date(d.at).toISOString(), dir: d.dir, channel: d.channel, text: clip(d.text), state, job_ids: [...d.jobs.keys()].sort(), also_on: channels };
  });
  // The slice filters run on merged items, not drafts: a request seen on two
  // channels is one item under either channel name, and --contains matches the
  // same clipped text the row prints, never the raw source bodies.
  const needle = opts.contains === undefined ? undefined
    : opts.contains.toLowerCase().replace(/\s+/g, ' ').trim();
  const dir = opts.direction === undefined ? undefined : opts.direction === 'inbound' ? 'in' as const : 'out' as const;
  const slice = items.filter(item =>
    (opts.channel === undefined || item.channel === opts.channel || item.also_on.includes(opts.channel)) &&
    (dir === undefined || item.dir === dir) &&
    (opts.job === undefined || item.job_ids.includes(opts.job)) &&
    (needle === undefined || needle === '' || item.text.toLowerCase().replace(/\s+/g, ' ').includes(needle)));
  return { schema: MASON_THREAD_SCHEMA, as_of: nowIso, since: new Date(opts.sinceMs).toISOString(),
    ...(opts.beforeMs === undefined ? {} : { before: new Date(opts.beforeMs).toISOString() }), items: slice, gaps };
}

export { MASON_THREAD_EMPTY, MASON_THREAD_SCHEMA, masonStateWord, masonThreadText, type MasonThread, type MasonThreadItem, type MasonThreadState } from './mason-thread-model.js';
