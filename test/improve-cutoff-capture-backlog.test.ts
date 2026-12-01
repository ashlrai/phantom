import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  cutoffCaptureBacklogItems,
  cutoffCaptureCells,
  CUTOFF_GAP_MIN_MISSED_DAYS,
} from '../src/core/improve/cutoff-capture-backlog.js';
import type {
  CutoffCaptureSchedulerReadResult,
  CutoffCaptureSchedulerState,
} from '../src/core/daemon/cutoff-checkpoint-scheduler.js';
import type { CutoffObservationCheckpointReadResult } from '../src/core/fleet/cutoff-observation-checkpoints.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const NOW_MS = Date.parse('2026-11-29T12:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;
const iso = (ms: number): string => new Date(ms).toISOString();

function schedulerState(overrides: Partial<CutoffCaptureSchedulerState> = {}): CutoffCaptureSchedulerState {
  return {
    schemaVersion: 1,
    active: null,
    lastAttemptAt: '2026-11-28T11:00:00.000Z',
    lastSuccessAt: '2026-11-28T10:00:00.000Z',
    lastFailureAt: null,
    nextEligibleAt: '2026-11-29T10:00:00.000Z',
    lastOutcome: 'success',
    lastReason: null,
    ...overrides,
  };
}

function schedulerRead(overrides: {
  sourceState?: CutoffCaptureSchedulerReadResult['sourceState'];
  state?: CutoffCaptureSchedulerState | null;
  stopReasons?: string[];
} = {}): CutoffCaptureSchedulerReadResult {
  const sourceState = overrides.sourceState ?? 'healthy';
  return {
    sourceState,
    state: sourceState === 'healthy' ? (overrides.state ?? schedulerState()) : null,
    stopReasons: overrides.stopReasons ?? [],
  };
}

function checkpointsRead(overrides: {
  sourceState?: CutoffObservationCheckpointReadResult['sourceState'];
  checkpoints?: { recordedAt: string }[];
  complete?: boolean;
  stopReasons?: string[];
  releasedRows?: number;
  physicalRows?: number;
  unreleasedRows?: number;
  latestCapturedAt?: string | null;
} = {}): CutoffObservationCheckpointReadResult {
  const rows = overrides.checkpoints ?? [];
  const releasedRows = overrides.releasedRows ?? rows.length;
  return {
    checkpoints: rows as CutoffObservationCheckpointReadResult['checkpoints'],
    root: null,
    sourceState: overrides.sourceState ?? 'healthy',
    sourcePresent: (overrides.sourceState ?? 'healthy') !== 'missing',
    complete: overrides.complete ?? true,
    stopReasons: (overrides.stopReasons ?? []) as CutoffObservationCheckpointReadResult['stopReasons'],
    physicalRows: overrides.physicalRows ?? releasedRows,
    releasedRows,
    unreleasedRows: overrides.unreleasedRows ?? 0,
    bytesRead: 0,
    latestCapturedAt: overrides.latestCapturedAt ?? null,
    cutoffAuthority: false,
    denominatorComplete: false,
    policyEligible: false,
    rollbackProtected: false,
    historicalAuthority: false,
  };
}

const checkpointRow = (recordedAt: string): { recordedAt: string } => ({ recordedAt });

/** Daily checkpoints from `fromDay` (ISO day) for `days` consecutive days at noon UTC, skipping `skip` days. */
function dailyCheckpoints(fromDay: string, days: number, skip: ReadonlySet<string> = new Set()): { recordedAt: string }[] {
  const rows: { recordedAt: string }[] = [];
  const start = Date.parse(`${fromDay}T12:00:00.000Z`);
  for (let i = 0; i < days; i += 1) {
    const ms = start + i * DAY_MS;
    const day = iso(ms).slice(0, 10);
    if (!skip.has(day)) rows.push(checkpointRow(iso(ms)));
  }
  return rows;
}

/** A ledger dense enough that no elapsed day inside the window is capture-free. */
const denseCheckpoints = () => checkpointsRead({ checkpoints: dailyCheckpoints('2026-11-15', 14) });

describe('cutoffCaptureCells — state-damaged', () => {
  it('emits when the scheduler state read degrades', () => {
    const cells = cutoffCaptureCells(
      schedulerRead({ sourceState: 'degraded', stopReasons: ['io-error'] }),
      checkpointsRead(),
      NOW_MS,
    );
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({ kind: 'state-damaged' });
    expect(cells[0]!.key).toContain('scheduler-state');
    expect(cells[0]!.detail).toContain('io-error');
  });

  it('emits when the checkpoint ledger reads degraded, incomplete or with stop reasons', () => {
    for (const read of [
      checkpointsRead({ sourceState: 'degraded', stopReasons: ['invalid-row'] }),
      checkpointsRead({ complete: false }),
      checkpointsRead({ stopReasons: ['unreleased-tail'] }),
    ]) {
      const cells = cutoffCaptureCells(schedulerRead(), read, NOW_MS);
      expect(cells.some((c) => c.kind === 'state-damaged' && c.key.includes('checkpoint-ledger'))).toBe(true);
    }
  });

  it('emits when the scheduler records a success but the ledger holds no released rows', () => {
    const cells = cutoffCaptureCells(
      schedulerRead(),
      checkpointsRead({ sourceState: 'missing', checkpoints: [], releasedRows: 0, physicalRows: 0 }),
      NOW_MS,
    );
    const damaged = cells.filter((c) => c.kind === 'state-damaged');
    expect(damaged).toHaveLength(1);
    expect(damaged[0]!.key).toContain('checkpoint-evidence-missing');
  });

  it('emits nothing for missing or unsupported sources — a clean never-ran state', () => {
    expect(cutoffCaptureCells(
      schedulerRead({ sourceState: 'missing', state: null }),
      checkpointsRead({ sourceState: 'missing', checkpoints: [], releasedRows: 0, physicalRows: 0 }),
      NOW_MS,
    )).toEqual([]);
    expect(cutoffCaptureCells(
      schedulerRead({ sourceState: 'unsupported', state: null, stopReasons: ['platform-unsupported'] }),
      checkpointsRead({ sourceState: 'missing', checkpoints: [], releasedRows: 0, physicalRows: 0 }),
      NOW_MS,
    )).toEqual([]);
  });
});

describe('cutoffCaptureCells — capture-failing', () => {
  it('emits when the failure span exceeds one cadence and crosses a UTC day boundary', () => {
    const cells = cutoffCaptureCells(
      schedulerRead({ state: schedulerState({
        lastOutcome: 'failure',
        lastReason: 'timeout',
        lastSuccessAt: '2026-11-26T10:00:00.000Z',
        lastFailureAt: '2026-11-28T09:00:00.000Z',
        lastAttemptAt: '2026-11-28T08:59:00.000Z',
      }) }),
      denseCheckpoints(),
      NOW_MS,
    );
    const failing = cells.filter((c) => c.kind === 'capture-failing');
    expect(failing).toHaveLength(1);
    expect(failing[0]!.detail).toContain('timeout');
    expect(failing[0]!.oldest).toBe('2026-11-26T10:00:00.000Z');
    expect(failing[0]!.newest).toBe('2026-11-28T09:00:00.000Z');
  });

  it('does not emit for a short failure span, a same-day span, or a non-failure outcome', () => {
    // Span under one cadence.
    expect(cutoffCaptureCells(
      schedulerRead({ state: schedulerState({
        lastOutcome: 'failure', lastReason: 'timeout',
        lastSuccessAt: '2026-11-28T08:00:00.000Z', lastFailureAt: '2026-11-28T10:00:00.000Z',
      }) }),
      denseCheckpoints(), NOW_MS,
    ).filter((c) => c.kind === 'capture-failing')).toEqual([]);
    // Span over cadence but same UTC day — not across days.
    expect(cutoffCaptureCells(
      schedulerRead({ state: schedulerState({
        lastOutcome: 'failure', lastReason: 'timeout',
        lastSuccessAt: '2026-11-28T01:00:00.000Z', lastFailureAt: '2026-11-28T23:00:00.000Z',
      }) }),
      denseCheckpoints(), NOW_MS,
    ).filter((c) => c.kind === 'capture-failing')).toEqual([]);
    // Success outcome never counts as failure evidence.
    expect(cutoffCaptureCells(schedulerRead(), denseCheckpoints(), NOW_MS)
      .filter((c) => c.kind === 'capture-failing')).toEqual([]);
  });

  it('uses the earliest released checkpoint as baseline when no success was recorded', () => {
    const cells = cutoffCaptureCells(
      schedulerRead({ state: schedulerState({
        lastOutcome: 'failure', lastReason: 'expired-attempt',
        lastSuccessAt: null, lastFailureAt: '2026-11-28T09:00:00.000Z',
        lastAttemptAt: '2026-11-28T08:59:00.000Z',
      }) }),
      checkpointsRead({ checkpoints: [checkpointRow('2026-11-20T12:00:00.000Z')] }),
      NOW_MS,
    );
    const failing = cells.filter((c) => c.kind === 'capture-failing');
    expect(failing).toHaveLength(1);
    expect(failing[0]!.oldest).toBe('2026-11-20T12:00:00.000Z');
  });

  it('stays silent when no baseline exists — unknown duration is never guessed', () => {
    const cells = cutoffCaptureCells(
      schedulerRead({ state: schedulerState({
        lastOutcome: 'failure', lastReason: 'timeout',
        lastSuccessAt: null, lastFailureAt: '2026-11-28T09:00:00.000Z',
      }) }),
      checkpointsRead({ checkpoints: [] }),
      NOW_MS,
    );
    expect(cells.filter((c) => c.kind === 'capture-failing')).toEqual([]);
  });
});

describe('cutoffCaptureCells — capture-gaps', () => {
  it('emits at the missed-day bar and not below it', () => {
    // Daily captures 2026-11-15 through 2026-11-28 except three missed days.
    const skip = new Set(['2026-11-20', '2026-11-21', '2026-11-22']);
    const cells = cutoffCaptureCells(
      schedulerRead(),
      checkpointsRead({ checkpoints: dailyCheckpoints('2026-11-15', 14, skip) }),
      NOW_MS,
    );
    const gaps = cells.filter((c) => c.kind === 'capture-gaps');
    expect(gaps).toHaveLength(1);
    expect(gaps[0]!.detail).toContain(`${CUTOFF_GAP_MIN_MISSED_DAYS}`);
    expect(gaps[0]!.examples).toEqual(['2026-11-20', '2026-11-21', '2026-11-22']);

    const twoMissed = new Set(['2026-11-20', '2026-11-21']);
    expect(cutoffCaptureCells(
      schedulerRead(),
      checkpointsRead({ checkpoints: dailyCheckpoints('2026-11-15', 14, twoMissed) }),
      NOW_MS,
    ).filter((c) => c.kind === 'capture-gaps')).toEqual([]);
  });

  it('does not count days before the first capture or today', () => {
    // First capture two days ago: no elapsed capture-free days exist yet.
    expect(cutoffCaptureCells(
      schedulerRead(),
      checkpointsRead({ checkpoints: [checkpointRow('2026-11-27T12:00:00.000Z')] }),
      NOW_MS,
    ).filter((c) => c.kind === 'capture-gaps')).toEqual([]);
    // Days before the first recorded capture are never "missed".
    expect(cutoffCaptureCells(
      schedulerRead(),
      checkpointsRead({ checkpoints: dailyCheckpoints('2026-11-25', 4) }),
      NOW_MS,
    ).filter((c) => c.kind === 'capture-gaps')).toEqual([]);
  });

  it('ignores unparseable and future-stamped rows', () => {
    const cells = cutoffCaptureCells(
      schedulerRead(),
      checkpointsRead({
        checkpoints: [
          ...dailyCheckpoints('2026-11-15', 14),
          { recordedAt: 'not a timestamp' },
          checkpointRow(iso(NOW_MS + DAY_MS)),
        ],
      }),
      NOW_MS,
    );
    expect(cells.filter((c) => c.kind === 'capture-gaps')).toEqual([]);
  });
});

describe('cutoffCaptureBacklogItems', () => {
  it('emits a valid priority-3 item for the fleet repo only', async () => {
    const failing = schedulerRead({ state: schedulerState({
      lastOutcome: 'failure', lastReason: 'timeout',
      lastSuccessAt: '2026-11-26T10:00:00.000Z', lastFailureAt: '2026-11-28T09:00:00.000Z',
    }) });
    const items = await cutoffCaptureBacklogItems({
      repo: 'ashlrai/phantom',
      readScheduler: () => failing,
      readCheckpoints: () => denseCheckpoints(),
      nowMs: NOW_MS,
    });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'cutoff-capture' });
    expect(item.id).toMatch(/^fleet-cutoff-capture-[0-9a-f]{16}$/);
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.title.length).toBeLessThanOrEqual(200);
    expect(item.prompt).toContain('cutoff-observation-scheduler.json');
    expect(item.prompt).toContain('cutoff-observation-checkpoints.jsonl');
    expect(item.prompt).toContain('scheduleCutoffCheckpointAfterTick');
    expect(item.prompt).toContain('no-change');
    expect(await cutoffCaptureBacklogItems({
      repo: 'ashlrai/other', readScheduler: () => failing, readCheckpoints: () => denseCheckpoints(), nowMs: NOW_MS,
    })).toEqual([]);
  });

  it('returns nothing for clean reads, reader throws, and derives stable ids', async () => {
    const clean = () => checkpointsRead({ checkpoints: [checkpointRow('2026-11-28T10:00:00.000Z')] });
    expect(await cutoffCaptureBacklogItems({
      repo: 'ashlrai/phantom', readScheduler: () => schedulerRead(), readCheckpoints: clean, nowMs: NOW_MS,
    })).toEqual([]);
    expect(await cutoffCaptureBacklogItems({
      repo: 'ashlrai/phantom',
      readScheduler: () => { throw new Error('boom'); },
      readCheckpoints: clean,
      nowMs: NOW_MS,
    })).toEqual([]);

    const damaged = () => schedulerRead({ sourceState: 'degraded', stopReasons: ['io-error'] });
    const opts = { repo: 'ashlrai/phantom', readScheduler: damaged, readCheckpoints: clean, nowMs: NOW_MS };
    const first = await cutoffCaptureBacklogItems(opts);
    const second = await cutoffCaptureBacklogItems(opts);
    expect(first).toHaveLength(1);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
  });

  it('appends the item through discovery and dedupes on refresh', async () => {
    const home = await mkdtemp(join(tmpdir(), 'cutoff-capture-'));
    const saved = { ASHLR_HOME: process.env['ASHLR_HOME'] };
    try {
      process.env['ASHLR_HOME'] = join(home, 'ashlr');
      // A scheduler state file the writer's own reader cannot parse degrades
      // to 'degraded' — exactly the recorded damage this feed folds.
      await mkdir(join(home, 'ashlr', 'fleet'), { recursive: true });
      await writeFile(join(home, 'ashlr', 'fleet', 'cutoff-observation-scheduler.json'), '{not json', { mode: 0o600 });
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      const cutoffItems = first.items.filter((i) => i.id.startsWith('fleet-cutoff-capture-'));
      expect(cutoffItems).toHaveLength(1);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(cutoffItems)).toBe(1);
      const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-cutoff-capture-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-cutoff-capture-'))).toHaveLength(1);
    } finally {
      if (saved.ASHLR_HOME === undefined) delete process.env['ASHLR_HOME'];
      else process.env['ASHLR_HOME'] = saved.ASHLR_HOME;
      await rm(home, { recursive: true, force: true });
    }
  });
});
