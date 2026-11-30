import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  IDEATION_TICK_FAILURE_LINE,
  IDEATION_TICK_MIN_RUNS,
  foldIdeationTickEvidence,
  parseIdeationTickDoc,
  parseIdeationTickJournal,
  ideationTickBacklogItems,
  type IdeationTickRun,
} from '../src/core/improve/ideation-tick-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

/** The document `phm fleet ideation tick --config <path> --apply --json` prints: one line of JSON.stringify(result). */
const tickDoc = (over: Record<string, unknown> = {}): string => JSON.stringify({
  session: 'RQ-IDEATION-20261124',
  status: 'scheduled',
  quality: {
    merged: 1,
    died: 2,
    unresolved: 3,
    winRate: 1 / 3,
    outcomes: [
      { id: 'RQ-IDEA-ALPHA', state: 'merged' },
      { id: 'RQ-IDEA-BETA', state: 'died' },
      { id: 'RQ-IDEA-GAMMA', state: 'unresolved' },
    ],
  },
  applied: true,
  ...over,
});

/** A non-applied tick document — the shape a unit that lost --apply would print. */
const plannedDoc = (day = '20261124', over: Record<string, unknown> = {}): string => tickDoc({
  session: `RQ-IDEATION-${day}`,
  status: 'planned',
  applied: false,
  ...over,
});

/** `n` consecutive contract error lines, oldest first — failed runs. */
const failureLines = (count: number): string[] =>
  Array.from({ length: count }, () => IDEATION_TICK_FAILURE_LINE);

/** A validated run for the pure fold. */
const runDoc = (status: 'scheduled' | 'already-scheduled' | 'planned' | 'completed', applied = status !== 'planned'): IdeationTickRun => ({
  kind: 'doc',
  doc: {
    session: 'RQ-IDEATION-20261124',
    status,
    applied,
    quality: { merged: 0, died: 0, unresolved: 0, winRate: null, outcomes: 0 },
  },
});
const FAILURE: IdeationTickRun = { kind: 'failure' };

describe('parseIdeationTickDoc', () => {
  it('accepts on-contract documents across the status vocabulary', () => {
    for (const status of ['scheduled', 'already-scheduled', 'planned', 'completed'] as const) {
      const applied = status === 'already-scheduled' ? true : status !== 'planned';
      const doc = JSON.parse(tickDoc({ status, applied })) as Record<string, unknown>;
      const parsed = parseIdeationTickDoc(doc);
      expect(parsed).not.toBeNull();
      expect(parsed).toMatchObject({ session: 'RQ-IDEATION-20261124', status, applied });
      expect(parsed!.quality).toMatchObject({ merged: 1, died: 2, unresolved: 3, outcomes: 3 });
      expect(typeof parsed!.quality.winRate).toBe('number');
    }
    // already-scheduled reports either applied flag — the early return
    // precedes the apply branch in runIdeation.
    expect(parseIdeationTickDoc(JSON.parse(tickDoc({ status: 'already-scheduled', applied: false })))).not.toBeNull();
    // Extra fields the complete verb adds (selected/archived) pass through.
    const complete = JSON.parse(tickDoc({ status: 'completed', selected: ['RQ-IDEA-A'], archived: [{ id: 'RQ-IDEA-B', reason: 'rank-limit' }] })) as Record<string, unknown>;
    expect(parseIdeationTickDoc(complete)).not.toBeNull();
  });

  it('rejects off-contract shapes', () => {
    const doc = JSON.parse(tickDoc()) as Record<string, unknown>;
    const cases: unknown[] = [
      null,
      [],
      'text',
      42,
      { ...doc, session: 'RQ-IDEA-20261124' },
      { ...doc, session: 'RQ-IDEATION-2026-11-24' },
      { ...doc, session: 'RQ-IDEATION-2026113' },
      { ...doc, session: 'RQ-IDEATION-20260230' },
      { ...doc, session: 'RQ-IDEATION-20261124-extra' },
      { ...doc, status: 'queued' },
      { ...doc, status: 7 },
      { ...doc, applied: 'yes' },
      // status/applied consistency: planned is the only unapplied verdict.
      { ...doc, status: 'planned', applied: true },
      { ...doc, status: 'scheduled', applied: false },
      { ...doc, status: 'completed', applied: false },
      { ...doc, quality: null },
      { ...doc, quality: 'fine' },
      { ...doc, quality: { merged: -1, died: 0, unresolved: 0, winRate: null, outcomes: [] } },
      { ...doc, quality: { merged: 1.5, died: 0, unresolved: 0, winRate: null, outcomes: [] } },
      { ...doc, quality: { merged: 0, died: 0, unresolved: 0, winRate: 'high', outcomes: [] } },
      { ...doc, quality: { merged: 0, died: 0, unresolved: 0, winRate: null, outcomes: 'none' } },
      { ...doc, quality: { merged: 0, died: 0, unresolved: 0, winRate: null, outcomes: [{ id: 'x', state: 'maybe' }] } },
      { ...doc, quality: { merged: 0, died: 0, unresolved: 0, winRate: null, outcomes: [{ id: 'x' }] } },
    ];
    for (const value of cases) expect(parseIdeationTickDoc(value)).toBeNull();
  });
});

describe('parseIdeationTickJournal', () => {
  it('classifies each line: error line is a failed run, contract docs are runs, the rest is coverage', () => {
    const text = [
      'a node warning before the first run',
      tickDoc(),
      IDEATION_TICK_FAILURE_LINE,
      '{"session":"RQ-IDEATION-20261125","status":"bogus"',
      '{"half":',
      plannedDoc('20261126'),
      'Usage: phm fleet ideation tick|complete|schedule …',
      '',
    ].join('\n');
    const { runs, coverage } = parseIdeationTickJournal(text);
    expect(runs).toHaveLength(3);
    expect(runs[0]).toMatchObject({ kind: 'doc' });
    expect(runs[1]).toEqual({ kind: 'failure' });
    expect(runs[2]).toMatchObject({ kind: 'doc' });
    expect((runs[2] as { doc: { status: string } }).doc.status).toBe('planned');
    // '{'-led unparseable fragments and contract-failing JSON are invalidDocs;
    // plain stderr noise and the usage line are strayLines.
    expect(coverage.invalidDocs).toBe(2);
    expect(coverage.strayLines).toBe(2);
  });

  it('treats a truncated document fragment as invalidDocs, never a run', () => {
    const torn = '{"session":"RQ-IDEATION-20261124","sta';
    const { runs, coverage } = parseIdeationTickJournal(`${torn}\n${tickDoc()}\n`);
    expect(runs).toHaveLength(1);
    expect(coverage.invalidDocs).toBe(1);
    expect(coverage.strayLines).toBe(0);
  });
});

describe('foldIdeationTickEvidence', () => {
  it('measures consecutive failure runs ending at the newest', () => {
    const cells = foldIdeationTickEvidence([
      runDoc('scheduled'), runDoc('scheduled'),
      FAILURE, FAILURE, FAILURE,
    ]);
    expect(cells).toEqual([{ kind: 'failure', key: 'tick', runs: 3 }]);
  });

  it('emits no failure cell once a completed run is newest', () => {
    const cells = foldIdeationTickEvidence([
      FAILURE, FAILURE, FAILURE, runDoc('scheduled'),
    ]);
    expect(cells.find((c) => c.kind === 'failure')).toBeUndefined();
  });

  it('measures consecutive planned runs and treats failures as unmeasured', () => {
    const cells = foldIdeationTickEvidence([
      runDoc('scheduled'), runDoc('scheduled'),
      runDoc('planned'), runDoc('planned'), runDoc('planned'),
    ]);
    const planned = cells.find((c) => c.kind === 'planned');
    expect(planned).toMatchObject({ kind: 'planned', key: 'tick', runs: 3 });
    expect(planned && 'session' in planned ? planned.session : '').toBe('RQ-IDEATION-20261124');
    // A failure run measured no document — it breaks the planned streak.
    const spanning = foldIdeationTickEvidence([
      runDoc('planned'), runDoc('planned'),
      FAILURE,
      runDoc('planned'),
    ]);
    expect(spanning.find((c) => c.kind === 'planned')).toMatchObject({ runs: 1 });
    // Applied verdicts break it too.
    for (const status of ['scheduled', 'already-scheduled', 'completed'] as const) {
      const broken = foldIdeationTickEvidence([
        runDoc('planned'), runDoc('planned'), runDoc(status), runDoc('planned'),
      ]);
      expect(broken.find((c) => c.kind === 'planned')).toMatchObject({ runs: 1 });
    }
  });

  it('keeps the two axes mutually exclusive at the tail', () => {
    // The newest run decides which streak can be live: failures on
    // top break any planned streak and vice versa.
    const failuresNewest = foldIdeationTickEvidence([
      runDoc('planned'), FAILURE, FAILURE, FAILURE,
    ]);
    expect(failuresNewest.map((c) => `${c.kind}:${c.runs}`)).toEqual(['failure:3']);
    const plannedNewest = foldIdeationTickEvidence([
      FAILURE, FAILURE, runDoc('planned'), runDoc('planned'), runDoc('planned'),
    ]);
    expect(plannedNewest.map((c) => `${c.kind}:${c.runs}`)).toEqual(['planned:3']);
  });
});

describe('ideationTickBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string };

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME };
    delete process.env.ASHLR_HOME;
    home = await mkdtemp(join(tmpdir(), 'ideation-tick-backlog-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  /** Write lines as the schedule's append sink would: one line per run. */
  async function journal(name: string, lines: string[]): Promise<string> {
    const dir = join(home, '.ashlr', 'logs');
    await mkdir(dir, { recursive: true });
    const path = join(dir, name);
    await writeFile(path, lines.join('\n') + '\n');
    return path;
  }
  const opts = (journalPath: string, repo = 'ashlrai/phantom') => ({ repo, journalPath });

  it('emits one item per adverse axis at the consecutive-run bar', async () => {
    // Three planned runs then three failures would be two streaks —
    // but a doc breaks the failure streak, so build them separately:
    // here three planned docs newest, failures older (broken by docs).
    const path = await journal('ideation.jsonl', [
      ...failureLines(IDEATION_TICK_MIN_RUNS),
      plannedDoc('20261122'), plannedDoc('20261123'), plannedDoc('20261124'),
    ]);
    const items = await ideationTickBacklogItems(opts(path));
    // Only the planned cell: the failure streak was broken by the docs.
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'ideation-outcomes' });
    expect(items[0]!.id).toMatch(/^ideationtick-planned-[0-9a-f]{16}$/);
    expect(validBacklogItem(items[0])).not.toBeNull();
    expect(items[0]!.prompt).toContain('planned');
    expect(items[0]!.prompt).toContain('RQ-IDEATION-20261124');
    expect(items[0]!.prompt).toContain('ideation.jsonl');
    expect(items[0]!.prompt).toContain('phm fleet ideation');
    expect(items[0]!.prompt).toContain('no-change');

    const failuresOnly = await journal('ideation-fail.jsonl', failureLines(IDEATION_TICK_MIN_RUNS));
    const failItems = await ideationTickBacklogItems(opts(failuresOnly));
    expect(failItems).toHaveLength(1);
    expect(failItems[0]!.id).toMatch(/^ideationtick-failure-[0-9a-f]{16}$/);
    expect(failItems[0]!.prompt).toContain(IDEATION_TICK_FAILURE_LINE);
    expect(failItems[0]!.prompt).toContain('consecutive recorded runs');
  });

  it('emits nothing below the bar or when the newest verdict recovered', async () => {
    const two = await journal('two.jsonl', failureLines(IDEATION_TICK_MIN_RUNS - 1));
    expect(await ideationTickBacklogItems(opts(two))).toEqual([]);

    // Three failing runs then a recovery: the streak is broken.
    const recovered = await journal('recovered.jsonl', [
      ...failureLines(IDEATION_TICK_MIN_RUNS),
      tickDoc(),
    ]);
    expect(await ideationTickBacklogItems(opts(recovered))).toEqual([]);

    // Two planned docs is below the bar even with a third planned older.
    const plannedBelow = await journal('planned-below.jsonl', [
      plannedDoc('20261122'), plannedDoc('20261123'),
    ]);
    expect(await ideationTickBacklogItems(opts(plannedBelow))).toEqual([]);
  });

  it('emits nothing on missing, noise-only or foreign-repo evidence', async () => {
    expect(await ideationTickBacklogItems(opts(join(home, 'no-such.jsonl')))).toEqual([]);
    const noise = await journal('noise.jsonl', ['plain stderr line', '{"half":', IDEATION_TICK_FAILURE_LINE]);
    // One failure line is below the bar and the rest is coverage.
    expect(await ideationTickBacklogItems(opts(noise))).toEqual([]);
    const bad = await journal('bad.jsonl', [JSON.stringify({ session: 'RQ-IDEATION-20261124', status: 'bogus' })]);
    expect(await ideationTickBacklogItems(opts(bad))).toEqual([]);
    const path = await journal('ideation.jsonl', failureLines(IDEATION_TICK_MIN_RUNS));
    expect(await ideationTickBacklogItems(opts(path, 'ashlrai/other'))).toEqual([]);
    expect(await ideationTickBacklogItems(opts(path, 'AshlrAI/Phantom'))).toHaveLength(1);
    expect(await ideationTickBacklogItems({ repo: '', journalPath: path })).toEqual([]);
  });

  it('honors homeDir resolution and the limit', async () => {
    const explicit = await journal('explicit.jsonl', failureLines(IDEATION_TICK_MIN_RUNS));
    const viaOpts = await ideationTickBacklogItems({ repo: 'ashlrai/phantom', journalPath: explicit });
    expect(viaOpts).toHaveLength(1);
    // Default resolution reads <home>/.ashlr/logs/ideation.jsonl via HOME.
    await journal('ideation.jsonl', failureLines(IDEATION_TICK_MIN_RUNS));
    const viaHome = await ideationTickBacklogItems({ repo: 'ashlrai/phantom' });
    expect(viaHome.map((i) => i.id)).toEqual(viaOpts.map((i) => i.id));
    const viaHomeDir = await ideationTickBacklogItems({ repo: 'ashlrai/phantom', homeDir: home, journalPath: explicit });
    expect(viaHomeDir.map((i) => i.id)).toEqual(viaOpts.map((i) => i.id));
  });

  it('derives stable ids so a refresh re-adds nothing', async () => {
    const path = await journal('ideation.jsonl', failureLines(IDEATION_TICK_MIN_RUNS + 2));
    const first = await ideationTickBacklogItems(opts(path));
    const second = await ideationTickBacklogItems(opts(path));
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    const longer = await journal('ideation-longer.jsonl', failureLines(IDEATION_TICK_MIN_RUNS + 5));
    const third = await ideationTickBacklogItems(opts(longer));
    expect(third.map((i) => i.id)).toEqual(first.map((i) => i.id));
  });

  it('appends ideation-tick items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await journal('ideation.jsonl', failureLines(IDEATION_TICK_MIN_RUNS));
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      const tickItems = first.items.filter((i) => i.id.startsWith('ideationtick-'));
      expect(tickItems).toHaveLength(1);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(tickItems)).toBe(1);
      const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('ideationtick-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('ideationtick-'))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
