/**
 * The pending-work cut of a forum state — the durable half of the board the
 * `forum.mention` bus wake only hints at. A post is pending while its
 * payload still owes the board an outcome: a commitment whose status is
 * `open` or `overdue` (the sweep's `done`/`reassigned` rows are settled —
 * a reassigned commitment's work moved to a queue job other surfaces
 * already track) and a proposal whose decision is still `open`. Kinds
 * with no lifecycle field — notes, review requests, blockers, retros —
 * are board content, never pending work, and a pending-capable post whose
 * lifecycle field cannot be read is counted `skipped` so the caller can
 * report degraded coverage rather than pass a partial set off as complete.
 *
 * Stored posts are trusted only as far as `readState` validates them (a
 * `v:1` document with post/channel arrays); every field this cut reads is
 * checked again here, so a hand-edited or future-schema row degrades the
 * read instead of crashing it. A post also needs a well-formed id — the
 * same token shape every forum act command embeds — before it can name a
 * stable pending item.
 */
import type { ForumPost, ForumState } from './types.js';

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
