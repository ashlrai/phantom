/** Inert fixtures only. No provider calls, real home or credentials. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SkillCard } from '../src/core/types.js';
import {
  skillNudgeJobsFromLedger, syncSkillNudgesFromJobsLedger,
} from '../src/core/fleet/skill-nudge.js';
import { terminationOutcomeLedgerRows } from '../src/core/fleet/jobs-ledger-dialect.js';
import { readSkillCardCorpus, recordSkillCard } from '../src/core/fleet/skill-records.js';

// Exercise the actual record sanitizer without real filesystem I/O.
vi.mock('../src/core/fleet/skill-records.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/fleet/skill-records.js')>();
  return { ...actual, readSkillCardCorpus: vi.fn(), recordSkillCard: vi.fn() };
});

const line = (row: Record<string, unknown>): string => JSON.stringify(row);
const enqueue = (job: string, lane = 'codex', ts = '2026-10-28T09:00:00-0400') =>
  line({ event: 'enqueue', job, repo: 'ashlrai/phantom', lane, tier: 'work', ts });
const launch = (job: string, lane = 'codex', ts = '2026-10-28T10:00:00-0400') =>
  line({ event: 'launch', job, repo: 'ashlrai/phantom', lane, tier: 'work', ts });
const claim = (job: string, lane = 'codex', ts = '2026-10-28T09:59:00-0400') =>
  line({ event: 'claim', job, repo: 'ashlrai/phantom', lane, tier: 'work', launch_dedupe: true, ts });
const finish = (job: string, extra: Record<string, unknown> = {}, lane = 'codex') =>
  line({ event: 'finish', job, lane, wall_s: 60, exit_code: 1, empty: false, ts: '2026-10-28T12:00:00-0400', ...extra });
const outcome = (job: string, state: string, extra: Record<string, unknown> = {}) =>
  line({ event: 'outcome', job, state, repo: 'ashlrai/phantom', lane: 'codex', ts: '2026-10-28T15:00:00.000Z', ...extra });

let cards: SkillCard[];
let directory: string;
beforeEach(() => {
  cards = [];
  vi.mocked(readSkillCardCorpus).mockImplementation(() => ({ cards, sourceState: 'healthy', sourcePresent: true,
    filesScanned: 0, unreadableFiles: 0, invalidRows: 0, bytesScanned: 0, limitExceeded: false }));
  vi.mocked(recordSkillCard).mockImplementation(input => { cards.push(...(Array.isArray(input) ? input : [input])); });
  directory = realpathSync(mkdtempSync(join(tmpdir(), 'skill-nudge-ledger-')));
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

describe('skillNudgeJobsFromLedger', () => {
  it('keeps a replayed launch reservation from changing a later attempt\'s lane', () => {
    const job = 'RQ-RESERVATION';
    const ts = '2026-10-28T09:59:00-0400';
    const reservation = claim(job, 'claude', ts);
    const replay = line({ ts, launch_dedupe: true, tier: 'work', lane: 'claude', repo: 'ashlrai/phantom', job, event: 'claim' });
    const terminal = outcome(job, 'MERGED', { lane: undefined });
    expect(skillNudgeJobsFromLedger([
      reservation, launch(job), finish(job, { failure_class: 'quota' }), replay, terminal,
    ].join('\n'))).toEqual([
      { id: job, lane: 'codex', outcome: 'merged', failureClass: 'quota' },
    ]);
    expect(skillNudgeJobsFromLedger([
      reservation, line({ event: 'launch_terminal', job, reason: 'spawn-failed' }),
      outcome(job, 'CLOSED', { lane: undefined }),
    ].join('\n'))).toEqual([
      { id: job, lane: 'claude', outcome: 'failed', failureClass: 'spawn-failed' },
    ]);
  });

  it('keeps the standing merge evidence when an unknown event follows it', () => {
    const job = 'RQ-RECOVERY';
    const text = [
      launch(job), launch(job, 'codex', '2026-10-28T10:30:00-0400'), outcome(job, 'MERGED'),
      line({ event: 'constructor', job, lane: 'claude' }),
      line({ event: '__proto__', job: 'RQ-UNRESOLVED', lane: 'codex' }),
    ].join('\n');
    expect(skillNudgeJobsFromLedger(text)).toEqual([
      { id: job, lane: 'codex', outcome: 'merged', retries: 1 },
      { id: 'RQ-UNRESOLVED', lane: 'codex' },
    ]);
  });

  it('folds a retried merge into one job with retry and failure-class evidence', () => {
    const text = [
      enqueue('RQ-A'), claim('RQ-A'), launch('RQ-A'),
      finish('RQ-A', { failure_class: 'quota' }),
      launch('RQ-A', 'codex', '2026-10-28T13:00:00-0400'),
      outcome('RQ-A', 'MERGED'),
    ].join('\n');
    expect(skillNudgeJobsFromLedger(text)).toEqual([{
      id: 'RQ-A', lane: 'codex', outcome: 'merged', retries: 1, failureClass: 'quota',
    }]);
  });

  it('counts a dedupe claim and its launch as one attempt', () => {
    const text = [claim('RQ-B'), launch('RQ-B'), outcome('RQ-B', 'MERGED')].join('\n');
    const [job] = skillNudgeJobsFromLedger(text);
    expect(job).toMatchObject({ id: 'RQ-B', outcome: 'merged' });
    expect(job).not.toHaveProperty('retries');
  });

  it('keeps recovery lane and failure class across a no-launch outcome', async () => {
    const job = 'RQ-SKIPPED-RETRY';
    const noLaunch = outcome(job, 'DONE-NOOP', { lane: 'claude', launched: false });
    const rows = [
      launch(job),
      finish(job, { failure_class: 'quota' }),
      launch(job, 'codex', '2026-10-28T12:30:00-0400'),
      noLaunch,
    ];
    expect(skillNudgeJobsFromLedger(rows.join('\n'))).toEqual([
      { id: job, lane: 'codex', outcome: 'empty', retries: 1, failureClass: 'quota' },
    ]);

    const merge = line({ event: 'merged', job, ts: '2026-10-28T18:00:00Z' });
    const result = await syncSkillNudgesFromJobsLedger({
      jobsText: [...rows, merge].join('\n'), now: () => new Date('2026-10-28T20:00:00Z'),
    });
    expect(result.candidates).toBe(1);
    expect(cards.map(card => card.trigger)).toEqual(['codex: recover from quota']);
  });

  it('withholds recovery drafts when the only retry and recut evidence is marked no-launch', async () => {
    const job = 'RQ-NO-LAUNCH-EVIDENCE';
    const text = [
      launch(job), finish(job, { failure_class: 'quota' }),
      line({ event: 'recut_admission', job, action: 'ready' }),
      ...['launch', 'claim', 'batch_claim', 'launch_failed', 'finish'].map(event =>
        line({ event, job, lane: 'claude', launched: false, action: 'retry',
          reason: 'timeout', failure_class: 'timeout' })),
      outcome(job, 'MERGED'),
    ].join('\n');
    expect(skillNudgeJobsFromLedger(text)).toEqual([
      { id: job, lane: 'codex', outcome: 'merged', failureClass: 'quota' },
    ]);
    const result = await syncSkillNudgesFromJobsLedger({
      jobsText: text, now: () => new Date('2026-10-28T20:00:00Z'),
    });
    expect(result).toMatchObject({ state: 'read', folded: 1, candidates: 0 });
  });

  it('leaves recut readiness pending until a real dispatch follows a no-launch claim', () => {
    const job = 'RQ-RECUT-AFTER-SKIP';
    const text = [
      line({ event: 'recut_admission', job, action: 'ready' }),
      line({ event: 'claim', job, lane: 'claude', launched: false }),
      launch(job), outcome(job, 'MERGED'),
    ].join('\n');
    expect(skillNudgeJobsFromLedger(text)).toEqual([
      { id: job, lane: 'codex', outcome: 'merged', recuts: 1 },
    ]);
  });

  it('counts launch_failed retry receipts as retries and keeps their reason as the class', () => {
    const text = [
      launch('RQ-C'),
      line({ event: 'launch_failed', job: 'RQ-C', lane: 'codex', reason: 'launch_timeout', action: 'retry', attempt: 1, ts: '2026-10-28T10:30:00-0400' }),
      launch('RQ-C', 'codex', '2026-10-28T11:00:00-0400'),
      outcome('RQ-C', 'MERGED'),
    ].join('\n');
    const [job] = skillNudgeJobsFromLedger(text);
    expect(job).toMatchObject({ outcome: 'merged', retries: 2, failureClass: 'launch_timeout' });
  });

  it('ignores give_up launch failures for retries but keeps the reason', () => {
    const text = [
      launch('RQ-D'),
      line({ event: 'launch_failed', job: 'RQ-D', lane: 'codex', reason: 'launch_script_error', action: 'give_up', attempt: 3, ts: '2026-10-28T10:30:00-0400' }),
      outcome('RQ-D', 'CLOSED'),
    ].join('\n');
    const [job] = skillNudgeJobsFromLedger(text);
    expect(job).toMatchObject({ outcome: 'failed', failureClass: 'launch_script_error' });
    expect(job).not.toHaveProperty('retries');
  });

  it('resolves outcomes from phase fields regardless of event name, latest terminal wins', () => {
    const reconciled = line({ event: 'publish', job: 'RQ-E', outcome: 'MERGED',
      prUrl: 'https://github.com/ashlrai/phantom/pull/42', mergedAt: '2026-10-28T15:30:00.000Z', ts: '2026-10-28T15:31:00.000Z' });
    const text = [
      launch('RQ-E'), outcome('RQ-E', 'PUBLISHED'), reconciled,
      launch('RQ-F'), outcome('RQ-F', 'CLOSED'),
      launch('RQ-G'), outcome('RQ-G', 'DONE-NOOP', { launched: false }),
      launch('RQ-H'), outcome('RQ-H', 'CANCELLED'),
      launch('RQ-I'), outcome('RQ-I', 'OPEN'),
      launch('RQ-J'), line({ event: 'task_outcome', job: 'RQ-J', batch: 'B-1', lane: 'claude', outcome: 'done', ts: '2026-10-28T13:00:00-0400' }),
      launch('RQ-K'), line({ event: 'task_outcome', job: 'RQ-K', batch: 'B-1', lane: 'claude', outcome: 'failed', reason: 'Member worktree was not prepared for this session.', ts: '2026-10-28T13:00:00-0400' }),
      launch('RQ-L'), outcome('RQ-L', 'CLOSED'), outcome('RQ-L', 'MERGED'),
    ].join('\n');
    const jobs = skillNudgeJobsFromLedger(text);
    const byId = new Map(jobs.map(job => [job.id, job]));
    expect(byId.get('RQ-E')).toMatchObject({ outcome: 'merged' });
    expect(byId.get('RQ-F')).toMatchObject({ outcome: 'failed' });
    expect(byId.get('RQ-G')).toMatchObject({ outcome: 'empty' });
    expect(byId.get('RQ-H')).toMatchObject({ outcome: 'cancelled' });
    expect(byId.get('RQ-I')).not.toHaveProperty('outcome');
    expect(byId.get('RQ-J')).not.toHaveProperty('outcome');
    expect(byId.get('RQ-K')).toMatchObject({ outcome: 'failed' });
    expect(byId.get('RQ-L')).toMatchObject({ outcome: 'merged' });
  });

  it('reads the full jobs-ledger dialect: alias events, phase spellings and event-named outcomes', () => {
    const text = [
      // Reconciler-style merge: publish-shaped event, terminal phase in `phase`, alias stamp and PR link.
      launch('RQ-DIA1'),
      line({ type: 'publish', job: 'RQ-DIA1', phase: 'MERGED',
        pr_url: 'https://github.com/ashlrai/phantom/pull/42', recordedAt: '2026-10-28T15:30:00.000Z' }),
      // Closed outcome spelled `result` on a `kind` event.
      launch('RQ-DIA2'),
      line({ kind: 'outcome', job: 'RQ-DIA2', result: 'CLOSED',
        pr: 'https://github.com/ashlrai/phantom/pull/43', updatedAt: '2026-10-28T15:30:00.000Z' }),
      // Verdict carried only by the event name.
      launch('RQ-DIA3'),
      line({ event: 'merged', job: 'RQ-DIA3', lane: 'codex', ts: '2026-10-28T15:30:00.000Z' }),
      launch('RQ-DIA4'),
      line({ event: 'closed', job: 'RQ-DIA4', lane: 'codex', ts: '2026-10-28T15:30:00.000Z' }),
      // A bare outcome event names no verdict; a published row is not terminal.
      launch('RQ-DIA5'),
      line({ event: 'outcome', job: 'RQ-DIA5', lane: 'codex', ts: '2026-10-28T15:30:00.000Z' }),
      launch('RQ-DIA6'),
      line({ event: 'published', job: 'RQ-DIA6', outcome: 'PUBLISHED',
        url: 'https://github.com/ashlrai/phantom/pull/44', ts: '2026-10-28T15:30:00.000Z' }),
      // Phase stays authoritative over the event name.
      launch('RQ-DIA7'),
      line({ event: 'closed', job: 'RQ-DIA7', conclusion: 'MERGED', lane: 'codex', ts: '2026-10-28T15:30:00.000Z' }),
    ].join('\n');
    const byId = new Map(skillNudgeJobsFromLedger(text).map(job => [job.id, job]));
    expect(byId.get('RQ-DIA1')).toMatchObject({ outcome: 'merged' });
    expect(byId.get('RQ-DIA2')).toMatchObject({ outcome: 'failed' });
    expect(byId.get('RQ-DIA3')).toMatchObject({ outcome: 'merged' });
    expect(byId.get('RQ-DIA4')).toMatchObject({ outcome: 'failed' });
    expect(byId.get('RQ-DIA5')).not.toHaveProperty('outcome');
    expect(byId.get('RQ-DIA6')).not.toHaveProperty('outcome');
    expect(byId.get('RQ-DIA7')).toMatchObject({ outcome: 'merged' });
  });

  it('marks reverted merges without dropping the merged outcome', () => {
    const text = [
      launch('RQ-M'), outcome('RQ-M', 'MERGED'),
      line({ event: 'revert', job: 'RQ-M', lane: 'codex', ts: '2026-10-28T16:00:00.000Z' }),
    ].join('\n');
    expect(skillNudgeJobsFromLedger(text)[0]).toMatchObject({ outcome: 'merged', reverted: true });
  });

  it.each(['before launch', 'after launch', 'after merge'])(
    'keeps a newer recovery eligible when an older PR is reverted %s', (position) => {
      const job = 'RQ-RECOVERY-REUSED';
      const oldUrl = 'https://github.com/ashlrai/phantom/pull/780';
      const newUrl = 'https://github.com/ashlrai/phantom/pull/781';
      const revert = line({
        event: 'reverted', job, lane: 'claude', html_url: oldUrl, ts: '2026-10-28T17:00:00Z',
      });
      const rows = [
        launch(job, 'claude'),
        outcome(job, 'MERGED', { url: oldUrl, lane: 'claude' }),
        ...(position === 'before launch' ? [revert] : []),
        launch(job, 'codex', '2026-10-28T11:30:00-0400'),
        ...(position === 'after launch' ? [revert] : []),
        outcome(job, 'MERGED', { url: newUrl, ts: '2026-10-28T16:30:00Z', lane: undefined }),
        ...(position === 'after merge' ? [revert] : []),
      ];
      expect(skillNudgeJobsFromLedger(rows.join('\n'))).toEqual([
        { id: job, lane: 'codex', outcome: 'merged', retries: 1 },
      ]);

      const currentRevert = line({ phase: 'REVERTED', job, pr_url: newUrl, ts: '2026-10-28T18:00:00Z' });
      expect(skillNudgeJobsFromLedger([...rows, currentRevert].join('\n'))).toMatchObject([
        { id: job, outcome: 'merged', reverted: true },
      ]);
    });

  it('leaves the current recovery verdict intact when a revert names several PRs', () => {
    const job = 'RQ-RECOVERY-AMBIGUOUS';
    const url = 'https://github.com/ashlrai/phantom/pull/781';
    const rows = [
      launch(job),
      outcome(job, 'MERGED', { url }),
      line({ event: 'revert', job, lane: 'claude', url,
        html_url: 'https://github.com/ashlrai/phantom/pull/780', ts: '2026-10-28T17:00:00Z' }),
    ];
    expect(skillNudgeJobsFromLedger(rows.join('\n'))).toEqual([
      { id: job, lane: 'codex', outcome: 'merged' },
    ]);
  });

  it.each([
    ['standalone event', { event: 'revert', reverted_at: '2026-10-28T17:00:00Z' }],
    ['standalone phase', { phase: 'REVERTED', revertedAt: '2026-10-28T17:00:00Z' }],
    ['merge metadata', { phase: 'MERGED', reverted: true, revertedAt: '2026-10-28T17:00:00Z' }],
  ] as const)('honors the explicit revert time on %s', (kind, receipt) => {
    const job = 'RQ-REVERT-TIME';
    const text = [
      launch(job), launch(job, 'codex', '2026-10-28T10:30:00-0400'),
      ...(kind === 'merge metadata' ? [] : [outcome(job, 'MERGED')]),
      line({ job, ts: '2026-10-28T16:00:00Z', ...receipt }),
    ].join('\n');
    expect(skillNudgeJobsFromLedger(text, null, Date.parse('2026-10-28T16:59:59Z'))).toEqual([
      { id: job, lane: 'codex', outcome: 'merged', retries: 1 },
    ]);
    expect(skillNudgeJobsFromLedger(text, null, Date.parse('2026-10-28T17:00:00Z'))).toEqual([
      { id: job, lane: 'codex', outcome: 'merged', retries: 1, reverted: true },
    ]);
  });

  it('marks a merged job reverted when its unambiguous PR claim stands in the revert set', () => {
    const merge = (job: string, pr: number) => outcome(job, 'MERGED',
      { pr_url: `https://github.com/ashlrai/phantom/pull/${pr}` });
    const text = [
      launch('RQ-REV1'), merge('RQ-REV1', 777),
      launch('RQ-REV2'), merge('RQ-REV2', 778),
    ].join('\n');
    const keys = new Set(['ashlrai/phantom#777']);
    const byId = new Map(skillNudgeJobsFromLedger(text, keys).map(job => [job.id, job]));
    expect(byId.get('RQ-REV1')).toMatchObject({ outcome: 'merged', reverted: true });
    expect(byId.get('RQ-REV2')).toMatchObject({ outcome: 'merged' });
    expect(byId.get('RQ-REV2')).not.toHaveProperty('reverted');
    // No keys, an empty set and an unmatched key all leave the fold untouched.
    expect(skillNudgeJobsFromLedger(text)[0]).not.toHaveProperty('reverted');
    expect(skillNudgeJobsFromLedger(text, new Set())[0]).not.toHaveProperty('reverted');
    expect(skillNudgeJobsFromLedger(text, new Set(['ashlrai/phantom#999']))[0]).not.toHaveProperty('reverted');
  });

  it.each([
    'https://github.com/ashlrai/phantom/pull/779',
    'https://github.com/AshlrAI/Phantom/pull/779',
    'https://github.com/ashlrai/phantom/pull/779/',
  ])('never discounts a contested PR claim through %s', (competingUrl) => {
    const url = 'https://github.com/ashlrai/phantom/pull/779';
    const text = [
      launch('RQ-C1'), launch('RQ-C2'),
      outcome('RQ-C1', 'MERGED', { pr_url: url }),
      line({ event: 'publish', job: 'RQ-C2', pr_url: competingUrl, ts: '2026-10-28T15:30:00.000Z' }),
    ].join('\n');
    const byId = new Map(skillNudgeJobsFromLedger(text, new Set(['ashlrai/phantom#779']))
      .map(job => [job.id, job]));
    expect(byId.get('RQ-C1')).toMatchObject({ outcome: 'merged' });
    expect(byId.get('RQ-C1')).not.toHaveProperty('reverted');
  });

  it('binds the revert join to the standing verdict row, not earlier PR references', () => {
    const text = [
      launch('RQ-ERA'), outcome('RQ-ERA', 'MERGED',
        { pr_url: 'https://github.com/ashlrai/phantom/pull/780' }),
      launch('RQ-ERA'), outcome('RQ-ERA', 'MERGED',
        { pr_url: 'https://github.com/ashlrai/phantom/pull/781' }),
    ].join('\n');
    const [job] = skillNudgeJobsFromLedger(text, new Set(['ashlrai/phantom#780']));
    expect(job).toMatchObject({ outcome: 'merged' });
    expect(job).not.toHaveProperty('reverted');
  });

  it('recognizes a reverted merge through matching PR aliases behind a non-PR URL', () => {
    const text = outcome('RQ-ALIASES', 'MERGED', {
      url: 'https://github.com/ashlrai/phantom',
      pr_url: 'https://github.com/AshlrAI/Phantom/pull/777/',
      html_url: 'https://github.com/ashlrai/phantom/pull/777',
    });
    expect(skillNudgeJobsFromLedger(text, new Set(['ashlrai/phantom#777']))[0])
      .toMatchObject({ outcome: 'merged', reverted: true });
  });

  it('uses conflicting PR aliases to contest claims without attributing the revert to either job', () => {
    const url = 'https://github.com/ashlrai/phantom/pull/777';
    const text = [
      outcome('RQ-AMBIGUOUS', 'MERGED', {
        url: 'https://github.com/ashlrai/phantom/pull/778', html_url: url,
      }),
      outcome('RQ-OTHER', 'MERGED', { pr_url: url }),
    ].join('\n');
    expect(skillNudgeJobsFromLedger(text, new Set(['ashlrai/phantom#777', 'ashlrai/phantom#778'])))
      .toEqual([
        { id: 'RQ-AMBIGUOUS', lane: 'codex', outcome: 'merged' },
        { id: 'RQ-OTHER', lane: 'codex', outcome: 'merged' },
      ]);
  });

  it('excludes batch sessions and node-pool rows from the recovery fold and PR claims', () => {
    const url = 'https://github.com/ashlrai/phantom/pull/782';
    const text = [
      launch('RQ-BATCH-9'), launch('RQ-BATCH-9'),
      outcome('RQ-BATCH-9', 'MERGED', { pr_url: url }),
      line({ schema: 'fleet.session-pool.v1', job: 'sess:1', jobId: 'ready:x', pr_url: url,
        ts: '2026-10-28T10:00:00-0400' }),
      line({ schema: 'phm-node-runner.v1', event: 'finish', job: 'node:1', jobId: 'RQ-POOL',
        outcome: 'failed' }),
      line({ event: 'batch_claim', job: 'RQ-POOL', batch: 'RQ-BATCH-9', lane: 'codex' }),
      outcome('RQ-POOL', 'MERGED', { pr_url: url }),
    ].join('\n');
    expect(skillNudgeJobsFromLedger(text, new Set(['ashlrai/phantom#782']))).toEqual([
      { id: 'RQ-POOL', lane: 'codex', outcome: 'merged', reverted: true },
    ]);
  });

  it('does not mark non-merged outcomes reverted through the standing set', () => {
    const text = [
      launch('RQ-NM'),
      outcome('RQ-NM', 'CLOSED', { pr_url: 'https://github.com/ashlrai/phantom/pull/783' }),
    ].join('\n');
    const [job] = skillNudgeJobsFromLedger(text, new Set(['ashlrai/phantom#783']));
    expect(job).toMatchObject({ outcome: 'failed' });
    expect(job).not.toHaveProperty('reverted');
  });

  it('marks a merged job brokeMaster when its unambiguous PR claim stands in the breakage set', () => {
    const merge = (job: string, pr: number) => outcome(job, 'MERGED',
      { pr_url: `https://github.com/ashlrai/phantom/pull/${pr}` });
    const text = [
      launch('RQ-BRK1'), merge('RQ-BRK1', 784),
      launch('RQ-BRK2'), merge('RQ-BRK2', 785),
    ].join('\n');
    // The breakage set is the fourth argument; the revert set stays empty.
    const keys = new Set(['ashlrai/phantom#784']);
    const byId = new Map(skillNudgeJobsFromLedger(text, new Set(), Date.now(), keys)
      .map(job => [job.id, job]));
    expect(byId.get('RQ-BRK1')).toMatchObject({ outcome: 'merged', brokeMaster: true });
    expect(byId.get('RQ-BRK1')).not.toHaveProperty('reverted');
    expect(byId.get('RQ-BRK2')).toMatchObject({ outcome: 'merged' });
    expect(byId.get('RQ-BRK2')).not.toHaveProperty('brokeMaster');
    // Absent, empty and unmatched breakage keys all leave the fold untouched.
    expect(skillNudgeJobsFromLedger(text)[0]).not.toHaveProperty('brokeMaster');
    expect(skillNudgeJobsFromLedger(text, new Set(), Date.now(), new Set())[0])
      .not.toHaveProperty('brokeMaster');
    expect(skillNudgeJobsFromLedger(text, new Set(), Date.now(), new Set(['ashlrai/phantom#999']))[0])
      .not.toHaveProperty('brokeMaster');
  });

  it('keeps reverted and brokeMaster as distinct marks when a PR stands in both sets', () => {
    const text = [
      launch('RQ-BOTH'),
      outcome('RQ-BOTH', 'MERGED', { pr_url: 'https://github.com/ashlrai/phantom/pull/786' }),
    ].join('\n');
    const keys = new Set(['ashlrai/phantom#786']);
    const [job] = skillNudgeJobsFromLedger(text, keys, Date.now(), keys);
    expect(job).toMatchObject({ outcome: 'merged', reverted: true, brokeMaster: true });
  });

  it('does not mark non-merged outcomes brokeMaster through the standing set', () => {
    const text = [
      launch('RQ-NMB'),
      outcome('RQ-NMB', 'CLOSED', { pr_url: 'https://github.com/ashlrai/phantom/pull/787' }),
    ].join('\n');
    const [job] = skillNudgeJobsFromLedger(text, new Set(), Date.now(), new Set(['ashlrai/phantom#787']));
    expect(job).toMatchObject({ outcome: 'failed' });
    expect(job).not.toHaveProperty('brokeMaster');
  });

  it('never marks a contested PR claim brokeMaster through the breakage set', () => {
    const url = 'https://github.com/ashlrai/phantom/pull/788';
    const text = [
      launch('RQ-BC1'), launch('RQ-BC2'),
      outcome('RQ-BC1', 'MERGED', { pr_url: url }),
      line({ event: 'publish', job: 'RQ-BC2', pr_url: url, ts: '2026-10-28T15:30:00.000Z' }),
    ].join('\n');
    const byId = new Map(skillNudgeJobsFromLedger(text, new Set(), Date.now(),
      new Set(['ashlrai/phantom#788'])).map(job => [job.id, job]));
    expect(byId.get('RQ-BC1')).toMatchObject({ outcome: 'merged' });
    expect(byId.get('RQ-BC1')).not.toHaveProperty('brokeMaster');
  });

  it('uses the last execution-side lane and ignores queue hints', () => {
    const text = [
      enqueue('RQ-N', 'fast'), launch('RQ-N', 'codex'),
      finish('RQ-N', {}, 'devin'),
    ].join('\n');
    expect(skillNudgeJobsFromLedger(text)[0]).toMatchObject({ lane: 'devin' });
  });

  it('uses observed failure classifications through aliases and later unknown values', () => {
    expect(skillNudgeJobsFromLedger([
      finish('RQ-A', { failure_class: 'UNKNOWN', failure_reason: 'quota' }),
      finish('RQ-A', { failure_class: 'unknown' }),
      outcome('RQ-A', 'MERGED'),
      finish('RQ-B', { failure_class: 'unknown' }),
      outcome('RQ-B', 'CLOSED'),
    ].join('\n'))).toEqual([
      { id: 'RQ-A', lane: 'codex', outcome: 'merged', failureClass: 'quota' },
      { id: 'RQ-B', lane: 'codex', outcome: 'failed' },
    ]);
  });

  it('uses eventless terminal lane evidence and preserves known lanes through unknown values', () => {
    const text = [
      enqueue('RQ-N1', 'fast'),
      line({ job: 'RQ-N1', state: 'MERGED', pool: 'devin' }),
      launch('RQ-N2', 'codex'),
      line({ job: 'RQ-N2', state: 'MERGED', lane: 'unknown' }),
      enqueue('RQ-N3', 'fast'),
      line({ job: 'RQ-N3', state: 'MERGED' }),
    ].join('\n');
    expect(skillNudgeJobsFromLedger(text)).toEqual([
      { id: 'RQ-N1', lane: 'devin', outcome: 'merged' },
      { id: 'RQ-N2', lane: 'codex', outcome: 'merged' },
      { id: 'RQ-N3', lane: 'unknown', outcome: 'merged' },
    ]);
  });

  it('ignores enqueued lane hints and uses the first observed execution lane alias', () => {
    const text = [
      line({ job: 'RQ-N4', event: 'launch', lane: 'UNKNOWN', pool: 'codex', arm: 'devin' }),
      line({ job: 'RQ-N4', type: 'enqueued', lane: 'fast' }),
      line({ job: 'RQ-N4', state: 'MERGED' }),
      line({ job: 'RQ-N5', kind: 'enqueued', pool: 'fast' }),
      line({ job: 'RQ-N5', state: 'MERGED' }),
      line({ job: 'RQ-N6', state: 'MERGED', lane: 'unknown', pool: 'unknown', arm: 'devin' }),
    ].join('\n');
    expect(skillNudgeJobsFromLedger(text)).toEqual([
      { id: 'RQ-N4', lane: 'codex', outcome: 'merged' },
      { id: 'RQ-N5', lane: 'unknown', outcome: 'merged' },
      { id: 'RQ-N6', lane: 'devin', outcome: 'merged' },
    ]);
  });

  it('keeps only identifier-safe failure classes and prefers finish fields', () => {
    const text = [
      launch('RQ-O'),
      finish('RQ-O', { failure_reason: 'agent_exit_nonzero', pool_error: 'rate_limit' }),
      finish('RQ-O', { failure_class: 'quota', failure_reason: null, pool_error: null }),
      launch('RQ-P'),
      finish('RQ-P', { failure_reason: 'Member worktree prose is not a class' }),
      launch('RQ-Q'),
      line({ event: 'task_outcome', job: 'RQ-Q', batch: 'B-2', lane: 'claude', outcome: 'failed', reason: 'not identifier safe at all!!', ts: '2026-10-28T13:00:00-0400' }),
    ].join('\n');
    const byId = new Map(skillNudgeJobsFromLedger(text).map(job => [job.id, job]));
    expect(byId.get('RQ-O')).toMatchObject({ failureClass: 'quota' });
    expect(byId.get('RQ-P')).not.toHaveProperty('failureClass');
    expect(byId.get('RQ-Q')).not.toHaveProperty('failureClass');
  });

  it('counts dispatched recuts once despite repeated admission checks', () => {
    const ready = line({ event: 'recut_admission', job: 'RQ-S', repo: 'phantom', action: 'ready', reason: 'recut-no-current-coverage', repeatOf: null, ts: '2026-10-28T11:00:00-0400' });
    const text = [
      line({ event: 'batch_claim', job: 'RQ-R', batch: 'B-3', repo: 'ashlrai/phantom', lane: 'claude', tier: 'fast', ts: '2026-10-28T10:00:00-0400' }),
      line({ event: 'batch_claim', job: 'RQ-R', batch: 'B-4', repo: 'ashlrai/phantom', lane: 'claude', tier: 'fast', ts: '2026-10-28T11:00:00-0400' }),
      line({ event: 'recut_admission', job: 'RQ-S', repo: 'phantom', action: 'defer', reason: 'recut-in-flight', repeatOf: 'RQ-PHX-RECUT1L1', ts: '2026-10-28T10:00:00-0400' }),
      ready, ready, claim('RQ-S', 'codex', '2026-10-28T11:01:00-0400'),
      launch('RQ-S', 'codex', '2026-10-28T11:02:00-0400'),
      line({ event: 'recut_admission', job: 'RQ-T', repo: 'phantom', action: 'skip', reason: 'recut-already-merged', repeatOf: 'RQ-PHX-RECUT2L1', ts: '2026-10-28T10:00:00-0400' }),
      launch('RQ-T'),
      outcome('RQ-R', 'MERGED'), outcome('RQ-S', 'MERGED'), outcome('RQ-T', 'MERGED'),
    ].join('\n');
    const byId = new Map(skillNudgeJobsFromLedger(text).map(job => [job.id, job]));
    expect(byId.get('RQ-R')).toMatchObject({ outcome: 'merged', retries: 1 });
    expect(byId.get('RQ-S')).toEqual({ id: 'RQ-S', lane: 'codex', outcome: 'merged', recuts: 1 });
    expect(byId.get('RQ-T')).not.toHaveProperty('recuts');
  });

  it('orders resolved jobs by latest terminal outcome and ignores malformed rows', () => {
    const text = [
      'not json',
      '[]',
      line({ event: 'launch', job: 'has space!', lane: 'codex' }),
      line({ event: 'launch', repo: 'ashlrai/phantom' }),
      launch('RQ-U'), launch('RQ-V'), outcome('RQ-U', 'CLOSED'), outcome('RQ-V', 'MERGED'),
      launch('RQ-W', 'bad lane!!'), outcome('RQ-W', 'MERGED'),
      enqueue('RQ-U', 'fast'),
    ].join('\n');
    const jobs = skillNudgeJobsFromLedger(text);
    expect(jobs.map(job => job.id)).toEqual(['RQ-U', 'RQ-V', 'RQ-W']);
    // The launch's unparseable lane is rejected; the outcome row's valid lane wins.
    expect(jobs[2]).toMatchObject({ lane: 'codex', outcome: 'merged' });
  });

  it('binds recovery evidence to the latest terminal row in ledger order', () => {
    const retry = (job: string) => [
      line({ job, event: 'recut_admission', action: 'ready' }),
      launch(job, 'devin'),
      line({ job, event: 'launch_failed', lane: 'devin', reason: 'quota', ts: '2026-10-28T14:00:00Z' }),
    ];
    const text = [
      launch('RQ-MERGED'), outcome('RQ-MERGED', 'MERGED'), ...retry('RQ-MERGED'),
      launch('RQ-RETRIED'), outcome('RQ-RETRIED', 'CLOSED'), ...retry('RQ-RETRIED'),
      line({ job: 'RQ-RETRIED', state: 'MERGED' }),
    ].join('\n');

    expect(skillNudgeJobsFromLedger(text)).toEqual([
      { id: 'RQ-MERGED', lane: 'codex', outcome: 'merged' },
      { id: 'RQ-RETRIED', lane: 'devin', outcome: 'merged', retries: 1, recuts: 1, failureClass: 'quota' },
    ]);
  });

  it('lets a later receipt verdict supersede an earlier merge in ledger order', () => {
    const text = [
      launch('RQ-T1'), outcome('RQ-T1', 'MERGED'),
      launch('RQ-T1', 'codex', '2026-10-28T13:00:00-0400'),
      finish('RQ-T1', { failure_class: 'quota' }, 'codex'),
      launch('RQ-T2'), outcome('RQ-T2', 'MERGED'),
      line({ event: 'publish', job: 'RQ-T2', lane: 'codex', class: 'abort_quota', ts: '2026-10-28T16:00:00Z' }),
    ].join('\n');
    const byId = new Map(skillNudgeJobsFromLedger(text).map(job => [job.id, job]));
    // A re-dispatched attempt's finish failure and a late publish refusal are
    // the job's latest terminal records — positional, like a later CLOSED row.
    expect(byId.get('RQ-T1')).toMatchObject({ outcome: 'failed', retries: 1, failureClass: 'quota' });
    expect(byId.get('RQ-T2')).toMatchObject({ outcome: 'failed', failureClass: 'abort_quota' });
  });

  it('counts only distinct timestamped launch failure retries', () => {
    const job = 'RQ-RETRY-REPLAY';
    const retry = (ts: string) => line({ job, event: 'launch_failed', action: 'retry', reason: 'quota', ts });
    const first = retry('2026-10-28T13:00:00Z');
    const second = retry('2026-10-28T13:30:00Z');
    const text = [first, second, first, outcome(job, 'MERGED')].join('\n');

    expect(skillNudgeJobsFromLedger(text)).toEqual([
      { id: job, lane: 'codex', outcome: 'merged', retries: 2, failureClass: 'quota' },
    ]);
  });

  it.each(['finish', 'launch_failed', 'launch_terminal'])('keeps the newer class and lane when a %s receipt replays', event => {
    const job = 'RQ-CLASS-REPLAY';
    const earlier = line({ job, event, lane: 'claude', failure_class: 'quota', reason: 'quota', ts: '2026-10-28T13:00:00Z' });
    const latest = finish(job, { failure_class: 'timeout', ts: '2026-10-28T14:00:00Z' });
    const text = [earlier, latest, earlier, line({ job, state: 'MERGED' })].join('\n');

    expect(skillNudgeJobsFromLedger(text)).toEqual([
      { id: job, lane: 'codex', outcome: 'merged', failureClass: 'timeout' },
    ]);
  });

  it('resolves failed from finish failure evidence without any phase row', () => {
    const text = [
      launch('RQ-X1'), finish('RQ-X1', { exit_code: 1, failure_class: null, failure_reason: null, pool_error: null }),
      launch('RQ-X2'), finish('RQ-X2', { exit_code: 0, failure_class: 'quota' }),
      launch('RQ-X3'), finish('RQ-X3', { exit_code: 0, failure_reason: 'provider_rate_limit' }),
      launch('RQ-X4'), finish('RQ-X4', { exit_code: 0, empty: false }),
      launch('RQ-X5'), line({ event: 'launch_terminal', job: 'RQ-X5', lane: 'codex', reason: 'spawn-failed' }),
    ].join('\n');
    const byId = new Map(skillNudgeJobsFromLedger(text).map(job => [job.id, job]));
    expect(byId.get('RQ-X1')).toMatchObject({ outcome: 'failed' });
    expect(byId.get('RQ-X1')).not.toHaveProperty('failureClass');
    expect(byId.get('RQ-X2')).toMatchObject({ outcome: 'failed', failureClass: 'quota' });
    expect(byId.get('RQ-X3')).toMatchObject({ outcome: 'failed', failureClass: 'provider_rate_limit' });
    // A clean nonzero-work finish and launch machinery stay unresolved.
    expect(byId.get('RQ-X4')).not.toHaveProperty('outcome');
    expect(byId.get('RQ-X5')).not.toHaveProperty('outcome');
  });

  it('resolves empty finishes by the recorded or derived empty class', () => {
    const text = [
      launch('RQ-E1'), finish('RQ-E1', { exit_code: 0, empty: true, empty_class: 'no_diff' }),
      launch('RQ-E2'), finish('RQ-E2', { exit_code: 1, empty: true, empty_class: 'error' }),
      launch('RQ-E3'), finish('RQ-E3', { exit_code: 0, empty: true, empty_class: 'unknown' }),
      launch('RQ-E4'), finish('RQ-E4', { exit_code: null, empty: true }),
      launch('RQ-E5'), finish('RQ-E5', { exit_code: 0, empty: true, empty_class: 'no_diff', pool_error: 'rate_limit' }),
      launch('RQ-E6'), finish('RQ-E6', { exit_code: 0, empty: true, empty_class: 'no_diff', failure_reason: 'agent_exit_nonzero' }),
    ].join('\n');
    const byId = new Map(skillNudgeJobsFromLedger(text).map(job => [job.id, job]));
    expect(byId.get('RQ-E1')).toMatchObject({ outcome: 'empty' });
    expect(byId.get('RQ-E2')).toMatchObject({ outcome: 'failed' });
    expect(byId.get('RQ-E3')).toMatchObject({ outcome: 'failed' });
    // No exit status recorded derives unknown — failure-conservative like the siblings.
    expect(byId.get('RQ-E4')).toMatchObject({ outcome: 'failed' });
    // A no_diff label never hides contradictory pool-error or cause evidence.
    expect(byId.get('RQ-E5')).toMatchObject({ outcome: 'failed' });
    expect(byId.get('RQ-E6')).toMatchObject({ outcome: 'failed' });
  });

  it('lets a later phase verdict supersede a receipt-resolved failure', () => {
    const text = [
      launch('RQ-S1'), finish('RQ-S1', { failure_class: 'quota' }),
      launch('RQ-S1', 'codex', '2026-10-28T13:00:00-0400'), outcome('RQ-S1', 'MERGED'),
      launch('RQ-S2'),
      line({ event: 'launch_failed', job: 'RQ-S2', lane: 'codex', reason: 'launch_timeout', action: 'give_up', attempt: 3, ts: '2026-10-28T10:30:00-0400' }),
      outcome('RQ-S2', 'MERGED'),
      launch('RQ-S3'),
      line({ event: 'publish', job: 'RQ-S3', lane: 'codex', class: 'abort_secret_shape', ts: '2026-10-28T11:00:00-0400' }),
      outcome('RQ-S3', 'MERGED'),
    ].join('\n');
    const byId = new Map(skillNudgeJobsFromLedger(text).map(job => [job.id, job]));
    expect(byId.get('RQ-S1')).toMatchObject({ outcome: 'merged', retries: 1, failureClass: 'quota' });
    expect(byId.get('RQ-S2')).toMatchObject({ outcome: 'merged', failureClass: 'launch_timeout' });
    expect(byId.get('RQ-S3')).toMatchObject({ outcome: 'merged', failureClass: 'abort_secret_shape' });
  });

  it('keeps phase fields authoritative over receipt evidence on the same row', () => {
    const text = [
      launch('RQ-P1'), line({ event: 'finish', job: 'RQ-P1', lane: 'codex', exit_code: 1, phase: 'MERGED', ts: '2026-10-28T12:00:00-0400' }),
      launch('RQ-P2'), line({ event: 'publish', job: 'RQ-P2', lane: 'codex', class: 'denied', outcome: 'MERGED', ts: '2026-10-28T12:00:00-0400' }),
    ].join('\n');
    const byId = new Map(skillNudgeJobsFromLedger(text).map(job => [job.id, job]));
    expect(byId.get('RQ-P1')).toMatchObject({ outcome: 'merged' });
    expect(byId.get('RQ-P2')).toMatchObject({ outcome: 'merged' });
  });

  it('resolves launch_failed give_up as failed and keeps its reason as the class', () => {
    const text = [
      launch('RQ-G1'),
      line({ event: 'launch_failed', job: 'RQ-G1', lane: 'codex', reason: 'local_backend_unavailable', class: 'permanent', action: 'give_up', attempt: 3, ts: '2026-10-28T10:30:00-0400' }),
      launch('RQ-G2'),
      line({ event: 'launch_failed', job: 'RQ-G2', lane: 'codex', reason: 'launch_timeout', action: 'retry', attempt: 1, ts: '2026-10-28T10:30:00-0400' }),
    ].join('\n');
    const byId = new Map(skillNudgeJobsFromLedger(text).map(job => [job.id, job]));
    expect(byId.get('RQ-G1')).toMatchObject({ outcome: 'failed', failureClass: 'local_backend_unavailable' });
    expect(byId.get('RQ-G2')).not.toHaveProperty('outcome');
    expect(byId.get('RQ-G2')).toMatchObject({ failureClass: 'launch_timeout' });
  });

  it('folds synthesized termination rows as failed jobs ahead of recorded verdicts', () => {
    const nowMs = Date.parse('2026-10-28T20:00:00Z');
    const stops = [
      line({ at: '2026-10-28T14:10:00Z', id: 'RQ-K1', pids: [11], outcome: 'stopped', by: 'stuck-jobs' }),
      line({ at: '2026-10-28T14:30:00Z', id: 'RQ-K2', pids: [12], outcome: 'stopped', by: 'stuck-jobs' }),
      // A kill whose job later recorded a real merge: the jobs.jsonl verdict wins.
      line({ at: '2026-10-28T14:40:00Z', id: 'RQ-BOTH', pids: [14], outcome: 'stopped', by: 'stuck-jobs' }),
      // Operator stops are deliberate acts, never reaper evidence.
      line({ at: '2026-10-28T14:45:00Z', id: 'RQ-O1', pids: [13], outcome: 'stopped', by: 'verse-operator' }),
    ].join('\n');
    const ghosts = line({ at: '2026-10-28T14:20:00Z', job: 'RQ-G1', action: 'ghost-closed' });
    const events = '2026-10-28T14:50:00Z REAP TIMEOUT RQ-T1 lane=codex age=3700s limit=3600s';
    const jobs = [
      ...['RQ-K1', 'RQ-K2', 'RQ-G1', 'RQ-T1', 'RQ-BOTH'].map(id => launch(id, 'codex')),
      outcome('RQ-BOTH', 'MERGED'),
    ].join('\n');
    const synthesized = terminationOutcomeLedgerRows(jobs, events, stops, ghosts, nowMs);
    const byId = new Map(skillNudgeJobsFromLedger(`${synthesized}\n${jobs}`, null, nowMs)
      .map(job => [job.id, job]));
    // Reaper kills and the watchdog verdict resolve failed with their fixed classes.
    expect(byId.get('RQ-K1')).toMatchObject({ outcome: 'failed', lane: 'codex', failureClass: 'stuck-kill' });
    expect(byId.get('RQ-K2')).toMatchObject({ outcome: 'failed', lane: 'codex', failureClass: 'stuck-kill' });
    expect(byId.get('RQ-G1')).toMatchObject({ outcome: 'failed', lane: 'codex', failureClass: 'ghost-closed' });
    expect(byId.get('RQ-T1')).toMatchObject({ outcome: 'failed', lane: 'codex', failureClass: 'reap_timeout' });
    // The operator stop minted no row, and a recorded merge stays authoritative
    // over synthesized termination evidence for the same job — while the kill's
    // class survives as recovery evidence, like a finish-receipt class does.
    expect(byId.has('RQ-O1')).toBe(false);
    expect(byId.get('RQ-BOTH')).toMatchObject({ outcome: 'merged', failureClass: 'stuck-kill' });
  });

  it('resolves publish-station refusals as failed and keeps the refusal class', () => {
    const text = [
      launch('RQ-B1'), finish('RQ-B1', { exit_code: 0, empty: false }),
      line({ event: 'publish', job: 'RQ-B1', lane: 'codex', class: 'denied', ts: '2026-10-28T11:00:00-0400' }),
      launch('RQ-B2'),
      line({ event: 'published', job: 'RQ-B2', lane: 'codex', class: 'abort_secret_shape', ts: '2026-10-28T11:00:00-0400' }),
      launch('RQ-B3'),
      line({ event: 'publish', job: 'RQ-B3', lane: 'codex', class: 'pr', url: 'https://github.com/ashlrai/phantom/pull/900', ts: '2026-10-28T11:00:00-0400' }),
      launch('RQ-B4'),
      line({ event: 'publish', job: 'RQ-B4', lane: 'codex', class: 'empty', ts: '2026-10-28T11:00:00-0400' }),
      launch('RQ-B5'),
      line({ event: 'publish', job: 'RQ-B5', lane: 'codex', class: 'DENIED', ts: '2026-10-28T11:00:00-0400' }),
      launch('RQ-B6'),
      line({ event: 'publish', job: 'RQ-B6', lane: 'codex', class: 'not a label at all!!', ts: '2026-10-28T11:00:00-0400' }),
    ].join('\n');
    const byId = new Map(skillNudgeJobsFromLedger(text).map(job => [job.id, job]));
    expect(byId.get('RQ-B1')).toMatchObject({ outcome: 'failed', failureClass: 'denied' });
    expect(byId.get('RQ-B2')).toMatchObject({ outcome: 'failed', failureClass: 'abort_secret_shape' });
    // Non-refusal publish verdicts and unbounded class spellings stay unresolved.
    for (const id of ['RQ-B3', 'RQ-B4', 'RQ-B5', 'RQ-B6']) {
      expect(byId.get(id)).not.toHaveProperty('outcome');
      expect(byId.get(id)).not.toHaveProperty('failureClass');
    }
  });
});

describe('syncSkillNudgesFromJobsLedger', () => {
  const NOW = () => new Date('2026-10-28T20:00:00.000Z');

  it('drafts generic retry recovery when the failure class belongs to a previous lane', async () => {
    const job = 'RQ-LANE-MOVE';
    const text = [
      launch(job, 'claude'),
      finish(job, { failure_class: 'quota' }, 'claude'),
      launch(job, 'devin', '2026-10-28T13:00:00-0400'),
      outcome(job, 'MERGED', { lane: 'devin' }),
    ].join('\n');

    expect(skillNudgeJobsFromLedger(text)).toEqual([
      { id: job, lane: 'devin', outcome: 'merged', retries: 1 },
    ]);
    const result = await syncSkillNudgesFromJobsLedger({ jobsText: text, now: NOW });
    expect(result.candidates).toBe(1);
    expect(cards.map(card => card.trigger)).toEqual(['devin: recover after retry']);
  });

  it.each(['ready', 'defer', 'skip'])('keeps the latest recut admission when an earlier %s receipt replays', async action => {
    const job = 'RQ-RECUT-REPLAY';
    const admission = (action: string, ts: string) => line({ job, event: 'recut_admission', action, ts });
    const earlier = admission(action, '2026-10-28T13:00:00Z');
    const latest = admission(action === 'ready' ? 'defer' : 'ready', '2026-10-28T13:30:00Z');
    const text = [earlier, latest, earlier, launch(job), outcome(job, 'MERGED')].join('\n');

    const recut = action !== 'ready';
    expect(skillNudgeJobsFromLedger(text)).toEqual([
      { id: job, lane: 'codex', outcome: 'merged', ...(recut ? { recuts: 1 } : {}) },
    ]);
    const result = await syncSkillNudgesFromJobsLedger({ jobsText: text, now: NOW });
    expect(result.candidates).toBe(recut ? 1 : 0);
  });

  it.each(['launch', 'claim', 'batch_claim'])('ignores a replayed %s after recut admission', async event => {
    const job = 'RQ-REPLAY';
    const receipt = line({ event, job, lane: 'codex', ts: '2026-10-28T14:00:00Z' });
    const text = [
      receipt,
      line({ event: 'recut_admission', job, action: 'ready' }),
      receipt,
      outcome(job, 'MERGED'),
    ].join('\n');

    expect(skillNudgeJobsFromLedger(text)).toEqual([{ id: job, lane: 'codex', outcome: 'merged' }]);
    const result = await syncSkillNudgesFromJobsLedger({ jobsText: text, now: NOW });
    expect(result.candidates).toBe(0);
    expect(cards).toHaveLength(0);
  });

  it('does not learn a retry from a dispatch receipt reserialized with reordered fields', async () => {
    const job = 'RQ-RESERIALIZED';
    const ts = '2026-10-28T14:00:00Z';
    const text = [
      line({ event: 'launch', job, lane: 'codex', ts }),
      JSON.stringify({ ts, lane: 'codex', job, event: 'launch' }, null, ' ').replaceAll('\n', ''),
      outcome(job, 'MERGED'),
    ].join('\n');

    expect(skillNudgeJobsFromLedger(text)).toEqual([{ id: job, lane: 'codex', outcome: 'merged' }]);
    const result = await syncSkillNudgesFromJobsLedger({ jobsText: text, now: NOW });
    expect(result.candidates).toBe(0);
  });

  it.each(['ts', 'mergedAt'])('waits for a merge with a future %s', async field => {
    const job = 'RQ-REC';
    const future = '2026-10-28T21:00:00.000Z';
    const text = [launch(job), launch(job, 'codex', '2026-10-28T10:30:00-0400'), outcome(job, 'MERGED', { [field]: future })].join('\n');

    const early = await syncSkillNudgesFromJobsLedger({ jobsText: text, now: NOW });
    expect(early.candidates).toBe(0);
    expect(cards).toHaveLength(0);
    const observed = await syncSkillNudgesFromJobsLedger({ jobsText: text, now: () => new Date(future) });
    expect(observed.candidates).toBe(1);
    expect(cards[0]?.sourceJobIds).toEqual([job]);
  });

  it.each([true, false])('uses terminal outcome order for recurrence (third failure before merge: %s)', async beforeMerge => {
    const firstFailures = ['RQ-F1', 'RQ-F2'].flatMap(id => [
      launch(id), finish(id, { failure_class: 'quota' }), outcome(id, 'CLOSED'),
    ]);
    const thirdFailure = outcome('RQ-F3', 'CLOSED');
    const merge = outcome('RQ-REC', 'MERGED');
    const text = [
      ...firstFailures,
      launch('RQ-F3'), finish('RQ-F3', { failure_class: 'quota' }),
      launch('RQ-REC'), finish('RQ-REC', { failure_class: 'quota', exit_code: 0 }),
      ...(beforeMerge ? [thirdFailure, merge, enqueue('RQ-F3')] : [merge, thirdFailure, enqueue('RQ-REC')]),
    ].join('\n');

    await syncSkillNudgesFromJobsLedger({ jobsText: text, now: NOW });

    expect(cards.map(card => card.sourceJobIds)).toEqual(beforeMerge ? [['RQ-F1', 'RQ-F2', 'RQ-F3', 'RQ-REC']] : []);
  });

  it.each([true, false])('preserves recurrence across a terminal replay (third failure before merge: %s)', async beforeMerge => {
    const failures = ['RQ-F1', 'RQ-F2'].flatMap(id => [
      launch(id), finish(id, { failure_class: 'quota' }), outcome(id, 'CLOSED'),
    ]);
    const thirdFailure = outcome('RQ-F3', 'CLOSED');
    const merge = outcome('RQ-REC', 'MERGED', { ts: undefined, mergedAt: '2026-10-28T15:00:00Z' });
    const [first, second] = beforeMerge ? [thirdFailure, merge] : [merge, thirdFailure];
    const reserialized = line(Object.fromEntries(Object.entries(JSON.parse(first)).reverse()));
    const text = [
      ...failures,
      launch('RQ-F3'), finish('RQ-F3', { failure_class: 'quota' }),
      launch('RQ-REC'), finish('RQ-REC', { failure_class: 'quota', exit_code: 0 }),
      first, second, first, reserialized,
    ].join('\n');

    await syncSkillNudgesFromJobsLedger({ jobsText: text, now: NOW });

    expect(cards.map(card => card.sourceJobIds)).toEqual(beforeMerge ? [['RQ-F1', 'RQ-F2', 'RQ-F3', 'RQ-REC']] : []);
  });

  it('folds injected ledger text into persisted candidate cards', async () => {
    const failed = (id: string) => [
      launch(id, 'codex', `2026-10-28T10:0${id.slice(-1)}:00-0400`),
      finish(id, { failure_class: 'quota' }),
      outcome(id, 'CLOSED'),
    ];
    const mergedJob = [
      launch('RQ-REC', 'codex'), finish('RQ-REC', { failure_class: 'quota' }),
      launch('RQ-REC', 'codex', '2026-10-28T13:00:00-0400'), outcome('RQ-REC', 'MERGED'),
    ];
    const text = [...failed('RQ-F1'), ...failed('RQ-F2'), ...failed('RQ-F3'), ...mergedJob].join('\n');
    const result = await syncSkillNudgesFromJobsLedger({ jobsText: text, now: NOW });
    expect(result).toMatchObject({ state: 'read', truncated: false, folded: 4, candidates: 1 });
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ status: 'candidate', source: 'imported',
      trigger: 'codex: recover from quota', sourceJobIds: ['RQ-F1', 'RQ-F2', 'RQ-F3', 'RQ-REC'] });
  });

  it('seeds recovery drafts from finish-receipt failures that never reached a phase row', async () => {
    const failed = (id: string, n: string) => [
      launch(id, 'codex', `2026-10-28T10:0${n}:00-0400`),
      finish(id, { failure_class: 'quota', exit_code: 1, empty: false }),
    ];
    const text = [
      ...failed('RQ-F1', '1'), ...failed('RQ-F2', '2'), ...failed('RQ-F3', '3'),
      launch('RQ-REC', 'codex'), finish('RQ-REC', { failure_class: 'quota', exit_code: 1 }),
      launch('RQ-REC', 'codex', '2026-10-28T13:00:00-0400'), outcome('RQ-REC', 'MERGED'),
    ].join('\n');
    const result = await syncSkillNudgesFromJobsLedger({ jobsText: text, now: NOW });
    expect(result).toMatchObject({ state: 'read', folded: 4, candidates: 1 });
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({
      trigger: 'codex: recover from quota',
      sourceJobIds: ['RQ-F1', 'RQ-F2', 'RQ-F3', 'RQ-REC'],
    });
  });

  it('seeds recovery drafts from termination-journal kills jobs.jsonl never recorded', async () => {
    const kills = ['RQ-K1', 'RQ-K2', 'RQ-K3'].map((id, i) => line({
      at: `2026-10-28T1${5 + i}:30:00Z`, id, pids: [100 + i], outcome: 'stopped', by: 'stuck-jobs',
    })).join('\n');
    const jobs = [
      ...['RQ-K1', 'RQ-K2', 'RQ-K3'].map(id => launch(id, 'codex')),
      launch('RQ-REC', 'codex'), finish('RQ-REC', { failure_class: 'stuck-kill' }),
      launch('RQ-REC', 'codex', '2026-10-28T13:00:00-0400'), outcome('RQ-REC', 'MERGED'),
    ].join('\n');
    const result = await syncSkillNudgesFromJobsLedger({
      jobsText: jobs, stopsText: kills, now: NOW,
    });
    expect(result).toMatchObject({ state: 'read', folded: 4, candidates: 1 });
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({
      trigger: 'codex: recover from stuck-kill',
      sourceJobIds: ['RQ-K1', 'RQ-K2', 'RQ-K3', 'RQ-REC'],
    });
  });

  it('folds watchdog reap kills and ghost closes through the same sync path', async () => {
    const jobs = ['RQ-T1', 'RQ-G1'].map(id => launch(id, 'codex')).join('\n');
    const events = '2026-10-28T14:50:00Z REAP TIMEOUT RQ-T1 lane=codex age=3700s limit=3600s';
    const ghosts = line({ at: '2026-10-28T14:20:00Z', job: 'RQ-G1', action: 'ghost-closed' });
    const result = await syncSkillNudgesFromJobsLedger({
      jobsText: jobs, eventsText: events, ghostsText: ghosts, now: NOW,
    });
    // Two synthesized failures plus nothing else — no draft without a
    // recurring class or a qualifying merge.
    expect(result).toMatchObject({ state: 'read', folded: 2, candidates: 0 });
    expect(cards).toHaveLength(0);
  });

  it('is idempotent across repeated syncs', async () => {
    const text = [launch('RQ-A'), launch('RQ-A', 'codex', '2026-10-28T10:30:00-0400'), outcome('RQ-A', 'MERGED')].join('\n');
    const first = await syncSkillNudgesFromJobsLedger({ jobsText: text, now: NOW });
    const second = await syncSkillNudgesFromJobsLedger({ jobsText: text, now: NOW });
    expect(first.candidates).toBe(1);
    expect(second.candidates).toBe(0);
    expect(cards).toHaveLength(1);
  });

  it('does not persist recut drafts from admission receipts without a matching dispatch', async () => {
    const admission = (job: string, action: string) => line({ job, event: 'recut_admission', action });
    const text = [
      admission('RQ-DEFER', 'defer'), launch('RQ-DEFER'), outcome('RQ-DEFER', 'MERGED'),
      launch('RQ-LATE'), admission('RQ-LATE', 'ready'), outcome('RQ-LATE', 'MERGED'),
      admission('RQ-STALE', 'ready'), outcome('RQ-STALE', 'CLOSED'),
      launch('RQ-STALE'), outcome('RQ-STALE', 'MERGED'),
      admission('RQ-BLOCKED', 'ready'), admission('RQ-BLOCKED', 'defer'),
      launch('RQ-BLOCKED'), outcome('RQ-BLOCKED', 'MERGED'),
    ].join('\n');
    const result = await syncSkillNudgesFromJobsLedger({ jobsText: text, now: NOW });
    expect(result).toMatchObject({ state: 'read', folded: 4, candidates: 0 });
    expect(cards).toEqual([]);
  });

  it('reports degraded corpus as zero candidates without throwing', async () => {
    vi.mocked(readSkillCardCorpus).mockReturnValue({ cards: [], sourceState: 'degraded', sourcePresent: true,
      filesScanned: 0, unreadableFiles: 0, invalidRows: 0, bytesScanned: 0, limitExceeded: false });
    const text = [launch('RQ-A'), launch('RQ-A', 'codex', '2026-10-28T10:30:00-0400'), outcome('RQ-A', 'MERGED')].join('\n');
    const result = await syncSkillNudgesFromJobsLedger({ jobsText: text, now: NOW });
    expect(result).toMatchObject({ state: 'read', folded: 1, candidates: 0 });
    expect(cards).toHaveLength(0);
  });

  it('withholds candidates whose merged recovery PR stands reverted', async () => {
    const failed = (id: string) => [
      launch(id, 'codex', `2026-10-28T10:0${id.slice(-1)}:00-0400`),
      finish(id, { failure_class: 'quota' }),
      outcome(id, 'CLOSED'),
    ];
    const mergedJob = [
      launch('RQ-REC', 'codex'), finish('RQ-REC', { failure_class: 'quota' }),
      launch('RQ-REC', 'codex', '2026-10-28T13:00:00-0400'),
      outcome('RQ-REC', 'MERGED', { pr_url: 'https://github.com/ashlrai/phantom/pull/790' }),
    ];
    const text = [...failed('RQ-G1'), ...failed('RQ-G2'), ...failed('RQ-G3'), ...mergedJob].join('\n');
    const reverted = await syncSkillNudgesFromJobsLedger({
      jobsText: text, now: NOW, revertedPrKeys: new Set(['ashlrai/phantom#790']),
    });
    expect(reverted).toMatchObject({ state: 'read', folded: 4, candidates: 0 });
    expect(cards).toHaveLength(0);
    // The same ledger without the standing key still seeds the draft.
    const held = await syncSkillNudgesFromJobsLedger({ jobsText: text, now: NOW });
    expect(held.candidates).toBe(1);
    expect(cards).toHaveLength(1);
  });

  it('withholds candidates whose merged recovery PR stands in the red-master breakage set', async () => {
    const failed = (id: string) => [
      launch(id, 'codex', `2026-10-28T10:0${id.slice(-1)}:00-0400`),
      finish(id, { failure_class: 'quota' }),
      outcome(id, 'CLOSED'),
    ];
    const mergedJob = [
      launch('RQ-REC', 'codex'), finish('RQ-REC', { failure_class: 'quota' }),
      launch('RQ-REC', 'codex', '2026-10-28T13:00:00-0400'),
      outcome('RQ-REC', 'MERGED', { pr_url: 'https://github.com/ashlrai/phantom/pull/791' }),
    ];
    const text = [...failed('RQ-H1'), ...failed('RQ-H2'), ...failed('RQ-H3'), ...mergedJob].join('\n');
    const broke = await syncSkillNudgesFromJobsLedger({
      jobsText: text, now: NOW, breakagePrKeys: new Set(['ashlrai/phantom#791']),
    });
    expect(broke).toMatchObject({ state: 'read', folded: 4, candidates: 0 });
    expect(cards).toHaveLength(0);
    // The same ledger without the breakage key still seeds the draft.
    const held = await syncSkillNudgesFromJobsLedger({ jobsText: text, now: NOW });
    expect(held.candidates).toBe(1);
    expect(cards).toHaveLength(1);
  });

  it('reads the red-master journal under the runs dir for the breakage join', async () => {
    const failed = (id: string) => [
      launch(id, 'codex', `2026-10-28T10:0${id.slice(-1)}:00-0400`),
      finish(id, { failure_class: 'quota' }),
      outcome(id, 'CLOSED'),
    ];
    const mergedJob = [
      launch('RQ-REC', 'codex'), finish('RQ-REC', { failure_class: 'quota' }),
      launch('RQ-REC', 'codex', '2026-10-28T13:00:00-0400'),
      outcome('RQ-REC', 'MERGED', { pr_url: 'https://github.com/ashlrai/phantom/pull/792' }),
    ];
    const runsDir = join(directory, 'runs-breakage');
    mkdirSync(join(runsDir, 'metrics'), { recursive: true });
    writeFileSync(join(runsDir, 'metrics', 'red-master.jsonl'),
      line({ detected_et: '2026-10-28 11:00:00 EDT', culprit_sha: 'b'.repeat(40),
        culprit_pr: 792, fix_pr: null, fixed_et: null, minutes_to_fix: null }) + '\n');
    const result = await syncSkillNudgesFromJobsLedger({
      jobsText: [...failed('RQ-J1'), ...failed('RQ-J2'), ...failed('RQ-J3'), ...mergedJob].join('\n'),
      runsDir, now: NOW,
    });
    expect(result).toMatchObject({ state: 'read', folded: 4, candidates: 0 });
    expect(cards).toHaveLength(0);
  });

  it('reports ledger read problems as state, never as an empty success', async () => {
    const runsDir = join(directory, 'runs-empty');
    const result = await syncSkillNudgesFromJobsLedger({ runsDir, now: NOW });
    expect(result).toMatchObject({ state: 'missing', folded: 0, candidates: 0 });
    expect(result.jobsPath).toBe(join(runsDir, 'metrics', 'jobs.jsonl'));
  });

  it('reports every evidence ledger\'s read state — the per-source map the pass journal folds', async () => {
    const runsDir = join(directory, 'runs-sources');
    mkdirSync(join(runsDir, 'metrics'), { recursive: true });
    mkdirSync(join(runsDir, 'queue'), { recursive: true });
    writeFileSync(join(runsDir, 'metrics', 'jobs.jsonl'),
      [launch('RQ-A'), outcome('RQ-A', 'MERGED')].join('\n'));
    writeFileSync(join(runsDir, 'queue', 'job-stops.jsonl'),
      line({ at: '2026-10-28T14:10:00Z', id: 'RQ-K1', pids: [11], outcome: 'stopped', by: 'stuck-jobs' }));
    // A directory at the dispatch log path reports 'not-file', never 'missing'.
    mkdirSync(join(runsDir, 'dispatch-events.log'), { recursive: true });
    // queue/stuck-jobs.jsonl stays absent — a designed-absence 'missing'.
    const result = await syncSkillNudgesFromJobsLedger({ runsDir, now: NOW });
    expect(result.state).toBe('read');
    expect(result.sources).toEqual({
      jobs: { state: 'read', truncated: false },
      dispatchEvents: { state: 'not-file', truncated: false },
      jobStops: { state: 'read', truncated: false },
      stuckJobs: { state: 'missing', truncated: false },
    });
  });

  it('reports supplied text overrides as reads and explicit null overrides as missing', async () => {
    const result = await syncSkillNudgesFromJobsLedger({
      jobsText: [launch('RQ-A'), outcome('RQ-A', 'MERGED')].join('\n'),
      eventsText: '2026-10-28T14:50:00Z REAP TIMEOUT RQ-T1 lane=codex age=3700s limit=3600s',
      stopsText: null,
      ghostsText: null,
      now: NOW,
    });
    expect(result.state).toBe('read');
    expect(result.sources).toEqual({
      jobs: { state: 'read', truncated: false },
      dispatchEvents: { state: 'read', truncated: false },
      jobStops: { state: 'missing', truncated: false },
      stuckJobs: { state: 'missing', truncated: false },
    });
  });

  it('reports only the jobs source when the jobs ledger itself is dark', async () => {
    const runsDir = join(directory, 'runs-dark');
    const result = await syncSkillNudgesFromJobsLedger({ runsDir, now: NOW });
    expect(result.state).toBe('missing');
    // The fold never reached the termination reads — they stay
    // unreported rather than guessed.
    expect(result.sources).toEqual({ jobs: { state: 'missing', truncated: false } });
  });

  it('reports only the jobs source on an aborted pass — the fold never ran', async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await syncSkillNudgesFromJobsLedger({
      jobsText: [launch('RQ-A'), outcome('RQ-A', 'MERGED')].join('\n'),
      signal: controller.signal, now: NOW,
    });
    expect(result).toMatchObject({ state: 'read', folded: 0, candidates: 0 });
    expect(result.sources).toEqual({ jobs: { state: 'read', truncated: false } });
  });
});
