/**
 * 3.11 cloud lane — self-improvement backlog and claims
 * (src/core/cloud/backlog.ts). HOME-isolated; tasks are passed in except
 * where the append path reads the store to retire finished items.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  appendUserBacklogItems,
  CLOUD_BACKLOG_MAX_USER_ITEMS,
  CLOUD_BACKLOG_RETRY_MS,
  cloudBacklogPath,
  nextBacklogItem,
  readCloudBacklog,
  readUserBacklogItems,
} from '../src/core/cloud/backlog.js';
import { BUILTIN_IMPROVEMENT_BACKLOG } from '../src/core/cloud/improvement-backlog.js';
import { writeCloudTask } from '../src/core/cloud/store.js';
import type { CloudBacklogItem, CloudTaskV1 } from '../src/core/cloud/types.js';

let home: string;
let savedHome: string | undefined;
let savedAshlrHome: string | undefined;

beforeEach(() => {
  savedHome = process.env['HOME'];
  savedAshlrHome = process.env['ASHLR_HOME'];
  delete process.env['ASHLR_HOME'];
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-backlog-')));
  process.env['HOME'] = home;
});

afterEach(() => {
  process.env['HOME'] = savedHome;
  if (savedAshlrHome === undefined) delete process.env['ASHLR_HOME'];
  else process.env['ASHLR_HOME'] = savedAshlrHome;
  fs.rmSync(home, { recursive: true, force: true });
});

const NOW = new Date('2026-09-24T12:00:00.000Z');
const DAY = 86_400_000;
let seq = 0;

function task(itemId: string, state: CloudTaskV1['state'], endedAgoMs = 0, createdAgoMs = endedAgoMs + 1000): CloudTaskV1 {
  seq += 1;
  const id = `ct_20260924T1200_${String(seq).padStart(6, '0')}`;
  return {
    v: 1, id, repo: 'ashlrai/ashlr-hub', baseBranch: 'master', branch: `ashlr-cloud/${id}`, title: 't', prompt: 'p',
    origin: 'self-improve', requestedBy: 'self-improve', seat: 'claude-a', sessionId: null, sessionUrl: null, state,
    stateReason: null, failure: null, createdAt: new Date(NOW.getTime() - createdAgoMs).toISOString(), launchedAt: null,
    updatedAt: new Date(NOW.getTime() - endedAgoMs).toISOString(), pr: null, report: null, estimatedCostUsd: 3,
    backlogItemId: itemId, needsYouId: null,
  };
}

const item = (id: string, patch: Partial<CloudBacklogItem> = {}): CloudBacklogItem =>
  ({ id, title: `Item ${id}`, prompt: `Do ${id}.`, area: 'tests', priority: 2, ...patch });

// Built-in order by priority then declaration order; a one-item backlog has no SECOND.
const builtinOrdered = [...BUILTIN_IMPROVEMENT_BACKLOG].map((it, i) => ({ it, i })).sort((a, b) => a.it.priority - b.it.priority || a.i - b.i).map(({ it }) => it);
const FIRST = builtinOrdered[0]!.id;
const SECOND = builtinOrdered[1]?.id ?? null;

describe('view', () => {
  it('lists built-in items by priority then built-in order, all unclaimed, with nextUp', () => {
    const view = readCloudBacklog([], NOW);
    expect(view.items.map((i) => i.id)).toEqual(builtinOrdered.map((i) => i.id));
    expect(view.items.every((i) => i.claimedBy === null && i.lastState === null)).toBe(true);
    expect(view.nextUp).toBe(FIRST);
  });
});

describe('claims', () => {
  it('an in-progress task claims its item', () => {
    const t = task(FIRST, 'running');
    const view = readCloudBacklog([t], NOW);
    expect(view.items.find((i) => i.id === FIRST)).toMatchObject({ claimedBy: t.id, lastState: 'running' });
    expect(view.nextUp).toBe(SECOND);
    expect(nextBacklogItem([t], 'ashlrai/ashlr-hub', NOW)?.id ?? null).toBe(SECOND);
  });

  it('a merged item is done for good', () => {
    const t = task(FIRST, 'merged', 30 * DAY);
    expect(readCloudBacklog([t], NOW).items.find((i) => i.id === FIRST)!.claimedBy).toBe(t.id);
  });

  it.each(['closed', 'failed', 'expired'] as const)('a %s item comes back after 3 days, not before', (state) => {
    const recent = task(FIRST, state, CLOUD_BACKLOG_RETRY_MS - 60_000);
    expect(nextBacklogItem([recent], 'ashlrai/ashlr-hub', NOW)?.id ?? null).toBe(SECOND);
    const old = task(FIRST, state, CLOUD_BACKLOG_RETRY_MS);
    expect(nextBacklogItem([old], 'ashlrai/ashlr-hub', NOW)?.id).toBe(FIRST);
    expect(readCloudBacklog([old], NOW).items.find((i) => i.id === FIRST)).toMatchObject({ claimedBy: null, lastState: state });
  });

  it('a closed item whose session reported no-change stays retired', () => {
    const t = { ...task(FIRST, 'closed', 30 * DAY), report: { status: 'no-change' as const, summary: 'Already fixed on master.', testsRun: [], risks: [] } };
    expect(readCloudBacklog([t], NOW).items.find((i) => i.id === FIRST)).toMatchObject({ claimedBy: t.id, lastState: 'closed' });
    expect(nextBacklogItem([t], 'ashlrai/ashlr-hub', NOW)?.id ?? null).toBe(SECOND);
  });

  it('the NEWEST task decides', () => {
    const oldMerged = task(FIRST, 'merged', 10 * DAY, 20 * DAY);
    const newerFailed = task(FIRST, 'failed', 5 * DAY, 6 * DAY);
    expect(nextBacklogItem([oldMerged, newerFailed], 'ashlrai/ashlr-hub', NOW)?.id).toBe(FIRST);
    const newerRunning = task(FIRST, 'running', 0, 1000);
    expect(nextBacklogItem([newerFailed, newerRunning], 'ashlrai/ashlr-hub', NOW)?.id ?? null).toBe(SECOND);
  });

  it('a second consecutive unmerged ending doubles the wait; the streak orders by creation, not end time', () => {
    // Two unmerged endings in a row: the newest ended 4 days ago — past the
    // 3-day first-ending window but inside the doubled 6-day second one.
    const older = task(FIRST, 'failed', 10 * DAY, 11 * DAY);
    const newer = task(FIRST, 'closed', 4 * DAY, 5 * DAY);
    expect(nextBacklogItem([older, newer], 'ashlrai/ashlr-hub', NOW)?.id ?? null).toBe(SECOND);
    // Same pair with the newest ending 7 days ago clears the 6-day window.
    const olderLate = task(FIRST, 'failed', 20 * DAY, 21 * DAY);
    const newerLate = task(FIRST, 'closed', 7 * DAY, 8 * DAY);
    expect(nextBacklogItem([olderLate, newerLate], 'ashlrai/ashlr-hub', NOW)?.id).toBe(FIRST);
    // The newest task is picked by creation like every other claim rule: an
    // older-created task that ended more recently does not become "newest".
    // olderCreated ended 2 days ago but was created first; newerCreated
    // ended 8 days ago. Streak 2 → 6-day wait measured from newerCreated's
    // ending → released (an end-time ordering would still be inside it).
    const olderCreated = task(FIRST, 'failed', 2 * DAY, 20 * DAY);
    const newerCreated = task(FIRST, 'failed', 8 * DAY, 10 * DAY);
    expect(nextBacklogItem([olderCreated, newerCreated], 'ashlrai/ashlr-hub', NOW)?.id).toBe(FIRST);
  });

  it('each further consecutive unmerged ending doubles again, up to the 30-day cap', () => {
    const tail = [
      task(FIRST, 'failed', 70 * DAY, 71 * DAY),
      task(FIRST, 'expired', 60 * DAY, 61 * DAY),
      task(FIRST, 'closed', 50 * DAY, 51 * DAY),
      task(FIRST, 'failed', 46 * DAY, 47 * DAY),
    ];
    // Five consecutive unmerged endings: the uncapped doubling asks 48 days,
    // the cap holds the wait at 30 — so 26 days is still claimed.
    const claimed = [...tail, task(FIRST, 'closed', 26 * DAY, 27 * DAY)];
    expect(nextBacklogItem(claimed, 'ashlrai/ashlr-hub', NOW)?.id ?? null).toBe(SECOND);
    // 31 days clears the cap — and would still sit inside an uncapped 48-day wait.
    const released = [...tail, task(FIRST, 'closed', 31 * DAY, 32 * DAY)];
    expect(nextBacklogItem(released, 'ashlrai/ashlr-hub', NOW)?.id).toBe(FIRST);
  });

  it('a merged, no-change or still-running older task breaks the consecutive-ending streak', () => {
    const noChange = { ...task(FIRST, 'closed', 30 * DAY, 31 * DAY), report: { status: 'no-change' as const, summary: 'Already fixed.', testsRun: [], risks: [] } };
    const failed = task(FIRST, 'failed', 4 * DAY, 5 * DAY);
    // The failed newest is the FIRST unmerged ending in a row: 3-day window, not 6.
    expect(nextBacklogItem([noChange, failed], 'ashlrai/ashlr-hub', NOW)?.id).toBe(FIRST);
    const merged = task(FIRST, 'merged', 30 * DAY, 31 * DAY);
    expect(nextBacklogItem([merged, failed], 'ashlrai/ashlr-hub', NOW)?.id).toBe(FIRST);
    const running = task(FIRST, 'running', 0, 40 * DAY);
    expect(nextBacklogItem([running, failed], 'ashlrai/ashlr-hub', NOW)?.id).toBe(FIRST);
  });

  it('returns null when everything is claimed', () => {
    const tasks = BUILTIN_IMPROVEMENT_BACKLOG.map((i) => task(i.id, 'running'));
    expect(nextBacklogItem(tasks, 'ashlrai/ashlr-hub', NOW)).toBeNull();
    expect(readCloudBacklog(tasks, NOW).nextUp).toBeNull();
  });
});

describe('user items', () => {
  it('appends validated, deduped items (id and normalised title, including against built-ins) at 0600', () => {
    const added = appendUserBacklogItems([
      item('leader-m1-1', { priority: 1 }),
      item('leader-m1-1'),                                        // duplicate id in the batch
      item('leader-m1-2', { title: '  ITEM leader-m1-1!! ' }),    // same title, normalised
      item(FIRST),                                                // built-in id
      item('x-1', { title: BUILTIN_IMPROVEMENT_BACKLOG[0]!.title.toUpperCase() }), // built-in title
      item('bad id!'),
      item('no-prompt', { prompt: '  ' }),
      item('bad-prio', { priority: 4 as 1 }),
      item('bad-repo', { repo: 'not/a repo' }),
      item('other-repo', { repo: 'ashlrai/other' }),
    ]);
    expect(added).toBe(2);
    expect(readUserBacklogItems().map((i) => i.id)).toEqual(['leader-m1-1', 'other-repo']);
    expect(fs.statSync(cloudBacklogPath()).mode & 0o777).toBe(0o600);
    expect(appendUserBacklogItems([item('leader-m1-1')])).toBe(0);
    expect(appendUserBacklogItems([])).toBe(0);
  });

  it('user items rank by priority after built-ins of the same priority, and repo-scoped items only match their repo', () => {
    // At the top built-in priority, whatever it currently is, so the test does not pin the backlog's contents.
    const top = builtinOrdered[0]!.priority;
    appendUserBacklogItems([item('u-p1', { priority: top }), item('u-other', { priority: top, repo: 'ashlrai/other' })]);
    const ids = readCloudBacklog([], NOW).items.map((i) => i.id);
    const lastBuiltinP1 = Math.max(...builtinOrdered.filter((i) => i.priority === top).map((i) => ids.indexOf(i.id)));
    expect(ids.indexOf('u-p1')).toBe(lastBuiltinP1 + 1);
    expect(nextBacklogItem([], 'ashlrai/other', NOW)?.id).toBe(FIRST);
    const claimAll = BUILTIN_IMPROVEMENT_BACKLOG.map((i) => task(i.id, 'running'));
    expect(nextBacklogItem(claimAll, 'ashlrai/other', NOW)?.id).toBe('u-p1');
    expect(nextBacklogItem([...claimAll, task('u-p1', 'running')], 'ashlrai/other', NOW)?.id).toBe('u-other');
    expect(nextBacklogItem([...claimAll, task('u-p1', 'running')], 'ashlrai/ashlr-hub', NOW)).toBeNull();
  });

  it('reads a hand-written bare array, skipping bad entries; a corrupt file reads as empty', () => {
    fs.mkdirSync(path.dirname(cloudBacklogPath()), { recursive: true, mode: 0o700 });
    fs.writeFileSync(cloudBacklogPath(), JSON.stringify([item('ok-1'), { id: 'broken' }, item('ok-2')]), { mode: 0o600 });
    expect(readUserBacklogItems().map((i) => i.id)).toEqual(['ok-1', 'ok-2']);
    fs.writeFileSync(cloudBacklogPath(), '{"v":1,"items":[', { mode: 0o600 });
    expect(readUserBacklogItems()).toEqual([]);
    expect(readCloudBacklog([], NOW).items).toHaveLength(BUILTIN_IMPROVEMENT_BACKLOG.length);
  });

  it('caps the file at 200 items, retiring merged items first and never waiting ones', () => {
    const many = Array.from({ length: CLOUD_BACKLOG_MAX_USER_ITEMS }, (_, i) => item(`u-${i}`));
    // Asserted before the merged tasks below were minted, so their merges still retire them.
    expect(appendUserBacklogItems(many, new Date(NOW.getTime() - 10 * DAY))).toBe(CLOUD_BACKLOG_MAX_USER_ITEMS);
    expect(appendUserBacklogItems([item('overflow')])).toBe(0);

    // Two items finished for good make room for two new ones.
    const merged = [task('u-0', 'merged'), task('u-5', 'merged')];
    for (const t of merged) writeCloudTask(t);
    expect(appendUserBacklogItems([item('new-1'), item('new-2'), item('new-3')])).toBe(2);
    const ids = readUserBacklogItems().map((i) => i.id);
    expect(ids).toHaveLength(CLOUD_BACKLOG_MAX_USER_ITEMS);
    expect(ids).not.toContain('u-0');
    expect(ids).not.toContain('u-5');
    expect(ids.slice(-2)).toEqual(['new-1', 'new-2']);

    // A hand-edited file past the cap is read only up to the cap.
    fs.writeFileSync(cloudBacklogPath(), JSON.stringify({ v: 1, items: Array.from({ length: 250 }, (_, i) => item(`h-${i}`)) }), { mode: 0o600 });
    expect(readUserBacklogItems()).toHaveLength(CLOUD_BACKLOG_MAX_USER_ITEMS);
  });
});

describe('re-assertion', () => {
  const T_FIRST = new Date(NOW.getTime() - 10 * DAY);
  const T_AGAIN = new Date(NOW.getTime() - DAY);

  it('a merged item stays claimed while its last assertion predates the task', () => {
    appendUserBacklogItems([item('ev-1', { priority: 1 })], T_FIRST);
    // Minted after the assertion: the prompt saw the evidence, so the merge covered it.
    const t = task('ev-1', 'merged', 0, 5 * DAY);
    expect(readCloudBacklog([t], NOW).items.find((i) => i.id === 'ev-1')).toMatchObject({ claimedBy: t.id, lastState: 'merged' });
  });

  it('re-asserting a merged item after its task was minted releases the claim and refreshes the spec', () => {
    appendUserBacklogItems([item('ev-2', { priority: 1, prompt: 'First attempt.' })], T_FIRST);
    const t = task('ev-2', 'merged', 0, 5 * DAY);
    expect(readCloudBacklog([t], NOW).items.find((i) => i.id === 'ev-2')!.claimedBy).toBe(t.id);

    // The producer still sees the condition: same id, refreshed spec, no duplicate.
    expect(appendUserBacklogItems([item('ev-2', { priority: 1, prompt: 'Second attempt — new evidence.' })], T_AGAIN)).toBe(0);
    const stored = readUserBacklogItems().find((i) => i.id === 'ev-2')!;
    expect(stored.prompt).toBe('Second attempt — new evidence.');
    expect(stored.assertedAt).toBe(T_AGAIN.toISOString());
    expect(readUserBacklogItems().filter((i) => i.id === 'ev-2')).toHaveLength(1);

    expect(readCloudBacklog([t], NOW).items.find((i) => i.id === 'ev-2')).toMatchObject({ claimedBy: null, lastState: 'merged' });
    const claimAll = BUILTIN_IMPROVEMENT_BACKLOG.map((i) => task(i.id, 'running'));
    expect(nextBacklogItem([...claimAll, t], 'ashlrai/ashlr-hub', NOW)?.id).toBe('ev-2');
  });

  it('a merged item whose producer stopped asserting stays done for good', () => {
    // A hand-written or pre-assertion file carries no stamp: merged claims hold.
    fs.mkdirSync(path.dirname(cloudBacklogPath()), { recursive: true, mode: 0o700 });
    fs.writeFileSync(cloudBacklogPath(), JSON.stringify({ v: 1, items: [item('ev-3', { priority: 1 })] }), { mode: 0o600 });
    const t = task('ev-3', 'merged', 0, 5 * DAY);
    expect(readCloudBacklog([t], NOW).items.find((i) => i.id === 'ev-3')!.claimedBy).toBe(t.id);
    const claimAll = BUILTIN_IMPROVEMENT_BACKLOG.map((i) => task(i.id, 'running'));
    expect(nextBacklogItem([...claimAll, t], 'ashlrai/ashlr-hub', NOW)).toBeNull();
  });

  it('a newer in-flight task still claims a re-asserted item', () => {
    appendUserBacklogItems([item('ev-4', { priority: 1 })], T_FIRST);
    const merged = task('ev-4', 'merged', 5 * DAY, 6 * DAY);
    const running = task('ev-4', 'running', 0, DAY);
    appendUserBacklogItems([item('ev-4', { priority: 1 })], T_AGAIN);
    expect(readCloudBacklog([merged, running], NOW).items.find((i) => i.id === 'ev-4')).toMatchObject({ claimedBy: running.id, lastState: 'running' });
  });

  const noChange = (itemId: string, endedAgoMs: number, createdAgoMs: number) => ({
    ...task(itemId, 'closed', endedAgoMs, createdAgoMs),
    report: { status: 'no-change' as const, summary: 'Already fixed.', testsRun: [], risks: [] },
  });

  it('a no-change end releases once the producer re-asserts evidence newer than the task and the first retry window has passed', () => {
    appendUserBacklogItems([item('nc-1', { priority: 1 })], T_FIRST);
    // Created and ended after the only assertion: that stamp cannot release the claim.
    const t = noChange('nc-1', 4 * DAY, 5 * DAY);
    expect(readCloudBacklog([t], NOW).items.find((i) => i.id === 'nc-1')).toMatchObject({ claimedBy: t.id, lastState: 'closed' });

    // The producer still sees the condition: the fresh stamp postdates the
    // task's creation, so past the retry window the claim releases.
    appendUserBacklogItems([item('nc-1', { priority: 1 })], T_AGAIN);
    expect(readCloudBacklog([t], NOW).items.find((i) => i.id === 'nc-1')).toMatchObject({ claimedBy: null, lastState: 'closed' });
    const claimAll = BUILTIN_IMPROVEMENT_BACKLOG.map((i) => task(i.id, 'running'));
    expect(nextBacklogItem([...claimAll, t], 'ashlrai/ashlr-hub', NOW)?.id).toBe('nc-1');
  });

  it('a no-change release still waits out the first retry window', () => {
    appendUserBacklogItems([item('nc-2', { priority: 1 })], T_FIRST);
    const t = noChange('nc-2', DAY, 2 * DAY);
    // Re-asserted after the task minted its prompt, but the end is only a day old.
    appendUserBacklogItems([item('nc-2', { priority: 1 })], new Date(NOW.getTime() - 12 * 3_600_000));
    expect(readCloudBacklog([t], NOW).items.find((i) => i.id === 'nc-2')!.claimedBy).toBe(t.id);
    const later = new Date(NOW.getTime() + 3 * DAY);
    expect(readCloudBacklog([t], later).items.find((i) => i.id === 'nc-2')!.claimedBy).toBeNull();
  });

  it('a no-change end whose last assertion predates the task stays done for good', () => {
    // The producer stopped asserting before the session ran: the prompt saw
    // the newest evidence there was, so the verdict covers it.
    appendUserBacklogItems([item('nc-3', { priority: 1 })], new Date(NOW.getTime() - 20 * DAY));
    const t = noChange('nc-3', 14 * DAY, 15 * DAY);
    expect(readCloudBacklog([t], NOW).items.find((i) => i.id === 'nc-3')!.claimedBy).toBe(t.id);
  });
});

describe('area merge outcomes', () => {
  const MERGE_SHA = 'a'.repeat(40);
  const mergedTask = (itemId: string, prNumber: number): CloudTaskV1 => ({
    ...task(itemId, 'merged', DAY, 2 * DAY),
    pr: { number: prNumber, url: `https://github.com/ashlrai/phantom/pull/${prNumber}`, state: 'merged', draft: false, title: 't' },
    outcome: { observedAt: NOW.toISOString(), headSha: null, mergeSha: MERGE_SHA, ci: 'success', failedChecks: [], reviewDecision: null, changesRequested: 0 },
  });

  it('orders unmeasured areas by merge/revert evidence: held first, revert-dominated last', () => {
    appendUserBacklogItems([
      item('ao-held', { priority: 2, area: 'alpha-zone' }),
      item('ao-none', { priority: 2, area: 'beta-zone' }),
      item('ao-bad', { priority: 2, area: 'gamma-zone' }),
    ]);
    const pinned = new Map([
      ['alpha-zone', { held: 3, reverted: 0 }],
      ['gamma-zone', { held: 0, reverted: 3 }],
    ]);
    const ids = readCloudBacklog([], NOW, pinned).items.map((i) => i.id);
    expect(ids.indexOf('ao-held')).toBeLessThan(ids.indexOf('ao-none'));
    expect(ids.indexOf('ao-none')).toBeLessThan(ids.indexOf('ao-bad'));
    // With every built-in claimed, the held area is the next pick.
    const claimAll = BUILTIN_IMPROVEMENT_BACKLOG.map((i) => task(i.id, 'running'));
    expect(nextBacklogItem(claimAll, 'ashlrai/ashlr-hub', NOW, new Set(), pinned)?.id).toBe('ao-held');
  });

  it('a single standing revert does not demote an area, and held merges alone never promote past measured leverage', () => {
    appendUserBacklogItems([
      item('ao-one', { priority: 2, area: 'one-revert' }),
      item('ao-two', { priority: 2, area: 'two-reverts' }),
    ]);
    const pinned = new Map([
      ['one-revert', { held: 0, reverted: 1 }],
      ['two-reverts', { held: 1, reverted: 2 }],
    ]);
    const ids = readCloudBacklog([], NOW, pinned).items.map((i) => i.id);
    // one-revert stays in the unmeasured tier (file order keeps it ahead);
    // two-reverts is revert-dominated and drops behind it.
    expect(ids.indexOf('ao-one')).toBeLessThan(ids.indexOf('ao-two'));
  });

  it('folds the tasks\' own merge evidence when no pinned map is given', () => {
    appendUserBacklogItems([
      item('ao-real-held', { priority: 2, area: 'real-zone' }),
      item('ao-real-none', { priority: 2, area: 'plain-zone' }),
    ]);
    const t = mergedTask('ao-real-held', 42);
    const ids = readCloudBacklog([t], NOW).items.map((i) => i.id);
    expect(ids.indexOf('ao-real-held')).toBeLessThan(ids.indexOf('ao-real-none'));
  });
});
