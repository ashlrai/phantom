import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DISK_MAINT_MIN_DOCS,
  diskMaintBacklogItems,
  foldDiskMaintEvidence,
  parseDiskMaintDoc,
  parseDiskMaintJournal,
  type DiskMaintItemsOptions,
} from '../src/core/improve/disk-maint-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const DAY = 86_400_000;
/** Fixed evaluation instant: docs below are stamped relative to it. */
const NOW = Date.parse('2026-11-24T12:00:00.000Z');

const ROOTS = {
  home: '/home/test',
  ashlrDir: '/home/test/.ashlr',
  runsDir: '/home/test/.ashlr-runs',
  wtDir: '/home/test/Projects/ashlrai/wt',
  sideProjectsDir: '/home/test/Desktop/github/side-projects',
  hubDir: null,
};

/** One class plan row, writer-shaped (plan.ts MaintClassPlan). */
const fileClass = (id: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id, gated: false, enabled: true, complete: true, candidates: [], bytes: 0, ...over,
});

/** A worktree class plan row carrying the WorktreeCounts block. */
const worktreeClass = (id: string, over: Record<string, unknown> = {}): Record<string, unknown> =>
  fileClass(id, { scanned: 10, reapable: 0, protected: 10, reapReasons: {}, protectReasons: {}, ...over });

/** The reclaimAdvice block reclaimAdvice() in plan.ts emits. */
const advice = (status = 'insufficient', over: Record<string, unknown> = {}): Record<string, unknown> => ({
  scope: 'listed-job-artifacts',
  basis: 'pre-apply-logical-bytes',
  targetFreeGb: 150,
  neededBytes: 107.5e9,
  candidateBytes: 0,
  estimatedShortfallBytes: 107.5e9,
  status,
  message: 'Known archived job results cannot cover the gap to 150 GB free.',
  ...over,
});

/** The document `phm disk-maint --json` prints: JSON.stringify(plan, null, 2). */
const planDoc = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  schema: 'disk-maint.v1',
  generatedAt: new Date(NOW - 2 * DAY).toISOString(),
  apply: false,
  roots: ROOTS,
  freeGb: 42.5,
  diskguardReuseOnlyGb: 100,
  jobsSource: 'healthy',
  classes: [fileClass('run-logs')],
  totals: { candidates: 0, bytes: 0, complete: true },
  reclaimAdvice: advice(),
  refused: [],
  ...over,
});

/** An applied run's document: the plan plus the apply overlay cmdDiskMaint merges. */
const appliedDoc = (over: Record<string, unknown> = {}): Record<string, unknown> => planDoc({
  apply: true,
  reclaimAdvice: null,
  results: [{
    id: 'run-logs',
    results: [{ path: '/x/old.log', action: 'delete-file', status: 'failed', freedBytes: 0, detail: 'eacces' }],
    freedBytes: 0,
    failures: 1,
    refusals: 0,
  }],
  totals: { candidates: 1, bytes: 1024, complete: true, freedBytes: 0, failures: 1 },
  ...over,
});

const docText = (over: Record<string, unknown> = {}): string => JSON.stringify(planDoc(over), null, 2);
const appliedText = (over: Record<string, unknown> = {}): string => JSON.stringify(appliedDoc(over), null, 2);

/** A validated run document for the pure fold. */
const runDoc = (over: Record<string, unknown> = {}) => {
  const doc = parseDiskMaintDoc(planDoc(over));
  expect(doc).not.toBeNull();
  return doc!;
};

/** `count` documents on consecutive days ending yesterday, oldest first. */
const dayStreak = (build: (over: Record<string, unknown>) => string, count = DISK_MAINT_MIN_DOCS): string[] =>
  Array.from({ length: count }, (_, i) => build({ generatedAt: new Date(NOW - (count - i) * DAY).toISOString() }));

describe('parseDiskMaintDoc', () => {
  it('accepts on-contract report-only and applied documents', () => {
    const report = parseDiskMaintDoc(planDoc());
    expect(report).not.toBeNull();
    expect(report).toMatchObject({
      apply: false, freeGb: 42.5, jobsSource: 'healthy',
      adviceStatus: 'insufficient', adviceShortfallBytes: 107.5e9,
      applyClasses: null, refusedCount: 0,
    });
    const applied = parseDiskMaintDoc(appliedDoc());
    expect(applied).not.toBeNull();
    expect(applied).toMatchObject({ apply: true, totals: { freedBytes: 0, failures: 1 } });
    expect(applied!.applyClasses).toHaveLength(1);
    expect(applied!.applyClasses![0]).toMatchObject({ id: 'run-logs', failures: 1 });
    // Worktree counts and protect reasons survive validation.
    const wt = parseDiskMaintDoc(planDoc({
      classes: [worktreeClass('worktrees-runs', { protectReasons: { 'activity-unknown': 7, protected: 3 } })],
    }));
    expect(wt!.classes[0]).toMatchObject({ id: 'worktrees-runs', scanned: 10, protected: 10, protectReasons: { 'activity-unknown': 7, protected: 3 } });
  });

  it('rejects off-contract shapes', () => {
    const doc = planDoc();
    const bad: unknown[] = [
      null, [], 'text',
      { ...doc, schema: 'disk-maint.v2' },
      { ...doc, generatedAt: 'not a date' },
      { ...doc, generatedAt: 42 },
      { ...doc, apply: 'yes' },
      { ...doc, freeGb: -1 },
      { ...doc, freeGb: '42' },
      { ...doc, diskguardReuseOnlyGb: -5 },
      { ...doc, jobsSource: 'fine' },
      { ...doc, classes: 'none' },
      { ...doc, classes: [fileClass('not-a-class')] },
      { ...doc, classes: [fileClass('run-logs', { candidates: 'x' })] },
      { ...doc, classes: [fileClass('run-logs', { candidates: [{ path: 1, action: 'delete-file', bytes: 1, ageDays: null, mtimeMs: null, reason: 'r' }] })] },
      { ...doc, classes: [fileClass('run-logs', { candidates: [{ path: '/x', action: 'shred', bytes: 1, ageDays: null, mtimeMs: null, reason: 'r' }] })] },
      { ...doc, classes: [worktreeClass('worktrees-runs', { protectReasons: { 'activity-unknown': -1 } })] },
      { ...doc, totals: { candidates: -1, bytes: 0, complete: true } },
      { ...doc, totals: { candidates: 0, bytes: 0 } },
      { ...doc, reclaimAdvice: { status: 'fine' } },
      { ...doc, reclaimAdvice: advice('bogus-status') },
      { ...doc, refused: [{ path: '/x' }] },
      { ...doc, results: [] }, // report-only docs never carry results
      appliedDoc({ results: undefined }),
      appliedDoc({ results: [{ id: 'run-logs', results: [], freedBytes: 0, failures: 1 }] }), // missing refusals
      appliedDoc({ results: [{ id: 'run-logs', results: [], freedBytes: 0, failures: 1, refusals: 0, extra: 'ok' }] }), // extra keys tolerated? — see below
    ];
    // The 'extra' case above is tolerated (unknown keys are not the contract's business);
    // everything else must reject.
    for (const [index, value] of bad.entries()) {
      if (index === bad.length - 1) continue;
      expect(parseDiskMaintDoc(value), `case ${index}`).toBeNull();
    }
    expect(parseDiskMaintDoc(bad[bad.length - 1])).not.toBeNull();
  });
});

describe('parseDiskMaintJournal', () => {
  it('frames documents on column-0 braces and counts everything else as coverage', () => {
    const docs = dayStreak(docText);
    const invalid = JSON.stringify({ schema: 'disk-maint.v1', apply: 'yes' }, null, 2);
    const text = [
      'stderr noise before the first report',
      docs[0],
      'a stderr warning between reports',
      invalid,
      docs[1],
      docs[2],
      '',
    ].join('\n');
    const { docs: parsed, coverage } = parseDiskMaintJournal(text);
    expect(parsed).toHaveLength(3);
    expect(coverage.strayLines).toBe(2);
    expect(coverage.invalidDocs).toBe(1);
    expect(coverage.abandonedDocs).toBe(0);
    expect(coverage.openTail).toBe(false);
    expect(coverage.replayedDocs).toBe(0);
  });

  it('counts a column-0 brace inside a document as an abandoned mid-write', () => {
    const good = docText();
    const torn = '{\n  "schema": "disk-maint.v1",\n  "generatedAt": "2026-11-2';
    const { docs, coverage } = parseDiskMaintJournal(`${torn}\n${good}\n`);
    expect(docs).toHaveLength(1);
    expect(coverage.abandonedDocs).toBe(1);
    expect(coverage.openTail).toBe(false);
  });

  it('flags an unterminated tail document as openTail, never a run', () => {
    const good = docText();
    const torn = '{\n  "schema": "disk-maint.v1",\n  "apply": false,';
    const { docs, coverage } = parseDiskMaintJournal(`${good}\n${torn}`);
    expect(docs).toHaveLength(1);
    expect(coverage.openTail).toBe(true);
  });

  it('counts exact document replays once', () => {
    const good = docText();
    const { docs, coverage } = parseDiskMaintJournal(`${good}\n${good}\n`);
    expect(docs).toHaveLength(1);
    expect(coverage.replayedDocs).toBe(1);
  });
});

describe('foldDiskMaintEvidence', () => {
  const fold = (entries: { unit: 'daily' | 'worktrees'; over: Record<string, unknown> }[], nowMs = NOW) =>
    foldDiskMaintEvidence(entries.map(({ unit, over }) => ({ unit, doc: runDoc(over) })), { nowMs });

  it('cells recurring degraded and missing jobsSource per unit and state', () => {
    const cells = fold([
      { unit: 'worktrees', over: { generatedAt: new Date(NOW - DAY).toISOString(), jobsSource: 'degraded', classes: [worktreeClass('worktrees-runs')] } },
      { unit: 'worktrees', over: { generatedAt: new Date(NOW - 2 * DAY).toISOString(), jobsSource: 'degraded', classes: [worktreeClass('worktrees-runs')] } },
      { unit: 'worktrees', over: { generatedAt: new Date(NOW - 3 * DAY).toISOString(), jobsSource: 'missing', classes: [worktreeClass('worktrees-runs')] } },
      { unit: 'daily', over: { generatedAt: new Date(NOW - DAY).toISOString(), jobsSource: 'healthy', reclaimAdvice: advice('above-target', { neededBytes: 0, candidateBytes: 0, estimatedShortfallBytes: 0 }) } },
    ]);
    const degraded = cells.find((c) => c.axis === 'jobs-source' && c.key === 'degraded')!;
    const missing = cells.find((c) => c.axis === 'jobs-source' && c.key === 'missing')!;
    expect(degraded.unit).toBe('worktrees');
    expect(degraded.docs).toBe(2);
    expect(degraded.days.size).toBe(2);
    expect(missing.docs).toBe(1);
    // The healthy daily doc counts toward unit context but no axis.
    expect(cells.every((c) => c.unit === 'worktrees')).toBe(true);
    const wt = degraded;
    expect(wt.windowDocs).toBe(3);
    expect(wt.appliedDocs).toBe(0);
    expect(wt.reportOnlyDocs).toBe(3);
  });

  it('cells applied-run failures per class and ignores clean or report-only runs', () => {
    const failing = (day: number) => ({
      unit: 'daily' as const,
      over: appliedDoc({
        generatedAt: new Date(NOW - day * DAY).toISOString(),
        results: [
          { id: 'run-logs', results: [{ path: '/x', action: 'delete-file', status: 'failed', freedBytes: 0 }], freedBytes: 0, failures: 2, refusals: 0 },
          { id: 'caches', results: [{ path: '/y', action: 'delete-dir', status: 'done', freedBytes: 10 }], freedBytes: 10, failures: 0, refusals: 0 },
        ],
        totals: { candidates: 2, bytes: 2048, complete: true, freedBytes: 10, failures: 2 },
      }),
    });
    const cells = fold([failing(1), failing(2), failing(3)]);
    const applyCells = cells.filter((c) => c.axis === 'apply-failures');
    expect(applyCells).toHaveLength(1);
    expect(applyCells[0]).toMatchObject({ unit: 'daily', key: 'run-logs', docs: 3 });
    expect(applyCells[0]!.failureItems).toBe(6);
    expect(applyCells[0]!.appliedDocs).toBe(3);
    // A report-only run and a clean applied run never join the axis.
    const clean = fold([
      { unit: 'daily', over: { generatedAt: new Date(NOW - DAY).toISOString() } },
      { unit: 'daily', over: appliedDoc({ generatedAt: new Date(NOW - 2 * DAY).toISOString(), totals: { candidates: 0, bytes: 0, complete: true, freedBytes: 5, failures: 0 }, results: [] }) },
    ]);
    expect(clean.filter((c) => c.axis === 'apply-failures')).toEqual([]);
  });

  it('cells evidence-unknown worktree protects per class and reason only', () => {
    const wt = (day: number, protectReasons: Record<string, number>, id = 'worktrees-runs') => ({
      unit: 'worktrees' as const,
      over: {
        generatedAt: new Date(NOW - day * DAY).toISOString(),
        classes: [worktreeClass(id, { protectReasons })],
      },
    });
    const cells = fold([
      wt(1, { 'activity-unknown': 8, protected: 2, 'live-process': 1 }),
      wt(2, { 'activity-unknown': 9, protected: 1 }),
      wt(3, { 'payload-unknown': 4 }),
      wt(1, { 'state-unknown': 6 }, 'worktrees-jobs'),
      // A non-worktree class carrying the same reason never joins.
      { unit: 'daily', over: { generatedAt: new Date(NOW - DAY).toISOString(), classes: [fileClass('run-logs', { protectReasons: { 'activity-unknown': 99 } })] } },
    ]);
    const activity = cells.find((c) => c.axis === 'protect-unknown' && c.key === 'worktrees-runs activity-unknown')!;
    expect(activity.docs).toBe(2);
    expect(activity.protects).toBe(17);
    // Newest by generatedAt is the NOW-1d doc (8 protects, protected count 10).
    expect(activity.newestProtected).toBe(10);
    expect(activity.newestProtectReasons).toMatchObject({ 'activity-unknown': 8 });
    const payload = cells.find((c) => c.key === 'worktrees-runs payload-unknown')!;
    expect(payload.docs).toBe(1);
    const state = cells.find((c) => c.key === 'worktrees-jobs state-unknown')!;
    expect(state.docs).toBe(1);
    // Legitimate holds never become cells.
    expect(cells.filter((c) => c.axis === 'protect-unknown')).toHaveLength(3);
  });

  it('cells insufficient reclaim advice on report-only runs only', () => {
    const cells = fold([
      { unit: 'daily', over: { generatedAt: new Date(NOW - DAY).toISOString(), reclaimAdvice: advice('insufficient', { estimatedShortfallBytes: 80e9 }) } },
      { unit: 'daily', over: { generatedAt: new Date(NOW - 2 * DAY).toISOString(), reclaimAdvice: advice('insufficient') } },
      { unit: 'daily', over: { generatedAt: new Date(NOW - 3 * DAY).toISOString(), reclaimAdvice: advice('review') } },
      // An applied run nulls the advice and never joins the axis.
      { unit: 'daily', over: appliedDoc({ generatedAt: new Date(NOW - DAY).toISOString() }) },
    ]);
    const adviceCells = cells.filter((c) => c.axis === 'advice-insufficient');
    expect(adviceCells).toHaveLength(1);
    expect(adviceCells[0]).toMatchObject({ unit: 'daily', docs: 2 });
    // Newest insufficient doc is the NOW-1d one with the 80 GB shortfall.
    expect(adviceCells[0]!.newestAdviceShortfallBytes).toBe(80e9);
    expect(adviceCells[0]!.appliedDocs).toBe(1);
    expect(adviceCells[0]!.reportOnlyDocs).toBe(3);
  });

  it('judges newest context by generatedAt, not journal order', () => {
    const cells = fold([
      { unit: 'worktrees', over: { generatedAt: new Date(NOW - DAY).toISOString(), jobsSource: 'degraded', freeGb: 90 } },
      { unit: 'worktrees', over: { generatedAt: new Date(NOW - 3 * DAY).toISOString(), jobsSource: 'degraded', freeGb: 10 } },
      { unit: 'worktrees', over: { generatedAt: new Date(NOW - 2 * DAY).toISOString(), jobsSource: 'degraded', freeGb: 55 } },
    ]);
    const cell = cells.find((c) => c.axis === 'jobs-source')!;
    expect(cell.docs).toBe(3);
    // The newest by generatedAt is the NOW-1d doc (freeGb 90), not the last row.
    expect(cell.newestFreeGb).toBe(90);
    expect(cell.lastSeen).toBe(new Date(NOW - DAY).toISOString());
    expect(cell.firstSeen).toBe(new Date(NOW - 3 * DAY).toISOString());
  });

  it('excludes documents outside the window and future skew', () => {
    const cells = fold([
      { unit: 'daily', over: { generatedAt: new Date(NOW - 8 * DAY).toISOString(), jobsSource: 'degraded' } },
      { unit: 'daily', over: { generatedAt: new Date(NOW + 120_000).toISOString(), jobsSource: 'degraded' } },
      { unit: 'daily', over: { generatedAt: new Date(NOW - 2 * DAY).toISOString(), jobsSource: 'degraded' } },
    ]);
    const cell = cells.find((c) => c.axis === 'jobs-source')!;
    expect(cell.docs).toBe(1);
    expect(cell.windowDocs).toBe(1);
  });
});

describe('diskMaintBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string };

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME };
    delete process.env.ASHLR_HOME;
    home = await mkdtemp(join(tmpdir(), 'disk-maint-backlog-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  /** Write docs as the schedule's append sink would: one pretty doc per run. */
  async function journal(name: string, docs: string[]): Promise<string> {
    const dir = join(home, '.ashlr', 'logs');
    await mkdir(dir, { recursive: true });
    const path = join(dir, name);
    await writeFile(path, docs.join('\n') + '\n');
    return path;
  }
  const opts = (over: Partial<DiskMaintItemsOptions> = {}): DiskMaintItemsOptions => ({
    repo: 'ashlrai/phantom',
    now: new Date(NOW),
    ...over,
  });

  it('emits one item per recurring adverse cell across both journals', async () => {
    const daily = await journal('disk-maint.jsonl', [
      // Three applied runs failing on run-logs → apply-failures cell.
      ...dayStreak((o) => appliedText(o)),
      // Three report-only degraded-source runs → jobs-source cell; the
      // above-target advice keeps the advice axis out of this journal.
      ...dayStreak((o) => docText({
        generatedAt: o['generatedAt'],
        jobsSource: 'degraded',
        reclaimAdvice: advice('above-target', { neededBytes: 0, candidateBytes: 0, estimatedShortfallBytes: 0 }),
      })),
    ]);
    const worktrees = await journal('disk-maint-worktrees.jsonl', [
      // Four report-only runs protecting on activity-unknown → protect cell;
      // the default 'insufficient' advice → advice cell on the same unit.
      ...dayStreak((o) => docText({
        generatedAt: o['generatedAt'],
        classes: [worktreeClass('worktrees-runs', { protectReasons: { 'activity-unknown': 9 } })],
      })),
      docText({
        generatedAt: new Date(NOW - (DISK_MAINT_MIN_DOCS + 1) * DAY).toISOString(),
        classes: [worktreeClass('worktrees-runs', { protectReasons: { 'activity-unknown': 9 } })],
      }),
    ]);
    const items = await diskMaintBacklogItems(opts({ journalPath: daily, worktreesJournalPath: worktrees }));
    expect(items).toHaveLength(4);
    const axes = items.map((i) => i.id).sort();
    expect(axes[0]).toContain('advice-insufficient');
    expect(axes[1]).toContain('apply-failed');
    expect(axes[2]).toContain('jobs-source');
    expect(axes[3]).toContain('protect-unknown');
    for (const item of items) {
      expect(validBacklogItem(item)).not.toBeNull();
      expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'disk-pressure' });
      expect(item.id).toMatch(/^disk-maint-(apply-failed|jobs-source|protect-unknown|advice-insufficient)-(daily|worktrees)-[A-Za-z0-9._-]+-[0-9a-f]{16}$/);
      expect(item.prompt).toContain('disk-maint');
      expect(item.prompt).toContain('no-change');
    }
    const apply = items.find((i) => i.id.includes('apply-failed'))!;
    expect(apply.title).toContain('run-logs');
    expect(apply.prompt).toContain('applyDiskMaint');
    expect(apply.prompt).toContain('disk-maint.jsonl');
    const source = items.find((i) => i.id.includes('jobs-source'))!;
    expect(source.prompt).toContain("'degraded'");
    expect(source.prompt).toContain('jobsSource');
    const protect = items.find((i) => i.id.includes('protect-unknown'))!;
    expect(protect.prompt).toContain('activity-unknown');
    expect(protect.prompt).toContain('worktrees-runs');
    expect(protect.prompt).toContain('disk-maint-worktrees.jsonl');
    const adviceItem = items.find((i) => i.id.includes('advice-insufficient'))!;
    expect(adviceItem.prompt).toContain('reclaimAdvice');
    expect(adviceItem.prompt).toContain('150 GB');
  });

  it('emits nothing below the recurring bars', async () => {
    // Two adverse docs never reach DISK_MAINT_MIN_DOCS.
    const two = await journal('two.jsonl', dayStreak(docText, DISK_MAINT_MIN_DOCS - 1));
    expect(await diskMaintBacklogItems(opts({ journalPath: two, worktreesJournalPath: join(home, 'none.jsonl') }))).toEqual([]);
    // Three adverse docs on ONE day never reach DISK_MAINT_MIN_DAYS.
    const sameDay = await journal('same-day.jsonl', [1, 2, 3].map((h) =>
      docText({ generatedAt: new Date(NOW - h * 3_600_000).toISOString(), jobsSource: 'degraded' })));
    expect(await diskMaintBacklogItems(opts({ journalPath: sameDay, worktreesJournalPath: join(home, 'none.jsonl') }))).toEqual([]);
    // Docs outside the window never count.
    const old = await journal('old.jsonl', [1, 2, 3].map((d) =>
      docText({ generatedAt: new Date(NOW - (8 + d) * DAY).toISOString(), jobsSource: 'degraded' })));
    expect(await diskMaintBacklogItems(opts({ journalPath: old, worktreesJournalPath: join(home, 'none.jsonl') }))).toEqual([]);
  });

  it('emits nothing on missing, noise-only or foreign-repo evidence', async () => {
    expect(await diskMaintBacklogItems(opts({ journalPath: join(home, 'no-such.jsonl') }))).toEqual([]);
    const noise = await journal('noise.jsonl', ['plain stderr line', '{"half":']);
    expect(await diskMaintBacklogItems(opts({ journalPath: noise }))).toEqual([]);
    const bad = await journal('bad.jsonl', [JSON.stringify({ schema: 'disk-maint.v1', apply: 'x' }, null, 2)]);
    expect(await diskMaintBacklogItems(opts({ journalPath: bad }))).toEqual([]);
    const path = await journal('disk-maint.jsonl', dayStreak((o) => docText({ generatedAt: o['generatedAt'], jobsSource: 'degraded' })));
    expect(await diskMaintBacklogItems(opts({ journalPath: path, repo: 'ashlrai/other' }))).toEqual([]);
    expect(await diskMaintBacklogItems(opts({ journalPath: path, repo: 'AshlrAI/Phantom' }))).not.toEqual([]);
    expect(await diskMaintBacklogItems(opts({ journalPath: path, repo: '' }))).toEqual([]);
  });

  it('honors homeDir resolution, path overrides and the limit', async () => {
    // Default resolution: <home>/.ashlr/logs/disk-maint{,-worktrees}.jsonl.
    const daily = await journal('disk-maint.jsonl', dayStreak((o) => docText({ generatedAt: o['generatedAt'], jobsSource: 'degraded' })));
    const worktrees = await journal('disk-maint-worktrees.jsonl', dayStreak((o) => docText({
      generatedAt: o['generatedAt'],
      classes: [worktreeClass('worktrees-jobs', { protectReasons: { 'state-unknown': 4 } })],
    })));
    const viaHome = await diskMaintBacklogItems({ repo: 'ashlrai/phantom', homeDir: home, now: new Date(NOW) });
    expect(viaHome.length).toBeGreaterThanOrEqual(2);
    const viaOpts = await diskMaintBacklogItems(opts({ journalPath: daily, worktreesJournalPath: worktrees }));
    expect(viaOpts.map((i) => i.id).sort()).toEqual(viaHome.map((i) => i.id).sort());
    expect(await diskMaintBacklogItems(opts({ journalPath: daily, worktreesJournalPath: worktrees, limit: 1 }))).toHaveLength(1);
  });

  it('derives stable ids so a refresh re-adds nothing', async () => {
    const path = await journal('disk-maint.jsonl', dayStreak((o) => docText({ generatedAt: o['generatedAt'], jobsSource: 'degraded' })));
    const first = await diskMaintBacklogItems(opts({ journalPath: path }));
    const second = await diskMaintBacklogItems(opts({ journalPath: path }));
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    // A longer streak keeps the same id — counts never enter it.
    const longer = await journal('disk-maint-longer.jsonl', [
      ...dayStreak((o) => docText({ generatedAt: o['generatedAt'], jobsSource: 'degraded' })),
      docText({ generatedAt: new Date(NOW - DAY).toISOString(), jobsSource: 'degraded' }),
    ]);
    const third = await diskMaintBacklogItems(opts({ journalPath: longer }));
    expect(third.map((i) => i.id)).toEqual(first.map((i) => i.id));
  });

  it('notes an unreadable sibling journal in the coverage line', async () => {
    const daily = await journal('disk-maint.jsonl', dayStreak((o) => docText({ generatedAt: o['generatedAt'], jobsSource: 'degraded' })));
    // A directory at the sibling path reads 'not-file' — machinery evidence.
    const siblingDir = join(home, 'sibling-dir');
    await mkdir(siblingDir, { recursive: true });
    const items = await diskMaintBacklogItems(opts({ journalPath: daily, worktreesJournalPath: siblingDir }));
    expect(items.length).toBeGreaterThan(0);
    expect(items[0]!.prompt).toContain("sibling disk-maint-worktrees.jsonl journal read state was 'not-file'");
  });

  it('appends disk-maint items through discovery and dedupes on refresh', async () => {
    // Documents stamped relative to real now so the live window catches them.
    const recent = [1, 2, 3].map((d) => docText({
      generatedAt: new Date(Date.now() - d * DAY).toISOString(),
      jobsSource: 'degraded',
    }));
    await journal('disk-maint.jsonl', recent);
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    const maintItems = first.items.filter((i) => i.id.startsWith('disk-maint-'));
    expect(maintItems.length).toBeGreaterThan(0);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(maintItems)).toBe(maintItems.length);
    const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('disk-maint-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('disk-maint-'))).toHaveLength(maintItems.length);
  });
});
