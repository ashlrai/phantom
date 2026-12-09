/**
 * The `forum` section of `agents bus work mine`: the fleet forum posts the
 * agent still owes an outcome on — its own open/overdue commitments, its
 * own still-undecided proposals, the review-requests naming it `reviewer`
 * that no later agent post in the thread has answered and the posts whose
 * body `@`-mentions it that no later agent post in the thread has
 * answered — read
 * through the same `pendingForumPosts` cut and `readState` store read the
 * unified inbox's forum source and `phm forum commitments` serve for the
 * commitment/proposal half, so those surfaces can never disagree. The
 * scans also share pending.ts's `forumPendingFields` re-validation,
 * `forumThreadActivity` settle index, `forumMentionRowOwnedElsewhere`
 * malformed-row ownership rule and `FORUM_PENDING_ID` emit gate — the
 * same stored-post-is-data checks the unified inbox's cuts apply, so a
 * row can never classify one way here and another there.
 * Without this section an agent's forum obligations were invisible in the
 * one read that lists its pending work.
 *
 * A commitment matches when its payload `owner` denotes the agent; a
 * proposal matches when the post's `authorId` denotes it — the same
 * bus-label join the seats section applies to seat participant ids. A
 * review-request has no lifecycle field, so `pendingForumPosts` never
 * emits it; the section scans the store's posts for `payload.kind ===
 * 'review-request'` whose `reviewer` denotes the agent instead, and a
 * request lists only while unanswered — no later post in the same thread
 * authored by the agent settles it, the same "awaiting your reply" rule
 * the owner-thread read applies, so an answered request never lists and
 * an unseen one stays until the agent engages. A body `@`-mention is the
 * same durable ask in prose: the forum service wakes each mentioned id
 * through a `forum.mention` bus envelope whose TTL is minutes while the
 * post is durable, so once the wake lapses the mention would vanish from
 * every pending-work read; the mention scan re-derives the body's
 * `parseMentions` targets (never the stored `mentions` field, which mixes
 * in the structured commitment/review-request targets those scans already
 * cover) and lists a post only while the agent has not posted in its
 * thread since — a post the agent authored never lists (the service
 * suppresses self-wakes the same way), and a post another scan already
 * emits for the agent dedupes to the more specific kind. Kinds with no
 * lifecycle field — notes, blockers, retros — are board content, never
 * pending work, and `pendingForumPosts`' `skipped` count carries the
 * stored rows it could not classify so the section reports degraded
 * coverage rather than passing a partial set off as complete. A body
 * `@`-mention is the one kind whose wake and durable post are the same
 * ask: while the agent's `forum.mention` bus envelope is still live the
 * digest's `inbox` section already lists it as mail, so on an
 * unfiltered read the mention item yields to that wake — the same
 * hand-off the unified inbox's forum source applies through
 * `mentionWakes` — and takes over again once the wake TTL lapses; under
 * any filter the wake's inbox listing is unproven, so the durable item
 * stays. Like `seats` the section is
 * async where the rest of the digest is synchronous, so
 * `readBusWorkMineWithSeats` composes it and leaves `forum` absent on the
 * bare synchronous result. The section reports; it never completes a
 * commitment, decides a proposal, answers a review request or replies to
 * a mention.
 */
import { agentLabels, readAgentRegistry, resolveAgent, type AgentIdentity, type AgentRegistry } from './bus-identity.js';
import { busBodyForumMention } from './bus-unified.js';
import { scanBusInbox } from '../fleet/bus-inbox.js';
import { agentName } from '../fleet/agent-messages.js';
import { FORUM_PENDING_ID, forumMentionRowOwnedElsewhere, forumPendingFields, forumThreadActivity, pendingForumPosts } from '../fleet/forum/pending.js';
import { readState as readForumState } from '../fleet/forum/store.js';
import { forumRoot } from '../fleet/forum/view.js';
import { isAgentId, parseMentions } from '../fleet/forum/canon.js';
import type { ForumPost } from '../fleet/forum/types.js';
import { scrubSecrets } from '../util/scrub.js';
import { busWorkFeedJobIdsBlockedByKey, readBusWorkFeed } from './bus-work-feed-read.js';
import type { BusWorkMineForum, BusWorkMineForumItem, BusWorkMineOptions } from './bus-work-mine.js';

/** Forum posts with pending work a digest shows; `matched` keeps the true total. */
const WORK_MINE_FORUM_MAX = 50;

/** Scrubbed, single-line, clipped display field; '' when nothing readable remains. */
function forumField(value: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  const flat = scrubSecrets(value).replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** The filters every forum section kind shares. `skipped` seeds the
 * pending-capable row count `pendingForumPosts` already computed and is
 * consumed only by the exported cut view, never by the uncapped cores. */
interface ForumSectionFilters {
  /** Keep only posts citing this job id — a commitment's `jobId` or
   * `reassignedJobId` payload field equals it. Proposals and
   * review-requests carry no job citation and never match. */
  job?: string;
  /** Keep only posts whose scrubbed display text carries this
   * case-insensitive substring — the commitment summary, proposal title
   * or review-request subject plus the commitment deadline text; owner,
   * author, reviewer and channel ids keep their own fields and never
   * match. */
  contains?: string;
  /** Inclusive lower bound on the post's `createdAt`, epoch ms. */
  since?: number;
  /** Exclusive upper bound on the post's `createdAt`, epoch ms. */
  before?: number;
  /** Stored pending-capable rows `pendingForumPosts` already counted as
   * unclassifiable — added to this shape's own malformed-row count. */
  skipped?: number;
  /** The claim-key query a `--key` read applies. Under it a commitment
   * keeps only when one of its cited job ids is a feed job the key
   * provably blocks — resolved through `keyJobIds`; proposals,
   * review-requests and mentions carry no job citation and never match. */
  key?: string;
  /** The feed job ids `key` provably blocks, resolved once by
   * `readBusWorkMineForum` under the digest's frozen clock — the same
   * `busWorkFeedJobIdsBlockedByKey` join the `agentSessions` and
   * `peerDispatch` sections run. Absent or empty leaves every job id
   * unproven under `key`, so the section stays honestly empty rather than
   * guessing a match — the "unknown stays out" rule the feed-dependent
   * sections follow. The pure `busWorkMineForumFromPosts` cut has no
   * store read, so it matches only when a caller injects the set. */
  keyJobIds?: ReadonlySet<string>;
}

/** The per-item filter every forum section kind applies: a `job` filter
 * keeps only items citing it, a `contains` needle searches the item's
 * descriptive text (never ids, keys, statuses or routing labels), and
 * `since`/`before` bound the post's `createdAt` on the shared
 * `[since, before)` window. */
function forumItemListed(
  item: BusWorkMineForumItem,
  createdMs: number,
  needle: string | undefined,
  filters: { job?: string; since?: number; before?: number; key?: string; keyJobIds?: ReadonlySet<string> },
): boolean {
  const { job, since, before, key, keyJobIds } = filters;
  // A forum post's payload schema defines no claim-key field, but a
  // commitment cites queue job ids — the same ids a feed `work.post`
  // announces — so under `--key` it keeps only when one of its jobIds is
  // a feed job whose declared claim keys overlap the query, the same
  // join the `agentSessions` and `peerDispatch` sections run. Proposals,
  // review-requests and mentions carry no job citation and still drop;
  // a feed that cannot complete or a job it does not project leaves the
  // id unproven, so it stays out — unknown never widens a `--key` read.
  if (key !== undefined && !item.jobIds.some(id => keyJobIds?.has(id) === true)) return false;
  if (job !== undefined && !item.jobIds.includes(job)) return false;
  if (needle !== undefined && needle !== '') {
    const haystack = [item.text, item.deadline ?? ''].join(' ').toLowerCase();
    if (!haystack.includes(needle)) return false;
  }
  if (since !== undefined && !(createdMs >= since)) return false;
  if (before !== undefined && !(createdMs < before)) return false;
  return true;
}

/**
 * The uncapped, filtered commitment/proposal items over one post list —
 * the shaping core `busWorkMineForumFromPosts` caps for its own contract
 * and `readBusWorkMineForum` merges with the review-request scan so the
 * digest's store-ordered cap applies to the union, never each half
 * separately. `denotes` is the caller's forum-id membership predicate: a
 * commitment survives when its payload `owner` denotes the agent, a
 * proposal when the post `authorId` does; every other pending kind
 * `pendingForumPosts` cannot emit is dropped defensively. A post whose own
 * fields cannot be re-validated counts `skipped` — degraded coverage,
 * never a crash and never a silent omission.
 */
function pendingForumSectionItems(
  posts: readonly ForumPost[],
  denotes: (forumId: string) => boolean,
  filters: ForumSectionFilters = {},
): { items: BusWorkMineForumItem[]; skipped: number } {
  const { job, since, before, key, keyJobIds } = filters;
  const needle = filters.contains?.toLowerCase().replace(/\s+/g, ' ').trim();
  const matched: BusWorkMineForumItem[] = [];
  let skipped = 0;
  for (const post of posts) {
    const fields = forumPendingFields(post);
    const payload = post?.payload;
    if (fields === undefined || payload === null || typeof payload !== 'object') { skipped += 1; continue; }
    let item: BusWorkMineForumItem | undefined;
    if (payload.kind === 'commitment') {
      if (payload.status !== 'open' && payload.status !== 'overdue') continue;
      const owner = typeof payload.owner === 'string' ? payload.owner : '';
      if (!denotes(owner)) continue;
      const jobIds = [payload.jobId, payload.reassignedJobId]
        .filter((id): id is string => typeof id === 'string' && id !== '');
      const text = forumField(typeof payload.summary === 'string' ? payload.summary : '', 200);
      item = {
        postId: fields.postId, threadId: fields.threadId, channelId: fields.channelId,
        kind: 'commitment', text: text === '' ? `commitment ${fields.postId}` : text,
        authorId: fields.authorId, owner, status: payload.status,
        ...(typeof payload.deadline === 'string' && payload.deadline !== '' ? { deadline: payload.deadline } : {}),
        jobIds, createdAt: post.createdAt,
      };
    } else if (payload.kind === 'proposal' && payload.decision === 'open') {
      if (!denotes(fields.authorId)) continue;
      const text = forumField(typeof payload.title === 'string' ? payload.title : '', 200);
      item = {
        postId: fields.postId, threadId: fields.threadId, channelId: fields.channelId,
        kind: 'proposal', text: text === '' ? `proposal ${fields.postId}` : text,
        authorId: fields.authorId, decision: 'open', jobIds: [], createdAt: post.createdAt,
      };
    } else continue;
    if (!forumItemListed(item, fields.createdMs, needle, { job, since, before, key, keyJobIds })) continue;
    matched.push(item);
  }
  return { items: matched, skipped };
}

/**
 * The review-request half of the forum section, scanned over the store's
 * full post list (the pending cut never emits this kind): a
 * `review-request` post whose payload `reviewer` denotes the agent is a
 * structured ask addressed to it — the same target the forum service
 * wakes through `forum.mention`, whose bus TTL is minutes while the post
 * is durable, so the digest carries the request itself. A request lists
 * only while unanswered: no later post in the same thread authored by the
 * agent settles it — the same "awaiting your reply" rule the owner-thread
 * read applies — so an answered request never lists and an unseen one
 * stays until the agent engages the thread. The settle check reads every
 * field-validated post's author and `createdAt`; a malformed post cannot
 * prove a reply, so it never settles a request — unknown stays pending.
 * Review-requests carry no lifecycle field and no job citation, so `job`
 * never matches them; `contains` searches the scrubbed subject and
 * `since`/`before` bound `createdAt` exactly like the pending kinds.
 * A request whose id no act command could carry is `pendingForumPosts`'s
 * skip, never this scan's — the same emit gate `unansweredReviewRequests`
 * applies. Only review-request posts whose own fields fail re-validation
 * count `skipped` — every other kind's classification belongs to the
 * pending cut, so the scans never double-count a row.
 */
function reviewRequestForumItems(
  posts: readonly ForumPost[],
  denotes: (forumId: string) => boolean,
  filters: ForumSectionFilters = {},
): { items: BusWorkMineForumItem[]; skipped: number } {
  const needle = filters.contains?.toLowerCase().replace(/\s+/g, ' ').trim();
  const threadPosts = forumThreadActivity(posts);
  const matched: BusWorkMineForumItem[] = [];
  let skipped = 0;
  for (const post of posts) {
    const payload = post?.payload;
    if (payload === null || typeof payload !== 'object' || payload.kind !== 'review-request') continue;
    if (typeof post?.id !== 'string' || !FORUM_PENDING_ID.test(post.id)) continue;
    const fields = forumPendingFields(post);
    if (fields === undefined) { skipped += 1; continue; }
    const reviewer = typeof payload.reviewer === 'string' ? payload.reviewer : '';
    if (!denotes(reviewer)) continue;
    const answered = (threadPosts.get(fields.threadId) ?? [])
      .some(entry => entry.createdMs > fields.createdMs && denotes(entry.authorId));
    if (answered) continue;
    const subject = forumField(typeof payload.subject === 'string' ? payload.subject : '', 200);
    const item: BusWorkMineForumItem = {
      postId: fields.postId, threadId: fields.threadId, channelId: fields.channelId,
      kind: 'review-request',
      text: subject === '' ? `review request ${fields.postId}` : subject,
      authorId: fields.authorId, jobIds: [], createdAt: post.createdAt,
    };
    if (!forumItemListed(item, fields.createdMs, needle, filters)) continue;
    matched.push(item);
  }
  return { items: matched, skipped };
}

/**
 * True only when the digest read carries no filter — the one read shape
 * where the `inbox` section provably lists every live `forum.mention`
 * wake the bus scan finds. Every filter narrows that page on evidence
 * the forum section does not share — a wire band, room, topic, sender,
 * peer, envelope id, reply citation, body kind, result or thread label,
 * a contains needle, or a `[since, before)` window keyed on the
 * envelope's `receivedAt` rather than the post's `createdAt` — so under
 * one the wake's inbox listing is unproven and suppression stays off:
 * unknown coverage never hides a durable ask.
 */
function forumWakeSuppressionUnfiltered(options: BusWorkMineOptions): boolean {
  return options.job === undefined && options.contains === undefined &&
    options.since === undefined && options.before === undefined &&
    options.priority === undefined && options.channel === undefined &&
    options.topic === undefined && options.from === undefined &&
    options.excludeFrom === undefined && options.with === undefined &&
    options.id === undefined && options.inReplyTo === undefined &&
    options.bodyKind === undefined && options.result === undefined &&
    options.thread === undefined && options.key === undefined;
}

/**
 * The forum post ids whose unanswered body-mention this agent's live
 * `forum.mention` wake already carries into the digest's `inbox`
 * section — the per-agent form of the unified inbox's `mentionWakes`
 * hand-off: while the wake's TTL lives the bus mail row is the ask's
 * representation and the durable mention item yields, so one digest
 * never lists the same ask twice; when the wake lapses the durable item
 * takes over. A wake suppresses only when it provably lands in this
 * agent's inbox — its `to` resolves to the same identity through the
 * exact-then-lowercase label rule `readAgentInbox`'s addressed-to test
 * applies — and only on an unfiltered read; an unresolvable agent or
 * registry, a wake addressed elsewhere, a filtered read or an
 * unreadable bus store all yield an empty set, so the durable items
 * stay — the fail-visible direction.
 */
function liveMentionPostIds(
  identity: AgentIdentity | undefined,
  registry: AgentRegistry | undefined,
  options: BusWorkMineOptions,
  nowMs: number,
): ReadonlySet<string> {
  const posts = new Set<string>();
  if (identity === undefined || registry === undefined || !forumWakeSuppressionUnfiltered(options)) return posts;
  const scan = scanBusInbox({ root: options.root, now: () => nowMs });
  if (scan.source !== 'available') return posts;
  for (const row of scan.rows) {
    const mention = busBodyForumMention(row.envelope.body);
    if (mention === null || mention.postId === null) continue;
    const to = row.envelope.to;
    if ((resolveAgent(registry, to) ?? resolveAgent(registry, to.toLowerCase()))?.id === identity.id) {
      posts.add(mention.postId);
    }
  }
  return posts;
}

/**
 * The mention half of the forum section, scanned over the store's full
 * post list: a post whose body `@`-mentions the agent is a durable ask in
 * prose — the forum service wakes each mentioned id through a
 * `forum.mention` bus envelope whose TTL is minutes while the post is
 * durable, so once the wake lapses the mention would vanish from every
 * pending-work read. The scan re-derives `parseMentions` over the stored
 * body — never the stored `mentions` field, which mixes in the structured
 * commitment-owner and review-request-reviewer targets the other scans
 * already cover — and applies the same awaiting-your-reply rule: the
 * mention lists only while no later post in the same thread authored by
 * the agent exists. A post the agent authored never lists (the service
 * suppresses self-wakes the same way), `liveWakes` drops a post whose
 * `forum.mention` wake for this agent is still live — the digest's
 * `inbox` section already carries that ask as mail, the same hand-off
 * the unified inbox's forum source applies, so one digest never lists
 * it twice — and `job` never matches a mention
 * (it carries no job citation); `contains` searches the scrubbed body
 * excerpt and `since`/`before` bound `createdAt` exactly like the other
 * kinds. `liveWakes` is a thunk so the bus-store scan runs only when an
 * unanswered mention candidate actually exists — the common no-mention
 * read never pays for it. A post whose payload is not an object or whose
 * id no act command could carry is `pendingForumPosts`'s skip — the same
 * emit gates `unansweredForumMentions` applies — never this scan's emit
 * or count. A fields-failing post that mentions the agent counts
 * `skipped` only when no other scan owns its malformed-row
 * classification, so the section's `skipped` stays a per-row count
 * across all four scans.
 */
function mentionForumItems(
  posts: readonly ForumPost[],
  cutPosts: ReadonlySet<ForumPost>,
  denotes: (forumId: string) => boolean,
  liveWakes: () => ReadonlySet<string>,
  filters: ForumSectionFilters = {},
): { items: BusWorkMineForumItem[]; skipped: number } {
  const needle = filters.contains?.toLowerCase().replace(/\s+/g, ' ').trim();
  const threadPosts = forumThreadActivity(posts);
  const matched: BusWorkMineForumItem[] = [];
  let skipped = 0;
  let wakes: ReadonlySet<string> | undefined;
  for (const post of posts) {
    const payload = post?.payload;
    if (payload === null || typeof payload !== 'object') continue;
    if (typeof post?.id !== 'string' || !FORUM_PENDING_ID.test(post.id)) continue;
    const fields = forumPendingFields(post);
    const body = typeof post?.body === 'string' ? post.body : '';
    const mentioned = parseMentions(body).some(denotes);
    if (fields === undefined) {
      if (mentioned && !forumMentionRowOwnedElsewhere(post, cutPosts)) skipped += 1;
      continue;
    }
    if (!mentioned || denotes(fields.authorId)) continue;
    const answered = (threadPosts.get(fields.threadId) ?? [])
      .some(entry => entry.createdMs > fields.createdMs && denotes(entry.authorId));
    if (answered) continue;
    // A live `forum.mention` wake for this agent already lists the ask as
    // inbox mail — the durable item yields until the wake TTL lapses.
    wakes ??= liveWakes();
    if (wakes.has(fields.postId)) continue;
    const excerpt = forumField(body, 200);
    const item: BusWorkMineForumItem = {
      postId: fields.postId, threadId: fields.threadId, channelId: fields.channelId,
      kind: 'mention',
      text: excerpt === '' ? `mention ${fields.postId}` : excerpt,
      authorId: fields.authorId, jobIds: [], createdAt: post.createdAt,
    };
    if (!forumItemListed(item, fields.createdMs, needle, filters)) continue;
    matched.push(item);
  }
  return { items: matched, skipped };
}

/**
 * Shape the pending-forum cut into the digest's commitment/proposal
 * section. The section takes no `priority`, `channel`, `topic`, sender,
 * id, thread, body-kind or result filter: a forum post carries no wire
 * band, its channel id is the board's own namespace rather than a bus
 * channel name, its author/owner are forum ids rather than bus routing
 * labels the sender filters match, and it is not a bus envelope so it
 * names no retained envelope id, reply target, body kind or result —
 * every listed post is current evidence and the section stays whole like
 * `channels`. Filtered-out posts drop `matched` with them so every count
 * stays the filtered total. Review-requests are not part of this cut —
 * `readBusWorkMineForum` merges `reviewRequestForumItems` over the full
 * store so the digest's one cap orders the union by store position.
 */
export function busWorkMineForumFromPosts(
  posts: readonly ForumPost[],
  denotes: (forumId: string) => boolean,
  filters: ForumSectionFilters = {},
): BusWorkMineForum {
  const { items, skipped } = pendingForumSectionItems(posts, denotes, filters);
  const shown = items.slice(0, WORK_MINE_FORUM_MAX);
  return { status: 'ok', matched: items.length, items: shown,
    truncated: items.length > shown.length, skipped: (filters.skipped ?? 0) + skipped };
}

/**
 * The `forum` section alone: resolves the agent's forum-id membership
 * exactly as the synchronous sections resolve bus labels — the literal ref
 * or any label of the resolved identity, never widened on an unreadable
 * registry — then reads the forum store under the digest's frozen clock.
 * The root is `options.forum.root` when given, else `forumRoot()` —
 * `ASHLR_FORUM_ROOT` (absolute only) or `<ASHLR_HOME>/forum`, the same root
 * `phm forum` and the forum MCP tools serve. A missing store is a
 * verified-empty board; an unreadable or invalid one reports
 * `unavailable`, never an empty section passed off as fact. The section
 * merges the pending cut's commitment/proposal items with the
 * review-request and body-mention scans over the same posts array,
 * deduplicated by post id in scan-priority order (a post another scan
 * already emits keeps its more specific kind), ordered by store position
 * and capped once, so `matched` stays the true filtered total across all
 * kinds and `skipped` sums the pending cut's unclassifiable rows with
 * each scan's own malformed count — a row counted once, never twice. On
 * an unfiltered read the mention scan additionally yields a post whose
 * live `forum.mention` wake for this agent the `inbox` section already
 * carries — `liveMentionPostIds` — the same wake-to-durable hand-off the
 * unified inbox's forum source applies, so the digest never lists one
 * ask twice; under any filter or an unprovable wake the durable item
 * stays.
 */
export async function readBusWorkMineForum(agent: string, options: BusWorkMineOptions = {}): Promise<BusWorkMineForum> {
  const nowMs = (options.now ?? Date.now)();
  let root: string;
  try { root = options.forum?.root ?? forumRoot(); } catch { return { status: 'unavailable', reason: 'forum-root-unavailable' }; }
  const loaded = await readForumState(root, new Date(nowMs).toISOString()).catch(() => undefined);
  if (loaded === undefined || !loaded.ok) return { status: 'unavailable', reason: 'forum-store-unreadable' };
  if (!loaded.stored) return { status: 'ok', matched: 0, items: [], truncated: false, skipped: 0 };
  const cut = pendingForumPosts(loaded.state);

  const read = readAgentRegistry({ root: options.root });
  const registry = read.status === 'ok' ? read.registry : undefined;
  const identity = registry === undefined ? undefined : resolveAgent(registry, agent);
  const labels = identity === undefined ? [agent] : agentLabels(identity);
  // Forum ids are bare lowercase slugs; bus labels carry `agent:`/`lane:`/
  // `pool:` prefixes, so membership compares the prefix-stripped,
  // case-folded name — the same normalization `agentName` applies to every
  // routing label the digest matches.
  const names = new Set(labels.map(label => agentName(label).toLowerCase()));
  names.add(agentName(agent).toLowerCase());
  const denotes = (forumId: string): boolean => isAgentId(forumId) && names.has(agentName(forumId).toLowerCase());

  // The `--key` join resolves once against the work feed under the
  // digest's frozen clock and shared bus root — the same citation join
  // the `agentSessions` and `peerDispatch` sections run: a commitment's
  // jobId is the feed job's own id, so "which forum obligations touch my
  // claim scope" is one filtered read. A feed that cannot complete leaves
  // `keyJobIds` empty, so every job id stays unproven under `key` — the
  // same "unknown stays out" rule the feed-dependent sections follow.
  let keyJobIds: ReadonlySet<string> | undefined;
  if (options.key !== undefined) {
    try {
      const feed = readBusWorkFeed({ root: options.root, now: () => nowMs });
      keyJobIds = feed.status === 'ok'
        ? new Set(busWorkFeedJobIdsBlockedByKey(feed.jobs, options.key))
        : new Set();
    } catch { keyJobIds = new Set(); }
  }
  const filters = { job: options.job, contains: options.contains, since: options.since, before: options.before,
    key: options.key, keyJobIds };
  const pending = pendingForumSectionItems(cut.posts, denotes, filters);
  const requests = reviewRequestForumItems(loaded.state.posts, denotes, filters);
  const mentions = mentionForumItems(loaded.state.posts, new Set(cut.posts), denotes,
    () => liveMentionPostIds(identity, registry, options, nowMs), filters);
  const order = new Map<string, number>();
  loaded.state.posts.forEach((post, index) => {
    if (typeof post?.id === 'string' && !order.has(post.id)) order.set(post.id, index);
  });
  const seen = new Set<string>();
  const merged = [...pending.items, ...requests.items, ...mentions.items]
    .filter(item => {
      if (seen.has(item.postId)) return false;
      seen.add(item.postId);
      return true;
    })
    .sort((a, b) => (order.get(a.postId) ?? Number.MAX_SAFE_INTEGER) - (order.get(b.postId) ?? Number.MAX_SAFE_INTEGER));
  const items = merged.slice(0, WORK_MINE_FORUM_MAX);
  return { status: 'ok', matched: merged.length, items, truncated: merged.length > items.length,
    skipped: cut.skipped + pending.skipped + requests.skipped + mentions.skipped };
}
