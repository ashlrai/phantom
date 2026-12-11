/**
 * tune-weights-sync.test.ts — the daemon-side learned-weight proposal writer.
 *
 * Covers the sync's state mapping (ok / unavailable / ledger-blocked /
 * skipped / error), the journal dedup-gate that decides whether the fold
 * may append, and one end-to-end pass through the real tuneRouterWeights
 * on a fixture runs dir proving the appended rows are the same
 * router.weights.v1 proposals `phm router tune --apply` writes. All
 * hermetic: temp dirs and injected folds — the live ledgers are never
 * touched outside the fixture.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  syncTuneWeights,
  type TuneWeightsFold,
} from '../src/core/router/tune-weights-sync.js';
import { TUNE_WEIGHTS_SOURCE_NAMES } from '../src/core/router/tune-weight-sources.js';
import { ROUTER_WEIGHTS_RELATIVE, ROUTER_WEIGHTS_SCHEMA } from '../src/core/router/weights-journal.js';
import type { LedgerRead, LedgerReadState } from '../src/core/router/outcomes.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

const NOW = new Date('2026-11-20T12:00:00.000Z');
const journalPath = (runsDir: string): string => join(runsDir, ROUTER_WEIGHTS_RELATIVE);

function job(id: string, lane: string, merged: boolean): string {
  return JSON.stringify({
    job: id, lane,
    phase: merged ? 'MERGED' : 'CLOSED',
    ts: '2026-11-17T00:00:00Z',
  });
}

/** 5 resolved merges on lane-a vs 5 resolved non-merges on lane-b — clears the default min_sample of 5. */
function proposalJobs(): string {
  return [
    ...Array.from({ length: 5 }, (_, i) => job(`a${i}`, 'lane-a', true)),
    ...Array.from({ length: 5 }, (_, i) => job(`b${i}`, 'lane-b', false)),
  ].join('\n');
}

function runsDirWithJobs(jobs?: string): string {
  const root = makeTmp('tune-weights-sync-');
  mkdirSync(join(root, 'metrics'), { recursive: true });
  if (jobs !== undefined) writeFileSync(join(root, 'metrics', 'jobs.jsonl'), jobs);
  return root;
}

function fold(over: Partial<TuneWeightsFold> = {}): TuneWeightsFold {
  return {
    outcomesState: 'read',
    cohorts: 2,
    weightsProposed: 2,
    applied: { appended: 2, deduplicated: 0, prior_state: 'missing' },
    ...over,
  };
}

const journalRead = (state: LedgerReadState): LedgerRead =>
  state === 'read' ? { state: 'read', text: '' } : { state };

describe('syncTuneWeights', () => {
  it('appends deduplicated router.weights.v1 rows end-to-end, then dedupes a rerun', async () => {
    const root = runsDirWithJobs(proposalJobs());
    const first = await syncTuneWeights({ runsDir: root, now: NOW });
    expect(first).toMatchObject({
      state: 'ok', ledgerState: 'read', journalState: 'missing',
      cohorts: 2, weightsProposed: 2, appended: 2, deduplicated: 0,
    });
    const path = journalPath(root);
    const rows = readFileSync(path, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.schema)).toEqual([ROUTER_WEIGHTS_SCHEMA, ROUTER_WEIGHTS_SCHEMA]);
    expect(rows.find((r) => r.lane === 'lane-a')).toMatchObject({ weight: 1.1, evidence_n: 5, work_class: null });
    expect(rows.find((r) => r.lane === 'lane-b')).toMatchObject({ evidence_n: 5 });

    // Same evidence window: the journal dedupe keeps the rerun from
    // appending — steady state is appended 0, deduplicated 2.
    const second = await syncTuneWeights({ runsDir: root, now: new Date('2026-11-21T12:00:00.000Z') });
    expect(second).toMatchObject({ state: 'ok', journalState: 'read', appended: 0, deduplicated: 2 });
    expect(readFileSync(path, 'utf8').trim().split('\n')).toHaveLength(2);
  });

  it('carries the fold\'s per-source join states through to the result', async () => {
    const root = runsDirWithJobs(proposalJobs());
    // The real fold reports every side source: on this fixture only
    // jobs.jsonl exists, so each joined ledger reads 'missing' (eval's
    // lane-scores projection included) — unknown stays 'missing',
    // never a guessed 'read'.
    const first = await syncTuneWeights({ runsDir: root, now: NOW });
    expect(first.sources).toBeDefined();
    expect(Object.keys(first.sources!).sort()).toEqual([...TUNE_WEIGHTS_SOURCE_NAMES].sort());
    expect(first.sources!.eval).toEqual({ state: 'missing', truncated: false });
    expect(first.sources!.revertLedger).toEqual({ state: 'missing', truncated: false });
    expect(first.sources!.workMarket).toEqual({ state: 'missing', truncated: false });
    expect(first.sources!.routeShadow).toEqual({ state: 'missing', truncated: false });

    // An injected fold's own map passes through verbatim — absent keys
    // stay absent, never back-filled.
    const sources = {
      eval: { state: 'healthy' as const, truncated: false },
      revertLedger: { state: 'unreadable' as const, truncated: false },
      workMarket: { state: 'read' as const, truncated: true },
    };
    const result = await syncTuneWeights({
      runsDir: root, now: NOW,
      fold: async () => fold({ sources }),
    });
    expect(result.sources).toEqual(sources);
  });

  it('reports unavailable when the jobs ledger is missing', async () => {
    const root = runsDirWithJobs();
    const result = await syncTuneWeights({ runsDir: root, now: NOW });
    expect(result).toMatchObject({ state: 'unavailable', ledgerState: 'missing', journalState: 'missing', weightsProposed: 0 });
    expect(existsSync(journalPath(root))).toBe(false);
  });

  it('blocks the append when the weights journal cannot be read', async () => {
    const root = runsDirWithJobs(proposalJobs());
    // A directory where the journal file belongs: readLedgerFile reports
    // 'not-file', so the dedupe key set is unverifiable and the pass must
    // compute with apply off rather than append blind duplicates.
    mkdirSync(journalPath(root), { recursive: true });
    const foldSpy = vi.fn(async () => fold());
    const result = await syncTuneWeights({ runsDir: root, now: NOW, fold: foldSpy });
    expect(foldSpy).toHaveBeenCalledWith(expect.objectContaining({ apply: false }));
    expect(result).toMatchObject({
      state: 'ledger-blocked', ledgerState: 'read', journalState: 'not-file',
      weightsProposed: 2, appended: null, deduplicated: null,
    });
  });

  it('reports unavailable for a degraded jobs-ledger read behind the fold', async () => {
    const root = runsDirWithJobs(proposalJobs());
    const result = await syncTuneWeights({
      runsDir: root, now: NOW,
      fold: async () => fold({ outcomesState: 'unreadable' }),
    });
    expect(result).toMatchObject({ state: 'unavailable', ledgerState: 'unreadable', journalState: 'missing' });
  });

  it('skips before the fold when the abort signal already fired', async () => {
    const root = runsDirWithJobs(proposalJobs());
    const controller = new AbortController();
    controller.abort();
    const foldSpy = vi.fn(async () => fold());
    const result = await syncTuneWeights({ runsDir: root, now: NOW, signal: controller.signal, fold: foldSpy });
    expect(result.state).toBe('skipped');
    expect(foldSpy).not.toHaveBeenCalled();
    expect(result.journalState).toBe('not-read');
  });

  it('reports error when the fold throws, never propagating', async () => {
    const root = runsDirWithJobs(proposalJobs());
    const result = await syncTuneWeights({
      runsDir: root, now: NOW,
      fold: async () => { throw new Error('outcome fold exploded'); },
    });
    expect(result).toMatchObject({ state: 'error', error: 'outcome fold exploded' });
  });

  it('reports ok with zero tallies when the fold emits no proposals', async () => {
    const root = runsDirWithJobs(proposalJobs());
    const result = await syncTuneWeights({
      runsDir: root, now: NOW,
      fold: async () => fold({ cohorts: 2, weightsProposed: 0, applied: null }),
    });
    expect(result).toMatchObject({ state: 'ok', weightsProposed: 0, appended: 0, deduplicated: 0 });
  });

  it('honors an injected journal read for states the filesystem cannot stage', async () => {
    const root = runsDirWithJobs(proposalJobs());
    for (const state of ['unreadable', 'too-large'] as const) {
      const foldSpy = vi.fn(async () => fold());
      const result = await syncTuneWeights({
        runsDir: root, now: NOW,
        readWeightsJournal: async () => journalRead(state),
        fold: foldSpy,
      });
      expect(foldSpy).toHaveBeenCalledWith(expect.objectContaining({ apply: false }));
      expect(result).toMatchObject({ state: 'ledger-blocked', journalState: state, appended: null });
    }
  });

  it('passes apply through to the fold when the journal is readable', async () => {
    const root = runsDirWithJobs(proposalJobs());
    writeFileSync(journalPath(root), `${JSON.stringify({ schema: ROUTER_WEIGHTS_SCHEMA })}\n`);
    const foldSpy = vi.fn(async () => fold({ applied: { appended: 0, deduplicated: 2, prior_state: 'read' } }));
    const result = await syncTuneWeights({ runsDir: root, now: NOW, fold: foldSpy });
    expect(foldSpy).toHaveBeenCalledWith(expect.objectContaining({ apply: true }));
    expect(result).toMatchObject({ state: 'ok', journalState: 'read', appended: 0, deduplicated: 2 });
  });
});
