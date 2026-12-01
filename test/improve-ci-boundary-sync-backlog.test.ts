import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ciBoundarySyncBacklogItems,
  ciBoundarySyncCells,
  parseCiBoundaryState,
  CI_BOUNDARY_DEAD_RETIRED_MIN,
  CI_BOUNDARY_MISS_CELL_DEPTH,
} from '../src/core/improve/ci-boundary-sync-backlog.js';
import {
  CI_BOUNDARY_GH_MISS_LIMIT,
  CI_BOUNDARY_SYNC_SCHEMA,
} from '../src/core/fleet/ci-boundary-sync.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const NOW_ISO = '2026-11-29T12:00:00.000Z';

function entry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    url: 'https://github.com/ashlrai/phantom/pull/42',
    repo: 'ashlrai/phantom',
    number: 42,
    head: 'a'.repeat(40),
    start: null,
    complete: null,
    ghMisses: 0,
    dead: false,
    updated: NOW_ISO,
    ...overrides,
  };
}

function stateDoc(jobs: Record<string, unknown>, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ schema: CI_BOUNDARY_SYNC_SCHEMA, jobs, ...extra });
}

describe('parseCiBoundaryState', () => {
  it('accepts the writer contract and counts entries the writer would drop', () => {
    const parsed = parseCiBoundaryState(stateDoc({
      'JOB-AAA-1': entry(),
      'JOB-BBB-2': entry({ dead: true, ghMisses: CI_BOUNDARY_GH_MISS_LIMIT, repo: 'ashlrai/other', number: 7 }),
      // Bad job key and bad entry — both dropped exactly like readCiBoundaryState.
      'bad key!': entry(),
      'JOB-CCC-3': { url: 'x' },
    }));
    expect(parsed).not.toBeNull();
    expect(parsed!.jobs).toHaveLength(2);
    expect(parsed!.jobs[0]!.job).toBe('JOB-AAA-1');
    expect(parsed!.dropped).toBe(2);
  });

  it('rejects malformed documents and off-schema files', () => {
    expect(parseCiBoundaryState('not json')).toBeNull();
    expect(parseCiBoundaryState('[1,2]')).toBeNull();
    expect(parseCiBoundaryState(stateDoc({}, { schema: 'fleet.ci-boundary-sync.v2' }))).toBeNull();
    expect(parseCiBoundaryState(JSON.stringify({ schema: CI_BOUNDARY_SYNC_SCHEMA, jobs: [] }))).toBeNull();
    // Missing required fields fail stateEntryOf — tolerated as drops, not a doc failure.
    const partial = parseCiBoundaryState(stateDoc({ 'JOB-1': { url: 'x' } }));
    expect(partial).not.toBeNull();
    expect(partial!.jobs).toHaveLength(0);
    expect(partial!.dropped).toBe(1);
  });
});

describe('ciBoundarySyncCells', () => {
  it('emits the invalid cell when the state fails validation', () => {
    const cells = ciBoundarySyncCells(null, 'the state read returned \'unreadable\'');
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({ kind: 'invalid' });
    expect(cells[0]!.detail).toContain('unreadable');
  });

  it('emits invalid when the schema passes but every entry fails the writer contract', () => {
    const cells = ciBoundarySyncCells(parseCiBoundaryState(stateDoc({ 'JOB-1': { url: 'x' } })), null);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({ kind: 'invalid' });
    expect(cells[0]!.count).toBe(1);
    expect(cells[0]!.detail).toContain('entry contract');
  });

  it('emits dead-misses per repo at any count, and nothing for settled or live jobs', () => {
    const cells = ciBoundarySyncCells(parseCiBoundaryState(stateDoc({
      'JOB-DEAD-1': entry({ dead: true, ghMisses: CI_BOUNDARY_GH_MISS_LIMIT }),
      'JOB-DEAD-2': entry({ dead: true, ghMisses: CI_BOUNDARY_GH_MISS_LIMIT + 1, repo: 'ashlrai/other', number: 9 }),
      // Terminal retirement is a different kind, not a miss death.
      'JOB-TERM-1': entry({ dead: true, ghMisses: 0 }),
      // Fully stamped and live jobs emit nothing.
      'JOB-OK-1': entry({ start: '2026-11-29T10:00:00.000Z', complete: '2026-11-29T11:00:00.000Z' }),
      'JOB-LIVE-1': entry({ ghMisses: 2 }),
    })), null);
    const dead = cells.filter((c) => c.kind === 'dead-misses');
    expect(dead).toHaveLength(2);
    expect(dead.find((c) => c.repo === 'ashlrai/phantom')!.count).toBe(1);
    expect(dead.find((c) => c.repo === 'ashlrai/other')!.count).toBe(1);
    // One terminal retirement is below the cluster bar.
    expect(cells.filter((c) => c.kind === 'dead-retired')).toEqual([]);
    // Two live streaks are below the cluster bar and below the depth bar.
    expect(cells.filter((c) => c.kind === 'misses')).toEqual([]);
  });

  it('emits dead-retired only at the cluster bar and misses at cluster or depth', () => {
    const below = parseCiBoundaryState(stateDoc({
      'JOB-T1': entry({ dead: true, ghMisses: 0 }),
      'JOB-T2': entry({ dead: true, ghMisses: 0 }),
    }));
    expect(ciBoundarySyncCells(below, null).filter((c) => c.kind === 'dead-retired')).toEqual([]);

    const atBar = parseCiBoundaryState(stateDoc({
      'JOB-T1': entry({ dead: true, ghMisses: 0 }),
      'JOB-T2': entry({ dead: true, ghMisses: 0 }),
      'JOB-T3': entry({ dead: true, ghMisses: 0 }),
      // Live streaks on another repo: two are under both bars, a third
      // reaches the cluster count — the cell fires on count, not depth.
      'JOB-M1': entry({ repo: 'ashlrai/other', ghMisses: CI_BOUNDARY_MISS_CELL_DEPTH - 1 }),
      'JOB-M2': entry({ repo: 'ashlrai/other', ghMisses: 1 }),
      'JOB-M3': entry({ repo: 'ashlrai/other', ghMisses: 2 }),
    }));
    const cells = ciBoundarySyncCells(atBar, null);
    const retired = cells.filter((c) => c.kind === 'dead-retired');
    expect(retired).toHaveLength(1);
    expect(retired[0]!.count).toBe(CI_BOUNDARY_DEAD_RETIRED_MIN);
    const misses = cells.filter((c) => c.kind === 'misses');
    expect(misses).toHaveLength(1);
    expect(misses[0]!.repo).toBe('ashlrai/other');
    expect(misses[0]!.count).toBe(3);

    const deep = parseCiBoundaryState(stateDoc({
      'JOB-M1': entry({ ghMisses: CI_BOUNDARY_MISS_CELL_DEPTH }),
    }));
    const deepCells = ciBoundarySyncCells(deep, null);
    expect(deepCells.filter((c) => c.kind === 'misses')).toHaveLength(1);
    expect(deepCells[0]!.detail).toContain(`ghMisses ${CI_BOUNDARY_MISS_CELL_DEPTH}`);
  });
});

describe('ciBoundarySyncBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'ci-boundary-sync-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  async function statePath(name: string, doc?: string): Promise<string> {
    const path = join(home, name);
    await mkdir(join(path, '..'), { recursive: true });
    if (doc !== undefined) await writeFile(path, doc);
    return path;
  }

  const deadDoc = () => stateDoc({
    'JOB-DEAD-1': entry({ dead: true, ghMisses: CI_BOUNDARY_GH_MISS_LIMIT }),
  });

  it('emits a dead-misses item quoting only recorded evidence', async () => {
    const path = await statePath('state1.json', deadDoc());
    const items = await ciBoundarySyncBacklogItems({ repo: 'ashlrai/phantom', statePath: path });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'ci-boundary-sync' });
    expect(item.id).toMatch(/^fleet-ci-boundary-sync-[0-9a-f]{16}$/);
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.title).toContain('gh reads kept failing');
    expect(item.prompt).toContain('ci-boundaries.json');
    expect(item.prompt).toContain('syncCiBoundaries');
    expect(item.prompt).toContain('JOB-DEAD-1');
    expect(item.prompt).toContain('no-change');
  });

  it('emits the invalid item for an unreadable-contract file and nothing for a missing one', async () => {
    const bad = await statePath('bad.json', '{"schema":"fleet.ci-boundary-sync.v1","jobs":{ broken');
    const items = await ciBoundarySyncBacklogItems({ repo: 'ashlrai/phantom', statePath: bad });
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('unreadable');
    expect(items[0]!.prompt).toContain('unknown stays unknown');
    expect(await ciBoundarySyncBacklogItems({ repo: 'ashlrai/phantom', statePath: join(home, 'absent.json') })).toEqual([]);
  });

  it('emits nothing for a clean state, another repository, or a case-variant fleet name check', async () => {
    const clean = await statePath('clean.json', stateDoc({
      'JOB-OK-1': entry({ start: '2026-11-29T10:00:00.000Z', complete: '2026-11-29T11:00:00.000Z' }),
    }));
    expect(await ciBoundarySyncBacklogItems({ repo: 'ashlrai/phantom', statePath: clean })).toEqual([]);
    const dead = await statePath('dead.json', deadDoc());
    expect(await ciBoundarySyncBacklogItems({ repo: 'ashlrai/other', statePath: dead })).toEqual([]);
    expect(await ciBoundarySyncBacklogItems({ repo: 'AshlrAI/Phantom', statePath: dead })).toHaveLength(1);
  });

  it('derives stable ids across refreshes and different ids per cell', async () => {
    const path = await statePath('state3.json', deadDoc());
    const opts = { repo: 'ashlrai/phantom', statePath: path };
    const first = await ciBoundarySyncBacklogItems(opts);
    const second = await ciBoundarySyncBacklogItems(opts);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    await writeFile(path, stateDoc({
      'JOB-TERM-1': entry({ dead: true, ghMisses: 0 }),
      'JOB-TERM-2': entry({ dead: true, ghMisses: 0 }),
      'JOB-TERM-3': entry({ dead: true, ghMisses: 0 }),
    }));
    const third = await ciBoundarySyncBacklogItems(opts);
    expect(third).toHaveLength(1);
    expect(third[0]!.id).not.toBe(first[0]!.id);
  });

  it('resolves the default state path under ASHLR_RUNS_DIR', async () => {
    const runsDir = join(home, 'runs');
    await mkdir(join(runsDir, 'metrics'), { recursive: true });
    await writeFile(join(runsDir, 'metrics', 'ci-boundaries.json'), deadDoc());
    process.env.ASHLR_RUNS_DIR = runsDir;
    const items = await ciBoundarySyncBacklogItems({ repo: 'ashlrai/phantom' });
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toMatch(/^fleet-ci-boundary-sync-/);
  });

  it('appends the item through discovery and dedupes on refresh', async () => {
    const runsDir = join(home, '.ashlr-runs');
    await mkdir(join(runsDir, 'metrics'), { recursive: true });
    await writeFile(join(runsDir, 'metrics', 'ci-boundaries.json'), deadDoc());
    process.env.ASHLR_RUNS_DIR = runsDir;
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    const syncItems = first.items.filter((i) => i.id.startsWith('fleet-ci-boundary-sync-'));
    expect(syncItems).toHaveLength(1);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(syncItems)).toBe(1);
    const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-ci-boundary-sync-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-ci-boundary-sync-'))).toHaveLength(1);
  });
});
