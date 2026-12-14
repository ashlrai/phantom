/**
 * Devin task attention — the ONE fold every attention surface shares.
 *
 * `devinNeedsYouItems` (devin-api.ts) renders these verdicts as the Verse
 * needs-you drawer's items (dismiss/triage actions on top); the unified
 * inbox's `devin-tasks` source (comms/unified-inbox.ts) renders the same
 * verdicts as inbox rows (CLI acts instead). Because both surfaces read
 * this fold, the pending set — which tasks wait on a reply, which
 * launches failed inside the window, which verified PRs await review —
 * and the wording can never disagree.
 *
 * PURE: no I/O, no clock (callers pass `now`), no provider effects, no
 * store reads. A chat-launched task (`verseSessionId`) keeps its waiting
 * and failed states inside its own transcript — only its pull requests
 * are attention items, the same rule the drawer has always applied.
 */
import { scrubSecrets } from '../util/scrub.js';
import type { CloudPrPreview } from '../cloud/pr-preview.js';
import { NEEDS_YOU_DETAIL_MAX, NEEDS_YOU_TITLE_MAX } from '../verse/workbench-types.js';
import type { DevinTaskV1 } from './types.js';

/** A launch that failed stays an attention item for one day, then ages out. */
export const DEVIN_ATTENTION_FAILED_WINDOW_MS = 24 * 60 * 60 * 1000;
/** The newest-first task bound the attention fold sees — the same cap
 * devin-api's needs-you rebuild applies to `listDevinTasks`, so the
 * drawer and the inbox judge the same set. */
export const DEVIN_ATTENTION_TASK_LIMIT = 200;

export type DevinAttentionVerdict = 'pr-review' | 'waiting' | 'launch-failed';

interface DevinAttentionBase {
  readonly task: DevinTaskV1;
  /** The drawer item id this verdict carries — kept verbatim so an inbox
   * row names the same item the drawer lists. */
  readonly itemId: string;
  readonly title: string;
  readonly detail: string | null;
  readonly since: string;
}

export type DevinTaskAttention =
  | (DevinAttentionBase & {
      readonly verdict: 'pr-review';
      readonly severity: 'info';
      readonly expiresAt: null;
      readonly prNumber: number;
      readonly prUrl: string;
      /** The validated live preview, when the caller supplied one. */
      readonly preview: CloudPrPreview | null;
    })
  | (DevinAttentionBase & {
      readonly verdict: 'waiting';
      readonly severity: 'warn';
      readonly expiresAt: null;
      readonly sessionUrl: string;
    })
  | (DevinAttentionBase & {
      readonly verdict: 'launch-failed';
      readonly severity: 'warn';
      readonly expiresAt: string;
      readonly sessionUrl: string | null;
    });

function clip(text: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  const flat = text.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`;
}

const titleOf = (task: DevinTaskV1): string => clip(task.title ?? '', 80) || 'Untitled Devin task';
const isoOr = (value: string | null | undefined, fallback: string): string =>
  typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : fallback;

/**
 * PURE: every Devin task that wants attention, in input order. A verified
 * `pr-open` task is a `pr-review` item (chat-launched or not — its PR is
 * still review backlog); any other chat-launched task is skipped because
 * its conversation already carries the waiting/failed state; a `blocked`
 * task with a session URL is `waiting`; a `failed` task inside
 * `DEVIN_ATTENTION_FAILED_WINDOW_MS` is `launch-failed`.
 */
export function devinTaskAttentionItems(
  tasks: readonly DevinTaskV1[],
  now: Date,
  previews: ReadonlyMap<string, CloudPrPreview> = new Map(),
): DevinTaskAttention[] {
  const nowIso = now.toISOString();
  const out: DevinTaskAttention[] = [];
  for (const task of tasks) {
    if (task.state === 'pr-open' && task.pr) {
      const report = task.report;
      const summary = report ? `Devin reports (unverified): ${scrubSecrets(report.summary)}` : 'No report yet: the pull request has no ashlr-devin-report block.';
      const status = report && report.status !== 'done' ? ` (${report.status})` : '';
      const cached = previews.get(task.id);
      const preview = cached && cached.prNumber === task.pr.number && cached.open ? cached : null;
      out.push({
        task,
        itemId: `fleet:owner-lane-pr:devin-${task.id}`,
        verdict: 'pr-review',
        severity: 'info',
        title: clip(`Devin task ready for review: ${titleOf(task)}`, NEEDS_YOU_TITLE_MAX),
        detail: clip(preview ? `${preview.reason} ${summary}${status}` : `${summary}${status}`, NEEDS_YOU_DETAIL_MAX) || null,
        since: isoOr(task.updatedAt, nowIso),
        expiresAt: null,
        prNumber: task.pr.number,
        prUrl: task.pr.url,
        preview,
      });
    } else if (task.verseSessionId) {
      // A Devin CHAT's waiting / failed states live in its own transcript
      // ("waiting for you" is how every chat turn ends); only its pull
      // requests are attention items.
      continue;
    } else if (task.state === 'blocked' && task.sessionUrl) {
      out.push({
        task,
        itemId: `chats:chat-failed:devin-${task.id}`,
        verdict: 'waiting',
        severity: 'warn',
        title: clip(`Devin is waiting: ${titleOf(task)}`, NEEDS_YOU_TITLE_MAX),
        detail: clip(scrubSecrets(task.stateReason ?? 'Devin is waiting for you.') + ' Reply from the Devin card or in Devin.', NEEDS_YOU_DETAIL_MAX) || null,
        since: isoOr(task.updatedAt, nowIso),
        expiresAt: null,
        sessionUrl: task.sessionUrl,
      });
    } else if (task.state === 'failed') {
      const at = Date.parse(task.updatedAt);
      if (Number.isNaN(at) || now.getTime() - at > DEVIN_ATTENTION_FAILED_WINDOW_MS) continue;
      out.push({
        task,
        itemId: `chats:chat-failed:devin-${task.id}`,
        verdict: 'launch-failed',
        severity: 'warn',
        title: clip(`Devin launch failed: ${titleOf(task)}`, NEEDS_YOU_TITLE_MAX),
        detail: clip(scrubSecrets(task.stateReason ?? 'The Devin session could not be started.'), NEEDS_YOU_DETAIL_MAX) || null,
        since: isoOr(task.updatedAt, nowIso),
        expiresAt: new Date(at + DEVIN_ATTENTION_FAILED_WINDOW_MS).toISOString(),
        sessionUrl: task.sessionUrl,
      });
    }
  }
  return out;
}
