import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  foldSelectorRunLog,
  selectorRunBacklogItems,
  selectorRunCells,
} from '../src/core/improve/selector-run-backlog.js';
import { SELECTOR_SCHEMA } from '../src/core/routing/selector.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const J = (o: Record<string, unknown>): string => JSON.stringify(o);

/** One routing.selector.v1 result record in cmdSelect's --json writer shape. */
function passRow(over: Record<string, unknown> = {}): string {
  return J({
    schema: SELECTOR_SCHEMA, considered: 6, rejected: 0, skipped: 1,
    picks: [{ id: 'RQ-X1', ready: '- READY RQ-X1 (P2, pool=claude, tier=work, repo=phantom): do the thing' }],
    dryRun: false, bus: 'posted',
    grading: { state: 'read', jobsPath: '/x', jobsTruncated: false, picks: 3, picksSkipped: 0, picksTruncated: false, newGrades: 1, frictionClosed: [], line: 'picks 24h 1/1 100%' },
    ...over,
  });
}

/** `n` healthy pass records — the quiet background the adverse cells recur against. */
function healthyPasses(n: number, over: Record<string, unknown> = {}): string[] {
  return Array.from({ length: n }, () => passRow(over));
}

describe('foldSelectorRunLog', () => {
  it('folds contract pass records and groups diagnostic lines into blocks', () => {
    const lines = [
      passRow(),
      'error: candidate file unavailable',
      'Error: Cannot find module \'x\'',
      '    at Module._resolveFilename (node:internal/modules/cjs/loader:999:99)',
      '',
      passRow({ bus: 'unavailable' }),
      'not json at all',
      'another headline',
    ];
    const fold = foldSelectorRunLog(lines.join('\n'));
    expect(fold.events).toHaveLength(4);
    expect(fold.events[0]).toMatchObject({ kind: 'pass', considered: 6, rejected: 0, skipped: 1, picks: 1, bus: 'posted', gradingState: 'read', gradingTruncated: false });
    const diag = fold.events[1]!;
    expect(diag.kind).toBe('diag');
    if (diag.kind === 'diag') {
      expect(diag.lines).toBe(3); // two headlines + one indented frame
      expect(diag.signatures.get('error: candidate file unavailable')).toBe(1);
      expect(diag.signatures.get("Error: Cannot find module 'x'")).toBe(1);
      // The indented stack frame never signs.
      expect([...diag.signatures.keys()].some((s) => s.includes('at Module'))).toBe(false);
    }
    expect(fold.events[2]).toMatchObject({ kind: 'pass', bus: 'unavailable' });
    const tail = fold.events[3]!;
    if (tail.kind === 'diag') {
      expect(tail.signatures.get('not json at all')).toBe(1);
      expect(tail.signatures.get('another headline')).toBe(1);
    } else expect.unreachable();
  });

  it('skips dry-run records entirely and degrades off-contract records to diagnostic', () => {
    const lines = [
      passRow({ dryRun: true, bus: 'skipped', grading: null }),
      passRow(), // the only real pass
      J({ schema: SELECTOR_SCHEMA, considered: 'six', rejected: 0, skipped: 0 }), // counters lost their numbers
      J({ schema: 'other.schema.v1', considered: 1 }), // foreign record: diagnostic, not a pass
    ];
    const fold = foldSelectorRunLog(lines.join('\n'));
    // dryRun skipped; pass record; the two off-contract JSON lines join one trailing diag block.
    expect(fold.events.map((e) => e.kind)).toEqual(['pass', 'diag']);
    const diag = fold.events[1]!;
    if (diag.kind === 'diag') {
      expect(diag.lines).toBe(2);
      expect(diag.signatures.size).toBe(2);
    } else expect.unreachable();
  });

  it('folds digits in signatures so per-pass ids cannot split a recurring failure', () => {
    const fold = foldSelectorRunLog([
      'Error: spawn node exited with code 1 for job RQ-ABC-123',
      'Error: spawn node exited with code 2 for job RQ-ABC-456',
      // Letter-different details stay distinct cells — folding is digits only.
      'Error: spawn node exited with code 1 for job RQ-XYZ-987',
    ].join('\n'));
    const diag = fold.events[0]!;
    if (diag.kind === 'diag') {
      expect(diag.signatures.size).toBe(2);
      expect(diag.signatures.get('Error: spawn node exited with code # for job RQ-ABC-#')).toBe(2);
      expect(diag.signatures.get('Error: spawn node exited with code # for job RQ-XYZ-#')).toBe(1);
    } else expect.unreachable();
  });
});

describe('selectorRunCells', () => {
  it('emits output cells at the recurring bar and stays quiet below it', () => {
    const recurring = foldSelectorRunLog([
      'error: candidate file unavailable',
      passRow(),
      'error: candidate file unavailable',
      passRow(),
      'error: candidate file unavailable',
      passRow(),
    ].join('\n'));
    const { cells } = selectorRunCells(recurring);
    const output = cells.filter((c) => c.family === 'output');
    expect(output).toHaveLength(1);
    expect(output[0]).toMatchObject({ key: 'error: candidate file unavailable', count: 3 });

    const once = foldSelectorRunLog(['error: candidate file unavailable', passRow(), passRow()].join('\n'));
    expect(selectorRunCells(once).cells.filter((c) => c.family === 'output')).toHaveLength(0);
  });

  it('counts merged crash loops inside one diagnostic block', () => {
    // Three crashed passes with no completed pass between them merge
    // into ONE block — the per-signature occurrences still reach the bar.
    const crash = [
      'Error: Cannot find module \'phantom\'',
      '    at wrapModuleLoad (node:internal/modules/cjs/loader:999:99)',
      'Error: Cannot find module \'phantom\'',
      '    at wrapModuleLoad (node:internal/modules/cjs/loader:999:99)',
      'Error: Cannot find module \'phantom\'',
      '    at wrapModuleLoad (node:internal/modules/cjs/loader:999:99)',
    ].join('\n');
    const fold = foldSelectorRunLog(crash);
    expect(fold.events).toHaveLength(1);
    const { cells } = selectorRunCells(fold);
    const output = cells.filter((c) => c.family === 'output');
    expect(output).toHaveLength(1);
    expect(output[0]!.key).toBe("Error: Cannot find module 'phantom'");
    expect(output[0]!.count).toBe(3);
  });

  it('emits bus, grading-state and truncation cells per recorded status', () => {
    const rows = [
      ...healthyPasses(2),
      passRow({ bus: 'unavailable' }),
      passRow({ bus: 'unavailable' }),
      passRow({ bus: 'unavailable' }),
      passRow({ grading: { state: 'too-large', jobsTruncated: false, picksTruncated: false } }),
      passRow({ grading: { state: 'too-large', jobsTruncated: false, picksTruncated: false } }),
      passRow({ grading: { state: 'too-large', jobsTruncated: false, picksTruncated: false } }),
      passRow({ grading: { state: 'read', jobsTruncated: true, picksTruncated: false } }),
      passRow({ grading: { state: 'read', jobsTruncated: true, picksTruncated: false } }),
      passRow({ grading: { state: 'read', jobsTruncated: true, picksTruncated: false } }),
    ];
    const { cells } = selectorRunCells(foldSelectorRunLog(rows.join('\n')));
    const byFamily = new Map(cells.map((c) => [`${c.family}:${c.key}`, c]));
    expect(byFamily.get('bus:unavailable')?.count).toBe(3);
    expect(byFamily.get('grading-state:too-large')?.count).toBe(3);
    expect(byFamily.get('grading-truncated:tail-truncated')?.count).toBe(3);
    // Healthy statuses and states never count.
    expect(cells.some((c) => c.family === 'bus' && c.key === 'posted')).toBe(false);
    expect(cells.some((c) => c.family === 'grading-state' && c.key === 'read')).toBe(false);
  });

  it('emits pool-shape cells for empty, exhausted and rejected passes', () => {
    const rows = [
      passRow({ considered: 0, rejected: 0, skipped: 0, picks: [] }),
      passRow({ considered: 0, rejected: 0, skipped: 0, picks: [] }),
      passRow({ considered: 0, rejected: 0, skipped: 0, picks: [] }),
      passRow({ considered: 4, rejected: 0, skipped: 4, picks: [] }),
      passRow({ considered: 4, rejected: 0, skipped: 4, picks: [] }),
      passRow({ considered: 4, rejected: 0, skipped: 4, picks: [] }),
      passRow({ considered: 5, rejected: 2, skipped: 0, picks: [{ id: 'RQ-A' }] }),
      passRow({ considered: 5, rejected: 1, skipped: 0, picks: [{ id: 'RQ-B' }] }),
      passRow({ considered: 5, rejected: 3, skipped: 0, picks: [{ id: 'RQ-C' }] }),
    ];
    const { cells } = selectorRunCells(foldSelectorRunLog(rows.join('\n')));
    const byFamily = new Map(cells.map((c) => [c.family, c]));
    expect(byFamily.get('empty-pool')?.key).toBe('no-candidates');
    expect(byFamily.get('empty-pool')?.count).toBe(3);
    expect(byFamily.get('pool-exhausted')?.key).toBe('all-funded');
    expect(byFamily.get('pool-exhausted')?.count).toBe(3);
    expect(byFamily.get('pool-rejected')?.count).toBe(3);
    expect(byFamily.get('pool-rejected')?.key).toBe('rows-6');
  });

  it('windows cells to the last pass slots and states truncation as a lower bound', () => {
    // 5 adverse output sightings, then enough healthy events to push
    // all but the last two out of a windowEvents=4 horizon — wait: the
    // diag lines merge into blocks between pass records, so each
    // error+pass pair is 2 events; window 4 keeps the last 2 pairs.
    const rows = [
      'error: candidate file unavailable', passRow(),
      'error: candidate file unavailable', passRow(),
      'error: candidate file unavailable', passRow(),
    ];
    const fold = foldSelectorRunLog(rows.join('\n'));
    const { cells } = selectorRunCells(fold, { windowEvents: 4 });
    const output = cells.filter((c) => c.family === 'output');
    expect(output).toHaveLength(0); // only 2 sightings survive the window — below the bar
    const full = selectorRunCells(fold);
    expect(full.cells.filter((c) => c.family === 'output')[0]!.count).toBe(3);
    const bounded = selectorRunCells(fold, { lowerBound: true });
    expect(bounded.cells[0]!.lowerBound).toBe(true);
  });
});

describe('selectorRunBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'selector-run-backlog-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  async function runsDir(name: string, log: string | null): Promise<string> {
    const dir = join(home, name);
    await mkdir(join(dir, 'selector'), { recursive: true });
    if (log !== null) await writeFile(join(dir, 'selector', 'selector.log'), log);
    return dir;
  }

  it('emits an item per recurring cell with stable ids', async () => {
    const log = [
      'error: candidate file unavailable',
      passRow({ bus: 'unavailable' }),
      'error: candidate file unavailable',
      passRow({ bus: 'unavailable' }),
      'error: candidate file unavailable',
      passRow({ bus: 'unavailable' }),
    ].join('\n') + '\n';
    const dir = await runsDir('runs-a', log);
    const items = await selectorRunBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir });
    expect(items).toHaveLength(2);
    const ids = items.map((i) => i.id);
    expect(ids.some((i) => i.startsWith('selector-run-output-'))).toBe(true);
    expect(ids.some((i) => i.startsWith('selector-run-bus-'))).toBe(true);
    for (const item of items) {
      expect(item.area).toBe('selector-run');
      expect(item.priority).toBe(3);
      expect(item.repo).toBe('ashlrai/phantom');
      expect(validBacklogItem(item)).not.toBeNull();
    }
    const output = items.find((i) => i.id.startsWith('selector-run-output-'))!;
    expect(output.prompt).toContain('error: candidate file unavailable');
    expect(output.prompt).toContain('selector/selector.log');
    const bus = items.find((i) => i.id.startsWith('selector-run-bus-'))!;
    expect(bus.prompt).toContain("'unavailable'");
    // A refresh re-derives the same ids.
    const again = await selectorRunBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir });
    expect(again.map((i) => i.id)).toEqual(ids);
  });

  it('honours the fleet-repo gate, missing evidence and the limit', async () => {
    const log = ['error: candidate file unavailable', passRow(), 'error: candidate file unavailable', passRow(), 'error: candidate file unavailable', passRow()].join('\n');
    const dir = await runsDir('runs-gate', log);
    expect(await selectorRunBacklogItems({ repo: 'ashlrai/lexicon', runsDir: dir })).toEqual([]);
    expect(await selectorRunBacklogItems({ repo: '', runsDir: dir })).toEqual([]);
    expect(await selectorRunBacklogItems({ repo: 'ashlrai/phantom', runsDir: join(home, 'nope') })).toEqual([]);
    const limited = await selectorRunBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, limit: 1 });
    expect(limited).toHaveLength(1);
    // Injected evidence paths.
    expect(await selectorRunBacklogItems({ repo: 'ashlrai/phantom', logText: null })).toEqual([]);
    expect(await selectorRunBacklogItems({ repo: 'ashlrai/phantom', logText: '' })).toEqual([]);
    expect(await selectorRunBacklogItems({ repo: 'ashlrai/phantom', logText: 'only noise\n' })).toEqual([]);
    const injected = await selectorRunBacklogItems({ repo: 'ashlrai/phantom', logText: log });
    expect(injected).toHaveLength(1);
  });

  it('appends selector-run items through discovery and dedupes on refresh', async () => {
    const runs = join(home, '.ashlr-runs');
    await mkdir(join(runs, 'selector'), { recursive: true });
    await writeFile(join(runs, 'selector', 'selector.log'), [
      'error: candidate file unavailable',
      passRow(),
      'error: candidate file unavailable',
      passRow(),
      'error: candidate file unavailable',
      passRow(),
    ].join('\n') + '\n');
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    const runItems = first.items.filter((i) => i.id.startsWith('selector-run-'));
    expect(runItems).toHaveLength(1);
    expect(runItems[0]!.area).toBe('selector-run');
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(runItems)).toBe(1);
    const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('selector-run-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('selector-run-'))).toHaveLength(1);
  });
});
