/**
 * devin/task-attention.ts — `devinTaskAttentionItems` is the ONE fold the
 * Verse needs-you drawer and the unified inbox's `devin-tasks` source share,
 * so which Devin tasks wait on a reply, which launches still count as failed
 * and which verified PRs await review can never disagree between surfaces.
 *
 * The pinned contract: a `pr-open` task with a verified PR is a `pr-review`
 * item (chat-launched or not — its PR is still review backlog); any other
 * chat-launched task is skipped because its transcript carries the state; a
 * `blocked` task with a session URL is `waiting`; a `failed` task inside
 * `DEVIN_ATTENTION_FAILED_WINDOW_MS` is `launch-failed` with a matching
 * `expiresAt`; everything else produces no item. Every reason string passes
 * the shared secret scrub and every title/detail is clipped to the
 * needs-you bounds.
 */
import { describe, expect, it } from 'vitest';
import {
  DEVIN_ATTENTION_FAILED_WINDOW_MS, devinTaskAttentionItems, type DevinTaskAttention,
} from '../src/core/devin/task-attention.js';
import type { CloudPrPreview } from '../src/core/cloud/pr-preview.js';
import type { DevinTaskV1 } from '../src/core/devin/types.js';
import { NEEDS_YOU_DETAIL_MAX, NEEDS_YOU_TITLE_MAX } from '../src/core/verse/workbench-types.js';

const NOW = new Date('2026-12-16T12:00:00.000Z');
const NOW_ISO = NOW.toISOString();
const HOUR = 3_600_000;

const task = (over: Partial<DevinTaskV1> = {}): DevinTaskV1 => ({
  v: 1,
  id: 'dv_task1',
  repo: 'ashlrai/phantom',
  baseBranch: 'master',
  branch: 'ashlr-devin/dv_task1',
  title: 'Pin the feed query contract',
  prompt: 'add tests',
  origin: 'cli',
  requestedBy: 'mason',
  sessionId: 'ses_1',
  sessionUrl: 'https://app.devin.ai/sessions/ses_1',
  state: 'running',
  stateReason: null,
  failure: null,
  createdAt: '2026-12-16T08:00:00.000Z',
  launchedAt: '2026-12-16T08:00:01.000Z',
  updatedAt: '2026-12-16T11:00:00.000Z',
  session: null,
  maxAcu: 5,
  devinMode: 'normal',
  pr: null,
  headSha: null,
  report: null,
  backlogItemId: null,
  ...over,
});

const preview = (over: Partial<CloudPrPreview> = {}): CloudPrPreview => ({
  taskId: 'dv_task1',
  itemId: 'fleet:owner-lane-pr:devin-dv_task1',
  prNumber: 42,
  headSha: 'a'.repeat(40),
  baseBranch: 'master',
  open: true,
  wouldAutoLand: true,
  reason: 'Clean: low risk, checks green.',
  landable: { ok: true, reason: null },
  behind: false,
  checks: [],
  computedAt: NOW_ISO,
  ...over,
});

const verdicts = (items: DevinTaskAttention[]) => items.map(i => i.verdict);

describe('devin task attention: pr-review', () => {
  it('a pr-open task with a verified PR is an info-level pr-review item', () => {
    const [item] = devinTaskAttentionItems([
      task({ state: 'pr-open', pr: { number: 42, url: 'https://github.com/ashlrai/phantom/pull/42', state: 'open', draft: false, title: 'p' } }),
    ], NOW);
    expect(item).toMatchObject({
      verdict: 'pr-review', severity: 'info', expiresAt: null,
      itemId: 'fleet:owner-lane-pr:devin-dv_task1',
      prNumber: 42, prUrl: 'https://github.com/ashlrai/phantom/pull/42',
      since: '2026-12-16T11:00:00.000Z', preview: null,
    });
    expect(item!.title).toContain('Devin task ready for review: Pin the feed query contract');
    expect(item!.detail).toBe('No report yet: the pull request has no ashlr-devin-report block.');
  });

  it('a report summary is scrubbed and a non-done status is appended; done is not', () => {
    const pr = { number: 7, url: 'u', state: 'open' as const, draft: false, title: 't' };
    const [done] = devinTaskAttentionItems([task({ state: 'pr-open', pr,
      report: { status: 'done', summary: 'Shipped it', testsRun: [], risks: [] } })], NOW);
    expect(done!.detail).toBe('Devin reports (unverified): Shipped it');
    const [partial] = devinTaskAttentionItems([task({ state: 'pr-open', pr,
      report: { status: 'partial', summary: 'Half done with cog_abcdef0123456789abcdef key', testsRun: [], risks: [] } })], NOW);
    expect(partial!.detail).toBe('Devin reports (unverified): Half done with [REDACTED] key (partial)');
  });

  it('a verified PR is still review backlog for a chat-launched task', () => {
    const items = devinTaskAttentionItems([task({ state: 'pr-open', verseSessionId: 'vs_1',
      pr: { number: 9, url: 'u', state: 'open', draft: false, title: 't' } })], NOW);
    expect(verdicts(items)).toEqual(['pr-review']);
  });

  it('a pr-open task with no verified PR produces no item', () => {
    expect(devinTaskAttentionItems([task({ state: 'pr-open', pr: null })], NOW)).toEqual([]);
  });

  it('a live preview matching the PR joins; a stale or closed one stays out', () => {
    const pr = { number: 42, url: 'u', state: 'open' as const, draft: false, title: 't' };
    const t = task({ state: 'pr-open', pr });
    const [live] = devinTaskAttentionItems([t], NOW, new Map([[t.id, preview()]]));
    if (live?.verdict !== 'pr-review') throw new Error('expected pr-review');
    expect(live.preview).toMatchObject({ prNumber: 42 });
    expect(live.detail).toContain('Clean: low risk, checks green.');
    for (const stale of [preview({ prNumber: 99 }), preview({ open: false })]) {
      const [item] = devinTaskAttentionItems([t], NOW, new Map([[t.id, stale]]));
      if (item?.verdict !== 'pr-review') throw new Error('expected pr-review');
      expect(item.preview).toBeNull();
      expect(item.detail).toContain('No report yet');
    }
  });
});

describe('devin task attention: waiting and launch-failed', () => {
  it('a blocked task with a session URL is a warn-level waiting item', () => {
    const [item] = devinTaskAttentionItems([task({ state: 'blocked', stateReason: 'Needs your answer' })], NOW);
    expect(item).toMatchObject({
      verdict: 'waiting', severity: 'warn', expiresAt: null,
      itemId: 'chats:chat-failed:devin-dv_task1',
      sessionUrl: 'https://app.devin.ai/sessions/ses_1',
      title: 'Devin is waiting: Pin the feed query contract',
      detail: 'Needs your answer Reply from the Devin card or in Devin.',
    });
  });

  it('a blocked task without a session URL produces no item', () => {
    expect(devinTaskAttentionItems([task({ state: 'blocked', sessionUrl: null })], NOW)).toEqual([]);
  });

  it('a default reason is used and secrets never reach the detail line', () => {
    const [item] = devinTaskAttentionItems([task({ state: 'blocked',
      stateReason: 'approve cog_abcdef0123456789abcdef please' })], NOW);
    expect(item!.detail).toBe('approve [REDACTED] please Reply from the Devin card or in Devin.');
    const [fallback] = devinTaskAttentionItems([task({ state: 'blocked', stateReason: null })], NOW);
    expect(fallback!.detail).toBe('Devin is waiting for you. Reply from the Devin card or in Devin.');
  });

  it('a failed launch inside the window is launch-failed with expiresAt at window end', () => {
    const failedAt = NOW.getTime() - HOUR;
    const [item] = devinTaskAttentionItems([task({ state: 'failed',
      updatedAt: new Date(failedAt).toISOString(), sessionUrl: null })], NOW);
    expect(item).toMatchObject({
      verdict: 'launch-failed', severity: 'warn',
      expiresAt: new Date(failedAt + DEVIN_ATTENTION_FAILED_WINDOW_MS).toISOString(),
      sessionUrl: null,
      detail: 'The Devin session could not be started.',
    });
  });

  it('the window boundary: exactly at it still counts, past it does not', () => {
    const at = NOW.getTime() - DEVIN_ATTENTION_FAILED_WINDOW_MS;
    expect(verdicts(devinTaskAttentionItems([task({ state: 'failed', updatedAt: new Date(at).toISOString() })], NOW)))
      .toEqual(['launch-failed']);
    expect(devinTaskAttentionItems([task({ state: 'failed', updatedAt: new Date(at - 1).toISOString() })], NOW)).toEqual([]);
  });

  it('an unparseable updatedAt ages a failed launch out entirely', () => {
    expect(devinTaskAttentionItems([task({ state: 'failed', updatedAt: 'not-a-date' })], NOW)).toEqual([]);
  });

  it('chat-launched tasks keep waiting and failed inside their own transcript', () => {
    const items = devinTaskAttentionItems([
      task({ state: 'blocked', verseSessionId: 'vs_1' }),
      task({ state: 'failed', verseSessionId: 'vs_2', updatedAt: NOW_ISO }),
    ], NOW);
    expect(items).toEqual([]);
  });

  it('running, queued, merged, closed and expired tasks are not attention items', () => {
    const items = devinTaskAttentionItems(['running', 'queued', 'launching', 'merged', 'closed', 'expired']
      .map((state, i) => task({ id: `dv_${i}`, state: state as DevinTaskV1['state'] })), NOW);
    expect(items).toEqual([]);
  });
});

describe('devin task attention: wording and order', () => {
  it('items keep input order across verdicts', () => {
    const items = devinTaskAttentionItems([
      task({ id: 'dv_a', state: 'failed', updatedAt: NOW_ISO }),
      task({ id: 'dv_b', state: 'pr-open', pr: { number: 1, url: 'u', state: 'open', draft: false, title: 't' } }),
      task({ id: 'dv_c', state: 'blocked' }),
    ], NOW);
    expect(verdicts(items)).toEqual(['launch-failed', 'pr-review', 'waiting']);
    expect(items.map(i => i.task.id)).toEqual(['dv_a', 'dv_b', 'dv_c']);
  });

  it('an empty or whitespace title falls back to the untitled label', () => {
    const [item] = devinTaskAttentionItems([task({ state: 'blocked', title: '   ' })], NOW);
    expect(item!.title).toBe('Devin is waiting: Untitled Devin task');
  });

  it('task titles are clipped to 80 chars inside the item title; details reach the needs-you bound', () => {
    const [item] = devinTaskAttentionItems([task({ state: 'blocked',
      title: 'x'.repeat(500), stateReason: 'y'.repeat(1000) })], NOW);
    // The task-title half clips first at its own 80-char bound, so the
    // 'Devin is waiting: ' prefix plus 79 chars and the ellipsis sit well
    // under NEEDS_YOU_TITLE_MAX.
    expect(item!.title).toBe(`Devin is waiting: ${'x'.repeat(79)}…`);
    expect(item!.title.length).toBeLessThanOrEqual(NEEDS_YOU_TITLE_MAX);
    expect(item!.detail).toHaveLength(NEEDS_YOU_DETAIL_MAX);
    expect(item!.detail!.endsWith('…')).toBe(true);
  });

  it('control characters flatten before clipping', () => {
    const [item] = devinTaskAttentionItems([task({ state: 'blocked', title: 'a\nb\tc' })], NOW);
    expect(item!.title).toBe('Devin is waiting: a b c');
  });

  it('an empty reason on a failed launch reads as no detail', () => {
    const [item] = devinTaskAttentionItems([task({ state: 'failed', stateReason: '', updatedAt: NOW_ISO })], NOW);
    expect(item!.detail).toBeNull();
  });

  it('an unparseable updatedAt falls back to now for since', () => {
    const [item] = devinTaskAttentionItems([task({ state: 'blocked', updatedAt: 'junk' })], NOW);
    expect(item!.since).toBe(NOW_ISO);
  });
});
