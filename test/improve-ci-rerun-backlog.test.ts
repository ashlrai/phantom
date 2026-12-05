import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { ciRerunBacklogItems } from '../src/core/improve/ci-rerun-backlog.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

let home: string;
let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
beforeEach(() => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
  delete process.env.ASHLR_HOME;
  delete process.env.ASHLR_RUNS_DIR;
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'improve-cirrerun-')));
  process.env.HOME = home;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(home, { recursive: true, force: true });
});

const NOW = new Date('2026-11-23T12:00:00Z');
const NOW_MS = NOW.getTime();
const daysAgo = (days: number): string => new Date(NOW_MS - days * 86_400_000).toISOString();
const minutesAgo = (minutes: number): string => new Date(NOW_MS - minutes * 60_000).toISOString();
const sha = (n: number): string => n.toString(16).padStart(40, '0');

const REPO = 'ashlrai/phantom';
const TEST_A = 'test/alpha.test.ts > suite > keeps failing';
const TEST_B = 'test/beta.test.ts > suite > same head only';
const TEST_C = 'test/gamma.test.ts > suite > mostly passing';

interface Row {
  at: string;
  repo: string;
  head: string;
  runId: number;
  pr: number;
  outcome: 'attempt' | 'ok' | 'failed' | 'verdict';
  test?: string;
  tests?: string[];
  verdict?: 'pass' | 'fail' | 'inconclusive';
}

let runSeq = 0;
/** One probable-flake rerun lifecycle: attempt, the gh call result, then the resolved verdict. */
const rerun = (repo: string, test: string, head: string, pr: number, verdict: 'pass' | 'fail' | 'inconclusive', days: number): [Row, Row, Row] => {
  const runId = 1000 + ++runSeq;
  const at = daysAgo(days);
  return [
    { at, repo, head, runId, pr, outcome: 'attempt', test },
    { at, repo, head, runId, pr, outcome: 'ok', test },
    { at, repo, head, runId, pr, outcome: 'verdict', verdict, test },
  ];
};

const journal = (rows: Row[]): string => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

/** Rows for TEST_A failing its reruns on three distinct heads inside the window. */
const failingVerdicts = (repo = REPO): Row[] => [
  ...rerun(repo, TEST_A, sha(1), 11, 'fail', 1),
  ...rerun(repo, TEST_A, sha(2), 12, 'fail', 2),
  ...rerun(repo, TEST_A, sha(3), 13, 'fail', 3),
  ...rerun(repo, TEST_A, sha(4), 14, 'pass', 4),
  ...rerun(repo, TEST_A, sha(5), 15, 'inconclusive', 5),
];

/** Rows for TEST_B: three fail verdicts all on ONE head — recurring count, single head. */
const sameHeadFails = (repo = REPO): Row[] => [
  ...rerun(repo, TEST_B, sha(6), 16, 'fail', 1),
  ...rerun(repo, TEST_B, sha(6), 17, 'fail', 2),
  ...rerun(repo, TEST_B, sha(6), 18, 'fail', 3),
];

/** A fired rerun whose workflow run never produced a verdict row: attempt plus the ok call receipt. */
const firedRerun = (repo: string, head: string, runId: number, pr: number, days: number): Row[] => {
  const at = daysAgo(days);
  return [
    { at, repo, head, runId, pr, outcome: 'attempt' },
    { at, repo, head, runId, pr, outcome: 'ok' },
  ];
};

/** A rerun attempt whose pass died or was aborted before the ok/failed call receipt was journaled. */
const orphanAttempt = (repo: string, head: string, runId: number, pr: number, at: string, test?: string, tests?: string[]): Row => ({
  at, repo, head, runId, pr, outcome: 'attempt',
  ...(test !== undefined ? { test } : {}),
  ...(tests !== undefined ? { tests } : {}),
});

const writeJournal = (rows: Row[] | string): string => {
  const file = path.join(home, 'journal.jsonl');
  fs.writeFileSync(file, typeof rows === 'string' ? rows : journal(rows));
  return file;
};

describe('ciRerunBacklogItems', () => {
  it.each([
    ['malformed heads', [sha(1), 'abc123', 'z'.repeat(40)]],
    ['too few valid verdicts', [sha(1), sha(2), 'unknown']],
    ['case variants of one head', ['a'.repeat(40), 'A'.repeat(40), 'aA'.repeat(20)]],
  ])('withholds recurring-failure briefs for %s', async (_label, heads) => {
    const rows = heads.flatMap((head, index) => rerun(REPO, TEST_A, head, index + 1, 'fail', 1));
    const items = await ciRerunBacklogItems({ repo: REPO, journalPath: writeJournal(rows), now: NOW });
    expect(items).toEqual([]);
  });

  it('turns recurring fail verdicts into a valid priority-3 backlog item', async () => {
    const rows = [...failingVerdicts(), ...rerun(REPO, TEST_A, 'unknown', 99, 'fail', 1)];
    const items = await ciRerunBacklogItems({ repo: REPO, journalPath: writeJournal(rows), now: NOW });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.id).toMatch(/^ci-rerun-verdict-[0-9a-f]{16}$/);
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ priority: 3, repo: REPO, area: 'ci-rerun' });
    expect(item.title).toContain('alpha.test.ts');
    expect(item.prompt).toContain('3 recorded rerun verdicts concluded failure');
    expect(item.prompt).toContain('1 passed, 1 inconclusive');
    expect(item.prompt).toContain('5 distinct rerun attempts');
    expect(item.prompt).toContain('3 distinct head(s)');
    expect(item.prompt).toContain('phm ci reruns');
    expect(item.prompt).toContain('phm ci baseline');
    expect(item.prompt).toContain('RQ-CIFLAKE');
    expect(item.prompt).toContain('no-change');
    expect(item.prompt).toContain('ci-reruns/journal.jsonl');
  });

  it('counts shared attempt evidence once per triggering test without attributing the workflow verdict', async () => {
    const shared = { at: daysAgo(1), repo: REPO, head: sha(7), runId: 7, pr: 7 };
    const items = await ciRerunBacklogItems({
      repo: REPO, now: NOW,
      journalPath: writeJournal([
        ...failingVerdicts(),
        { ...shared, outcome: 'attempt', tests: [TEST_A, TEST_B, TEST_A] },
        { ...shared, outcome: 'ok' },
        { ...shared, outcome: 'verdict', verdict: 'fail' },
      ]),
    });
    expect(items).toHaveLength(1);
    expect(items[0]?.prompt).toContain('6 distinct rerun attempts');
    expect(items[0]?.prompt).toContain('3 recorded rerun verdicts concluded failure');
  });

  it('counts the earliest receipt for each attempt before applying the window', async () => {
    const shared = { at: daysAgo(1), repo: REPO, head: sha(7), runId: 7, pr: 7, outcome: 'attempt' as const, tests: [TEST_A, TEST_B] };
    const expired = { ...shared, head: sha(8), runId: 8, at: daysAgo(8) };
    const items = await ciRerunBacklogItems({
      repo: REPO, now: NOW,
      journalPath: writeJournal([
        ...failingVerdicts(),
        { ...shared, at: daysAgo(0.5), repo: 'AshlrAI/Phantom' },
        shared,
        { ...expired, at: daysAgo(1) },
        expired,
      ]),
    });
    expect(items).toHaveLength(1);
    expect(items[0]?.prompt).toContain('6 distinct rerun attempts');
  });

  it('does not let a replay bring an expired verdict back into the window', async () => {
    const expired = rerun(REPO, TEST_A, sha(3), 13, 'fail', 8);
    const items = await ciRerunBacklogItems({
      repo: REPO, now: NOW,
      journalPath: writeJournal([
        ...rerun(REPO, TEST_A, sha(1), 11, 'fail', 1),
        ...rerun(REPO, TEST_A, sha(2), 12, 'fail', 2),
        { ...expired[2]!, at: daysAgo(0.5) },
        ...expired,
      ]),
    });
    expect(items).toEqual([]);
  });

  it('stays quiet below the recurring bar, on a single head, or outside the window', async () => {
    // Two fail verdicts never reach the bar.
    const two = await ciRerunBacklogItems({
      repo: REPO, now: NOW,
      journalPath: writeJournal([...rerun(REPO, TEST_A, sha(1), 21, 'fail', 1), ...rerun(REPO, TEST_A, sha(2), 22, 'fail', 2)]),
    });
    expect(two).toEqual([]);
    // Three fails on one head is one PR's problem, not a recurring classification failure.
    const oneHead = await ciRerunBacklogItems({ repo: REPO, journalPath: writeJournal(sameHeadFails()), now: NOW });
    expect(oneHead).toEqual([]);
    // Recurring shape but every row older than the 7-day window.
    const stale = await ciRerunBacklogItems({
      repo: REPO, now: NOW,
      journalPath: writeJournal([
        ...rerun(REPO, TEST_A, sha(1), 23, 'fail', 8),
        ...rerun(REPO, TEST_A, sha(2), 24, 'fail', 9),
        ...rerun(REPO, TEST_A, sha(3), 25, 'fail', 10),
      ]),
    });
    expect(stale).toEqual([]);
    // Pass and inconclusive verdicts alone never emit.
    const clean = await ciRerunBacklogItems({
      repo: REPO, now: NOW,
      journalPath: writeJournal([...rerun(REPO, TEST_C, sha(7), 26, 'pass', 1), ...rerun(REPO, TEST_C, sha(8), 27, 'inconclusive', 2)]),
    });
    expect(clean).toEqual([]);
  });

  it('waits for future-dated verdicts and call failures to enter the window', async () => {
    const journalPath = writeJournal([
      ...rerun(REPO, TEST_A, sha(1), 11, 'fail', 1),
      ...rerun(REPO, TEST_A, sha(2), 12, 'fail', 2),
      ...rerun(REPO, TEST_A, sha(3), 13, 'fail', -1),
      ...Array.from({ length: 4 }, (_, i): Row => ({
        at: daysAgo(-1), repo: REPO, head: sha(40 + i), runId: 40 + i, pr: 40 + i, outcome: 'failed',
      })),
    ]);
    expect(await ciRerunBacklogItems({ repo: REPO, journalPath, now: NOW })).toEqual([]);
    const items = await ciRerunBacklogItems({ repo: REPO, journalPath, now: new Date(daysAgo(-1)) });
    expect(items.map(({ id }) => id.slice(0, -17)).sort()).toEqual(['ci-rerun-calls', 'ci-rerun-verdict']);
  });

  it('requires distinct runs and withholds conflicting per-test verdicts', async () => {
    const rows = [
      ...rerun(REPO, TEST_A, sha(1), 11, 'fail', 1),
      ...rerun(REPO, TEST_A, sha(2), 12, 'fail', 2),
    ];
    const replay = { ...rows[2]!, at: daysAgo(0.5), repo: 'AshlrAI/Phantom' };
    const third = rerun(REPO, TEST_A, sha(1), 13, 'fail', 3);
    const discover = (evidence: Row[]) => ciRerunBacklogItems({
      repo: REPO, journalPath: writeJournal(evidence), now: NOW,
    });

    expect(await discover([...rows, replay])).toEqual([]);
    const items = await discover([...rows, replay, ...third]);
    expect(items).toHaveLength(1);
    expect(items[0]?.prompt).toContain('3 recorded rerun verdicts concluded failure');
    expect(await discover([...rows, ...third, { ...replay, verdict: 'pass' }, replay])).toEqual([]);
    expect(await discover([...rows, ...third, { ...replay, test: undefined }])).toEqual([]);
  });

  it('omits disputed attempts and their verdicts from per-test backlog context', async () => {
    const disputed = rerun(REPO, TEST_A, sha(6), 16, 'fail', 1);
    const journalPath = writeJournal([
      ...failingVerdicts(),
      ...disputed,
      { ...disputed[0]!, at: daysAgo(0.5), test: TEST_B },
    ]);
    const items = await ciRerunBacklogItems({ repo: REPO, journalPath, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]?.prompt).toContain('5 distinct rerun attempts were recorded for the same test');
    expect(items[0]?.prompt).toContain('3 recorded rerun verdicts concluded failure');
  });

  it.each([
    ['missing', null],
    ['different head', { head: sha(99) }],
    ['different test', { test: TEST_B }],
    ['shared', { tests: [TEST_A, TEST_B] }],
    ['expired', { at: daysAgo(8) }],
    ['later than the verdict', { at: daysAgo(0.5) }],
  ] as const)('withholds a verdict with a %s attempt', async (_label, override) => {
    const [attempt, call, verdict] = rerun(REPO, TEST_A, sha(3), 13, 'fail', 1);
    const journalPath = writeJournal([
      ...rerun(REPO, TEST_A, sha(1), 11, 'fail', 1),
      ...rerun(REPO, TEST_A, sha(2), 12, 'fail', 2),
      ...(override ? [{ ...attempt, ...override, tests: 'tests' in override ? [...override.tests] : undefined }] : []),
      call,
      verdict,
    ]);
    expect(await ciRerunBacklogItems({ repo: REPO, journalPath, now: NOW })).toEqual([]);
  });

  it('ignores verdict rows without a test id and rows for other repositories', async () => {
    const untaged: Row[] = [
      { at: daysAgo(1), repo: REPO, head: sha(31), runId: 31, pr: 31, outcome: 'verdict', verdict: 'fail' },
      { at: daysAgo(1), repo: REPO, head: sha(32), runId: 32, pr: 32, outcome: 'verdict', verdict: 'fail' },
      { at: daysAgo(1), repo: REPO, head: sha(33), runId: 33, pr: 33, outcome: 'verdict', verdict: 'fail' },
    ];
    expect(await ciRerunBacklogItems({ repo: REPO, journalPath: writeJournal(untaged), now: NOW })).toEqual([]);
    // Same recurring shape recorded against a different repository never lands here.
    const foreign = failingVerdicts('ashlrai/lexicon');
    expect(await ciRerunBacklogItems({ repo: REPO, journalPath: writeJournal(foreign), now: NOW })).toEqual([]);
    // Repo matching is case-insensitive like the sibling sources.
    const mixed = failingVerdicts('AshlrAI/Phantom');
    const items = await ciRerunBacklogItems({ repo: REPO, journalPath: writeJournal(mixed), now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ repo: REPO });
  });

  it('turns a majority of failed rerun calls into a call item', async () => {
    const rows: Row[] = [
      { at: daysAgo(1), repo: REPO, head: sha(41), runId: 41, pr: 41, outcome: 'failed' },
      { at: daysAgo(1), repo: REPO, head: sha(42), runId: 42, pr: 42, outcome: 'failed' },
      { at: daysAgo(1), repo: REPO, head: sha(43), runId: 43, pr: 43, outcome: 'failed', test: TEST_A },
      { at: daysAgo(1), repo: REPO, head: sha(44), runId: 44, pr: 44, outcome: 'failed', test: TEST_C },
      { at: daysAgo(2), repo: REPO, head: sha(45), runId: 45, pr: 45, outcome: 'ok', test: TEST_C },
      // Other repositories' call failures never land here.
      { at: daysAgo(1), repo: 'ashlrai/lexicon', head: sha(46), runId: 46, pr: 46, outcome: 'failed' },
      { at: daysAgo(1), repo: 'ashlrai/lexicon', head: sha(47), runId: 47, pr: 47, outcome: 'failed' },
      { at: daysAgo(1), repo: 'ashlrai/lexicon', head: sha(48), runId: 48, pr: 48, outcome: 'failed' },
    ];
    const items = await ciRerunBacklogItems({ repo: REPO, journalPath: writeJournal(rows), now: NOW });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.id).toMatch(/^ci-rerun-calls-[0-9a-f]{16}$/);
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ priority: 3, repo: REPO, area: 'ci-rerun' });
    expect(item.title).toContain('rerun calls');
    expect(item.prompt).toContain('4 failed rerun call(s) against 1 successful');
    expect(item.prompt).toContain('ci-reruns/status.json');
    expect(item.prompt).toContain('no-change');
  });

  it('counts each observed call result once and withholds conflicting receipts', async () => {
    const failures: Row[] = [41, 42, 43, 44].map((runId) => ({
      at: daysAgo(1), repo: REPO, head: sha(runId), runId, pr: runId, outcome: 'failed',
    }));
    const [first, second, third, fourth] = failures;
    const success: Row = { ...first!, runId: 45, head: sha(45), outcome: 'ok' };
    const replay = (row: Row): Row => ({ ...row, at: daysAgo(0.5), repo: 'AshlrAI/Phantom' });
    const discover = (rows: Row[]) => ciRerunBacklogItems({
      repo: REPO, now: NOW, journalPath: writeJournal(rows),
    });

    expect(await discover([first!, second!, replay(first!), replay(second!)])).toEqual([]);
    expect(await discover([first!, second!, third!, { ...first!, head: sha(45) }])).toEqual([]);
    const items = await discover([
      ...failures, success, ...Array.from({ length: 4 }, () => replay(success)),
      { ...third!, outcome: 'ok' },
      { ...fourth!, outcome: 'ok', at: daysAgo(-1) },
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]?.prompt).toContain('3 failed rerun call(s) against 1 successful');
    expect(await discover([
      replay(first!), second!, third!, { ...first!, at: daysAgo(8) },
    ])).toEqual([]);
  });

  it('keeps call failures quiet below the bar or when ok calls dominate', async () => {
    const few = await ciRerunBacklogItems({
      repo: REPO, now: NOW,
      journalPath: writeJournal([
        { at: daysAgo(1), repo: REPO, head: sha(51), runId: 51, pr: 51, outcome: 'failed' },
        { at: daysAgo(1), repo: REPO, head: sha(52), runId: 52, pr: 52, outcome: 'failed' },
        { at: daysAgo(1), repo: REPO, head: sha(53), runId: 53, pr: 53, outcome: 'ok' },
      ]),
    });
    expect(few).toEqual([]);
    const minority = await ciRerunBacklogItems({
      repo: REPO, now: NOW,
      journalPath: writeJournal([
        { at: daysAgo(1), repo: REPO, head: sha(54), runId: 54, pr: 54, outcome: 'failed' },
        { at: daysAgo(1), repo: REPO, head: sha(55), runId: 55, pr: 55, outcome: 'failed' },
        { at: daysAgo(1), repo: REPO, head: sha(56), runId: 56, pr: 56, outcome: 'failed' },
        ...[57, 58, 59, 60].map((n) => ({ at: daysAgo(1), repo: REPO, head: sha(n), runId: n, pr: n, outcome: 'ok' as const })),
      ]),
    });
    expect(minority).toEqual([]);
    const stale = await ciRerunBacklogItems({
      repo: REPO, now: NOW,
      journalPath: writeJournal([
        { at: daysAgo(9), repo: REPO, head: sha(61), runId: 61, pr: 61, outcome: 'failed' },
        { at: daysAgo(9), repo: REPO, head: sha(62), runId: 62, pr: 62, outcome: 'failed' },
        { at: daysAgo(9), repo: REPO, head: sha(63), runId: 63, pr: 63, outcome: 'failed' },
        { at: daysAgo(9), repo: REPO, head: sha(64), runId: 64, pr: 64, outcome: 'failed' },
      ]),
    });
    expect(stale).toEqual([]);
  });

  it('turns fired reruns that expire without a verdict into a starvation item', async () => {
    const rows: Row[] = [
      // Three fired reruns aged past the 24-hour verdict polling expiry, none ever verdicted.
      ...firedRerun(REPO, sha(71), 71, 71, 2),
      ...firedRerun(REPO, sha(72), 72, 72, 3),
      ...firedRerun(REPO, sha(73), 73, 73, 4),
      // One same-age fired rerun that did resolve — below the majority bar it stays quiet evidence.
      ...rerun(REPO, TEST_C, sha(74), 74, 'pass', 3),
      // Other repositories' expiries never land here.
      ...firedRerun('ashlrai/lexicon', sha(80), 80, 80, 2),
      ...firedRerun('ashlrai/lexicon', sha(81), 81, 81, 3),
      ...firedRerun('ashlrai/lexicon', sha(82), 82, 82, 4),
    ];
    const items = await ciRerunBacklogItems({ repo: REPO, journalPath: writeJournal(rows), now: NOW });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.id).toMatch(/^ci-rerun-unresolved-[0-9a-f]{16}$/);
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ priority: 3, repo: REPO, area: 'ci-rerun' });
    expect(item.title).toContain('verdicts');
    expect(item.prompt).toContain('3 fired rerun(s)');
    expect(item.prompt).toContain('1 same-age fired rerun(s) that did resolve');
    expect(item.prompt).toContain('pendingVerdicts');
    expect(item.prompt).toContain('VERDICT_MAX_AGE_MS');
    expect(item.prompt).toContain('ci-reruns/status.json');
    expect(item.prompt).toContain('phm ci reruns');
    expect(item.prompt).toContain('no-change');
  });

  it('keeps verdict starvation quiet below the bar, inside the polling window, or when resolutions dominate', async () => {
    const discover = (rows: Row[]) => ciRerunBacklogItems({ repo: REPO, journalPath: writeJournal(rows), now: NOW });
    // Two expired-unresolved calls never reach the bar.
    expect(await discover([...firedRerun(REPO, sha(91), 91, 91, 2), ...firedRerun(REPO, sha(92), 92, 92, 2)])).toEqual([]);
    // Calls still inside the 24-hour polling window — including the exact expiry
    // boundary pendingVerdicts still polls — are legitimately pending, never starved.
    expect(await discover([
      ...firedRerun(REPO, sha(93), 93, 93, 0.5),
      ...firedRerun(REPO, sha(94), 94, 94, 1),
      ...firedRerun(REPO, sha(95), 95, 95, 1),
    ])).toEqual([]);
    // Rows older than the recurrence window never reach the fold.
    expect(await discover([
      ...firedRerun(REPO, sha(96), 96, 96, 8),
      ...firedRerun(REPO, sha(97), 97, 97, 9),
      ...firedRerun(REPO, sha(98), 98, 98, 10),
    ])).toEqual([]);
    // Expired-unresolved calls that do not outnumber the same-age resolved runs
    // stay quiet — a mostly-resolving loop's stragglers are not starvation.
    expect(await discover([
      ...firedRerun(REPO, sha(99), 99, 99, 2),
      ...firedRerun(REPO, sha(100), 100, 100, 3),
      ...firedRerun(REPO, sha(101), 101, 101, 4),
      ...rerun(REPO, TEST_C, sha(102), 102, 'pass', 2),
      ...rerun(REPO, TEST_C, sha(103), 103, 'pass', 3),
      ...rerun(REPO, TEST_C, sha(104), 104, 'inconclusive', 4),
      // A recorded verdict row resolves the run even when the observed fold
      // would withhold it as conflicting — the maintenance pass's own
      // recordedVerdicts dedup treats any verdict row as landed evidence.
      ...firedRerun(REPO, sha(105), 105, 105, 2),
      { at: daysAgo(2), repo: REPO, head: sha(105), runId: 105, pr: 105, outcome: 'verdict', verdict: 'pass' },
      { at: daysAgo(2), repo: REPO, head: sha(105), runId: 105, pr: 105, outcome: 'verdict', verdict: 'fail' },
    ])).toEqual([]);
  });

  it('queues the starvation item between the call item and per-test verdict items', async () => {
    const rows: Row[] = [
      // A recurring fail-verdict group whose ok calls sit inside the polling window
      // (day 1 is the exact expiry boundary pendingVerdicts still polls).
      ...rerun(REPO, TEST_A, sha(111), 111, 'fail', 1),
      ...rerun(REPO, TEST_A, sha(112), 112, 'fail', 1),
      ...rerun(REPO, TEST_A, sha(113), 113, 'fail', 1),
      // Three expired-unresolved fired reruns — the verdict half is dark.
      ...firedRerun(REPO, sha(114), 114, 114, 2),
      ...firedRerun(REPO, sha(115), 115, 115, 2),
      ...firedRerun(REPO, sha(116), 116, 116, 3),
      // Eight failed calls against six ok rows (three verdict oks + three starved oks).
      ...[120, 121, 122, 123, 124, 125, 126, 127].map((n) => ({ at: daysAgo(1), repo: REPO, head: sha(n), runId: n, pr: n, outcome: 'failed' as const })),
    ];
    const items = await ciRerunBacklogItems({ repo: REPO, journalPath: writeJournal(rows), now: NOW });
    expect(items.map((i) => i.id.slice(0, -17))).toEqual(['ci-rerun-calls', 'ci-rerun-unresolved', 'ci-rerun-verdict']);
  });

  it('orders verdict items deterministically and honours the limit', async () => {
    const rows: Row[] = [
      ...failingVerdicts(),
      // TEST_B recurring fails on three heads so both verdict groups exist.
      ...rerun(REPO, TEST_B, sha(71), 71, 'fail', 1),
      ...rerun(REPO, TEST_B, sha(72), 72, 'fail', 2),
      ...rerun(REPO, TEST_B, sha(73), 73, 'fail', 3),
      { at: daysAgo(1), repo: REPO, head: sha(74), runId: 74, pr: 74, outcome: 'failed' },
      { at: daysAgo(1), repo: REPO, head: sha(75), runId: 75, pr: 75, outcome: 'failed' },
      { at: daysAgo(1), repo: REPO, head: sha(76), runId: 76, pr: 76, outcome: 'failed' },
      { at: daysAgo(1), repo: REPO, head: sha(77), runId: 77, pr: 77, outcome: 'failed' },
    ];
    const items = await ciRerunBacklogItems({ repo: REPO, journalPath: writeJournal(rows), now: NOW });
    // 4 failed vs the fixture's ok rows: the call tally must outnumber ok calls.
    // failingVerdicts contributes 5 ok rows, sameHead-style TEST_B adds 3 more → ok=8 > failed=4,
    // so no call item here; the two verdict groups emit instead.
    expect(items.filter((i) => i.id.startsWith('ci-rerun-calls-'))).toHaveLength(0);
    expect(items.filter((i) => i.id.startsWith('ci-rerun-verdict-'))).toHaveLength(2);
    const one = await ciRerunBacklogItems({ repo: REPO, journalPath: writeJournal(rows), now: NOW, limit: 1 });
    expect(one).toHaveLength(1);
    expect(one[0]!.id).toBe(items[0]!.id);
  });

  it('puts the call item first when both kinds recur', async () => {
    const rows: Row[] = [
      ...failingVerdicts(),
      // Enough failed calls to outnumber every ok row in the window.
      ...[81, 82, 83, 84, 85, 86, 87, 88, 89].map((n) => ({ at: daysAgo(1), repo: REPO, head: sha(n), runId: n, pr: n, outcome: 'failed' as const })),
    ];
    const items = await ciRerunBacklogItems({ repo: REPO, journalPath: writeJournal(rows), now: NOW });
    expect(items[0]!.id).toMatch(/^ci-rerun-calls-/);
    expect(items.filter((i) => i.id.startsWith('ci-rerun-verdict-'))).toHaveLength(1);
    const one = await ciRerunBacklogItems({ repo: REPO, journalPath: writeJournal(rows), now: NOW, limit: 1 });
    expect(one[0]!.id).toMatch(/^ci-rerun-calls-/);
  });

  it('derives stable ids so a refresh re-adds nothing', async () => {
    const file = writeJournal(failingVerdicts());
    const first = await ciRerunBacklogItems({ repo: REPO, journalPath: file, now: NOW });
    const second = await ciRerunBacklogItems({ repo: REPO, journalPath: file, now: NOW });
    expect(first).toHaveLength(1);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    // Shifted tallies on the same test re-derive the same id.
    const grown = writeJournal([...failingVerdicts(), ...rerun(REPO, TEST_A, sha(90), 90, 'fail', 1)]);
    const third = await ciRerunBacklogItems({ repo: REPO, journalPath: grown, now: NOW });
    expect(third.map((i) => i.id)).toEqual(first.map((i) => i.id));
  });

  it('yields nothing for a missing or malformed journal', async () => {
    expect(await ciRerunBacklogItems({ repo: REPO, journalPath: path.join(home, 'no-such.jsonl'), now: NOW })).toEqual([]);
    const file = writeJournal('not json\n{"at":"x"}\n{"at":"2026-11-22T00:00:00Z","repo":"ashlrai/phantom","head":"abc","runId":1,"pr":1,"outcome":"bogus"}\n');
    expect(await ciRerunBacklogItems({ repo: REPO, journalPath: file, now: NOW })).toEqual([]);
    expect(await ciRerunBacklogItems({ repo: '', journalPath: file, now: NOW })).toEqual([]);
    expect(await ciRerunBacklogItems({ repo: 'not-a-repo', journalPath: file, now: NOW })).toEqual([]);
  });

  it('scrubs secret-shaped text out of the recorded test id before it reaches a prompt', async () => {
    const token = `ghp_${'a'.repeat(36)}`;
    const rows = [
      ...rerun(REPO, `test/${token}.test.ts > case`, sha(1), 91, 'fail', 1),
      ...rerun(REPO, `test/${token}.test.ts > case`, sha(2), 92, 'fail', 2),
      ...rerun(REPO, `test/${token}.test.ts > case`, sha(3), 93, 'fail', 3),
    ];
    const items = await ciRerunBacklogItems({ repo: REPO, journalPath: writeJournal(rows), now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).not.toContain(token);
    expect(items[0]!.prompt).toContain('[REDACTED]');
    expect(items[0]!.title).not.toContain(token);
  });

  it('reads the default journal path under ASHLR_HOME', async () => {
    process.env.ASHLR_HOME = path.join(home, '.ashlr');
    const dir = path.join(home, '.ashlr', 'ci-reruns');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'journal.jsonl'), journal(failingVerdicts()));
    const items = await ciRerunBacklogItems({ repo: REPO, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toMatch(/^ci-rerun-verdict-/);
  });

  it('turns recurring receipt-less attempts into an orphan item', async () => {
    const rows: Row[] = [
      orphanAttempt(REPO, sha(201), 201, 201, daysAgo(1), TEST_A),
      orphanAttempt(REPO, sha(202), 202, 202, daysAgo(2), undefined, [TEST_A, TEST_B]),
      orphanAttempt(REPO, sha(203), 203, 203, daysAgo(3)),
      // Other repositories' orphans never land here.
      orphanAttempt('ashlrai/lexicon', sha(204), 204, 204, daysAgo(1), TEST_A),
      orphanAttempt('ashlrai/lexicon', sha(205), 205, 205, daysAgo(2), TEST_A),
      orphanAttempt('ashlrai/lexicon', sha(206), 206, 206, daysAgo(3), TEST_A),
    ];
    const items = await ciRerunBacklogItems({ repo: REPO, journalPath: writeJournal(rows), now: NOW });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.id).toMatch(/^ci-rerun-orphan-[0-9a-f]{16}$/);
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ priority: 3, repo: REPO, area: 'ci-rerun' });
    expect(item.title).toContain('call receipts');
    expect(item.prompt).toContain('3 attempt(s) inside the 7-day journal window');
    expect(item.prompt).toContain('2 distinct test(s)');
    expect(item.prompt).toContain(TEST_A);
    expect(item.prompt).toContain(TEST_B);
    expect(item.prompt).toContain('recordedRuns');
    expect(item.prompt).toContain('pendingVerdicts');
    expect(item.prompt).toContain('src/core/fleet/ci-rerun.ts');
    expect(item.prompt).toContain('ci-reruns/journal.jsonl');
    expect(item.prompt).toContain('phm ci reruns');
    expect(item.prompt).toContain('phm daemon status');
    expect(item.prompt).toContain('no-change');
  });

  it('keeps receipt-less attempts quiet below the bar, inside grace, receipted, or outside the window', async () => {
    const discover = (rows: Row[]) => ciRerunBacklogItems({ repo: REPO, journalPath: writeJournal(rows), now: NOW });
    // Two orphans never reach the recurring bar.
    expect(await discover([
      orphanAttempt(REPO, sha(211), 211, 211, daysAgo(1), TEST_A),
      orphanAttempt(REPO, sha(212), 212, 212, daysAgo(2), TEST_A),
    ])).toEqual([]);
    // Attempts still inside the 5-minute grace window may be in flight — never orphans.
    expect(await discover([
      orphanAttempt(REPO, sha(213), 213, 213, minutesAgo(1), TEST_A),
      orphanAttempt(REPO, sha(214), 214, 214, minutesAgo(4), TEST_A),
      orphanAttempt(REPO, sha(215), 215, 215, minutesAgo(4.5), TEST_A),
    ])).toEqual([]);
    // Any ok/failed receipt — even a conflicting pair the observed fold withholds —
    // proves the call result was journaled, so none of these runs orphan.
    expect(await discover([
      ...rerun(REPO, TEST_A, sha(216), 216, 'pass', 1),
      orphanAttempt(REPO, sha(217), 217, 217, daysAgo(1), TEST_A),
      { at: daysAgo(1), repo: REPO, head: sha(217), runId: 217, pr: 217, outcome: 'ok' },
      { at: daysAgo(1), repo: REPO, head: sha(217), runId: 217, pr: 217, outcome: 'failed' },
      orphanAttempt(REPO, sha(218), 218, 218, daysAgo(1), TEST_A),
      { at: daysAgo(1), repo: REPO, head: sha(218), runId: 218, pr: 218, outcome: 'failed' },
    ])).toEqual([]);
    // Orphans older than the recurrence window never reach the fold.
    expect(await discover([
      orphanAttempt(REPO, sha(219), 219, 219, daysAgo(8), TEST_A),
      orphanAttempt(REPO, sha(220), 220, 220, daysAgo(9), TEST_A),
      orphanAttempt(REPO, sha(221), 221, 221, daysAgo(10), TEST_A),
    ])).toEqual([]);
  });

  it('still counts an attempt as orphaned when only a verdict row landed', async () => {
    // A verdict never receipts the call: attempt+verdict with no ok/failed is receipt-less.
    const rows: Row[] = [
      orphanAttempt(REPO, sha(222), 222, 222, daysAgo(1), TEST_A),
      { at: daysAgo(1), repo: REPO, head: sha(222), runId: 222, pr: 222, outcome: 'verdict', verdict: 'fail', test: TEST_A },
      orphanAttempt(REPO, sha(223), 223, 223, daysAgo(2), TEST_A),
      orphanAttempt(REPO, sha(224), 224, 224, daysAgo(3), TEST_A),
    ];
    const items = await ciRerunBacklogItems({ repo: REPO, journalPath: writeJournal(rows), now: NOW });
    expect(items.map((i) => i.id.slice(0, -17))).toEqual(['ci-rerun-orphan']);
  });

  it('counts each orphaned run once and reports unreceipted attempts still inside the grace window', async () => {
    const rows: Row[] = [
      // Two runs, each with a replayed attempt row — three orphans, not five.
      orphanAttempt(REPO, sha(231), 231, 231, daysAgo(1), TEST_A),
      orphanAttempt(REPO, sha(231), 231, 231, daysAgo(1), TEST_A),
      orphanAttempt(REPO, sha(232), 232, 232, daysAgo(2), TEST_B),
      orphanAttempt(REPO, sha(232), 232, 232, daysAgo(2), TEST_B),
      orphanAttempt(REPO, sha(233), 233, 233, daysAgo(3), TEST_A),
      // Two more unreceipted attempts inside the grace window — pending, not orphans.
      orphanAttempt(REPO, sha(234), 234, 234, minutesAgo(2), TEST_C),
      orphanAttempt(REPO, sha(235), 235, 235, minutesAgo(3), TEST_C),
    ];
    const items = await ciRerunBacklogItems({ repo: REPO, journalPath: writeJournal(rows), now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('3 attempt(s)');
    expect(items[0]!.prompt).toContain('2 further unreceipted attempt(s)');
    expect(items[0]!.prompt).toContain('5-minute grace window');
  });

  it('queues the orphan item between the starvation cell and per-test verdict items', async () => {
    const rows: Row[] = [
      // Three expired-unresolved fired reruns — the verdict half is dark.
      ...firedRerun(REPO, sha(241), 241, 241, 2),
      ...firedRerun(REPO, sha(242), 242, 242, 3),
      ...firedRerun(REPO, sha(243), 243, 243, 4),
      // Three receipt-less attempts past the grace window.
      orphanAttempt(REPO, sha(244), 244, 244, daysAgo(1), TEST_A),
      orphanAttempt(REPO, sha(245), 245, 245, daysAgo(2), TEST_A),
      orphanAttempt(REPO, sha(246), 246, 246, daysAgo(3), TEST_A),
      // A recurring fail-verdict group whose ok calls all sit inside the polling window.
      ...rerun(REPO, TEST_A, sha(247), 247, 'fail', 0.5),
      ...rerun(REPO, TEST_A, sha(248), 248, 'fail', 0.5),
      ...rerun(REPO, TEST_A, sha(249), 249, 'fail', 0.5),
    ];
    const items = await ciRerunBacklogItems({ repo: REPO, journalPath: writeJournal(rows), now: NOW });
    expect(items.map((i) => i.id.slice(0, -17))).toEqual(['ci-rerun-unresolved', 'ci-rerun-orphan', 'ci-rerun-verdict']);
  });

  it('derives a stable orphan id and scrubs recorded test ids out of the prompt', async () => {
    const token = `ghp_${'b'.repeat(36)}`;
    const file = writeJournal([
      orphanAttempt(REPO, sha(251), 251, 251, daysAgo(1), `test/${token}.test.ts > case`),
      orphanAttempt(REPO, sha(252), 252, 252, daysAgo(2), TEST_A),
      orphanAttempt(REPO, sha(253), 253, 253, daysAgo(3), TEST_A),
    ]);
    const first = await ciRerunBacklogItems({ repo: REPO, journalPath: file, now: NOW });
    const second = await ciRerunBacklogItems({ repo: REPO, journalPath: file, now: NOW });
    expect(first).toHaveLength(1);
    expect(first[0]!.id).toMatch(/^ci-rerun-orphan-[0-9a-f]{16}$/);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(first[0]!.prompt).not.toContain(token);
    expect(first[0]!.prompt).toContain('[REDACTED]');
    expect(first[0]!.title).not.toContain(token);
  });

  it('appends ci-rerun items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    try {
      process.env.ASHLR_HOME = path.join(home, '.ashlr-e2e');
      process.env.ASHLR_RUNS_DIR = path.join(home, 'runs');
      const dir = path.join(home, '.ashlr-e2e', 'ci-reruns');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'journal.jsonl'), journal(failingVerdicts()));
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog(REPO, { gh: greenGh });
      const rerun = first.items.filter((i) => i.id.startsWith('ci-rerun-'));
      expect(rerun).toHaveLength(1);
      expect(rerun[0]!.id).toMatch(/^ci-rerun-verdict-/);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(rerun)).toBe(rerun.length);
      const second = await discoverBacklog(REPO, { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('ci-rerun-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('ci-rerun-'))).toHaveLength(rerun.length);
    } finally {
      vi.useRealTimers();
    }
  });

  it('appends orphan items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    try {
      process.env.ASHLR_HOME = path.join(home, '.ashlr-e2e-orphan');
      process.env.ASHLR_RUNS_DIR = path.join(home, 'runs-orphan');
      const dir = path.join(home, '.ashlr-e2e-orphan', 'ci-reruns');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'journal.jsonl'), journal([
        orphanAttempt(REPO, sha(261), 261, 261, daysAgo(1), TEST_A),
        orphanAttempt(REPO, sha(262), 262, 262, daysAgo(2), TEST_A),
        orphanAttempt(REPO, sha(263), 263, 263, daysAgo(3), TEST_A),
      ]));
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog(REPO, { gh: greenGh });
      const rerun = first.items.filter((i) => i.id.startsWith('ci-rerun-orphan-'));
      expect(rerun).toHaveLength(1);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(rerun)).toBe(rerun.length);
      const second = await discoverBacklog(REPO, { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('ci-rerun-orphan-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('ci-rerun-orphan-'))).toHaveLength(rerun.length);
    } finally {
      vi.useRealTimers();
    }
  });
});
