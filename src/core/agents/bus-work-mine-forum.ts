/**
 * The `forum` section of `agents bus work mine`: the fleet forum posts the
 * agent still owes an outcome on — its own open/overdue commitments, its
 * own still-undecided proposals and the review-requests naming it
 * `reviewer` that no later agent post in the thread has answered — read
 * through the same `pendingForumPosts` cut and `readState` store read the
 * unified inbox's forum source and `phm forum commitments` serve for the
 * commitment/proposal half, so those surfaces can never disagree.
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
 * an unseen one stays until the agent engages. Kinds with no lifecycle
 * field — notes, blockers, retros — are board content, never pending
 * work, and `pendingForumPosts`' `skipped` count carries the stored rows
 * it could not classify so the section reports degraded coverage rather
 * than passing a partial set off as complete. Like `seats` the section is
 * async where the rest of the digest is synchronous, so
 * `readBusWorkMineWithSeats` composes it and leaves `forum` absent on the
 * bare synchronous result. The section reports; it never completes a
 * commitment, decides a proposal or answers a review request.
 */
import { agentLabels, readAgentRegistry, resolveAgent } from './bus-identity.js';
import { agentName } from '../fleet/agent-messages.js';
import { pendingForumPosts } from '../fleet/forum/pending.js';
import { readState as readForumState } from '../fleet/forum/store.js';
import { forumRoot } from '../fleet/forum/view.js';
import { isAgentId } from '../fleet/forum/canon.js';
import { FORUM_CHANNEL_IDS, type ForumPost } from '../fleet/forum/types.js';
import { scrubSecrets } from '../util/scrub.js';
import type { BusWorkMineForum, BusWorkMineForumItem, BusWorkMineOptions } from './bus-work-mine.js';

/** Forum posts with pending work a digest shows; `matched` keeps the true total. */
const WORK_MINE_FORUM_MAX = 50;

/** Scrubbed, single-line, clipped display field; '' when nothing readable remains. */
function forumField(value: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  const flat = scrubSecrets(value).replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** The post fields every pending item re-checks before they reach the
 * digest — the forum store validates only the document shell, so a post is
 * data, never a trusted shape (the same rule the unified inbox's forum
 * source applies). */
function forumItemFields(post: ForumPost): { postId: string; threadId: string; channelId: string; authorId: string; createdMs: number } | undefined {
  const postId = typeof post.id === 'string' ? post.id : '';
  const threadId = typeof post.threadId === 'string' ? post.threadId : '';
  const channelId = typeof post.channelId === 'string' && (FORUM_CHANNEL_IDS as readonly string[]).includes(post.channelId) ? post.channelId : '';
  const authorId = typeof post.authorId === 'string' ? post.authorId : '';
  const createdMs = typeof post.createdAt === 'string' ? Date.parse(post.createdAt) : Number.NaN;
  if (postId === '' || threadId === '' || channelId === '' || !Number.isFinite(createdMs)) return undefined;
  return { postId, threadId, channelId, authorId, createdMs };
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
  filters: { job?: string; since?: number; before?: number },
): boolean {
  const { job, since, before } = filters;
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
  const { job, since, before } = filters;
  const needle = filters.contains?.toLowerCase().replace(/\s+/g, ' ').trim();
  const matched: BusWorkMineForumItem[] = [];
  let skipped = 0;
  for (const post of posts) {
    const fields = forumItemFields(post);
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
    if (!forumItemListed(item, fields.createdMs, needle, { job, since, before })) continue;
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
 * Only review-request posts whose own fields fail re-validation count
 * `skipped` — every other kind's classification belongs to the pending
 * cut, so the two scans never double-count a row.
 */
function reviewRequestForumItems(
  posts: readonly ForumPost[],
  denotes: (forumId: string) => boolean,
  filters: ForumSectionFilters = {},
): { items: BusWorkMineForumItem[]; skipped: number } {
  const needle = filters.contains?.toLowerCase().replace(/\s+/g, ' ').trim();
  const threadPosts = new Map<string, { authorId: string; createdMs: number }[]>();
  for (const post of posts) {
    const fields = forumItemFields(post);
    if (fields === undefined) continue;
    const entry = { authorId: fields.authorId, createdMs: fields.createdMs };
    const list = threadPosts.get(fields.threadId);
    if (list === undefined) threadPosts.set(fields.threadId, [entry]);
    else list.push(entry);
  }
  const matched: BusWorkMineForumItem[] = [];
  let skipped = 0;
  for (const post of posts) {
    const payload = post?.payload;
    if (payload === null || typeof payload !== 'object' || payload.kind !== 'review-request') continue;
    const fields = forumItemFields(post);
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
 * review-request scan over the same posts array, ordered by store
 * position and capped once, so `matched` stays the true filtered total
 * across both kinds and `skipped` sums the pending cut's unclassifiable
 * rows with each scan's own malformed count.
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

  const filters = { job: options.job, contains: options.contains, since: options.since, before: options.before };
  const pending = pendingForumSectionItems(cut.posts, denotes, filters);
  const requests = reviewRequestForumItems(loaded.state.posts, denotes, filters);
  const order = new Map<string, number>();
  loaded.state.posts.forEach((post, index) => {
    if (typeof post?.id === 'string' && !order.has(post.id)) order.set(post.id, index);
  });
  const merged = [...pending.items, ...requests.items]
    .sort((a, b) => (order.get(a.postId) ?? Number.MAX_SAFE_INTEGER) - (order.get(b.postId) ?? Number.MAX_SAFE_INTEGER));
  const items = merged.slice(0, WORK_MINE_FORUM_MAX);
  return { status: 'ok', matched: merged.length, items, truncated: merged.length > items.length,
    skipped: cut.skipped + pending.skipped + requests.skipped };
}
