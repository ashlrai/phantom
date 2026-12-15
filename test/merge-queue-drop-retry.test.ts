/**
 * Queue drops end to end: the merge-queue loop records which delivery state a
 * PR left (and why), merge-latency classifies the drop, and merge-retry
 * re-arms only transient queue failures through ordinary head-pinned
 * auto-merge. Deterministic: injected clocks, snapshots and a fake gh.
 */
import { describe, expect, it } from 'vitest';
import {
  normalizeMergeQueueState, planMergeQueueEvents, runMergeQueueCycle,
  type MergeQueueEvent, type MergeQueueIo, type MergeQueuePr, type MergeQueueRepoSnapshot, type MergeQueueState,
} from '../src/core/drive/merge-queue-loop.js';
import { fleetMergeLatency, formatMergeLatency } from '../src/cli/fleet-merge-latency.js';
import { cmdFleetMergeRetry } from '../src/cli/fleet-merge-retry.js';

const NOW = 1_700_000_000_000;
const MIN = 60_000;
const REPO = 'ashlrai/phantom';
const sha = (seed: string) => seed.repeat(40).slice(0, 40);

const pr = (over: Partial<MergeQueuePr> = {}): MergeQueuePr => ({
  id: `PR_${over.number ?? 1}`, number: 1, headSha: sha('a'), baseRef: 'master', isDraft: false,
  author: 'ashlr-fleet[bot]', mergeable: 'MERGEABLE', mergeState: 'CLEAN', checks: 'SUCCESS',
  reviewDecision: null, inMergeQueue: false, autoMerge: false, files: ['src/core/x.ts'], filesTruncated: false,
  ...over,
});
const snap = (prs: MergeQueuePr[]): MergeQueueRepoSnapshot => ({ repo: REPO, defaultBranch: 'master', mergeQueue: true, prs });

function loop(initial: MergeQueuePr[]) {
  let at = NOW;
  let current = snap(initial);
  let state: MergeQueueState | undefined;
  const calls: string[] = [];
  const ledger: MergeQueueEvent[] = [];
  const io: MergeQueueIo = {
    readSnapshot: () => current,
    enqueue: (_repo, p) => { calls.push(`enqueue #${p.number}`); },
    updateBranch: (_repo, p) => { calls.push(`update #${p.number}`); },
    readQueueIds: () => new Set(),
    appendQueueLine: () => {},
    readHoldList: () => new Set(),
    loadState: () => state,
    saveState: (s) => { state = JSON.parse(JSON.stringify(s)); },
    recordEvents: (events) => { ledger.push(...events); },
    log: () => {},
    now: () => at,
  };
  return {
    calls, ledger, state: () => state,
    cycle(prs?: MergeQueuePr[]) {
      if (prs) current = snap(prs);
      runMergeQueueCycle(io, { repos: [REPO] });
      at += MIN;
    },
    get now() { return at; },
  };
}

const blockers = (events: MergeQueueEvent[]) => events.filter((e) => e.type === 'blocked').map((e) => `#${e.pr}:${e.reason}`);

describe('planMergeQueueEvents queue drops', () => {
  const base = { repo: REPO, number: 9, headSha: sha('a'), observedAt: NOW, checks: 'SUCCESS' as const, autoMerge: false,
    priorChecks: 'SUCCESS' as const, signalAutoMerge: false, once: ['queued' as const, 'checks_passed' as const] };
  const reasons = (plan: ReturnType<typeof planMergeQueueEvents>) => plan.events.filter((e) => e.type === 'blocked').map((e) => e.reason);

  it('records a queue blocker when the same head leaves the queue unmerged, and keeps it until requeued', () => {
    const dropped = planMergeQueueEvents({ ...base, action: 'blocked', blockers: [], priorAction: 'queued' });
    expect(reasons(dropped)).toEqual(['queue']);
    expect(dropped).toMatchObject({ queueDrop: true, blockedReason: 'other' });
    // A green dropped PR is still attributed to the queue.
    expect(reasons(planMergeQueueEvents({ ...base, action: 'enqueue', blockers: [], priorAction: 'queued' }))).toEqual(['queue']);
    // Sticky: the next sample stays a queue drop without a repeated row.
    const later = planMergeQueueEvents({ ...base, action: 'blocked', blockers: [], priorAction: 'blocked',
      priorBlockedReason: 'other', priorQueueDrop: true });
    expect(later.events).toEqual([]);
    expect(later.queueDrop).toBe(true);
    // Back in the queue clears it without inventing a row.
    const requeued = planMergeQueueEvents({ ...base, action: 'queued', blockers: [], priorAction: 'blocked', priorQueueDrop: true });
    expect(requeued).toMatchObject({ queueDrop: false, blockedReason: null, events: [] });
  });

  it('never calls a required-check, conflict or review block a queue drop, and a new head never inherits one', () => {
    expect(reasons(planMergeQueueEvents({ ...base, action: 'red', blockers: ['checks'], checks: 'FAILURE', priorAction: 'queued' })))
      .toEqual(['required_checks']);
    // A stronger blocker replaces a sticky queue drop with its own row.
    const red = planMergeQueueEvents({ ...base, action: 'red', blockers: ['checks'], checks: 'FAILURE',
      priorAction: 'blocked', priorBlockedReason: 'other', priorQueueDrop: true });
    expect(reasons(red)).toEqual(['required_checks']);
    expect(red.queueDrop).toBe(false);
    expect(reasons(planMergeQueueEvents({ ...base, action: 'conflict', blockers: ['conflict'], priorAction: 'queued' }))).toEqual(['conflict']);
    expect(reasons(planMergeQueueEvents({ ...base, action: 'blocked', blockers: ['review'], priorAction: 'queued' }))).toEqual(['review']);
    // No prior action (first sight or a new head epoch): a plain block stays 'other'.
    expect(reasons(planMergeQueueEvents({ ...base, action: 'blocked', blockers: [] }))).toEqual(['other']);
  });

  it('persists the drop flag only as a boolean', () => {
    const entry = (queueDrop: unknown) => ({ latency: { k: { headSha: sha('a'), state: 'blocked', since: 0, observedAt: 1, stateMs: {}, queueDrop } } });
    expect(normalizeMergeQueueState(entry(true)).latency?.k).toMatchObject({ queueDrop: true });
    expect(normalizeMergeQueueState(entry('yes')).latency).toBeUndefined();
  });
});

describe('queue drop → merge-latency → merge-retry', () => {
  const armed = (n: number) => pr({ id: `PR_${n}`, number: n, inMergeQueue: true, autoMerge: true });
  /** #1 merge group failed (head green), #2 head required check failed, #3 a push replaced the head. */
  function observedDrops() {
    const l = loop([armed(1), armed(2), armed(3)]);
    l.cycle();
    l.cycle([
      pr({ id: 'PR_1', number: 1, mergeState: 'BLOCKED' }),
      pr({ id: 'PR_2', number: 2, mergeState: 'BLOCKED', checks: 'FAILURE' }),
      pr({ id: 'PR_3', number: 3, mergeState: 'BLOCKED', headSha: sha('b') }),
    ]);
    l.cycle(); // steady state: no repeated rows
    return l;
  }
  function github() {
    const merges: string[][] = [];
    const gh = async (args: string[]) => {
      if (args[1] === 'merge') { merges.push(args); return { ok: true, stdout: '', stderr: '' }; }
      if (args[1] === 'list') return { ok: false, stdout: '', stderr: '' };
      const n = Number(args[2]);
      return { ok: true, stdout: JSON.stringify({ number: n, state: 'OPEN', headRefOid: n === 3 ? sha('b') : sha('a'),
        isDraft: false, mergeStateStatus: 'BLOCKED', autoMergeRequest: null }), stderr: '' };
    };
    return { gh, merges };
  }
  const jsonl = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join('\n');

  it('attributes each drop to its delivery state and keeps the drop sticky without repeated rows', () => {
    const l = observedDrops();
    expect(blockers(l.ledger)).toEqual(['#1:queue', '#2:required_checks', '#3:other']);
    expect(l.ledger.filter((e) => e.type === 'auto_merge_disabled').map((e) => e.pr)).toEqual([1, 2, 3]);
    expect(l.state()?.latency?.[`${REPO}#1`]).toMatchObject({ state: 'blocked', queueDrop: true });
    expect(l.state()?.latency?.[`${REPO}#2`]?.queueDrop).toBeUndefined();
    // The loop never arms a blocked PR itself; only merge-retry may, under its bound.
    expect(l.calls).toEqual([]);
    // Requeued: the drop clears and no further blocked row is written.
    const before = l.ledger.length;
    l.cycle([armed(1)]);
    expect(blockers(l.ledger.slice(before))).toEqual([]);
    expect(l.state()?.latency?.[`${REPO}#1`]?.queueDrop).toBeUndefined();
  });

  it('measures time in each delivery state from the loop ledger', async () => {
    const l = observedDrops();
    const report = await fleetMergeLatency(async () => jsonl(l.ledger), l.now);
    const timeline = (n: number) => report.queue_timelines?.find((t) => t.pr === n);
    expect(timeline(1)).toMatchObject({ enqueued_at: new Date(NOW).toISOString(), current_dwell_s: 180,
      blocked: [{ reason: 'queue', at: new Date(NOW + MIN).toISOString() }] });
    expect(timeline(2)?.blocked).toEqual([{ reason: 'required_checks', at: new Date(NOW + MIN).toISOString() }]);
    expect(report.queue_state_time?.open_dwell).toMatchObject({ count: 3, max_s: 180 });
  });

  it('retries: re-arms only the transient queue drop with head-pinned auto-merge, once', async () => {
    const l = observedDrops();
    const { gh, merges } = github();
    const recorded: unknown[] = [];
    let output = '';
    const retry = (rows: unknown[]) => cmdFleetMergeRetry(['--apply', '--json'], {
      gh, now: l.now, read: async () => jsonl(rows),
      record: async (event) => { recorded.push(event); }, output: (text) => { output = text; },
    });
    expect(await retry(l.ledger)).toBe(0);
    expect(JSON.parse(output).rows).toEqual([expect.objectContaining({ pr: 1, action: 'auto-merge-requested' })]);
    // Ordinary auto-merge pinned to the observed head: required checks and the queue still decide.
    expect(merges).toEqual([['pr', 'merge', '1', '--repo', REPO, '--auto', '--match-head-commit', sha('a')]]);
    expect(merges.flat()).not.toContain('--admin');
    expect(recorded).toEqual([expect.objectContaining({ pr: 1, type: 'retry_requested', head_sha: sha('a') })]);
    // Duplicate events: a replayed ledger plus the recorded retry does not request again.
    expect(await retry([...l.ledger, ...l.ledger, ...recorded])).toBe(0);
    expect(JSON.parse(output).rows).toEqual([expect.objectContaining({ pr: 1, action: 'needs-person', reason: 'already-requested' })]);
    expect(merges).toHaveLength(1);
  });

  it('required-check blocks: a required failure seen after the queue drop is never retried', async () => {
    const l = observedDrops();
    const disabledAt = Date.parse(l.ledger.find((e) => e.pr === 1 && e.type === 'auto_merge_disabled')!.at);
    const failed = { repo: REPO, pr: 1, type: 'check_observed', conclusion: 'failure', required: true,
      at: new Date(disabledAt + 1000).toISOString() };
    const report = await fleetMergeLatency(async () => jsonl([...l.ledger, failed]), l.now);
    expect(report.queue_retries).toEqual({ retryable: [], needs_person: [] });
    const { gh, merges } = github();
    let output = '';
    expect(await cmdFleetMergeRetry(['--apply', '--json'], { gh, now: l.now, read: async () => jsonl([...l.ledger, failed]),
      record: async () => {}, output: (text) => { output = text; } })).toBe(0);
    expect(JSON.parse(output).rows).toEqual([]);
    expect(merges).toEqual([]);
    // A conflict row after the drop belongs to the recut path, not merge-retry.
    const conflict = { repo: REPO, pr: 1, type: 'conflict', head_sha: sha('a'), at: failed.at };
    expect((await fleetMergeLatency(async () => jsonl([...l.ledger, conflict]), l.now)).queue_retries?.retryable).toEqual([]);
    // An optional check failing does not own the drop.
    const optional = { ...failed, required: false };
    expect((await fleetMergeLatency(async () => jsonl([...l.ledger, optional]), l.now)).queue_retries?.retryable.map((r) => r.pr)).toEqual([1]);
  });
});

describe('merge-latency duplicate events', () => {
  const at = (s: number) => new Date(NOW - s * 1000).toISOString();
  const ev = (n: number, type: string, secsAgo: number, extra: object = {}) => ({ repo: REPO, pr: n, type, at: at(secsAgo), ...extra });
  const rows = [ev(1, 'queued', 100), ev(1, 'blocked', 100, { reason: 'required_checks' }), ev(1, 'eligible', 40), ev(1, 'merged', 10),
    ev(2, 'check_observed', 50, { conclusion: 'failure', required: true })];
  const read = (list: unknown[]) => async () => list.map((r) => JSON.stringify(r)).join('\n');

  it('counts identical replayed timed lines once, so unique boundaries stay measurable', async () => {
    const clean = await fleetMergeLatency(read(rows), NOW);
    const replayed = await fleetMergeLatency(read([...rows, ...rows, rows[0]]), NOW);
    expect(clean.duplicate_events).toBe(0);
    expect(replayed.duplicate_events).toBe(rows.length + 1);
    expect(replayed.queue_timelines).toEqual(clean.queue_timelines);
    expect(replayed.queue_state_time).toEqual(clean.queue_state_time);
    expect(replayed.queue_timelines?.[0]).toMatchObject({ enqueue_to_eligible_s: 60, eligible_to_merge_s: 30, wait_by_reason_s: { required_checks: 60 } });
    expect(replayed.queue_timelines?.find((t) => t.pr === 2)?.checks).toEqual({ required_failures: 1, unrelated_failures: 0, unknown_failures: 0 });
    expect(formatMergeLatency(replayed)).toContain(`${rows.length + 1} repeated events counted once.`);
  });

  it('keeps distinct observations of one boundary ambiguous, and untimed rows as written', async () => {
    const distinct = await fleetMergeLatency(read([...rows, ev(1, 'queued', 90)]), NOW);
    expect(distinct.duplicate_events).toBe(0);
    expect(distinct.queue_timelines?.[0]).toMatchObject({ enqueued_at: null, enqueue_to_eligible_s: null });
    const untimed = { repo: REPO, pr: 3, type: 'auto_merge_enabled' };
    expect((await fleetMergeLatency(read([untimed, untimed]), NOW)).duplicate_events).toBe(0);
  });
});
