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
 * are board content, never pending work.
 *
 * Both cuts count a post they cannot classify as `skipped` so the caller
 * can report degraded coverage rather than pass a partial set off as
 * complete, and the two never count the same row twice: a review-request
 * whose id no act command could carry is `pendingForumPosts`' skip, while
 * one whose own thread, channel, timestamp or reviewer cannot be read is
 * this cut's.
 *
 * Stored posts are trusted only as far as `readState` validates them (a
 * `v:1` document with post/channel arrays); every field these cuts read
 * is checked again here, so a hand-edited or future-schema row degrades
 * the read instead of crashing it. A post also needs a well-formed id —
 * the same token shape every forum act command embeds — before it can
 * name a stable pending item.
 */
import { isAgentId } from './canon.js';
import { FORUM_CHANNEL_IDS, type ForumPost, type ForumState } from './types.js';

/** The id shape `phm forum commitments --done --id` and `phm forum read
 * --thread` embed as command arguments — anything outside it cannot back
 * a safe deep link, so the post cannot list. */
const FORUM_PENDING_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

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

/** The post fields the review-request cut re-checks before a row can
 * classify or prove a reply — the same rule `agents bus work mine`'s
 * forum section applies, so the surfaces can never disagree: the forum
 * store validates only the document shell, so a post is data, never a
 * trusted shape, and a malformed post cannot prove a reply. */
function reviewRequestFields(post: ForumPost): { threadId: string; authorId: string; createdMs: number } | undefined {
  const id = typeof post?.id === 'string' ? post.id : '';
  const threadId = typeof post?.threadId === 'string' ? post.threadId : '';
  const channelId = typeof post?.channelId === 'string' && (FORUM_CHANNEL_IDS as readonly string[]).includes(post.channelId) ? post.channelId : '';
  const authorId = typeof post?.authorId === 'string' ? post.authorId : '';
  const createdMs = typeof post?.createdAt === 'string' ? Date.parse(post.createdAt) : Number.NaN;
  if (id === '' || threadId === '' || channelId === '' || !Number.isFinite(createdMs)) return undefined;
  return { threadId, authorId, createdMs };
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
  const threads = new Map<string, { authorId: string; createdMs: number }[]>();
  for (const post of state.posts) {
    const fields = reviewRequestFields(post);
    if (fields === undefined) continue;
    const entry = { authorId: fields.authorId, createdMs: fields.createdMs };
    const list = threads.get(fields.threadId);
    if (list === undefined) threads.set(fields.threadId, [entry]);
    else list.push(entry);
  }
  const posts: ForumPost[] = [];
  let skipped = 0;
  for (const post of state.posts) {
    const payload = post?.payload;
    if (payload === null || typeof payload !== 'object' || payload.kind !== 'review-request') continue;
    if (typeof post?.id !== 'string' || !FORUM_PENDING_ID.test(post.id)) continue;
    const fields = reviewRequestFields(post);
    const reviewer = typeof payload.reviewer === 'string' ? payload.reviewer : '';
    if (fields === undefined || !isAgentId(reviewer)) { skipped += 1; continue; }
    const answered = (threads.get(fields.threadId) ?? [])
      .some(entry => entry.createdMs > fields.createdMs && isAgentId(entry.authorId) && entry.authorId === reviewer);
    if (!answered) posts.push(post);
  }
  return { posts, skipped };
}
