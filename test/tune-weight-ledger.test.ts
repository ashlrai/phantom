import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readTuneWeightTable } from '../src/core/router/tune-weight-ledger.js';
import { tuneWeightEvidenceKey } from '../src/core/router/shadow-policy.js';
import { ROUTER_WEIGHTS_RELATIVE } from '../src/core/router/tune.js';

let root: string;
let runs: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'tune-weight-ledger-'));
  runs = join(root, 'runs');
  mkdirSync(join(runs, 'metrics'), { recursive: true });
  vi.stubEnv('HOME', join(root, 'home'));
  vi.stubEnv('ASHLR_HOME', join(root, 'ashlr'));
  vi.stubEnv('ASHLR_RUNS_DIR', runs);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

/** One router.weights.v1 row in the shape tune.ts --apply appends; spec keys override. */
const weightRow = (spec: Record<string, unknown> = {}): string => JSON.stringify({
  schema: 'router.weights.v1',
  work_class: 'standard', lane: 'alpha', weight: 1.1, evidence_n: 12,
  updated_at: '2026-11-16T00:00:00Z',
  ...spec,
});

describe('readTuneWeightTable', () => {
  it('reports missing with an empty table and never throws', async () => {
    const read = await readTuneWeightTable(runs);
    expect(read).toMatchObject({
      state: 'missing', weights: new Map(), proposals: 0, malformed: 0, truncated: false,
    });
    expect(read.path).toBe(join(runs, ROUTER_WEIGHTS_RELATIVE));
  });

  it('folds newest-per-(work_class, lane) weights, skips the unclassified pool and counts malformed rows', async () => {
    writeFileSync(join(runs, ROUTER_WEIGHTS_RELATIVE), [
      weightRow({ lane: 'alpha', weight: 1.1 }),
      weightRow({ lane: 'beta', weight: 0.9, work_class: 'bulk' }),
      // Same cell, newer stamp later in the append-only journal wins.
      weightRow({ lane: 'alpha', weight: 1.2, evidence_n: 15, updated_at: '2026-11-17T00:00:00Z' }),
      // Unclassified-pool proposal: contract-valid, counted, never keyed —
      // a request always derives a market work class it could never join.
      weightRow({ work_class: null, lane: 'gamma', weight: 1.3 }),
      // Contract violations: bad schema, empty lane, negative weight,
      // fractional evidence_n, unparseable stamp, non-JSON.
      weightRow({ schema: 'other.v9' }),
      weightRow({ lane: '' }),
      weightRow({ weight: -0.5 }),
      weightRow({ evidence_n: 2.5 }),
      weightRow({ updated_at: 'not a date' }),
      'not json {"schema":"router.weights.v1"',
    ].join('\n') + '\n');

    const read = await readTuneWeightTable(runs);
    expect(read.state).toBe('read');
    expect(read.proposals).toBe(4);
    expect(read.malformed).toBe(6);
    expect(read.weights.get(tuneWeightEvidenceKey('standard', 'alpha'))).toBe(1.2);
    expect(read.weights.get(tuneWeightEvidenceKey('bulk', 'beta'))).toBe(0.9);
    // The null work_class row counted as a proposal but keyed nothing.
    expect(read.weights.size).toBe(2);
    expect(read.weights.has(tuneWeightEvidenceKey('standard', 'gamma'))).toBe(false);
  });

  it('fails closed on a symlinked journal', async () => {
    const outside = join(root, 'outside.jsonl');
    writeFileSync(outside, weightRow() + '\n');
    symlinkSync(outside, join(runs, ROUTER_WEIGHTS_RELATIVE));
    const read = await readTuneWeightTable(runs);
    expect(read.state).toBe('unreadable');
    expect(read.weights.size).toBe(0);
  });
});
