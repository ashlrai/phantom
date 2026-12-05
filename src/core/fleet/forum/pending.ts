/**
 * The pending-work cuts of a forum state — the durable half of the board
 * the `forum.mention` bus wake only hints at. `pendingForumPosts` keeps
 * posts whose payload still owes the board an outcome through a lifecycle
 * field: a commitment whose status is `open` or `overdue` (the sweep's
 * `done`/`reassigned` rows are settled — a reassigned commitment's work
 * moved to a queue job other surfaces already track) and a proposal whose
 * decision is still `open`. `unansweredReviewRequests` covers the kind
 * with no lifecycle field that still owes someone an outcome: a
 * review-request post is a structured ask to its payload `reviewer`, and
 * it lists only while unanswered — no later post in the same thread
 * authored by the reviewer settles it, the same "awaiting your reply"
 * rule the owner-thread read applies, so an answered request never lists
 * and an unseen one stays until the reviewer engages the thread. The
 * remaining kinds with no lifecycle field — notes, blockers, retros —
 * are board content for the pending cut, but a post of ANY kind can
 * carry a body `@`-mention: `unansweredForumMentions` covers that
 * durable ask — the forum service wakes each mentioned agent through a
 * `forum.mention` bus envelope whose TTL is minutes while the post is
 * durable, so once the wake lapses (or was suppressed or failed) the
 * mention would vanish from every pending-work read. A post lists while
 * at least one agent its body mentions — re-derived through
 * `parseMentions`, never the stored `mentions` field, which mixes in
 * the structured commitment-owner and review-request-reviewer targets
 * the other cuts already cover — has not posted in the same thread
 * since: each mentioned agent settles only their own mention, the same
 * per-target awaiting-your-reply rule the review-request cut applies to
 * its one reviewer. A self-mention is never an ask (the service
 * suppresses self-wakes the same way) and a `forum-steward` target is
 * not agent work.
 *
 * The cuts count a post they cannot classify as `skipped` so the caller
 * can report degraded coverage rather than pass a partial set off as
 * complete, and the cuts never count the same row twice: a review-request
 * whose id no act command could carry is `pendingForumPosts`' skip, while
 * one whose own thread, channel, timestamp or reviewer cannot be read is
 * the review-request cut's, and a fields-failing mention candidate is the
 * mention cut's only when no other cut owns its malformed-row
 * classification. `forumPendingFields`, `forumThreadActivity`,
 * `forumMentionRowOwnedElsewhere` and `FORUM_PENDING_ID` are the shared
 * halves every forum pending surface applies — the field re-validation,
 * the per-thread settle index, the malformed-row ownership rule and the
 * act-safe id emit gate `agents bus work mine`'s forum section scans
 * reuse, so a stored post can never classify one way here and another
 * there.
 *
 * Stored posts are trusted only as far as `readState` validates them (a
 * `v:1` document with post/channel arrays); every field these cuts read
 * is checked again here, so a hand-edited or future-schema row degrades
 * the read instead of crashing it. A post also needs a well-formed id —
 * the same token shape every forum act command embeds — before it can
 * name a stable pending item.
 */
import { isAgentId, parseMentions } from './canon.js';
import { FORUM_CHANNEL_IDS, type ForumPost, type ForumState } from './types.js';

/** The id shape `phm forum commitments --done --id` and `phm forum read
 * --thread` embed as command arguments — anything outside it cannot back
 * a safe deep link, so the post cannot list. Every pending cut and the
 * `agents bus work mine` forum scans apply this same emit gate, so a row
 * can never list on one surface and skip on another. */
export const FORUM_PENDING_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export interface ForumPendingCut {
  /** Posts provably still owed an outcome, in store order. */
  posts: ForumPost[];
  /** Stored posts that might be pending but could not be classified —
   * an unreadable payload, an unrecognised lifecycle value or an id no
   * act command could carry. */
  skipped: number;
}

export function pendingForumPosts(state: ForumState): ForumPendingCut {
  const posts: ForumPost[] = [];
  let skipped = 0;
  for (const post of state.posts) {
    const payload = post?.payload;
    if (payload === null || typeof payload !== 'object' || typeof post?.id !== 'string' || !FORUM_PENDING_ID.test(post.id)) {
      skipped += 1;
      continue;
    }
    switch (payload.kind) {
      case 'commitment':
        if (payload.status === 'open' || payload.status === 'overdue') posts.push(post);
        else if (payload.status !== 'done' && payload.status !== 'reassigned') skipped += 1;
        break;
      case 'proposal':
        if (payload.decision === 'open') posts.push(post);
        else if (payload.decision !== 'accepted' && payload.decision !== 'declined') skipped += 1;
        break;
      case 'note':
      case 'review-request':
      case 'blocker':
      case 'retro':
        break;
      default:
        // A kind this build does not know cannot be proven settled.
        skipped += 1;
    }
  }
  return { posts, skipped };
}

/** The post fields every pending cut re-checks before a row can classify
 * or prove a reply — the same bar the review-request, mention and
 * `agents bus work mine` forum scans all apply, so the surfaces can
 * never disagree: the forum store validates only the document shell, so
 * a post is data, never a trusted shape, and a malformed post cannot
 * prove a reply. The `FORUM_PENDING_ID` token gate stays each cut's own
 * emit check — this helper proves the fields exist and parse, never
 * that an act command could carry the id. */
export interface ForumPendingFields {
  readonly postId: string;
  readonly threadId: string;
  readonly channelId: string;
  readonly authorId: string;
  readonly createdMs: number;
}

export function forumPendingFields(post: ForumPost): ForumPendingFields | undefined {
  const postId = typeof post?.id === 'string' ? post.id : '';
  const threadId = typeof post?.threadId === 'string' ? post.threadId : '';
  const channelId = typeof post?.channelId === 'string' && (FORUM_CHANNEL_IDS as readonly string[]).includes(post.channelId) ? post.channelId : '';
  const authorId = typeof post?.authorId === 'string' ? post.authorId : '';
  const createdMs = typeof post?.createdAt === 'string' ? Date.parse(post.createdAt) : Number.NaN;
  if (postId === '' || threadId === '' || channelId === '' || !Number.isFinite(createdMs)) return undefined;
  return { postId, threadId, channelId, authorId, createdMs };
}

/** One field-valid post's settle evidence inside its thread — the author
 * label and `createdAt` an unanswered-ask cut compares a later post
 * against. */
export interface ForumThreadEntry {
  readonly authorId: string;
  readonly createdMs: number;
}

/** The settle-evidence index every unanswered-ask cut reads: every
 * field-valid post's author and `createdMs` grouped by thread, in store
 * order — a later post in the same thread authored by X is the reply
 * that settles X's ask. A malformed post cannot prove a reply, so it
 * never enters the index — unknown stays pending. */
export function forumThreadActivity(posts: readonly ForumPost[]): Map<string, ForumThreadEntry[]> {
  const threads = new Map<string, ForumThreadEntry[]>();
  for (const post of posts) {
    const fields = forumPendingFields(post);
    if (fields === undefined) continue;
    const entry = { authorId: fields.authorId, createdMs: fields.createdMs };
    const list = threads.get(fields.threadId);
    if (list === undefined) threads.set(fields.threadId, [entry]);
    else list.push(entry);
  }
  return threads;
}

/**
 * The unanswered review-request cut of a forum state, fleet-wide: every
 * `review-request` post whose payload `reviewer` is a well-formed agent
 * id and whose own fields re-validate, kept only while no later
 * field-valid post in the same thread was authored by that reviewer —
 * the requester's own later posts never settle it, and a malformed post
 * cannot prove a reply, so unknown stays pending. Review-requests carry
 * no lifecycle field, so `pendingForumPosts` never emits them; this cut
 * scans the store's full post list for settle evidence instead. Only
 * review-request rows this cut cannot classify count `skipped` — a bad
 * id belongs to `pendingForumPosts`' count and every other kind's
 * classification stays with the pending cut, so the two never
 * double-count a row.
 */
export function unansweredReviewRequests(state: ForumState): ForumPendingCut {
  const threads = forumThreadActivity(state.posts);
  const posts: ForumPost[] = [];
  let skipped = 0;
  for (const post of state.posts) {
    const payload = post?.payload;
    if (payload === null || typeof payload !== 'object' || payload.kind !== 'review-request') continue;
    if (typeof post?.id !== 'string' || !FORUM_PENDING_ID.test(post.id)) continue;
    const fields = forumPendingFields(post);
    const reviewer = typeof payload.reviewer === 'string' ? payload.reviewer : '';
    if (fields === undefined || !isAgentId(reviewer)) { skipped += 1; continue; }
    const answered = (threads.get(fields.threadId) ?? [])
      .some(entry => entry.createdMs > fields.createdMs && isAgentId(entry.authorId) && entry.authorId === reviewer);
    if (!answered) posts.push(post);
  }
  return { posts, skipped };
}

/** One unanswered body-mention row: the stored post plus the agent ids its
 * body still owes a reply — each a well-formed agent id that is not the
 * post's author and that no later same-thread post authored by them has
 * answered, kept in first-mention order. */
export interface ForumMentionAwaiting {
  readonly post: ForumPost;
  readonly awaiting: readonly string[];
}

export interface ForumMentionCut {
  readonly mentions: ForumMentionAwaiting[];
  readonly skipped: number;
}

/** Whether a stored row's malformed-row classification already belongs to
 * another cut, so the mention cut never double-counts it: the pending cut
 * owns gate failures (non-object payload, missing or malformed id),
 * unknown kinds and unreadable commitment/proposal lifecycles, plus every
 * row it emitted; the review-request cut owns every review-request row's
 * classification. Everything left — notes, blockers, retros and settled
 * commitments or proposals — is a row only the mention cut could
 * classify. `agents bus work mine`'s forum section shares this rule so
 * its mention scan counts a degraded row exactly once too. */
export function forumMentionRowOwnedElsewhere(post: ForumPost, pendingPosts: ReadonlySet<ForumPost>): boolean {
  const payload = post?.payload;
  if (payload === null || typeof payload !== 'object' || typeof post?.id !== 'string' || !FORUM_PENDING_ID.test(post.id)) return true;
  if (pendingPosts.has(post)) return true;
  switch (payload.kind) {
    case 'commitment': return payload.status !== 'done' && payload.status !== 'reassigned';
    case 'proposal': return payload.decision !== 'accepted' && payload.decision !== 'declined';
    case 'review-request': return true;
    case 'note':
    case 'blocker':
    case 'retro': return false;
    default: return true;
  }
}

/**
 * The unanswered body-mention cut of a forum state, fleet-wide: every
 * post whose body `@`-mentions at least one agent id other than its own
 * author, kept while at least one mentioned agent has not posted in the
 * same thread since — each target settles only through its own later
 * post, the same per-target rule the review-request cut applies to its
 * one reviewer. The targets re-derive `parseMentions` over the stored
 * body — never the stored `mentions` field, which mixes in the
 * structured commitment-owner and review-request-reviewer targets the
 * other cuts already cover — filtered to `isAgentId` (the steward is not
 * agent work) and minus the author (the service suppresses self-wakes).
 * The settle index reads every field-valid post's author and `createdAt`;
 * a malformed post cannot prove a reply, so it never settles a mention —
 * unknown stays pending. Mentions carry no lifecycle field and no job
 * citation, so `--job`-style consumers never match them; the caller
 * dedupes a post another cut already emits to that cut's more specific
 * kind. Only mention-candidate rows no other cut owns count `skipped` —
 * a bad id belongs to `pendingForumPosts`' count, a review-request's
 * classification to `unansweredReviewRequests`' — so the cuts' skipped
 * counts sum to one per stored row. `pending` lets a caller that already
 * ran `pendingForumPosts` hand over its emitted set so ownership sees
 * the same rows; omitted, the cut computes it.
 */
export function unansweredForumMentions(state: ForumState, pending?: ForumPendingCut): ForumMentionCut {
  const pendingPosts = new Set((pending ?? pendingForumPosts(state)).posts);
  const threads = forumThreadActivity(state.posts);
  const mentions: ForumMentionAwaiting[] = [];
  let skipped = 0;
  for (const post of state.posts) {
    const payload = post?.payload;
    if (payload === null || typeof payload !== 'object') continue;
    if (typeof post?.id !== 'string' || !FORUM_PENDING_ID.test(post.id)) continue;
    const body = typeof post?.body === 'string' ? post.body : '';
    const authorId = typeof post?.authorId === 'string' ? post.authorId : '';
    const targets = parseMentions(body).filter(target => isAgentId(target) && target !== authorId);
    if (targets.length === 0) continue;
    const fields = forumPendingFields(post);
    if (fields === undefined) {
      if (!forumMentionRowOwnedElsewhere(post, pendingPosts)) skipped += 1;
      continue;
    }
    const thread = threads.get(fields.threadId) ?? [];
    const awaiting = targets.filter(target =>
      !thread.some(entry => entry.createdMs > fields.createdMs && entry.authorId === target));
    if (awaiting.length === 0) continue;
    mentions.push({ post, awaiting });
  }
  return { mentions, skipped };
}
