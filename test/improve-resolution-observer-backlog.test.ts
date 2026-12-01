import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  RESOLUTION_OBSERVER_EVIDENCE_WINDOW_MS,
  resolutionObserverBacklogItems,
  resolutionObserverCells,
} from '../src/core/improve/resolution-observer-backlog.js';
import type {
  ResolutionObserverCheckpointV1,
  ResolutionObserverOutcome,
  ResolutionObserverReadResult,
  ResolutionObserverRunReadResult,
  ResolutionObserverRunSummary,
} from '../src/core/fleet/resolution-observer.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const NOW_MS = Date.parse('2026-11-29T12:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();
const REPO = 'ashlrai/phantom';

function runSummary(overrides: Partial<ResolutionObserverRunSummary> = {}): ResolutionObserverRunSummary {
  return {
    observerRunId: 'resolution-observer:2026-11-29T11:59:00.000Z',
    startedAt: '2026-11-29T11:59:00.000Z',
    completedAt: '2026-11-29T11:59:30.000Z',
    outcome: 'completed',
    backlogGeneratedAt: '2026-11-29T11:58:00.000Z',
    reposObserved: 3,
    pendingObjectives: 1,
    transitionsMatched: 0,
    recorded: 0,
    replayed: 0,
    conflicted: 0,
    invalid: 0,
    failed: 0,
    ...overrides,
  };
}

function checkpoint(overrides: Partial<ResolutionObserverCheckpointV1> = {}): ResolutionObserverCheckpointV1 {
  return {
    schemaVersion: 1,
    backlogGeneratedAt: '2026-11-29T11:58:00.000Z',
    updatedAt: '2026-11-29T11:59:30.000Z',
    pending: [],
    lastRun: runSummary(),
    ...overrides,
  };
}

function checkpointRead(overrides: {
  sourceState?: ResolutionObserverReadResult['sourceState'];
  checkpoint?: ResolutionObserverCheckpointV1 | null;
} = {}): ResolutionObserverReadResult {
  const sourceState = overrides.sourceState ?? 'healthy';
  return {
    sourceState,
    checkpoint: sourceState === 'healthy' ? (overrides.checkpoint ?? checkpoint()) : null,
  };
}

function runRead(overrides: {
  sourceState?: ResolutionObserverRunReadResult['sourceState'];
  run?: ResolutionObserverRunSummary | null;
} = {}): ResolutionObserverRunReadResult {
  const sourceState = overrides.sourceState ?? 'healthy';
  return {
    sourceState,
    run: sourceState === 'healthy' ? (overrides.run ?? runSummary()) : null,
  };
}

const clean = () => ({
  readCheckpoint: () => checkpointRead(),
  readRun: () => runRead(),
});

describe('resolutionObserverCells — state-damaged', () => {
  it('emits for each degraded side and both together', () => {
    const checkpointOnly = resolutionObserverCells(
      checkpointRead({ sourceState: 'degraded' }), runRead(), NOW_MS,
    );
    expect(checkpointOnly).toHaveLength(1);
    expect(checkpointOnly[0]).toMatchObject({ kind: 'state-damaged' });
    expect(checkpointOnly[0]!.key).toBe('checkpoint');

    const runOnly = resolutionObserverCells(
      checkpointRead(), runRead({ sourceState: 'degraded' }), NOW_MS,
    );
    expect(runOnly).toHaveLength(1);
    expect(runOnly[0]!.key).toBe('run-summary');

    const both = resolutionObserverCells(
      checkpointRead({ sourceState: 'degraded' }), runRead({ sourceState: 'degraded' }), NOW_MS,
    );
    expect(both).toHaveLength(1);
    expect(both[0]!.key).toBe('checkpoint+run-summary');
  });

  it('emits nothing for missing files — a clean never-ran state', () => {
    expect(resolutionObserverCells(
      checkpointRead({ sourceState: 'missing' }),
      runRead({ sourceState: 'missing' }),
      NOW_MS,
    )).toEqual([]);
  });
});

describe('resolutionObserverCells — run-failing', () => {
  it('emits for every failure outcome inside the window', () => {
    const outcomes: readonly ResolutionObserverOutcome[] = [
      'stale', 'source-unavailable', 'cancelled',
      'deadline-exceeded', 'capacity-exceeded', 'write-failed',
    ];
    for (const outcome of outcomes) {
      const cells = resolutionObserverCells(
        checkpointRead(),
        runRead({ run: runSummary({ outcome }) }),
        NOW_MS,
      );
      const failing = cells.filter((c) => c.kind === 'run-failing');
      expect(failing, outcome).toHaveLength(1);
      expect(failing[0]!.key).toBe(outcome);
      expect(failing[0]!.oldest).toBe('2026-11-29T11:59:00.000Z');
      expect(failing[0]!.newest).toBe('2026-11-29T11:59:30.000Z');
    }
  });

  it('never emits for the writer success outcomes', () => {
    const outcomes: readonly ResolutionObserverOutcome[] = ['seeded', 'completed', 'duplicate'];
    for (const outcome of outcomes) {
      expect(resolutionObserverCells(
        checkpointRead(),
        runRead({ run: runSummary({ outcome }) }),
        NOW_MS,
      ).filter((c) => c.kind === 'run-failing')).toEqual([]);
    }
  });

  it('stays silent on an aged or future-stamped completedAt — unknown stays unknown', () => {
    const aged = NOW_MS - RESOLUTION_OBSERVER_EVIDENCE_WINDOW_MS - 60_000;
    expect(resolutionObserverCells(
      checkpointRead(),
      runRead({ run: runSummary({ outcome: 'write-failed', completedAt: iso(aged) }) }),
      NOW_MS,
    ).filter((c) => c.kind === 'run-failing')).toEqual([]);
    expect(resolutionObserverCells(
      checkpointRead(),
      runRead({ run: runSummary({ outcome: 'write-failed', completedAt: iso(NOW_MS + 120_000) }) }),
      NOW_MS,
    ).filter((c) => c.kind === 'run-failing')).toEqual([]);
    // Exactly at the window edge still counts — the bound is inclusive.
    expect(resolutionObserverCells(
      checkpointRead(),
      runRead({ run: runSummary({
        outcome: 'deadline-exceeded',
        completedAt: iso(NOW_MS - RESOLUTION_OBSERVER_EVIDENCE_WINDOW_MS),
      }) }),
      NOW_MS,
    ).filter((c) => c.kind === 'run-failing')).toHaveLength(1);
  });

  it('emits nothing when the run file is missing or degraded — degraded is the state-damaged cell', () => {
    expect(resolutionObserverCells(
      checkpointRead(),
      runRead({ sourceState: 'missing' }),
      NOW_MS,
    )).toEqual([]);
    const degraded = resolutionObserverCells(
      checkpointRead(),
      runRead({ sourceState: 'degraded' }),
      NOW_MS,
    );
    expect(degraded.map((c) => c.kind)).toEqual(['state-damaged']);
  });
});

describe('resolutionObserverBacklogItems', () => {
  it('emits a valid priority-3 item for the fleet repo only', async () => {
    const failing = runRead({ run: runSummary({ outcome: 'capacity-exceeded', reposObserved: 30 }) });
    const items = await resolutionObserverBacklogItems({
      repo: REPO,
      ...clean(),
      readRun: () => failing,
      nowMs: NOW_MS,
    });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item).toMatchObject({ priority: 3, repo: REPO, area: 'resolution-observer' });
    expect(item.id).toMatch(/^fleet-resolution-observer-[0-9a-f]{16}$/);
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.title.length).toBeLessThanOrEqual(200);
    expect(item.prompt).toContain('resolution-observer-run.json');
    expect(item.prompt).toContain('resolution-observer.json');
    expect(item.prompt).toContain('capacity-exceeded');
    expect(item.prompt).toContain('no-change');
    expect(await resolutionObserverBacklogItems({
      repo: 'ashlrai/other', ...clean(), readRun: () => failing, nowMs: NOW_MS,
    })).toEqual([]);
  });

  it('emits both cells when state is damaged and the latest run failed', async () => {
    const items = await resolutionObserverBacklogItems({
      repo: REPO,
      readCheckpoint: () => checkpointRead({ sourceState: 'degraded' }),
      readRun: () => runRead({ run: runSummary({ outcome: 'write-failed', failed: 2 }) }),
      nowMs: NOW_MS,
    });
    expect(items).toHaveLength(2);
    expect(items.map((i) => i.area)).toEqual(['resolution-observer', 'resolution-observer']);
    expect(items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(items[0]!.prompt).toContain('damaged');
  });

  it('returns nothing for clean reads, reader throws, and derives stable ids', async () => {
    expect(await resolutionObserverBacklogItems({ repo: REPO, ...clean(), nowMs: NOW_MS })).toEqual([]);
    expect(await resolutionObserverBacklogItems({
      repo: REPO,
      readCheckpoint: () => { throw new Error('boom'); },
      readRun: () => runRead(),
      nowMs: NOW_MS,
    })).toEqual([]);
    expect(await resolutionObserverBacklogItems({
      repo: REPO,
      readCheckpoint: () => checkpointRead(),
      readRun: () => { throw new Error('boom'); },
      nowMs: NOW_MS,
    })).toEqual([]);

    const damaged = () => checkpointRead({ sourceState: 'degraded' });
    const opts = { repo: REPO, readCheckpoint: damaged, readRun: () => runRead(), nowMs: NOW_MS };
    const first = await resolutionObserverBacklogItems(opts);
    const second = await resolutionObserverBacklogItems(opts);
    expect(first).toHaveLength(1);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
  });
});

describe('resolutionObserverBacklogItems — discovery integration', () => {
  let home: string;
  let savedHome: string | undefined;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'resolution-observer-backlog-'));
    savedHome = process.env['HOME'];
  });

  afterEach(() => {
    if (savedHome === undefined) delete process.env['HOME'];
    else process.env['HOME'] = savedHome;
    rmSync(home, { recursive: true, force: true });
  });

  /** Write one observer state file under <home>/.ashlr/fleet with the writer's private modes. */
  function writeObserverFile(name: string, content: string): void {
    const ashlr = join(home, '.ashlr');
    const fleet = join(ashlr, 'fleet');
    if (!existsSync(ashlr)) mkdirSync(ashlr, { mode: 0o700 });
    if (!existsSync(fleet)) mkdirSync(fleet, { mode: 0o700 });
    writeFileSync(join(fleet, name), content, { mode: 0o600 });
  }

  it('appends a run-failing item through discovery and dedupes on refresh', async () => {
    process.env['HOME'] = home;
    // A valid latest-run summary whose outcome sits in the failure
    // vocabulary — exactly what the writer's own reader sanitizes.
    writeObserverFile('resolution-observer-run.json', JSON.stringify(runSummary({
      outcome: 'deadline-exceeded',
      completedAt: new Date().toISOString(),
      startedAt: new Date(Date.now() - 30_000).toISOString(),
    })));
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog(REPO, { gh: greenGh });
    const landed = first.items.filter((i) => i.id.startsWith('fleet-resolution-observer-'));
    expect(landed).toHaveLength(1);
    expect(landed[0]!.area).toBe('resolution-observer');
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(landed)).toBe(1);
    const second = await discoverBacklog(REPO, { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-resolution-observer-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-resolution-observer-'))).toHaveLength(1);
  });

  it('appends a state-damaged item when the checkpoint file cannot be parsed', async () => {
    process.env['HOME'] = home;
    // Off-contract JSON — the writer's own reader maps it to 'degraded'.
    writeObserverFile('resolution-observer.json', '{not json');
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog(REPO, { gh: greenGh });
    const landed = first.items.filter((i) => i.id.startsWith('fleet-resolution-observer-'));
    expect(landed).toHaveLength(1);
    expect(landed[0]!.prompt).toContain('damaged');
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
  });
});
