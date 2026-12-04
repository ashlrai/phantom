/** Inert fixtures only. No provider calls, credentials or real fleet state. */
import { mkdtempSync, realpathSync, rmSync, mkdirSync, chmodSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  foldAuthorityLedgerMergeDiff, foldAuthorityLedgerMergeRisk, foldJobsLedgerPrLifecycle, syncPrLifecycleTelemetry,
} from '../src/core/metrics/pr-lifecycle.js';
import { redMasterRow } from '../src/core/fleet/merge-bisect.js';
import { metricsFile, readTelemetry } from '../src/core/metrics/telemetry.js';

const NOW_MS = Date.parse('2026-10-28T20:00:00.000Z');
const NOW = () => new Date(NOW_MS);
const MERGED_AT = '2026-10-28T15:30:00.000Z';
const PR_URL = 'https://github.com/ashlrai/phantom/pull/42';

const line = (row: Record<string, unknown>): string => JSON.stringify(row);
const claim = (job: string, lane = 'devin', ts = '2026-10-28T09:00:00-0400') =>
  line({ event: 'claim', job, repo: 'ashlrai/phantom', lane, tier: 'mid', ts });
const launch = (job: string, lane = 'devin', model = 'swe-2', ts = '2026-10-28T10:00:00-0400') =>
  line({ event: 'launch', job, repo: 'ashlrai/phantom', lane, model, tier: 'work', ts });
const merged = (job: string, url = PR_URL, at = MERGED_AT, ts = '2026-10-28T15:31:00.000Z', extra: Record<string, unknown> = {}) =>
  line({ event: 'outcome', job, state: 'MERGED', url, mergedAt: at, ts, ...extra });
const closed = (job: string, url = PR_URL, ts = '2026-10-28T16:00:00.000Z') =>
  line({ event: 'outcome', job, state: 'CLOSED', url, closedAt: ts, ts });
const reverted = (job: string, url = PR_URL, at = '2026-10-28T18:00:00.000Z') =>
  line({ event: 'outcome', job, state: 'REVERTED', url, revertedAt: at, ts: at });
const diffStats = (job: string) =>
  line({ event: 'finish', job, lane: 'devin', diff_files: 7, wall_s: 60, exit_code: 0, ts: '2026-10-28T12:00:00-0400' });
const diffLinesStats = (job: string, diffLines: unknown) =>
  line({ event: 'finish', job, lane: 'devin', diff_files: 7, diff_lines: diffLines, wall_s: 60, exit_code: 0, ts: '2026-10-28T12:00:00-0400' });
const batchClaim = (job: string, area: unknown, ts = '2026-10-28T09:30:00-0400') =>
  line({ event: 'batch_claim', job, batch: 'RQ-BATCH-1', repo: 'ashlrai/phantom', lane: 'devin', tier: 'mid', area, ts });
const publish = (job: string, url = PR_URL, ts = '2026-10-28T11:00:00-0400', extra: Record<string, unknown> = {}) =>
  line({ event: 'publish', job, url, ts, ...extra });
const landed = (pr: number, risk: unknown, opts: { repo?: string; kind?: string; entryKind?: string; at?: string; diff?: Record<string, unknown> } = {}) =>
  line({
    v: 1, seq: 1, at: opts.at ?? '2026-10-28T18:30:00.000Z', actor: 'daemon', grantId: 'g1',
    repo: opts.repo ?? 'ashlrai/phantom', prevHash: 'p', hash: 'h',
    kind: opts.entryKind ?? 'merge:landed',
    data: {
      v: 1, id: `${opts.repo ?? 'ashlrai/phantom'}#${pr}@deadbeef`, kind: opts.kind ?? 'merge',
      repo: opts.repo ?? 'ashlrai/phantom', baseBranch: 'master', prNumber: pr,
      headSha: 'h', mergeSha: 'm', proposalId: 'p1', revertsLandingId: null,
      grantId: 'g1', rolloutStageId: 's1', gatesDigest: 'd', ledgerHead: 'l',
      enforcement: 'server', risk, files: 3, linesAdded: 10, linesDeleted: 2,
      producer: null, judgeId: null, proposedAt: null,
      landedAt: opts.at ?? '2026-10-28T18:30:00.000Z', watchUntil: '2026-10-28T20:30:00.000Z',
      ...(opts.diff ?? {}),
    },
  });

let directory: string;
let home: string;
let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };

beforeEach(() => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
  delete process.env.ASHLR_HOME;
  delete process.env.ASHLR_RUNS_DIR;
  directory = realpathSync(mkdtempSync(join(tmpdir(), 'pr-lifecycle-')));
  chmodSync(directory, 0o700);
  home = join(directory, 'home');
  mkdirSync(join(home, '.ashlr', 'metrics'), { recursive: true });
  chmodSync(home, 0o700);
  process.env.HOME = home;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  rmSync(directory, { recursive: true, force: true });
});

const journalRows = () => readTelemetry();

describe('foldJobsLedgerPrLifecycle', () => {
  it('emits a pr.merged candidate from claim plus MERGED outcome', () => {
    const text = [claim('RQ-A'), launch('RQ-A'), diffStats('RQ-A'), merged('RQ-A')].join('\n');
    const { candidates, folded, ambiguous } = foldJobsLedgerPrLifecycle(text, NOW_MS);
    expect(folded).toBe(1);
    expect(ambiguous).toBe(0);
    expect(candidates).toEqual([{
      kind: 'pr.merged', sessionId: 'RQ-A', agent: 'devin', model: 'swe-2',
      ts: MERGED_AT,
      pr: { repo: 'ashlrai/phantom', number: 42, files: 7, deployedToProduction: true },
    }]);
  });

  it('carries the recorded diff_lines total as diffLines, latest measurement wins', () => {
    const text = [
      claim('RQ-A'),
      diffLinesStats('RQ-A', 150),
      line({ event: 'finish', job: 'RQ-A', lane: 'devin', diff_files: 7, diff_lines: 240, wall_s: 61, exit_code: 0, ts: '2026-10-28T13:00:00-0400' }),
      merged('RQ-A'),
    ].join('\n');
    const { candidates } = foldJobsLedgerPrLifecycle(text, NOW_MS);
    expect(candidates[0]!.pr).toMatchObject({ files: 7, diffLines: 240 });
  });

  it('keeps diffLines absent when the ledger records no usable total', () => {
    const text = [
      claim('RQ-A'), diffLinesStats('RQ-A', null), merged('RQ-A'),
      claim('RQ-B'), diffLinesStats('RQ-B', -4), merged('RQ-B', 'https://github.com/ashlrai/phantom/pull/43'),
      claim('RQ-C'), diffLinesStats('RQ-C', 12.5), merged('RQ-C', 'https://github.com/ashlrai/phantom/pull/44'),
    ].join('\n');
    const { candidates } = foldJobsLedgerPrLifecycle(text, NOW_MS);
    expect(candidates).toHaveLength(3);
    for (const c of candidates) expect(c.pr).not.toHaveProperty('diffLines');
  });

  it('carries the recorded batch_claim area as pr.areas, latest recorded wins', () => {
    const text = [
      batchClaim('RQ-A', 'src/core/metrics'),
      batchClaim('RQ-A', 'docs/guide', '2026-10-28T09:45:00-0400'),
      merged('RQ-A'),
    ].join('\n');
    const { candidates } = foldJobsLedgerPrLifecycle(text, NOW_MS);
    expect(candidates[0]!.pr.areas).toEqual(['docs/guide']);
  });

  it('keeps areas absent when the ledger records no usable area label', () => {
    const text = [
      claim('RQ-A'), merged('RQ-A'),
      batchClaim('RQ-B', 'has space'), merged('RQ-B', 'https://github.com/ashlrai/phantom/pull/43'),
      batchClaim('RQ-C', ''), merged('RQ-C', 'https://github.com/ashlrai/phantom/pull/44'),
      batchClaim('RQ-D', 42), merged('RQ-D', 'https://github.com/ashlrai/phantom/pull/45'),
      batchClaim('RQ-E', null), merged('RQ-E', 'https://github.com/ashlrai/phantom/pull/46'),
    ].join('\n');
    const { candidates } = foldJobsLedgerPrLifecycle(text, NOW_MS);
    expect(candidates).toHaveLength(5);
    for (const c of candidates) expect(c.pr).not.toHaveProperty('areas');
  });

  it('stamps userFacing when the recorded batch area names a user-facing surface', () => {
    const text = [
      batchClaim('RQ-A', 'src/web-ui/routes'), merged('RQ-A'),
      batchClaim('RQ-B', 'desktop', '2026-10-28T09:45:00-0400'), merged('RQ-B', 'https://github.com/ashlrai/phantom/pull/43'),
      batchClaim('RQ-C', 'src/cli', '2026-10-28T09:50:00-0400'), merged('RQ-C', 'https://github.com/ashlrai/phantom/pull/44'),
    ].join('\n');
    const { candidates } = foldJobsLedgerPrLifecycle(text, NOW_MS);
    expect(candidates).toHaveLength(3);
    for (const c of candidates) expect(c.pr.userFacing).toBe(true);
    expect(candidates[0]!.pr.areas).toEqual(['src/web-ui/routes']);
  });

  it('keeps userFacing absent for internal, family and prefix-collision areas', () => {
    const text = [
      batchClaim('RQ-A', 'src/core/metrics'), merged('RQ-A'),
      batchClaim('RQ-B', 'family:PHX', '2026-10-28T09:45:00-0400'), merged('RQ-B', 'https://github.com/ashlrai/phantom/pull/43'),
      batchClaim('RQ-C', 'src/web-ui-x', '2026-10-28T09:50:00-0400'), merged('RQ-C', 'https://github.com/ashlrai/phantom/pull/44'),
      batchClaim('RQ-D', 'rebase:cluster-1', '2026-10-28T09:55:00-0400'), merged('RQ-D', 'https://github.com/ashlrai/phantom/pull/45'),
      claim('RQ-E'), merged('RQ-E', 'https://github.com/ashlrai/phantom/pull/46'),
    ].join('\n');
    const { candidates } = foldJobsLedgerPrLifecycle(text, NOW_MS);
    expect(candidates).toHaveLength(5);
    for (const c of candidates) expect(c.pr).not.toHaveProperty('userFacing');
  });

  it('lets the latest recorded area decide userFacing, like areas itself', () => {
    const text = [
      batchClaim('RQ-A', 'src/web-ui/routes'),
      batchClaim('RQ-A', 'src/core/metrics', '2026-10-28T09:45:00-0400'),
      merged('RQ-A'),
    ].join('\n');
    const { candidates } = foldJobsLedgerPrLifecycle(text, NOW_MS);
    expect(candidates[0]!.pr.areas).toEqual(['src/core/metrics']);
    expect(candidates[0]!.pr).not.toHaveProperty('userFacing');
  });

  it('carries userFacing onto the pr.reverted row the same merge emits', () => {
    const text = [
      batchClaim('RQ-A', 'site/docs'), merged('RQ-A'), reverted('RQ-A'),
    ].join('\n');
    const { candidates } = foldJobsLedgerPrLifecycle(text, NOW_MS);
    expect(candidates.map((c) => c.kind)).toEqual(['pr.merged', 'pr.reverted']);
    for (const c of candidates) expect(c.pr.userFacing).toBe(true);
  });

  it('reports unknown agent when lane evidence conflicts', () => {
    const text = [
      claim('RQ-A', 'devin'),
      line({ event: 'launch', job: 'RQ-A', repo: 'ashlrai/phantom', lane: 'codex-cmp', ts: '2026-10-28T10:00:00-0400' }),
      merged('RQ-A'),
    ].join('\n');
    const { candidates } = foldJobsLedgerPrLifecycle(text, NOW_MS);
    expect(candidates[0]).toMatchObject({ agent: 'unknown' });
    expect(candidates[0]).not.toHaveProperty('model');
  });

  it('uses the single observed lane as the agent and omits model when absent', () => {
    const text = [line({ event: 'claim', job: 'RQ-A', lane: 'claude', ts: '2026-10-28T09:00:00-0400' }), merged('RQ-A')].join('\n');
    const { candidates } = foldJobsLedgerPrLifecycle(text, NOW_MS);
    expect(candidates[0]).toMatchObject({ agent: 'claude' });
    expect(candidates[0]).not.toHaveProperty('model');
  });

  it('withholds merges whose PR claim is contested by a second job', () => {
    const text = [
      merged('RQ-A'), merged('RQ-B'),
      line({ event: 'note', job: 'RQ-C', url: PR_URL, ts: '2026-10-28T12:00:00.000Z' }),
    ].join('\n');
    const { candidates, ambiguous } = foldJobsLedgerPrLifecycle(text, NOW_MS);
    expect(candidates).toEqual([]);
    expect(ambiguous).toBe(2);
  });

  it('ignores closed-unmerged, open and batch/node-pool rows', () => {
    const text = [
      claim('RQ-A'), closed('RQ-A'),
      claim('RQ-BATCH-1'), merged('RQ-BATCH-1'),
      line({ schema: 'phm-node-runner.v1', job: 'node-1', url: 'https://github.com/ashlrai/phantom/pull/43', state: 'MERGED', mergedAt: MERGED_AT, ts: '2026-10-28T15:31:00.000Z' }),
      merged('RQ-C', 'https://github.com/ashlrai/phantom/pull/44', MERGED_AT, '2026-10-28T15:31:00.000Z'),
    ].join('\n');
    const { candidates } = foldJobsLedgerPrLifecycle(text, NOW_MS);
    // Only RQ-C merged; the batch session and node-pool row never claim.
    expect(candidates.map((c) => c.sessionId)).toEqual(['RQ-C']);
    expect(candidates[0]!.pr.number).toBe(44);
  });

  it('emits pr.reverted with the recorded stamp when a ledger revert follows the merge', () => {
    const text = [claim('RQ-A'), merged('RQ-A'), reverted('RQ-A')].join('\n');
    const { candidates } = foldJobsLedgerPrLifecycle(text, NOW_MS);
    expect(candidates.map((c) => c.kind)).toEqual(['pr.merged', 'pr.reverted']);
    expect(candidates[1]).toMatchObject({
      kind: 'pr.reverted', sessionId: 'RQ-A', ts: '2026-10-28T18:00:00.000Z',
      pr: { repo: 'ashlrai/phantom', number: 42 },
    });
    expect(candidates[1]!.pr).not.toHaveProperty('deployedToProduction');
  });

  it('emits pr.reverted at observation time when only the standing set proves the revert', () => {
    const text = [claim('RQ-A'), merged('RQ-A')].join('\n');
    const { candidates } = foldJobsLedgerPrLifecycle(text, NOW_MS, new Set(['ashlrai/phantom#42']));
    expect(candidates.map((c) => c.kind)).toEqual(['pr.merged', 'pr.reverted']);
    expect(candidates[1]!.ts).toBe(new Date(NOW_MS).toISOString());
  });

  it('keeps only pr.merged when a later merge supersedes the revert', () => {
    const later = '2026-10-28T19:00:00.000Z';
    const text = [
      claim('RQ-A'), merged('RQ-A'), reverted('RQ-A'),
      merged('RQ-A', PR_URL, later, '2026-10-28T19:01:00.000Z'),
    ].join('\n');
    const { candidates } = foldJobsLedgerPrLifecycle(text, NOW_MS);
    expect(candidates.map((c) => c.kind)).toEqual(['pr.merged']);
    expect(candidates[0]!.ts).toBe(later);
  });

  it('stamps ciPassedFirstTry from the caller-folded verdict map, resolved verdicts only', () => {
    const text = [
      claim('RQ-A'), merged('RQ-A'),
      claim('RQ-B'), merged('RQ-B', 'https://github.com/ashlrai/phantom/pull/43'),
      claim('RQ-C'), merged('RQ-C', 'https://github.com/ashlrai/phantom/pull/44'),
    ].join('\n');
    const verdicts = new Map<string, boolean>([
      ['ashlrai/phantom#42', true],
      ['ashlrai/phantom#43', false],
    ]);
    const { candidates } = foldJobsLedgerPrLifecycle(text, NOW_MS, null, verdicts);
    expect(candidates).toHaveLength(3);
    expect(candidates[0]!.pr.ciPassedFirstTry).toBe(true);
    expect(candidates[1]!.pr.ciPassedFirstTry).toBe(false);
    // PR 44 has no recorded verdict — the field stays absent, never guessed.
    expect(candidates[2]!.pr).not.toHaveProperty('ciPassedFirstTry');
  });

  it('keeps ciPassedFirstTry absent when no verdict map is supplied', () => {
    const text = [claim('RQ-A'), merged('RQ-A')].join('\n');
    const { candidates } = foldJobsLedgerPrLifecycle(text, NOW_MS);
    expect(candidates[0]!.pr).not.toHaveProperty('ciPassedFirstTry');
  });

  it('stamps risk from the caller-folded landing map onto merged and reverted rows', () => {
    const text = [claim('RQ-A'), merged('RQ-A'), reverted('RQ-A')].join('\n');
    const risks = new Map<string, 'low' | 'medium'>([['ashlrai/phantom#42', 'medium']]);
    const { candidates } = foldJobsLedgerPrLifecycle(text, NOW_MS, null, null, risks);
    expect(candidates).toHaveLength(2);
    expect(candidates[0]!.pr.risk).toBe('medium');
    expect(candidates[1]!.pr.risk).toBe('medium');
  });

  it('keeps risk absent for PRs the landing map does not record', () => {
    const text = [
      claim('RQ-A'), merged('RQ-A'),
      claim('RQ-B'), merged('RQ-B', 'https://github.com/ashlrai/phantom/pull/43'),
    ].join('\n');
    const risks = new Map<string, 'low' | 'medium'>([['ashlrai/phantom#42', 'low']]);
    const { candidates } = foldJobsLedgerPrLifecycle(text, NOW_MS, null, null, risks);
    expect(candidates).toHaveLength(2);
    expect(candidates[0]!.pr.risk).toBe('low');
    expect(candidates[1]!.pr).not.toHaveProperty('risk');
  });

  it('stamps reviewFindings from the caller-folded findings map onto merged and reverted rows', () => {
    const text = [claim('RQ-A'), merged('RQ-A'), reverted('RQ-A')].join('\n');
    const findings = new Map<string, number>([['ashlrai/phantom#42', 4]]);
    const { candidates } = foldJobsLedgerPrLifecycle(text, NOW_MS, null, null, null, findings);
    expect(candidates).toHaveLength(2);
    expect(candidates[0]!.pr.reviewFindings).toBe(4);
    expect(candidates[1]!.pr.reviewFindings).toBe(4);
  });

  it('keeps reviewFindings absent for unrecorded PRs and stamps a recorded zero', () => {
    const text = [
      claim('RQ-A'), merged('RQ-A'),
      claim('RQ-B'), merged('RQ-B', 'https://github.com/ashlrai/phantom/pull/43'),
      claim('RQ-C'), merged('RQ-C', 'https://github.com/ashlrai/phantom/pull/44'),
    ].join('\n');
    const findings = new Map<string, number>([
      ['ashlrai/phantom#42', 0],
      ['ashlrai/phantom#43', 7],
    ]);
    const { candidates } = foldJobsLedgerPrLifecycle(text, NOW_MS, null, null, null, findings);
    expect(candidates).toHaveLength(3);
    // A recorded zero is real evidence — the gate ran and found nothing.
    expect(candidates[0]!.pr.reviewFindings).toBe(0);
    expect(candidates[1]!.pr.reviewFindings).toBe(7);
    expect(candidates[2]!.pr).not.toHaveProperty('reviewFindings');
  });

  it('stamps additions/deletions from the caller-folded landing diff map onto merged and reverted rows', () => {
    const text = [claim('RQ-A'), merged('RQ-A'), reverted('RQ-A')].join('\n');
    const diffs = new Map([['ashlrai/phantom#42', { files: 3, additions: 10, deletions: 2 }]]);
    const { candidates } = foldJobsLedgerPrLifecycle(text, NOW_MS, null, null, null, null, diffs);
    expect(candidates).toHaveLength(2);
    expect(candidates[0]!.pr).toMatchObject({ additions: 10, deletions: 2 });
    expect(candidates[1]!.pr).toMatchObject({ additions: 10, deletions: 2 });
  });

  it('lets recorded job diff_files win over the landing files fallback', () => {
    const text = [
      claim('RQ-A'), diffStats('RQ-A'), merged('RQ-A'),
      claim('RQ-B'), merged('RQ-B', 'https://github.com/ashlrai/phantom/pull/43'),
    ].join('\n');
    const diffs = new Map([
      ['ashlrai/phantom#42', { files: 3, additions: 10, deletions: 2 }],
      ['ashlrai/phantom#43', { files: 9, additions: 5, deletions: 1 }],
    ]);
    const { candidates } = foldJobsLedgerPrLifecycle(text, NOW_MS, null, null, null, null, diffs);
    expect(candidates).toHaveLength(2);
    // RQ-A's finish rows recorded diff_files: 7 — recorded evidence wins.
    expect(candidates[0]!.pr.files).toBe(7);
    // RQ-B recorded no diff stats — the landing's measured count fills in.
    expect(candidates[1]!.pr).toMatchObject({ files: 9, additions: 5, deletions: 1 });
  });

  it('keeps the diff fields absent for PRs the landing map does not record or when no map is supplied', () => {
    const text = [
      claim('RQ-A'), merged('RQ-A'),
      claim('RQ-B'), merged('RQ-B', 'https://github.com/ashlrai/phantom/pull/43'),
    ].join('\n');
    const diffs = new Map([['ashlrai/phantom#42', { files: 3, additions: 10, deletions: 2 }]]);
    const { candidates } = foldJobsLedgerPrLifecycle(text, NOW_MS, null, null, null, null, diffs);
    expect(candidates[0]!.pr).toMatchObject({ additions: 10, deletions: 2 });
    expect(candidates[1]!.pr).not.toHaveProperty('additions');
    expect(candidates[1]!.pr).not.toHaveProperty('deletions');
    const bare = foldJobsLedgerPrLifecycle(text, NOW_MS);
    for (const c of bare.candidates) {
      expect(c.pr).not.toHaveProperty('additions');
      expect(c.pr).not.toHaveProperty('deletions');
    }
  });

  it('stamps followUpFixes from the caller-folded fix count map onto merged and reverted rows', () => {
    const text = [claim('RQ-A'), merged('RQ-A'), reverted('RQ-A')].join('\n');
    const fixes = new Map<string, number>([['ashlrai/phantom#42', 2]]);
    const { candidates } = foldJobsLedgerPrLifecycle(text, NOW_MS, null, null, null, null, null, fixes);
    expect(candidates).toHaveLength(2);
    expect(candidates[0]!.pr.followUpFixes).toBe(2);
    expect(candidates[1]!.pr.followUpFixes).toBe(2);
  });

  it('keeps followUpFixes absent for PRs the fix map does not record or when no map is supplied', () => {
    const text = [
      claim('RQ-A'), merged('RQ-A'),
      claim('RQ-B'), merged('RQ-B', 'https://github.com/ashlrai/phantom/pull/43'),
    ].join('\n');
    const fixes = new Map<string, number>([['ashlrai/phantom#42', 1]]);
    const { candidates } = foldJobsLedgerPrLifecycle(text, NOW_MS, null, null, null, null, null, fixes);
    expect(candidates).toHaveLength(2);
    expect(candidates[0]!.pr.followUpFixes).toBe(1);
    expect(candidates[1]!.pr).not.toHaveProperty('followUpFixes');
    const bare = foldJobsLedgerPrLifecycle(text, NOW_MS);
    for (const c of bare.candidates) expect(c.pr).not.toHaveProperty('followUpFixes');
  });

  it('emits pr.opened from a publish receipt stamped at the recorded open time', () => {
    const text = [claim('RQ-A'), launch('RQ-A'), publish('RQ-A'), merged('RQ-A')].join('\n');
    const { candidates, opened } = foldJobsLedgerPrLifecycle(text, NOW_MS);
    expect(opened).toBe(1);
    expect(candidates.map((c) => c.kind)).toEqual(['pr.opened', 'pr.merged']);
    expect(candidates[0]).toEqual({
      kind: 'pr.opened', sessionId: 'RQ-A', agent: 'devin', model: 'swe-2',
      ts: '2026-10-28T15:00:00.000Z',
      pr: { repo: 'ashlrai/phantom', number: 42 },
    });
    // Merge-time facts the open cannot know stay absent.
    expect(candidates[0]!.pr).not.toHaveProperty('deployedToProduction');
    expect(candidates[0]!.pr).not.toHaveProperty('files');
  });

  it('keeps the earliest open stamp when a job republishes the same PR', () => {
    const text = [
      claim('RQ-A'),
      publish('RQ-A', PR_URL, '2026-10-28T10:30:00-0400'),
      publish('RQ-A', PR_URL, '2026-10-28T11:30:00-0400'),
      merged('RQ-A'),
    ].join('\n');
    const { candidates } = foldJobsLedgerPrLifecycle(text, NOW_MS);
    const openedRow = candidates.find((c) => c.kind === 'pr.opened');
    expect(openedRow!.ts).toBe('2026-10-28T14:30:00.000Z');
  });

  it('emits pr.opened without a merge verdict when the PR never resolved in the tail', () => {
    const text = [claim('RQ-A'), publish('RQ-A'), closed('RQ-A')].join('\n');
    const { candidates, folded } = foldJobsLedgerPrLifecycle(text, NOW_MS);
    expect(folded).toBe(0);
    expect(candidates.map((c) => c.kind)).toEqual(['pr.opened']);
  });

  it('accepts PUBLISHED/OPEN phases and the published event spelling as open evidence', () => {
    const text = [
      claim('RQ-A'),
      line({ event: 'outcome', job: 'RQ-A', state: 'PUBLISHED', url: PR_URL, ts: '2026-10-28T11:00:00-0400' }),
      claim('RQ-B'),
      line({ event: 'published', job: 'RQ-B', url: 'https://github.com/ashlrai/phantom/pull/43', ts: '2026-10-28T11:00:00-0400' }),
    ].join('\n');
    const { candidates } = foldJobsLedgerPrLifecycle(text, NOW_MS);
    expect(candidates.map((c) => [c.kind, c.pr.number])).toEqual([
      ['pr.opened', 42], ['pr.opened', 43],
    ]);
  });

  it('never treats a MERGED/CLOSED-resolved row as open evidence', () => {
    const text = [
      claim('RQ-A'),
      publish('RQ-A', PR_URL, '2026-10-28T11:00:00-0400', { state: 'MERGED' }),
      merged('RQ-A'),
      line({ event: 'publish', job: 'RQ-B', url: 'https://github.com/ashlrai/phantom/pull/43', state: 'CLOSED', ts: '2026-10-28T11:00:00-0400' }),
    ].join('\n');
    const { candidates } = foldJobsLedgerPrLifecycle(text, NOW_MS);
    expect(candidates.map((c) => c.kind)).toEqual(['pr.merged']);
  });

  it('withholds pr.opened when the PR claim is contested, but a sole claimant still emits', () => {
    const text = [
      claim('RQ-A'), publish('RQ-A'),
      line({ event: 'note', job: 'RQ-C', url: PR_URL, ts: '2026-10-28T12:00:00.000Z' }),
      publish('RQ-D', 'https://github.com/ashlrai/phantom/pull/99'),
    ].join('\n');
    const { candidates, opened } = foldJobsLedgerPrLifecycle(text, NOW_MS);
    // RQ-C contests ashlrai/phantom#42 so RQ-A's open is withheld; RQ-D's
    // publish is the only row naming #99, so it claims and emits alone.
    expect(opened).toBe(1);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({ kind: 'pr.opened', sessionId: 'RQ-D', pr: { number: 99 } });
  });

  it('skips future-dated verdicts and malformed lines', () => {
    const text = [
      'not json',
      claim('RQ-A'),
      merged('RQ-A', PR_URL, '2026-10-29T00:00:00.000Z', '2026-10-29T00:01:00.000Z'),
      merged('RQ-B', 'https://example.com/not-a-pr', MERGED_AT),
    ].join('\n');
    const { candidates, folded, ambiguous } = foldJobsLedgerPrLifecycle(text, NOW_MS);
    // RQ-A's merge is future-dated and never accumulates; RQ-B's URL is not
    // a github pull claim, so its merge resolves with zero PR keys.
    expect(folded).toBe(1);
    expect(ambiguous).toBe(1);
    expect(candidates).toEqual([]);
  });
});

describe('foldAuthorityLedgerMergeRisk', () => {
  it('folds merge:landed records into per-PR risk, newest row wins', () => {
    const text = [
      landed(42, 'medium'),
      landed(43, 'low', { repo: 'AshlrAI/Phantom' }),
      landed(42, 'low', { at: '2026-10-28T19:00:00.000Z' }),
    ].join('\n');
    const risks = foldAuthorityLedgerMergeRisk(text, NOW_MS);
    expect(risks.get('ashlrai/phantom#42')).toBe('low');
    expect(risks.get('ashlrai/phantom#43')).toBe('low');
    expect(risks.size).toBe(2);
  });

  it('keeps only positive merge landings — reverts, other kinds and off-contract rows contribute nothing', () => {
    const text = [
      'not json',
      landed(42, 'medium', { entryKind: 'revert:landed' }),
      landed(43, 'medium', { kind: 'revert' }),
      landed(44, 'medium', { entryKind: 'gate:would-merge' }),
      landed(45, 'high'),
      landed(46, 'medium', { repo: 'not a repo' }),
      landed(47, 'medium', { at: '2026-10-29T00:00:00.000Z' }),
      line({ kind: 'merge:landed', at: '2026-10-28T18:30:00.000Z', data: { kind: 'merge', repo: 'ashlrai/phantom', prNumber: 'x', risk: 'medium' } }),
      landed(48, 'medium'),
    ].join('\n');
    const risks = foldAuthorityLedgerMergeRisk(text, NOW_MS);
    expect([...risks.keys()]).toEqual(['ashlrai/phantom#48']);
    expect(risks.get('ashlrai/phantom#48')).toBe('medium');
  });
});

describe('foldAuthorityLedgerMergeDiff', () => {
  it('folds measured merge:landed diff scopes into per-PR sizes, newest row wins', () => {
    const text = [
      landed(42, 'medium'),
      landed(43, 'low', { repo: 'AshlrAI/Phantom' }),
      landed(42, 'low', { at: '2026-10-28T19:00:00.000Z', diff: { linesAdded: 99, linesDeleted: 1 } }),
    ].join('\n');
    const diffs = foldAuthorityLedgerMergeDiff(text, NOW_MS);
    expect(diffs.get('ashlrai/phantom#42')).toEqual({ files: 3, additions: 99, deletions: 1 });
    expect(diffs.get('ashlrai/phantom#43')).toEqual({ files: 3, additions: 10, deletions: 2 });
    expect(diffs.size).toBe(2);
  });

  it('stamps the diff triple even when the landing risk is off-contract', () => {
    const text = [landed(42, 'high'), landed(43, 'medium', { diff: { files: 0 } })].join('\n');
    const diffs = foldAuthorityLedgerMergeDiff(text, NOW_MS);
    // Diff evidence is independent of the risk class — a 'high' landing
    // still recorded a measured scope.
    expect(diffs.get('ashlrai/phantom#42')).toEqual({ files: 3, additions: 10, deletions: 2 });
    // files: 0 is the writer's unmeasured-scope default — the whole
    // triple stays absent rather than stamping fabricated zeros.
    expect(diffs.has('ashlrai/phantom#43')).toBe(false);
  });

  it('keeps only measured positive-merge landings — reverts, unmeasured scopes and off-contract rows contribute nothing', () => {
    const text = [
      'not json',
      landed(42, 'medium', { entryKind: 'revert:landed' }),
      landed(43, 'medium', { kind: 'revert' }),
      landed(44, 'medium', { entryKind: 'gate:would-merge' }),
      landed(45, 'medium', { diff: { files: 0 } }),
      landed(46, 'medium', { diff: { files: 'x' } }),
      landed(47, 'medium', { diff: { files: -2 } }),
      landed(48, 'medium', { diff: { linesAdded: -1 } }),
      landed(49, 'medium', { diff: { linesDeleted: 'x' } }),
      landed(50, 'medium', { diff: { files: 1, linesAdded: 0, linesDeleted: 0 } }),
      landed(51, 'medium', { repo: 'not a repo' }),
      landed(52, 'medium', { at: '2026-10-29T00:00:00.000Z' }),
      landed(53, 'medium'),
    ].join('\n');
    const diffs = foldAuthorityLedgerMergeDiff(text, NOW_MS);
    // PR 50's measured mode-only landing is real evidence: files>0 proves
    // the scope ran, so recorded 0/0 line counts stamp honestly.
    expect([...diffs.keys()].sort()).toEqual(['ashlrai/phantom#50', 'ashlrai/phantom#53']);
    expect(diffs.get('ashlrai/phantom#50')).toEqual({ files: 1, additions: 0, deletions: 0 });
  });
});

describe('syncPrLifecycleTelemetry', () => {
  it('appends pr.merged rows to the telemetry journal and dedups on replay', async () => {
    const text = [claim('RQ-A'), launch('RQ-A'), merged('RQ-A')].join('\n');
    const first = await syncPrLifecycleTelemetry({ jobsText: text, now: NOW });
    expect(first.state).toBe('read');
    expect(first.recorded).toBe(1);
    const rows = journalRows().filter((e) => e.kind === 'pr.merged');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      sessionId: 'RQ-A', agent: 'devin', model: 'swe-2', ts: MERGED_AT,
      pr: { repo: 'ashlrai/phantom', number: 42, deployedToProduction: true },
    });

    const second = await syncPrLifecycleTelemetry({ jobsText: text, now: NOW });
    expect(second.recorded).toBe(0);
    expect(second.skippedRecorded).toBe(1);
    expect(journalRows().filter((e) => e.kind === 'pr.merged')).toHaveLength(1);
  });

  it('records a held merge and its revert as separate journal rows', async () => {
    const text = [claim('RQ-A'), merged('RQ-A'), reverted('RQ-A')].join('\n');
    const result = await syncPrLifecycleTelemetry({ jobsText: text, now: NOW });
    expect(result.recorded).toBe(2);
    const kinds = journalRows().map((e) => e.kind);
    expect(kinds).toEqual(['pr.merged', 'pr.reverted']);
  });

  it('writes the recorded diff size onto the journal row', async () => {
    const text = [claim('RQ-A'), diffLinesStats('RQ-A', 87), merged('RQ-A')].join('\n');
    const result = await syncPrLifecycleTelemetry({ jobsText: text, now: NOW });
    expect(result.recorded).toBe(1);
    const rows = journalRows().filter((e) => e.kind === 'pr.merged');
    expect(rows[0]).toMatchObject({ pr: { repo: 'ashlrai/phantom', number: 42, files: 7, diffLines: 87 } });
  });

  it('writes the recorded batch area onto the journal row', async () => {
    const text = [batchClaim('RQ-A', 'src/core/metrics'), merged('RQ-A')].join('\n');
    const result = await syncPrLifecycleTelemetry({ jobsText: text, now: NOW });
    expect(result.recorded).toBe(1);
    const rows = journalRows().filter((e) => e.kind === 'pr.merged');
    expect(rows[0]).toMatchObject({ pr: { repo: 'ashlrai/phantom', number: 42, areas: ['src/core/metrics'] } });
    expect(rows[0]).not.toHaveProperty('pr.userFacing');
  });

  it('writes userFacing onto the journal row when the batch area names a user-facing surface', async () => {
    const text = [
      batchClaim('RQ-A', 'src/web-ui/routes'), merged('RQ-A'),
      batchClaim('RQ-B', 'src/core/metrics', '2026-10-28T09:45:00-0400'),
      merged('RQ-B', 'https://github.com/ashlrai/phantom/pull/43'),
    ].join('\n');
    const result = await syncPrLifecycleTelemetry({ jobsText: text, now: NOW });
    expect(result.recorded).toBe(2);
    const rows = journalRows().filter((e) => e.kind === 'pr.merged');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ pr: { number: 42, areas: ['src/web-ui/routes'], userFacing: true } });
    expect(rows[1]).toMatchObject({ pr: { number: 43, areas: ['src/core/metrics'] } });
    expect(rows[1]).not.toHaveProperty('pr.userFacing');
  });

  const mergeEvent = (pr: number, type: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ repo: 'ashlrai/phantom', pr, type, at: '2026-10-28T18:00:00.000Z', ...extra });

  const HEAD = 'a'.repeat(40);
  const reviewSignal = (pr: number, extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      v: 1, at: '2026-10-28T14:00:00.000Z',
      repo: 'ashlrai/phantom', number: pr, headSha: HEAD,
      state: 'triggered', findingsCount: 3, findingsSampled: 3,
      key: `ashlrai/phantom#${pr}@${HEAD}`,
      engine: 'devin', model: 'swe-2', family: 'cognition', seatId: 'seat-1',
      ...extra,
    });

  it('stamps ciPassedFirstTry on pr.merged rows from merge-events evidence', async () => {
    const jobs = [
      claim('RQ-A'), merged('RQ-A'),
      claim('RQ-B'), merged('RQ-B', 'https://github.com/ashlrai/phantom/pull/43'),
      claim('RQ-C'), merged('RQ-C', 'https://github.com/ashlrai/phantom/pull/44'),
    ].join('\n');
    const mergeEvents = [
      // PR 42: clean checks_passed boundary, no failures -> true.
      mergeEvent(42, 'check_observed', { conclusion: 'success', required: true }),
      mergeEvent(42, 'checks_passed'),
      // PR 43: a recorded failure beside a later green boundary -> false.
      mergeEvent(43, 'check_observed', { conclusion: 'failure', required: true }),
      mergeEvent(43, 'checks_passed'),
      // PR 44: merge with pending-only observations -> no verdict.
      mergeEvent(44, 'check_observed', { conclusion: 'pending' }),
      mergeEvent(44, 'merged'),
    ].join('\n');
    const result = await syncPrLifecycleTelemetry({ jobsText: jobs, mergeEventsText: mergeEvents, now: NOW });
    expect(result.recorded).toBe(3);
    const rows = journalRows().filter((e) => e.kind === 'pr.merged');
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({ pr: { number: 42, ciPassedFirstTry: true } });
    expect(rows[1]).toMatchObject({ pr: { number: 43, ciPassedFirstTry: false } });
    expect(rows[2]).not.toHaveProperty('pr.ciPassedFirstTry');
  });

  it('withholds ciPassedFirstTry when the merge-events ledger is absent or unreadable', async () => {
    const jobs = [claim('RQ-A'), merged('RQ-A')].join('\n');
    // runsDir holds no merge-events.jsonl — the flag stays unknown while
    // the lifecycle row still emits.
    const runs = join(directory, 'runs-no-events');
    mkdirSync(join(runs, 'metrics'), { recursive: true });
    const result = await syncPrLifecycleTelemetry({ jobsText: jobs, runsDir: runs, now: NOW });
    expect(result.recorded).toBe(1);
    const rows = journalRows().filter((e) => e.kind === 'pr.merged');
    expect(rows).toHaveLength(1);
    expect(rows[0]).not.toHaveProperty('pr.ciPassedFirstTry');
  });

  it('appends pr.opened beside pr.merged and dedups both kinds on replay', async () => {
    const text = [claim('RQ-A'), launch('RQ-A'), publish('RQ-A'), merged('RQ-A')].join('\n');
    const first = await syncPrLifecycleTelemetry({ jobsText: text, now: NOW });
    expect(first.state).toBe('read');
    expect(first.opened).toBe(1);
    expect(first.recorded).toBe(2);
    const rows = journalRows().filter((e) => e.kind.startsWith('pr.'));
    expect(rows.map((e) => e.kind)).toEqual(['pr.opened', 'pr.merged']);
    expect(rows[0]).toMatchObject({
      sessionId: 'RQ-A', agent: 'devin', model: 'swe-2', ts: '2026-10-28T15:00:00.000Z',
      pr: { repo: 'ashlrai/phantom', number: 42 },
    });
    expect(rows[0]).not.toHaveProperty('pr.deployedToProduction');

    const second = await syncPrLifecycleTelemetry({ jobsText: text, now: NOW });
    expect(second.recorded).toBe(0);
    expect(second.skippedRecorded).toBe(2);
    expect(journalRows().filter((e) => e.kind.startsWith('pr.'))).toHaveLength(2);
  });

  it('reports missing ledger state without writing', async () => {
    const result = await syncPrLifecycleTelemetry({ runsDir: join(directory, 'empty-runs'), now: NOW });
    expect(result.state).toBe('missing');
    expect(result.recorded).toBe(0);
    expect(existsSync(metricsFile())).toBe(false);
  });

  it('fails closed when the telemetry journal cannot be read for dedup', async () => {
    const file = metricsFile();
    mkdirSync(join(home, '.ashlr', 'metrics'), { recursive: true });
    writeFileSync(file, 'x'.repeat(64 * 1024 * 1024 + 1));
    const text = [claim('RQ-A'), merged('RQ-A')].join('\n');
    const result = await syncPrLifecycleTelemetry({ jobsText: text, now: NOW });
    expect(result.state).toBe('telemetry-unreadable');
    expect(result.recorded).toBe(0);
  });

  it('stamps the recorded merge-gate risk onto pr.merged rows from the authority ledger', async () => {
    const jobs = [
      claim('RQ-A'), merged('RQ-A'),
      claim('RQ-B'), merged('RQ-B', 'https://github.com/ashlrai/phantom/pull/43'),
    ].join('\n');
    const authority = [landed(42, 'medium'), landed(43, 'low')].join('\n');
    const result = await syncPrLifecycleTelemetry({ jobsText: jobs, authorityLedgerText: authority, now: NOW });
    expect(result.recorded).toBe(2);
    const rows = journalRows().filter((e) => e.kind === 'pr.merged');
    expect(rows[0]).toMatchObject({ pr: { number: 42, risk: 'medium' } });
    expect(rows[1]).toMatchObject({ pr: { number: 43, risk: 'low' } });
  });

  it('withholds risk when the authority ledger is absent while lifecycle rows still emit', async () => {
    const jobs = [claim('RQ-A'), merged('RQ-A')].join('\n');
    // No authorityLedgerText and no ~/.ashlr/authority/ledger.jsonl under
    // the relocated home — the field stays unknown, never guessed.
    const result = await syncPrLifecycleTelemetry({ jobsText: jobs, now: NOW });
    expect(result.recorded).toBe(1);
    const rows = journalRows().filter((e) => e.kind === 'pr.merged');
    expect(rows).toHaveLength(1);
    expect(rows[0]).not.toHaveProperty('pr.risk');
  });

  it('stamps additions/deletions/files on pr.merged rows from the authority ledger landing records', async () => {
    const jobs = [
      claim('RQ-A'), diffLinesStats('RQ-A', 87), merged('RQ-A'),
      claim('RQ-B'), merged('RQ-B', 'https://github.com/ashlrai/phantom/pull/43'),
      claim('RQ-C'), merged('RQ-C', 'https://github.com/ashlrai/phantom/pull/44'),
    ].join('\n');
    const authority = [
      landed(42, 'medium', { diff: { files: 5, linesAdded: 120, linesDeleted: 30 } }),
      landed(43, 'low'),
      // PR 44's landing never measured its scope — files: 0, the writer's
      // unmeasured default — so its triple stays absent.
      landed(44, 'medium', { diff: { files: 0, linesAdded: 0, linesDeleted: 0 } }),
    ].join('\n');
    const result = await syncPrLifecycleTelemetry({ jobsText: jobs, authorityLedgerText: authority, now: NOW });
    expect(result.recorded).toBe(3);
    const rows = journalRows().filter((e) => e.kind === 'pr.merged');
    expect(rows[0]).toMatchObject({
      pr: { number: 42, files: 7, diffLines: 87, additions: 120, deletions: 30 },
    });
    // No job diff stats for PR 43 — the landing's measured count fills files.
    expect(rows[1]).toMatchObject({ pr: { number: 43, files: 3, additions: 10, deletions: 2 } });
    expect(rows[2]).toMatchObject({ pr: { number: 44 } });
    for (const field of ['files', 'diffLines', 'additions', 'deletions']) {
      expect(rows[2]).not.toHaveProperty(`pr.${field}`);
    }
  });

  it('withholds additions/deletions when the authority ledger is absent while lifecycle rows still emit', async () => {
    const jobs = [claim('RQ-A'), merged('RQ-A')].join('\n');
    const result = await syncPrLifecycleTelemetry({ jobsText: jobs, now: NOW });
    expect(result.recorded).toBe(1);
    const rows = journalRows().filter((e) => e.kind === 'pr.merged');
    expect(rows).toHaveLength(1);
    expect(rows[0]).not.toHaveProperty('pr.additions');
    expect(rows[0]).not.toHaveProperty('pr.deletions');
  });

  it('stamps reviewFindings on pr.merged rows from review-signals evidence', async () => {
    const jobs = [
      claim('RQ-A'), merged('RQ-A'),
      claim('RQ-B'), merged('RQ-B', 'https://github.com/ashlrai/phantom/pull/43'),
      claim('RQ-C'), merged('RQ-C', 'https://github.com/ashlrai/phantom/pull/44'),
      claim('RQ-D'), merged('RQ-D', 'https://github.com/ashlrai/phantom/pull/45'),
    ].join('\n');
    const reviewSignals = [
      // PR 42: a newer dated observation wins over the earlier one.
      reviewSignal(42, { findingsCount: 5, findingsSampled: 5 }),
      reviewSignal(42, { at: '2026-10-28T15:00:00.000Z', findingsCount: 2, findingsSampled: 2 }),
      // PR 43: a recorded zero — the gate ran and found nothing.
      reviewSignal(43, { findingsCount: 0, findingsSampled: 0 }),
      // PR 44: the fetch failed — a null count is unknown, never zero.
      reviewSignal(44, { findingsCount: null, findingsSampled: 0 }),
      // PR 45: a refused observation carries no findings by contract.
      reviewSignal(45, { state: 'refused', reason: 'quota-exhausted', findingsCount: null, findingsSampled: 0 }),
    ].join('\n');
    const result = await syncPrLifecycleTelemetry({ jobsText: jobs, reviewSignalsText: reviewSignals, now: NOW });
    expect(result.recorded).toBe(4);
    const rows = journalRows().filter((e) => e.kind === 'pr.merged');
    expect(rows).toHaveLength(4);
    expect(rows[0]).toMatchObject({ pr: { number: 42, reviewFindings: 2 } });
    expect(rows[1]).toMatchObject({ pr: { number: 43, reviewFindings: 0 } });
    expect(rows[2]).not.toHaveProperty('pr.reviewFindings');
    expect(rows[3]).not.toHaveProperty('pr.reviewFindings');
  });

  it('withholds reviewFindings when the review-signals journal is absent while lifecycle rows still emit', async () => {
    const jobs = [claim('RQ-A'), merged('RQ-A')].join('\n');
    // No reviewSignalsText and no <ashlr>/devin/review-signals.jsonl under
    // the relocated home — the field stays unknown, never guessed.
    const result = await syncPrLifecycleTelemetry({ jobsText: jobs, now: NOW });
    expect(result.recorded).toBe(1);
    const rows = journalRows().filter((e) => e.kind === 'pr.merged');
    expect(rows).toHaveLength(1);
    expect(rows[0]).not.toHaveProperty('pr.reviewFindings');
  });

  const DAY = 24 * 60 * 60 * 1000;
  const redMaster = (detectedMs: number, over: {
    culpritSha?: string | null; culpritPr?: number | null; fixPr?: number | null; fixedMs?: number | null;
  } = {}) => redMasterRow({
    detectedMs,
    culpritSha: over.culpritSha === undefined ? 'a'.repeat(40) : over.culpritSha,
    culpritPr: over.culpritPr === undefined ? 42 : over.culpritPr,
    fixPr: over.fixPr === undefined ? null : over.fixPr,
    fixedMs: over.fixedMs === undefined ? null : over.fixedMs,
  }).trim();

  it('stamps followUpFixes on pr.merged rows from red-master incident evidence', async () => {
    const jobs = [
      claim('RQ-A'), merged('RQ-A'),
      claim('RQ-B'), merged('RQ-B', 'https://github.com/ashlrai/phantom/pull/43'),
      claim('RQ-C'), merged('RQ-C', 'https://github.com/ashlrai/phantom/pull/44'),
      claim('RQ-D'), merged('RQ-D', 'https://github.com/ashlrai/phantom/pull/45'),
    ].join('\n');
    const detected = NOW_MS - 4 * DAY;
    const redMasterJournal = [
      // PR 42: two resolved incidents — two recorded follow-up fixes.
      redMaster(detected, { culpritPr: 42, fixPr: 100, fixedMs: detected + 3_600_000 }),
      redMaster(detected - DAY, { culpritPr: 42, fixPr: 101, fixedMs: detected - DAY + 7_200_000 }),
      // PR 43: one resolved incident.
      redMaster(detected - 2 * DAY, { culpritSha: 'b'.repeat(40), culpritPr: 43, fixPr: 102, fixedMs: detected - DAY }),
      // PR 44: incident still open — breakage evidence, not a recorded fix.
      redMaster(detected - 3 * DAY, { culpritSha: 'c'.repeat(40), culpritPr: 44 }),
      // PR 45: resolved incident but no culprit attribution — nothing to credit.
      redMaster(detected - 3 * DAY, { culpritSha: null, culpritPr: null, fixPr: 103, fixedMs: detected - 2 * DAY }),
    ].join('\n');
    const result = await syncPrLifecycleTelemetry({ jobsText: jobs, redMasterText: redMasterJournal, now: NOW });
    expect(result.recorded).toBe(4);
    const rows = journalRows().filter((e) => e.kind === 'pr.merged');
    expect(rows).toHaveLength(4);
    expect(rows[0]).toMatchObject({ pr: { number: 42, followUpFixes: 2 } });
    expect(rows[1]).toMatchObject({ pr: { number: 43, followUpFixes: 1 } });
    expect(rows[2]).not.toHaveProperty('pr.followUpFixes');
    expect(rows[3]).not.toHaveProperty('pr.followUpFixes');
  });

  it('withholds followUpFixes when the red-master journal is absent while lifecycle rows still emit', async () => {
    const jobs = [claim('RQ-A'), merged('RQ-A')].join('\n');
    // No redMasterText and no <runs>/metrics/red-master.jsonl under the
    // relocated runs dir — the field stays unknown, never guessed.
    const result = await syncPrLifecycleTelemetry({ jobsText: jobs, now: NOW });
    expect(result.recorded).toBe(1);
    const rows = journalRows().filter((e) => e.kind === 'pr.merged');
    expect(rows).toHaveLength(1);
    expect(rows[0]).not.toHaveProperty('pr.followUpFixes');
  });
});
