/**
 * router-tune-sync.test.ts — the scheduled router.weights.v1 proposal producer.
 *
 * Covers syncRouterTuneProposals: the same fold `phm router tune --apply`
 * runs, always applying, settling from the outcome fold's own jobs-ledger
 * read state. Hermetic: temp runs dirs with fixture ledgers, plus injected
 * seams for the fold and the advisory reads where a real degraded ledger
 * is awkward to stage.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { syncRouterTuneProposals } from '../src/core/router/tune-sync.js';
import { tuneRouterWeights, type RouterTuneOptions, type RouterTuneReport } from '../src/core/router/tune.js';
import { ROUTER_WEIGHTS_RELATIVE, ROUTER_WEIGHTS_SCHEMA } from '../src/core/router/weights-journal.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function runsDir(jobs?: string): string {
  const root = mkdtempSync(join(tmpdir(), 'router-tune-sync-'));
  roots.push(root);
  mkdirSync(join(root, 'metrics'), { recursive: true });
  if (jobs !== undefined) writeFileSync(join(root, 'metrics', 'jobs.jsonl'), jobs);
  return root;
}

const NOW = new Date('2026-12-01T12:00:00.000Z');

function job(id: string, lane: string, workClass: string, merged: boolean): string {
  return JSON.stringify({
    job: id, lane, work_class: workClass,
    phase: merged ? 'MERGED' : 'CLOSED',
    ts: '2026-11-30T00:00:00Z',
  });
}

/** Enough same-cohort merges to clear the default min-sample of 5, plus pool mates. */
function proposalJobs(): string {
  const rows: string[] = [];
  for (let i = 0; i < 6; i++) rows.push(job(`RQ-A-${i}`, 'lane-a', 'code', true));
  for (let i = 0; i < 2; i++) rows.push(job(`RQ-A-C-${i}`, 'lane-a', 'code', false));
  for (let i = 0; i < 4; i++) rows.push(job(`RQ-B-${i}`, 'lane-b', 'code', true));
  return `${rows.join('\n')}\n`;
}

function weightsRows(root: string): Array<Record<string, unknown>> {
  const path = join(root, ROUTER_WEIGHTS_RELATIVE);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return [];
  }
  return text.split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe('syncRouterTuneProposals', () => {
  it('runs the apply fold and journals deduplicated router.weights.v1 rows', async () => {
    const root = runsDir(proposalJobs());
    const first = await syncRouterTuneProposals({ runsDir: root, now: NOW });
    expect(first.state).toBe('read');
    expect(first.proposals).toBeGreaterThan(0);
    expect(first.cohorts).toBeGreaterThan(0);
    expect(first.applied).not.toBeNull();
    expect(first.applied!.appended).toBe(first.proposals);
    expect(first.applied!.prior_state).toBe('missing');
    expect(first.work_market_state).toBe('missing');
    expect(first.route_shadow_state).toBe('missing');
    expect(first.community_seats_state).toBe('missing');
    expect(first.controller_quality_state).toBe('missing');

    const rows = weightsRows(root);
    expect(rows.length).toBe(first.proposals);
    for (const row of rows) {
      expect(row['schema']).toBe(ROUTER_WEIGHTS_SCHEMA);
      expect(row['updated_at']).toBe(NOW.toISOString());
      expect(typeof row['weight']).toBe('number');
      expect(typeof row['evidence_n']).toBe('number');
    }

    // A second pass over unchanged evidence dedupes every proposal: the
    // journal is a ledger, not a per-tick log.
    const second = await syncRouterTuneProposals({ runsDir: root, now: new Date('2026-12-01T12:20:00.000Z') });
    expect(second.state).toBe('read');
    expect(second.applied).not.toBeNull();
    expect(second.applied!.appended).toBe(0);
    expect(second.applied!.deduplicated).toBe(second.proposals);
    expect(second.applied!.prior_state).toBe('read');
    expect(weightsRows(root).length).toBe(first.proposals);
  });

  it('settles missing when the jobs ledger is absent', async () => {
    const root = runsDir();
    const result = await syncRouterTuneProposals({ runsDir: root, now: NOW });
    expect(result.state).toBe('missing');
    expect(result.detail).toBe('router-tune-sync: jobs ledger missing');
    expect(result.proposals).toBe(0);
    expect(result.applied).toBeNull();
    expect(weightsRows(root)).toEqual([]);
  });

  it('settles not-file when jobs.jsonl is not a regular file', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-tune-sync-'));
    roots.push(root);
    mkdirSync(join(root, 'metrics', 'jobs.jsonl'), { recursive: true });
    const result = await syncRouterTuneProposals({ runsDir: root, now: NOW });
    expect(result.state).toBe('not-file');
    expect(result.detail).toBe('router-tune-sync: jobs ledger not-file');
  });

  it.each(['unreadable', 'too-large'] as const)('settles %s when the jobs ledger read degrades', async (state) => {
    const root = runsDir(proposalJobs());
    const degraded = await syncRouterTuneProposals({
      runsDir: root,
      now: NOW,
      tune: async () => fakeReport(state),
    });
    expect(degraded.state).toBe(state);
    expect(degraded.detail).toBe(`router-tune-sync: jobs ledger ${state}`);
  });

  it('reports error when the fold throws', async () => {
    const root = runsDir(proposalJobs());
    const result = await syncRouterTuneProposals({
      runsDir: root,
      now: NOW,
      tune: async () => { throw new Error('fold exploded'); },
    });
    expect(result.state).toBe('error');
    expect(result.detail).toBe('router-tune-sync: pass failed');
  });

  it('settles skipped on an aborted signal without running the fold', async () => {
    const root = runsDir(proposalJobs());
    const controller = new AbortController();
    controller.abort();
    const tune = vi.fn(tuneRouterWeights);
    const result = await syncRouterTuneProposals({ runsDir: root, now: NOW, signal: controller.signal, tune });
    expect(result.state).toBe('skipped');
    expect(result.detail).toBe('router-tune-sync: aborted');
    expect(tune).not.toHaveBeenCalled();
    expect(weightsRows(root)).toEqual([]);
  });

  it('passes apply, the advisory reads and the clock through to the fold', async () => {
    const root = runsDir(proposalJobs());
    const seen: RouterTuneOptions[] = [];
    const seats = { state: 'missing' as const, path: '', truncated: false, ignored_rows: null, window_days: 30, since: '', seats: [], areas: { cells: [], unknown: null, empty: null }, coverage: null };
    const quality = { state: 'missing' as const, path: '', receipts: [], invalid_rows: null };
    await syncRouterTuneProposals({
      runsDir: root,
      now: NOW,
      readSeats: async () => seats,
      readQuality: async () => quality,
      tune: async (opts) => {
        seen.push(opts);
        return tuneRouterWeights(opts);
      },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.apply).toBe(true);
    expect(seen[0]!.now).toBe(NOW);
    expect(seen[0]!.communitySeats).toBe(seats);
    expect(seen[0]!.controllerQuality).toBe(quality);
  });

  it('degrades a throwing advisory read to unreadable without failing the pass', async () => {
    const root = runsDir(proposalJobs());
    const result = await syncRouterTuneProposals({
      runsDir: root,
      now: NOW,
      readSeats: async () => { throw new Error('seats blew up'); },
      readQuality: async () => { throw new Error('quality blew up'); },
    });
    expect(result.state).toBe('read');
    expect(result.community_seats_state).toBe('unreadable');
    expect(result.controller_quality_state).toBe('unreadable');
    expect(result.proposals).toBeGreaterThan(0);
  });
});

/** Minimal report shell for seam-driven state mapping; only the fields the sync reads are real. */
function fakeReport(outcomesState: string): RouterTuneReport {
  return {
    inputs: {
      outcomes: { state: outcomesState },
      work_market: { state: 'missing' },
      route_shadow: { state: 'missing' },
    },
    weights: [],
    cohorts: [],
    unattributed_outcomes: 0,
    applied: null,
    community_seats_state: 'missing',
    controller_quality_state: 'missing',
  } as unknown as RouterTuneReport;
}
