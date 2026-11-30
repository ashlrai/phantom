import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  SESSION_HANDOFF_BACKLOG_MAX_ITEMS,
  SESSION_HANDOFF_RESUME_MAX_AGE_MS,
  foldSessionHandoffCells,
  parseSessionHandoffJournal,
  sessionHandoffBacklogItems,
  type SessionHandoffJournal,
} from '../src/core/improve/session-handoff-backlog.js';
import type { SessionHandoff } from '../src/core/agents/session-handoff-schema.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const NOW_MS = Date.parse('2026-12-01T12:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;

let home: string;
let saved: Record<string, string | undefined>;
beforeEach(async () => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
  delete process.env.ASHLR_HOME;
  delete process.env.ASHLR_RUNS_DIR;
  home = await mkdtemp(join(tmpdir(), 'improve-session-handoff-'));
  process.env.HOME = home;
});
afterEach(async () => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  await rm(home, { recursive: true, force: true });
});

const BASE: SessionHandoff = {
  schema: 'session-handoff.v1',
  job: 'job-a', attempt: 'att-1', revision: 1,
  at: '2026-11-28T08:00:00.000Z',
  repo: 'ashlrai/phantom', lane: 'lane-a', model: 'claude-x', minTier: 'work',
  needs: [], goal: 'ship the thing', plan: [{ action: 'do it', state: 'pending' }],
  filesTouched: [], decisions: [], evidence: [], nextAction: 'continue',
  contextDigest: 'ctx',
  signal: { kind: 'checkpoint' },
  repoState: { root: '/tmp/wt', head: 'a'.repeat(40), digest: 'b'.repeat(64), entireCheckpoint: null },
};

const rec = (revision: number, at: string, over: Partial<SessionHandoff> = {}): SessionHandoff => ({
  ...BASE, revision, at, ...over,
});

const journalText = (records: readonly SessionHandoff[]): string =>
  records.map(r => JSON.stringify(r)).join('\n') + '\n';

const D1 = '2026-11-28T08:00:00.000Z';
const D2 = '2026-11-29T08:00:00.000Z';
const D3 = '2026-11-30T08:00:00.000Z';

/** Three rate-limit revisions on lane-a across three UTC days — past the row and day bars. */
const rateLimitSeries = (job: string, lane = 'lane-a'): SessionHandoff[] =>
  [D1, D2, D3].map((at, i) => rec(i + 1, at, { job, lane, signal: { kind: 'rate-limit', status: 429 } }));

/** Three under-threshold budget revisions on lane-b — pressure by handoffPressure's own rule. */
const budgetSeries = (job: string): SessionHandoff[] =>
  [D1, D2, D3].map((at, i) => rec(i + 1, at, {
    job, lane: 'lane-b',
    signal: { kind: 'budget', remainingFraction: 0.2, threshold: 0.25 },
  }));

const journalsOf = (...entries: [string, SessionHandoff[]][]): SessionHandoffJournal[] =>
  entries.map(([job, records]) => ({ job, records }));

/** A runs dir holding handoff journals under handoffs/, matching the writer's own path and mode. */
const runsDirWith = async (name: string, files: Record<string, string>): Promise<string> => {
  const dir = join(home, name);
  await mkdir(join(dir, 'handoffs'), { recursive: true, mode: 0o700 });
  for (const [file, text] of Object.entries(files)) await writeFile(join(dir, 'handoffs', file), text);
  return dir;
};

describe('parseSessionHandoffJournal', () => {
  it('accepts a writer-contract journal and rejects broken histories honestly', () => {
    const good = journalText(rateLimitSeries('job-a'));
    const parsed = parseSessionHandoffJournal(good, 'job-a');
    expect(parsed).not.toBeNull();
    expect(parsed).toHaveLength(3);
    expect(parsed![0]!.revision).toBe(1);

    // Filename/job mismatch, revision gaps, attempt or repo drift, records
    // after 'completed', a missing trailing newline and malformed lines all
    // reject the whole journal — never a partial fold.
    expect(parseSessionHandoffJournal(good, 'job-b')).toBeNull();
    expect(parseSessionHandoffJournal(good.slice(0, -1), 'job-a')).toBeNull();
    expect(parseSessionHandoffJournal('not json\n', 'job-a')).toBeNull();
    expect(parseSessionHandoffJournal('', 'job-a')).toBeNull();

    const wrongJob = journalText([rec(1, D1, { job: 'job-b' })]);
    expect(parseSessionHandoffJournal(wrongJob, 'job-a')).toBeNull();

    const gap = journalText([rec(1, D1), rec(3, D2)]);
    expect(parseSessionHandoffJournal(gap, 'job-a')).toBeNull();

    const drift = journalText([rec(1, D1), rec(2, D2, { attempt: 'att-2' })]);
    expect(parseSessionHandoffJournal(drift, 'job-a')).toBeNull();

    const afterDone = journalText([
      rec(1, D1),
      rec(2, D2, { signal: { kind: 'completed' } }),
      rec(3, D3),
    ]);
    expect(parseSessionHandoffJournal(afterDone, 'job-a')).toBeNull();

    const doneTail = journalText([rec(1, D1), rec(2, D2, { signal: { kind: 'completed' } })]);
    expect(parseSessionHandoffJournal(doneTail, 'job-a')).not.toBeNull();
  });
});

describe('foldSessionHandoffCells', () => {
  it('folds handoffPressure revisions per (lane, signal) and ignores non-pressure signals', () => {
    const folded = foldSessionHandoffCells(journalsOf(
      ['job-a', rateLimitSeries('job-a')],
      ['job-b', [
        rec(1, D1, { job: 'job-b', lane: 'lane-a', signal: { kind: 'checkpoint' } }),
        rec(2, D2, { job: 'job-b', lane: 'lane-a', signal: { kind: 'quota-exhausted' } }),
        rec(3, D3, { job: 'job-b', lane: 'lane-a', signal: { kind: 'quota-exhausted' } }),
      ]],
      ['job-c', budgetSeries('job-c')],
      // Over-threshold budget, plain checkpoints and completions never count as pressure.
      ['job-d', [
        rec(1, D1, { job: 'job-d', lane: 'lane-d', signal: { kind: 'budget', remainingFraction: 0.9, threshold: 0.25 } }),
        rec(2, D2, { job: 'job-d', lane: 'lane-d', signal: { kind: 'checkpoint' } }),
        rec(3, D3, { job: 'job-d', lane: 'lane-d', signal: { kind: 'completed' } }),
      ]],
    ), { nowMs: NOW_MS });

    const rateLimit = folded.pressure.find(c => c.lane === 'lane-a' && c.signal === 'rate-limit')!;
    expect(rateLimit.rows).toBe(3);
    expect(rateLimit.jobs.size).toBe(1);
    expect(rateLimit.days.size).toBe(3);
    expect(rateLimit.repos.size).toBe(1);
    expect(rateLimit.models.size).toBe(1);
    expect(rateLimit.firstSeen).toBe(D1);
    expect(rateLimit.lastSeen).toBe(D3);

    const quota = folded.pressure.find(c => c.lane === 'lane-a' && c.signal === 'quota-exhausted')!;
    expect(quota.rows).toBe(2);
    expect(quota.jobs.size).toBe(1);

    const budget = folded.pressure.find(c => c.lane === 'lane-b' && c.signal === 'budget')!;
    expect(budget.rows).toBe(3);

    expect(folded.pressure.some(c => c.lane === 'lane-d')).toBe(false);
    expect(folded.inWindowRows).toBe(12);
  });

  it('keeps sub-bar cells visible to the fold while the items layer applies the recurring bars', () => {
    // Two rate-limit revisions: a real cell, under the rows bar.
    const few = foldSessionHandoffCells(journalsOf(
      ['job-a', [rec(1, D1, { signal: { kind: 'rate-limit', status: 429 } }), rec(2, D2, { signal: { kind: 'rate-limit', status: 429 } })]],
    ), { nowMs: NOW_MS });
    expect(few.pressure).toHaveLength(1);
    expect(few.pressure[0]!.rows).toBe(2);

    // All three on ONE UTC day: under the days bar.
    const oneDay = foldSessionHandoffCells(journalsOf(
      ['job-a', [D1, D1, D1].map((at, i) => rec(i + 1, at, { signal: { kind: 'quota-exhausted' } }))],
    ), { nowMs: NOW_MS });
    expect(oneDay.pressure[0]!.rows).toBe(3);
    expect(oneDay.pressure[0]!.days.size).toBe(1);

    // Records outside the 7-day window never count.
    const ancient = foldSessionHandoffCells(journalsOf(
      ['job-a', ['2026-11-01T08:00:00.000Z', '2026-11-02T08:00:00.000Z', '2026-11-03T08:00:00.000Z']
        .map((at, i) => rec(i + 1, at, { signal: { kind: 'quota-exhausted' } }))],
    ), { nowMs: NOW_MS });
    expect(ancient.pressure).toEqual([]);
    expect(ancient.inWindowRows).toBe(0);
  });

  it('folds stranded opens per lane on the latest revision only', () => {
    const strandedAt = new Date(NOW_MS - SESSION_HANDOFF_RESUME_MAX_AGE_MS - 3_600_000).toISOString();
    const folded = foldSessionHandoffCells(journalsOf(
      // Two lane-c jobs whose latest revision is an old open checkpoint.
      ['job-s1', [rec(1, D1, { job: 'job-s1', lane: 'lane-c' }), rec(2, strandedAt, { job: 'job-s1', lane: 'lane-c' })]],
      ['job-s2', [rec(1, strandedAt, { job: 'job-s2', lane: 'lane-c', signal: { kind: 'rate-limit', status: 429 } })]],
      // One lane-d job stranded alone — under the jobs bar.
      ['job-s3', [rec(1, strandedAt, { job: 'job-s3', lane: 'lane-d' })]],
      // A fresh open checkpoint can still resume — not stranded.
      ['job-fresh', [rec(1, new Date(NOW_MS - 3_600_000).toISOString(), { job: 'job-fresh', lane: 'lane-c' })]],
      // A completed journal is retained history — never stranded.
      ['job-done', [rec(1, strandedAt, { job: 'job-done', lane: 'lane-c' }), rec(2, D3, { job: 'job-done', lane: 'lane-c', signal: { kind: 'completed' } })]],
    ), { nowMs: NOW_MS });

    const laneC = folded.stranded.find(c => c.lane === 'lane-c')!;
    expect(laneC.jobs).toBe(2);
    expect(laneC.jobIds).toEqual(['job-s1', 'job-s2']);
    expect(laneC.oldestAt).toBe(strandedAt);
    expect(laneC.newestAt).toBe(strandedAt);
    const laneD = folded.stranded.find(c => c.lane === 'lane-d')!;
    expect(laneD.jobs).toBe(1);
    expect(folded.stranded.some(c => c.jobIds.includes('job-fresh') || c.jobIds.includes('job-done'))).toBe(false);
  });
});

describe('sessionHandoffBacklogItems', () => {
  it('emits one item per recurring cell with stable ids, prompts and metadata', async () => {
    const dir = await runsDirWith('runs-all', {
      'job-a.jsonl': journalText(rateLimitSeries('job-a')),
      'job-b.jsonl': journalText(budgetSeries('job-b')),
      // Below-bar pressure: two quota revisions only.
      'job-c.jsonl': journalText([
        rec(1, D1, { job: 'job-c', lane: 'lane-e', signal: { kind: 'quota-exhausted' } }),
        rec(2, D2, { job: 'job-c', lane: 'lane-e', signal: { kind: 'quota-exhausted' } }),
      ]),
      // Two stranded opens on lane-f.
      'job-s1.jsonl': journalText([rec(1, D2, { job: 'job-s1', lane: 'lane-f' })]),
      'job-s2.jsonl': journalText([rec(1, D2, { job: 'job-s2', lane: 'lane-f', signal: { kind: 'checkpoint' } })]),
      // Healthy completions that must not emit.
      'job-ok.jsonl': journalText([rec(1, D1, { job: 'job-ok', lane: 'lane-g' }), rec(2, D3, { job: 'job-ok', lane: 'lane-g', signal: { kind: 'completed' } })]),
    });
    const items = await sessionHandoffBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW_MS) });
    expect(items.length).toBeGreaterThanOrEqual(3);
    expect(items.length).toBeLessThanOrEqual(Math.min(SESSION_HANDOFF_BACKLOG_MAX_ITEMS, 25));
    for (const item of items) {
      expect(item.id).toMatch(/^session-handoff-[0-9a-f]{16}$/);
      expect(item.priority).toBe(3);
      expect(item.area).toBe('session-handoff');
      expect(item.repo).toBe('ashlrai/phantom');
      expect(validBacklogItem(item)).not.toBeNull();
      expect(item.prompt).toContain('no-change');
      expect(item.prompt).toContain('session-handoff');
    }
    const rateLimit = items.find(i => i.title.includes('rate limits'))!;
    expect(rateLimit.prompt).toContain('lane-a');
    expect(rateLimit.prompt).toContain('3');
    const budget = items.find(i => i.title.includes('budget thresholds'))!;
    expect(budget.prompt).toContain('lane-b');
    const stranded = items.find(i => i.title.includes('stranding'))!;
    expect(stranded.prompt).toContain('lane-f');
    expect(stranded.prompt).toContain('job-s1');
    // The below-bar lane and the completed job never emit.
    expect(items.some(i => i.title.includes('lane-e'))).toBe(false);
    expect(items.some(i => i.title.includes('lane-g'))).toBe(false);
    const limited = await sessionHandoffBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW_MS), limit: 1 });
    expect(limited).toHaveLength(1);
  });

  it('emits nothing below the bars, on missing or unsafe stores, or for another repository', async () => {
    // Below the rows bar: two rate-limit revisions.
    const few = await runsDirWith('runs-few', {
      'job-a.jsonl': journalText([rec(1, D1, { signal: { kind: 'rate-limit', status: 429 } }), rec(2, D2, { signal: { kind: 'rate-limit', status: 429 } })]),
    });
    expect(await sessionHandoffBacklogItems({ repo: 'ashlrai/phantom', runsDir: few, now: new Date(NOW_MS) })).toEqual([]);

    // Missing runs dir, missing handoffs dir and an empty handoffs dir are the writer's normal states.
    expect(await sessionHandoffBacklogItems({ repo: 'ashlrai/phantom', runsDir: join(home, 'no-such'), now: new Date(NOW_MS) })).toEqual([]);
    const empty = await runsDirWith('runs-empty', {});
    expect(await sessionHandoffBacklogItems({ repo: 'ashlrai/phantom', runsDir: empty, now: new Date(NOW_MS) })).toEqual([]);
    const noHandoffs = join(home, 'runs-nohandoffs');
    await mkdir(noHandoffs, { recursive: true });
    expect(await sessionHandoffBacklogItems({ repo: 'ashlrai/phantom', runsDir: noHandoffs, now: new Date(NOW_MS) })).toEqual([]);

    // Garbage journals are not evidence — and one corrupt file alone stays under the unreadable bar.
    const junk = await runsDirWith('runs-junk', { 'job-a.jsonl': 'not json\n' });
    expect(await sessionHandoffBacklogItems({ repo: 'ashlrai/phantom', runsDir: junk, now: new Date(NOW_MS) })).toEqual([]);

    // Another repository never inherits this install's evidence.
    const dir = await runsDirWith('runs-repo', { 'job-a.jsonl': journalText(rateLimitSeries('job-a')) });
    expect(await sessionHandoffBacklogItems({ repo: 'ashlrai/other', runsDir: dir, now: new Date(NOW_MS) })).toEqual([]);
    expect(await sessionHandoffBacklogItems({ repo: 'not-a-repo', runsDir: dir, now: new Date(NOW_MS) })).toEqual([]);
  });

  it('emits one unreadable item when corrupt journals recur, and resolves $ASHLR_RUNS_DIR', async () => {
    const dir = await runsDirWith('runs-bad', {
      'job-a.jsonl': 'not json\n',
      'job-b.jsonl': journalText([rec(1, D1, { job: 'job-c' })]), // job/filename mismatch
      'job-ok.jsonl': journalText([rec(1, D1, { job: 'job-ok' }), rec(2, D2, { job: 'job-ok', signal: { kind: 'completed' } })]),
    });
    const items = await sessionHandoffBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW_MS) });
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toMatch(/^session-handoff-[0-9a-f]{16}$/);
    expect(items[0]!.title).toBe('Session-handoff journals keep failing validation');
    expect(items[0]!.prompt).toContain('2 journal(s)');

    // $ASHLR_RUNS_DIR wins over the default home resolution when no explicit dir is given.
    process.env.ASHLR_RUNS_DIR = dir;
    const viaEnv = await sessionHandoffBacklogItems({ repo: 'ashlrai/phantom', now: new Date(NOW_MS) });
    expect(viaEnv.map(i => i.id)).toEqual(items.map(i => i.id));
  });

  it('keeps a recorded lane verbatim in the prompt and derives stable ids', async () => {
    const dir = await runsDirWith('runs-stable', {
      'job-a.jsonl': journalText(rateLimitSeries('job-a', 'lane.with.dots_and-dash')),
    });
    const opts = { repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW_MS) };
    const first = await sessionHandoffBacklogItems(opts);
    const second = await sessionHandoffBacklogItems(opts);
    expect(first).toHaveLength(1);
    expect(second.map(i => i.id)).toEqual(first.map(i => i.id));
    expect(first[0]!.prompt).toContain('lane.with.dots_and-dash');
  });

  it('appends session-handoff items through discovery and dedupes on refresh', async () => {
    // discoverBacklog anchors the evidence window on the wall clock, so the
    // fixtures use days relative to real now — three distinct UTC days inside
    // the window, like the fixed-date fixtures above.
    const dayAgo = (days: number, hourOffset = 0): string => new Date(Date.now() - days * DAY_MS + hourOffset * 3_600_000).toISOString();
    const liveSeries = (job: string): SessionHandoff[] =>
      [1, 2, 3].map((d, i) => rec(i + 1, dayAgo(d), { job, lane: 'lane-live', signal: { kind: 'quota-exhausted' } }));
    const runsDir = join(home, '.ashlr-runs');
    await mkdir(join(runsDir, 'handoffs'), { recursive: true, mode: 0o700 });
    await writeFile(join(runsDir, 'handoffs', 'job-live.jsonl'), journalText(liveSeries('job-live')));
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    const handoffItems = first.items.filter(i => i.id.startsWith('session-handoff-'));
    expect(handoffItems).toHaveLength(1);
    expect(handoffItems[0]!.title).toContain('lane-live');
    expect(first.items.every(i => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(handoffItems)).toBe(1);
    const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter(i => i.id.startsWith('session-handoff-')))).toBe(0);
    expect(readUserBacklogItems().filter(i => i.id.startsWith('session-handoff-'))).toHaveLength(1);
  });
});
