import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLOUD_SEAT_ID, CLOUD_TASK_SCHEMA_VERSION, type CloudTaskV1 } from '../src/core/cloud/types.js';
import { DEVIN_TASK_SCHEMA_VERSION, type DevinTaskV1 } from '../src/core/devin/types.js';
import {
  OUTSIDE_PR_CLOSED_SCHEMA, OUTSIDE_PR_OUTCOME_SCHEMA,
  type OutsidePrClosedJournalRow, type OutsidePrOutcomeJournalRow,
} from '../src/core/fleet/outside-pr-outcome-ledger.js';
import {
  ensureNightlyInputs, foldCloudTasks, foldDevinTasks, foldFleetJobs, foldOutsidePrOutcomes,
  type NightlyReviewInput,
} from '../src/core/learn/retro/feed.js';
import { runNightlyRetro } from '../src/core/learn/retro/nightly.js';
import { learnHome, readNightlyState } from '../src/core/learn/retro/store.js';
import type { NightlyJob } from '../src/core/learn/retro/nightly-types.js';

const NOW = Date.parse('2026-10-26T02:00:00.000Z');
const ENABLED = { foundry: { selfImprove: true } };
let home: string;
let runsDir: string;

function inputPath(name = 'jobs.jsonl'): string {
  return join(learnHome(), 'retro-input', name);
}

function ledgerPath(): string {
  return join(runsDir, 'metrics', 'jobs.jsonl');
}

async function writeLedger(rows: readonly Record<string, unknown>[]): Promise<void> {
  await mkdir(join(runsDir, 'metrics'), { recursive: true, mode: 0o700 });
  await writeFile(ledgerPath(), rows.map((row) => JSON.stringify(row)).join('\n') + '\n', { mode: 0o600 });
}

/** The outside-PR outcome journal the feed reads beside jobs.jsonl. */
async function writeOutsideJournal(rows: readonly (OutsidePrOutcomeJournalRow | OutsidePrClosedJournalRow)[]): Promise<void> {
  await mkdir(join(runsDir, 'metrics'), { recursive: true, mode: 0o700 });
  await writeFile(join(runsDir, 'metrics', 'outside-pr-outcomes.jsonl'),
    rows.map((row) => JSON.stringify(row)).join('\n') + '\n', { mode: 0o600 });
}

/** A minimal valid terminal fleet row; overrides win. */
function fleetRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    event: 'outcome', job: 'RQ-TEST-1', repo: 'ashlrai/phantom', lane: 'work',
    state: 'MERGED', ts: '2026-10-25T23:00:00.000Z', ...overrides,
  };
}

/** A terminal cloud task; overrides win. Defaults to a merged task with no review evidence. */
function cloudTask(overrides: Partial<CloudTaskV1> = {}): CloudTaskV1 {
  return {
    v: CLOUD_TASK_SCHEMA_VERSION, id: 'ct_20261025T200000Z_abc123', repo: 'ashlrai/phantom',
    baseBranch: 'master', branch: 'ashlr-cloud/ct_20261025T200000Z_abc123', title: 'task',
    prompt: 'do the thing', origin: 'self-improve', requestedBy: 'self-improve',
    seat: CLOUD_SEAT_ID, sessionId: 'sess-1', sessionUrl: null,
    state: 'merged', stateReason: null, failure: null,
    createdAt: '2026-10-25T20:00:00.000Z', launchedAt: '2026-10-25T20:01:00.000Z',
    updatedAt: '2026-10-25T23:00:00.000Z', pr: null, report: null,
    estimatedCostUsd: 3, backlogItemId: null, needsYouId: null,
    ...overrides,
  };
}

/** A terminal Devin task; overrides win. Defaults to a merged normal-mode task. */
function devinTask(overrides: Partial<DevinTaskV1> = {}): DevinTaskV1 {
  return {
    v: DEVIN_TASK_SCHEMA_VERSION, id: 'dv_20261025T200000Z_def456', repo: 'ashlrai/phantom',
    baseBranch: 'master', branch: 'ashlr-devin/dv_20261025T200000Z_def456', title: 'task',
    prompt: 'do the thing', origin: 'operator', requestedBy: 'mason',
    sessionId: 'dv-sess-1', sessionUrl: null,
    state: 'merged', stateReason: null, failure: null,
    createdAt: '2026-10-25T20:00:00.000Z', launchedAt: '2026-10-25T20:01:00.000Z',
    updatedAt: '2026-10-25T23:00:00.000Z', session: null,
    maxAcu: 10, devinMode: 'normal', pr: null, headSha: null, report: null,
    backlogItemId: null,
    ...overrides,
  };
}

/** A merged outside-PR journal row; overrides win. Defaults to a kept merge attributed to devin. */
function outsideOutcome(overrides: Partial<OutsidePrOutcomeJournalRow> = {}): OutsidePrOutcomeJournalRow {
  return {
    v: 1, kind: OUTSIDE_PR_OUTCOME_SCHEMA, at: '2026-10-25T23:30:00.000Z',
    repo: 'ashlrai/phantom', number: 101, title: 'community fix', author: 'ext-agent',
    agent: 'devin', model: 'swe-2',
    mergedAt: '2026-10-25T23:00:00.000Z', createdAt: '2026-10-25T20:00:00.000Z',
    reviews: null, ci: null, diff: null, areas: null,
    baseRefName: 'master', baseIsDefault: true, reverted: 'no',
    ...overrides,
  };
}

/** A closed-unmerged outside-PR journal row; overrides win. Defaults to a claude-attributed close. */
function outsideClosure(overrides: Partial<OutsidePrClosedJournalRow> = {}): OutsidePrClosedJournalRow {
  return {
    v: 1, kind: OUTSIDE_PR_CLOSED_SCHEMA, at: '2026-10-25T23:30:00.000Z',
    repo: 'ashlrai/phantom', number: 102, title: 'community fix', author: 'ext-agent',
    agent: 'claude', model: null,
    closedAt: '2026-10-25T22:00:00.000Z', createdAt: '2026-10-25T20:00:00.000Z',
    reviews: null, ci: null, diff: null, areas: null,
    ...overrides,
  };
}

async function readReviewsInput(): Promise<NightlyReviewInput[]> {
  const raw = await readFile(inputPath('review-blocks.jsonl'), 'utf8');
  return raw.split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line) as NightlyReviewInput);
}

async function readJobsInput(): Promise<NightlyJob[]> {
  const raw = await readFile(inputPath(), 'utf8');
  return raw.split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line) as NightlyJob);
}

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'phantom-nightly-feed-')));
  vi.stubEnv('HOME', home);
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  runsDir = join(home, 'runs');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

describe('foldFleetJobs', () => {
  it('emits only terminal jobs with proven repo and arm, latest observation wins', () => {
    const rows = [
      fleetRow({ event: 'enqueue', state: undefined, ts: '2026-10-25T20:00:00.000Z' }),
      fleetRow({ event: 'launch', state: undefined, lane: 'work', ts: '2026-10-25T21:00:00.000Z' }),
      fleetRow({ state: 'MERGED', ts: '2026-10-25T22:00:00.000Z' }),
      fleetRow({ job: 'RQ-TEST-2', state: 'FAILED', failed: true, ts: '2026-10-25T22:30:00.000Z' }),
      fleetRow({ job: 'RQ-TEST-3', state: 'CANCELLED', ts: '2026-10-25T22:40:00.000Z' }),
      fleetRow({ job: 'RQ-TEST-4', state: 'DONE-NOOP', ts: '2026-10-25T22:50:00.000Z' }),
      fleetRow({ job: 'RQ-TEST-5', state: 'RUNNING', ts: '2026-10-25T23:10:00.000Z' }),
    ];
    const jobs = foldFleetJobs(rows.map((row) => JSON.stringify(row)).join('\n') + '\n', NOW);
    expect(jobs).toEqual([
      { v: 1, id: 'RQ-TEST-1', repo: 'ashlrai/phantom', arm: 'work', playbook: null, status: 'succeeded', updatedAt: '2026-10-25T22:00:00.000Z' },
      { v: 1, id: 'RQ-TEST-2', repo: 'ashlrai/phantom', arm: 'work', playbook: null, status: 'failed', updatedAt: '2026-10-25T22:30:00.000Z' },
      { v: 1, id: 'RQ-TEST-3', repo: 'ashlrai/phantom', arm: 'work', playbook: null, status: 'cancelled', updatedAt: '2026-10-25T22:40:00.000Z' },
    ]);
  });

  it('reads merged/closed event names as verdicts when no phase field resolves', () => {
    const rows = [
      fleetRow({ event: 'merged', state: undefined, ts: '2026-10-25T22:00:00.000Z' }),
      fleetRow({ job: 'RQ-TEST-2', event: 'closed', state: undefined, ts: '2026-10-25T22:30:00.000Z' }),
      // A resolved phase stays authoritative over the event name.
      fleetRow({ job: 'RQ-TEST-3', event: 'merged', state: 'OPEN', ts: '2026-10-25T22:40:00.000Z' }),
      fleetRow({ job: 'RQ-TEST-4', event: 'merged', state: 'CLOSED', ts: '2026-10-25T22:50:00.000Z' }),
    ];
    const jobs = foldFleetJobs(rows.map((row) => JSON.stringify(row)).join('\n'), NOW);
    const byId = new Map(jobs.map((job) => [job.id, job]));
    expect(byId.get('RQ-TEST-1')).toMatchObject({ status: 'succeeded', updatedAt: '2026-10-25T22:00:00.000Z' });
    expect(byId.get('RQ-TEST-2')).toMatchObject({ status: 'failed', updatedAt: '2026-10-25T22:30:00.000Z' });
    expect(byId.has('RQ-TEST-3')).toBe(false);
    expect(byId.get('RQ-TEST-4')).toMatchObject({ status: 'failed', updatedAt: '2026-10-25T22:50:00.000Z' });
  });

  it('counts a later revert as failure and skips rows without provable attribution', () => {
    const rows = [
      fleetRow({ state: 'MERGED', ts: '2026-10-25T22:00:00.000Z' }),
      fleetRow({ state: 'REVERTED', reverted: true, ts: '2026-10-25T23:30:00.000Z' }),
      fleetRow({ job: 'RQ-NO-REPO', repo: 'phantom', lane: 'work' }),
      fleetRow({ job: 'RQ-NO-ARM', lane: undefined, model: undefined, arm: undefined }),
      fleetRow({ job: 'RQ-FUTURE', ts: '2026-10-27T00:00:00.000Z' }),
      fleetRow({ job: 'bad id!', state: 'MERGED' }),
    ];
    const jobs = foldFleetJobs(rows.map((row) => JSON.stringify(row)).join('\n'), NOW);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ id: 'RQ-TEST-1', status: 'failed', updatedAt: '2026-10-25T23:30:00.000Z' });
  });

  it('counts the shared revert vocabulary — event names and reverted_at stamps — as failure', () => {
    const rows = [
      // A revert recorded by event name carries no terminal state field.
      fleetRow({ job: 'RQ-REV-EVENT', state: 'MERGED', ts: '2026-10-25T22:00:00.000Z' }),
      fleetRow({ job: 'RQ-REV-EVENT', event: 'revert', state: undefined, ts: '2026-10-25T23:00:00.000Z' }),
      // A reverted_at stamp on an otherwise merged row is revert evidence.
      fleetRow({ job: 'RQ-REV-STAMP', state: 'MERGED', reverted_at: '2026-10-25T22:00:00.000Z', ts: '2026-10-25T22:30:00.000Z' }),
      // Merge and revert evidence on one row: the merge did not hold.
      fleetRow({ job: 'RQ-REV-BOTH', state: 'MERGED', merged: true, reverted: true, ts: '2026-10-25T23:10:00.000Z' }),
      // Explicit reverted:false is not evidence.
      fleetRow({ job: 'RQ-NO-REV', state: 'MERGED', reverted: false, ts: '2026-10-25T23:20:00.000Z' }),
      // A stale revert does not override a newer merge.
      fleetRow({ job: 'RQ-REV-OLD', event: 'revert', state: undefined, ts: '2026-10-25T21:00:00.000Z' }),
      fleetRow({ job: 'RQ-REV-OLD', state: 'MERGED', ts: '2026-10-25T22:00:00.000Z' }),
    ];
    const jobs = foldFleetJobs(rows.map((row) => JSON.stringify(row)).join('\n'), NOW);
    const byId = new Map(jobs.map((job) => [job.id, job]));
    expect(byId.get('RQ-REV-EVENT')).toMatchObject({ status: 'failed', updatedAt: '2026-10-25T23:00:00.000Z' });
    expect(byId.get('RQ-REV-STAMP')).toMatchObject({ status: 'failed', updatedAt: '2026-10-25T22:30:00.000Z' });
    expect(byId.get('RQ-REV-BOTH')).toMatchObject({ status: 'failed' });
    expect(byId.get('RQ-NO-REV')).toMatchObject({ status: 'succeeded' });
    expect(byId.get('RQ-REV-OLD')).toMatchObject({ status: 'succeeded', updatedAt: '2026-10-25T22:00:00.000Z' });
  });

  it('reclassifies a merge whose own unambiguous PR claim stands reverted', () => {
    const reverted = new Set(['ashlrai/phantom#1234', 'ashlrai/phantom#5678']);
    const rows = [
      // The merge verdict names the reverted PR: the merge did not hold.
      fleetRow({ url: 'https://github.com/ashlrai/phantom/pull/1234', ts: '2026-10-25T22:00:00.000Z' }),
      // A merge naming a PR the set does not cover stands.
      fleetRow({ job: 'RQ-TEST-2', url: 'https://github.com/ashlrai/phantom/pull/9999', ts: '2026-10-25T22:10:00.000Z' }),
      // A merge verdict with no PR URL stays unknown — never guessed.
      fleetRow({ job: 'RQ-TEST-3', ts: '2026-10-25T22:20:00.000Z' }),
      // A failed row naming a reverted PR keeps its own timestamp: only
      // succeeded verdicts reclassify, and only they are restamped.
      fleetRow({ job: 'RQ-TEST-4', state: 'FAILED', failed: true, url: 'https://github.com/ashlrai/phantom/pull/5678', ts: '2026-10-25T22:30:00.000Z' }),
    ];
    const jobs = foldFleetJobs(rows.map((row) => JSON.stringify(row)).join('\n'), NOW, reverted);
    const byId = new Map(jobs.map((job) => [job.id, job]));
    expect(byId.get('RQ-TEST-1')).toMatchObject({ status: 'failed', updatedAt: new Date(NOW).toISOString() });
    expect(byId.get('RQ-TEST-2')).toMatchObject({ status: 'succeeded', updatedAt: '2026-10-25T22:10:00.000Z' });
    expect(byId.get('RQ-TEST-3')).toMatchObject({ status: 'succeeded', updatedAt: '2026-10-25T22:20:00.000Z' });
    expect(byId.get('RQ-TEST-4')).toMatchObject({ status: 'failed', updatedAt: '2026-10-25T22:30:00.000Z' });
  });

  it('never reclassifies through a PR URL another job also claims', () => {
    const reverted = new Set(['ashlrai/phantom#1234']);
    const rows = [
      fleetRow({ url: 'https://github.com/ashlrai/phantom/pull/1234', ts: '2026-10-25T22:00:00.000Z' }),
      // Any row naming the same PR contests the claim — here a second
      // job's launch row, which carries no verdict of its own.
      fleetRow({ job: 'RQ-TEST-2', event: 'launch', state: undefined, url: 'https://github.com/ashlrai/phantom/pull/1234', ts: '2026-10-25T21:00:00.000Z' }),
    ];
    const jobs = foldFleetJobs(rows.map((row) => JSON.stringify(row)).join('\n'), NOW, reverted);
    expect(jobs).toEqual([
      { v: 1, id: 'RQ-TEST-1', repo: 'ashlrai/phantom', arm: 'work', playbook: null, status: 'succeeded', updatedAt: '2026-10-25T22:00:00.000Z' },
    ]);
  });

  it('joins reverts through the latest merge verdict, not an earlier era', () => {
    const reverted = new Set(['ashlrai/phantom#1234', 'ashlrai/phantom#2234']);
    const rows = [
      // An earlier merge named a reverted PR, but the job's latest merge
      // names a different, standing one — the revert belongs to the old era.
      fleetRow({ url: 'https://github.com/ashlrai/phantom/pull/1234', ts: '2026-10-25T21:00:00.000Z' }),
      fleetRow({ url: 'https://github.com/ashlrai/phantom/pull/7777', ts: '2026-10-25T22:00:00.000Z' }),
      // The mirror: a held earlier merge does not shield a reverted latest one.
      fleetRow({ job: 'RQ-TEST-2', url: 'https://github.com/ashlrai/phantom/pull/7778', ts: '2026-10-25T21:30:00.000Z' }),
      fleetRow({ job: 'RQ-TEST-2', url: 'https://github.com/ashlrai/phantom/pull/2234', ts: '2026-10-25T22:30:00.000Z' }),
    ];
    const jobs = foldFleetJobs(rows.map((row) => JSON.stringify(row)).join('\n'), NOW, reverted);
    const byId = new Map(jobs.map((job) => [job.id, job]));
    expect(byId.get('RQ-TEST-1')).toMatchObject({ status: 'succeeded', updatedAt: '2026-10-25T22:00:00.000Z' });
    expect(byId.get('RQ-TEST-2')).toMatchObject({ status: 'failed', updatedAt: new Date(NOW).toISOString() });
  });

  it('never reads a task_outcome session word as a job status', () => {
    const member = (job: string, outcome: string, ts: string) => ({
      event: 'task_outcome', job, batch: 'RQ-BATCH-p-1', repo: 'ashlrai/phantom',
      lane: 'work', outcome, ts,
    });
    const rows = [
      // 'failed'/'deferred'/'unreported' session words mean the member line
      // went back to ready.tsv — bookkeeping, never a lifecycle verdict.
      member('RQ-MEMBER-FAILED', 'failed', '2026-10-25T22:00:00.000Z'),
      member('RQ-MEMBER-DEFERRED', 'deferred', '2026-10-25T22:05:00.000Z'),
      member('RQ-MEMBER-DONE', 'done', '2026-10-25T22:10:00.000Z'),
      // The retried member's own terminal row still resolves normally.
      member('RQ-MEMBER-RETRY', 'failed', '2026-10-25T22:15:00.000Z'),
      fleetRow({ job: 'RQ-MEMBER-RETRY', event: 'outcome', state: 'CLOSED', ts: '2026-10-25T23:00:00.000Z' }),
    ];
    const jobs = foldFleetJobs(rows.map((row) => JSON.stringify(row)).join('\n'), NOW);
    expect(jobs).toEqual([
      { v: 1, id: 'RQ-MEMBER-RETRY', repo: 'ashlrai/phantom', arm: 'work', playbook: null, status: 'failed', updatedAt: '2026-10-25T23:00:00.000Z' },
    ]);
  });

  it('derives repo from a GitHub PR URL and arm from model when no lane exists', () => {
    const jobs = foldFleetJobs(JSON.stringify(fleetRow({
      repo: undefined, lane: undefined, model: 'swe-2',
      url: 'https://github.com/ashlrai/phantom/pull/1234',
    })) + '\n', NOW);
    expect(jobs).toEqual([
      { v: 1, id: 'RQ-TEST-1', repo: 'ashlrai/phantom', arm: 'model:swe-2', playbook: null, status: 'succeeded', updatedAt: '2026-10-25T23:00:00.000Z' },
    ]);
  });

  it('reads alias timestamp fields on terminal rows', () => {
    const jobs = foldFleetJobs([
      fleetRow({ ts: undefined, recordedAt: '2026-10-25T23:00:00.000Z' }),
      fleetRow({ job: 'RQ-TEST-2', state: 'FAILED', failed: true, ts: undefined, updatedAt: '2026-10-25T22:30:00.000Z' }),
    ].map((row) => JSON.stringify(row)).join('\n'), NOW);
    expect(jobs).toEqual([
      { v: 1, id: 'RQ-TEST-1', repo: 'ashlrai/phantom', arm: 'work', playbook: null, status: 'succeeded', updatedAt: '2026-10-25T23:00:00.000Z' },
      { v: 1, id: 'RQ-TEST-2', repo: 'ashlrai/phantom', arm: 'work', playbook: null, status: 'failed', updatedAt: '2026-10-25T22:30:00.000Z' },
    ]);
  });
});

describe('foldCloudTasks', () => {
  it('emits terminal tasks as jobs and recorded changes-requested verdicts as review rows', () => {
    const { jobs, reviews } = foldCloudTasks([
      cloudTask({
        id: 'ct_merged', state: 'merged',
        outcome: {
          observedAt: '2026-10-25T23:00:00.000Z', headSha: 'a'.repeat(40), mergeSha: 'b'.repeat(40),
          ci: 'success', failedChecks: [], reviewDecision: 'CHANGES_REQUESTED', changesRequested: 2,
        },
        pr: { number: 42, url: 'https://github.com/ashlrai/phantom/pull/42', state: 'merged', draft: false, title: 't' },
        playbookRef: { id: 'pb-nightly', version: 1, sha: 'c'.repeat(64) },
      }),
      cloudTask({ id: 'ct_closed', state: 'closed', updatedAt: '2026-10-25T22:00:00.000Z' }),
      cloudTask({ id: 'ct_running', state: 'running' }),
      cloudTask({ id: 'ct_reverted', state: 'merged', outcome: { observedAt: '2026-10-25T21:00:00.000Z', headSha: null, mergeSha: null, ci: null, failedChecks: [], reviewDecision: 'APPROVED', changesRequested: 0, revertedBy: 'd'.repeat(40) } }),
      cloudTask({ id: 'ct_superseded', state: 'closed', supersededBy: { repo: 'ashlrai/phantom', number: 7 } }),
    ], NOW);

    expect(jobs).toEqual([
      { v: 1, id: 'ct_closed', repo: 'ashlrai/phantom', arm: `cloud:${CLOUD_SEAT_ID}`, playbook: null, status: 'failed', updatedAt: '2026-10-25T22:00:00.000Z' },
      { v: 1, id: 'ct_merged', repo: 'ashlrai/phantom', arm: `cloud:${CLOUD_SEAT_ID}`, playbook: 'pb-nightly', status: 'succeeded', updatedAt: '2026-10-25T23:00:00.000Z' },
      { v: 1, id: 'ct_reverted', repo: 'ashlrai/phantom', arm: `cloud:${CLOUD_SEAT_ID}`, playbook: null, status: 'failed', updatedAt: '2026-10-25T23:00:00.000Z' },
    ]);
    expect(reviews).toEqual([
      {
        v: 1, id: 'cloud-review:ct_merged', jobId: 'ct_merged', repo: 'ashlrai/phantom',
        kind: 'review-block', updatedAt: '2026-10-25T23:00:00.000Z',
        body: `Recorded GitHub review verdict with 2 recorded change requests on ashlrai/phantom#42 at head ${'a'.repeat(12)}.`,
      },
    ]);
  });

  it('emits a review row when only the changes-requested count is recorded', () => {
    const { reviews } = foldCloudTasks([
      cloudTask({
        state: 'closed',
        outcome: { observedAt: '2026-10-25T23:00:00.000Z', headSha: null, mergeSha: null, ci: 'failure', failedChecks: ['test'], reviewDecision: null, changesRequested: 1 },
      }),
    ], NOW);
    expect(reviews).toHaveLength(1);
    expect(reviews[0]).toMatchObject({ id: 'cloud-review:ct_20261025T200000Z_abc123', jobId: 'ct_20261025T200000Z_abc123' });
  });

  it('skips tasks without provable attribution and drops future timestamps', () => {
    const { jobs, reviews } = foldCloudTasks([
      cloudTask({ id: 'bad id!', state: 'merged' }),
      cloudTask({ id: 'ct_bad_repo', repo: 'phantom', state: 'merged' }),
      cloudTask({ id: 'ct_future', state: 'merged', updatedAt: '2026-10-27T00:00:00.000Z' }),
      cloudTask({
        id: 'ct_future_review', state: 'closed',
        outcome: { observedAt: '2026-10-27T00:00:00.000Z', headSha: null, mergeSha: null, ci: null, failedChecks: [], reviewDecision: 'CHANGES_REQUESTED', changesRequested: 1 },
      }),
    ], NOW);
    // The closed task still emits its job; only the future-dated review row is dropped.
    expect(jobs).toEqual([
      { v: 1, id: 'ct_future_review', repo: 'ashlrai/phantom', arm: `cloud:${CLOUD_SEAT_ID}`, playbook: null, status: 'failed', updatedAt: '2026-10-25T23:00:00.000Z' },
    ]);
    expect(reviews).toEqual([]);
  });
});

describe('foldDevinTasks', () => {
  it('emits terminal tasks with devin-mode arms and skips chat sessions without a PR', () => {
    const jobs = foldDevinTasks([
      devinTask({ id: 'dv_merged', devinMode: 'fast' }),
      devinTask({ id: 'dv_closed', state: 'closed', devinMode: 'lite', updatedAt: '2026-10-25T22:00:00.000Z' }),
      devinTask({ id: 'dv_chat', origin: 'chat', pr: null, state: 'expired' }),
      devinTask({ id: 'dv_chat_pr', origin: 'chat', state: 'merged', pr: { number: 9, url: 'https://github.com/ashlrai/phantom/pull/9', state: 'merged', draft: false, title: 't' } }),
      devinTask({ id: 'dv_running', state: 'running' }),
      devinTask({ id: 'dv_superseded', state: 'closed', supersededBy: { repo: 'ashlrai/phantom', number: 8 } }),
    ], NOW);
    expect(jobs).toEqual([
      { v: 1, id: 'dv_chat_pr', repo: 'ashlrai/phantom', arm: 'devin:normal', playbook: null, status: 'succeeded', updatedAt: '2026-10-25T23:00:00.000Z' },
      { v: 1, id: 'dv_closed', repo: 'ashlrai/phantom', arm: 'devin:lite', playbook: null, status: 'failed', updatedAt: '2026-10-25T22:00:00.000Z' },
      { v: 1, id: 'dv_merged', repo: 'ashlrai/phantom', arm: 'devin:fast', playbook: null, status: 'succeeded', updatedAt: '2026-10-25T23:00:00.000Z' },
    ]);
  });
});

describe('foldOutsidePrOutcomes', () => {
  it('emits kept merges as succeeded and reverted merges as failed under recorded arms', () => {
    const { jobs, reviews } = foldOutsidePrOutcomes([
      outsideOutcome({ number: 101, agent: 'devin', model: 'swe-2', reverted: 'no', baseIsDefault: true }),
      outsideOutcome({ number: 102, agent: 'claude', model: null, reverted: 'yes' }),
      // No recorded product: the declared model label is the fallback arm.
      outsideOutcome({ number: 103, agent: null, model: 'gpt-5', reverted: 'no', baseIsDefault: null }),
    ], [], NOW);
    expect(jobs).toEqual([
      { v: 1, id: 'outside-pr:101', repo: 'ashlrai/phantom', arm: 'agent:devin', playbook: null, status: 'succeeded', updatedAt: '2026-10-25T23:00:00.000Z' },
      { v: 1, id: 'outside-pr:102', repo: 'ashlrai/phantom', arm: 'agent:claude', playbook: null, status: 'failed', updatedAt: '2026-10-25T23:00:00.000Z' },
      { v: 1, id: 'outside-pr:103', repo: 'ashlrai/phantom', arm: 'model:gpt-5', playbook: null, status: 'succeeded', updatedAt: '2026-10-25T23:00:00.000Z' },
    ]);
    expect(reviews).toEqual([]);
  });

  it('emits nothing for merges whose standing verdict is unknown', () => {
    const { jobs, reviews } = foldOutsidePrOutcomes([
      outsideOutcome({ number: 101, reverted: 'unknown' }),
      // A recorded non-default base leaves even a 'no' verdict unverifiable.
      outsideOutcome({ number: 102, reverted: 'no', baseIsDefault: false }),
    ], [], NOW);
    expect(jobs).toEqual([]);
    expect(reviews).toEqual([]);
  });

  it('resolves close-then-merge on the evidence clock and keeps closed-unmerged failed', () => {
    const { jobs } = foldOutsidePrOutcomes(
      [outsideOutcome({ number: 101, mergedAt: '2026-10-25T23:00:00.000Z', reverted: 'no', baseIsDefault: true })],
      [
        // PR 101 closed earlier, was reopened and then merged: the merge is the latest fact.
        outsideClosure({ number: 101, closedAt: '2026-10-25T21:00:00.000Z' }),
        outsideClosure({ number: 102, closedAt: '2026-10-25T22:00:00.000Z' }),
      ],
      NOW,
    );
    expect(jobs.map((job) => [job.id, job.status])).toEqual([
      ['outside-pr:101', 'succeeded'],
      ['outside-pr:102', 'failed'],
    ]);
  });

  it('prefers the merge on an evidence-clock tie', () => {
    const { jobs } = foldOutsidePrOutcomes(
      [outsideOutcome({ number: 101, mergedAt: '2026-10-25T22:00:00.000Z', reverted: 'no', baseIsDefault: true })],
      [outsideClosure({ number: 101, closedAt: '2026-10-25T22:00:00.000Z' })],
      NOW,
    );
    expect(jobs.map((job) => job.status)).toEqual(['succeeded']);
  });

  it('lets an unknown-standing merge suppress an older closure rather than fall back to failed', () => {
    const { jobs } = foldOutsidePrOutcomes(
      [outsideOutcome({ number: 101, mergedAt: '2026-10-25T23:00:00.000Z', reverted: 'unknown' })],
      [outsideClosure({ number: 101, closedAt: '2026-10-25T21:00:00.000Z' })],
      NOW,
    );
    expect(jobs).toEqual([]);
  });

  it('emits a review-block only for recorded changes-requested verdicts alongside their job', () => {
    const { jobs, reviews } = foldOutsidePrOutcomes([
      outsideOutcome({ number: 101, reviews: { decision: 'CHANGES_REQUESTED', latest: 2 } }),
      outsideOutcome({ number: 102, reviews: { decision: 'APPROVED', latest: 1 } }),
      // A suppressed job suppresses its review too — no orphan rows.
      outsideOutcome({ number: 103, reverted: 'unknown', reviews: { decision: 'CHANGES_REQUESTED', latest: 1 } }),
    ], [
      outsideClosure({ number: 104, reviews: { decision: 'CHANGES_REQUESTED', latest: 1 } }),
    ], NOW);
    expect(jobs.map((job) => job.id)).toEqual(['outside-pr:101', 'outside-pr:102', 'outside-pr:104']);
    expect(reviews).toEqual([
      {
        v: 1, id: 'outside-pr-review:101', jobId: 'outside-pr:101', repo: 'ashlrai/phantom',
        kind: 'review-block', updatedAt: '2026-10-25T23:00:00.000Z',
        body: 'Recorded GitHub review verdict CHANGES_REQUESTED on ashlrai/phantom#101 with 2 standing reviews.',
      },
      {
        v: 1, id: 'outside-pr-review:104', jobId: 'outside-pr:104', repo: 'ashlrai/phantom',
        kind: 'review-block', updatedAt: '2026-10-25T22:00:00.000Z',
        body: 'Recorded GitHub review verdict CHANGES_REQUESTED on ashlrai/phantom#104 with 1 standing review.',
      },
    ]);
  });

  it('skips rows without proven repo, arm, or a valid evidence stamp', () => {
    const { jobs, reviews } = foldOutsidePrOutcomes([
      outsideOutcome({ number: 101, repo: 'phantom' }),
      outsideOutcome({ number: 102, agent: null, model: null }),
      outsideOutcome({ number: 103, mergedAt: 'not-a-date' }),
      outsideOutcome({ number: 104, mergedAt: '2026-10-27T00:00:00.000Z' }),
    ], [
      outsideClosure({ number: 105, closedAt: '2026-10-27T00:00:00.000Z' }),
      outsideClosure({ number: 106, repo: 'phantom' }),
    ], NOW);
    expect(jobs).toEqual([]);
    expect(reviews).toEqual([]);
  });

  it('keeps the same PR number in different repos distinct', () => {
    const { jobs } = foldOutsidePrOutcomes([
      outsideOutcome({ repo: 'ashlrai/phantom', number: 7 }),
      outsideOutcome({ repo: 'ashlrai/other', number: 7, agent: 'codex' }),
    ], [], NOW);
    expect(jobs).toHaveLength(2);
    expect(jobs.map((job) => job.repo).sort()).toEqual(['ashlrai/other', 'ashlrai/phantom']);
    expect(jobs.every((job) => job.id === 'outside-pr:7')).toBe(true);
  });
});

describe('ensureNightlyInputs', () => {
  it('writes contract jobs.jsonl from the fleet ledger and completes the nightly run', async () => {
    await writeLedger([
      fleetRow(),
      fleetRow({ job: 'RQ-TEST-2', state: 'FAILED', failed: true, ts: '2026-10-25T23:30:00.000Z' }),
    ]);
    // An empty review file is contract-valid; the review channel stays external.
    await mkdir(join(learnHome(), 'retro-input'), { recursive: true, mode: 0o700 });
    await writeFile(inputPath('review-blocks.jsonl'), '', { mode: 0o600 });

    await ensureNightlyInputs({ runsDir, nowMs: NOW });
    const jobs = await readJobsInput();
    expect(jobs.map((job) => [job.id, job.status])).toEqual([['RQ-TEST-1', 'succeeded'], ['RQ-TEST-2', 'failed']]);

    expect((await runNightlyRetro(ENABLED, NOW)).status).toBe('completed');
    const state = (await readNightlyState())!;
    expect(state.completedNight).toBe('2026-10-26');
    expect(state.jobs).toHaveLength(2);
    expect(state.priors).toEqual(expect.arrayContaining([
      expect.objectContaining({ repo: 'ashlrai/phantom', arm: 'work', successes: 1, failures: 1 }),
    ]));
  });

  it('does not write jobs.jsonl when the fleet ledger is missing', async () => {
    await ensureNightlyInputs({ runsDir, nowMs: NOW });
    await expect(readFile(inputPath(), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps externally supplied rows and lets the newer observation win', async () => {
    const external: NightlyJob = {
      v: 1, id: 'EXTERNAL-1', repo: 'ashlrai/phantom', arm: 'external-arm',
      playbook: null, status: 'succeeded', updatedAt: '2026-10-25T10:00:00.000Z',
    };
    const staleFleet = { v: 1, id: 'EXTERNAL-1', repo: 'ashlrai/phantom', arm: 'work', playbook: null, status: 'failed' as const, updatedAt: '2026-10-25T09:00:00.000Z' };
    await mkdir(join(learnHome(), 'retro-input'), { recursive: true, mode: 0o700 });
    await writeFile(inputPath(), `${JSON.stringify(external)}\n${JSON.stringify(staleFleet)}\n`, { mode: 0o600 });
    await writeLedger([fleetRow({ job: 'EXTERNAL-1', state: 'FAILED', failed: true, ts: '2026-10-25T12:00:00.000Z' })]);

    await ensureNightlyInputs({ runsDir, nowMs: NOW });
    const jobs = await readJobsInput();
    const byId = new Map(jobs.map((job) => [job.id, job]));
    expect(byId.get('EXTERNAL-1')).toMatchObject({ status: 'failed', updatedAt: '2026-10-25T12:00:00.000Z', arm: 'work' });
  });

  it('leaves a corrupt jobs.jsonl untouched so the run still fails closed', async () => {
    await mkdir(join(learnHome(), 'retro-input'), { recursive: true, mode: 0o700 });
    const corrupt = '{"v":1,"id":"BROKEN"\n';
    await writeFile(inputPath(), corrupt, { mode: 0o600 });
    await writeLedger([fleetRow()]);

    await ensureNightlyInputs({ runsDir, nowMs: NOW });
    expect(await readFile(inputPath(), 'utf8')).toBe(corrupt);
    expect((await runNightlyRetro(ENABLED, NOW)).status).toBe('unavailable');
  });

  it('writes an empty review-blocks.jsonl when no review evidence exists so the night completes', async () => {
    await writeLedger([fleetRow()]);
    await ensureNightlyInputs({ runsDir, nowMs: NOW, cloudTasks: () => [], devinTasks: () => [] });
    expect(await readReviewsInput()).toEqual([]);
    expect((await runNightlyRetro(ENABLED, NOW)).status).toBe('completed');
  });

  it('merges cloud and devin task outcomes into jobs and review verdicts into review-blocks', async () => {
    await writeLedger([fleetRow()]);
    await ensureNightlyInputs({
      runsDir, nowMs: NOW,
      cloudTasks: () => [cloudTask({
        id: 'ct_reviewed', state: 'closed',
        outcome: {
          observedAt: '2026-10-25T23:30:00.000Z', headSha: null, mergeSha: null, ci: 'success',
          failedChecks: [], reviewDecision: 'CHANGES_REQUESTED', changesRequested: 1,
        },
      })],
      devinTasks: () => [devinTask({ id: 'dv_done', state: 'merged' })],
    });

    const jobs = await readJobsInput();
    expect(jobs.map((job) => [job.id, job.arm, job.status])).toEqual(expect.arrayContaining([
      ['RQ-TEST-1', 'work', 'succeeded'],
      ['ct_reviewed', `cloud:${CLOUD_SEAT_ID}`, 'failed'],
      ['dv_done', 'devin:normal', 'succeeded'],
    ]));
    const reviews = await readReviewsInput();
    expect(reviews).toEqual([
      expect.objectContaining({ id: 'cloud-review:ct_reviewed', jobId: 'ct_reviewed', repo: 'ashlrai/phantom', kind: 'review-block' }),
    ]);

    const result = await runNightlyRetro(ENABLED, NOW);
    expect(result.status).toBe('completed');
    const state = (await readNightlyState())!;
    // The review row joins its cloud job and becomes a 'review' lesson.
    expect(state.lessons).toEqual(expect.arrayContaining([
      expect.objectContaining({ cause: 'review', repo: 'ashlrai/phantom' }),
    ]));
    expect(state.reviews).toEqual([
      expect.objectContaining({ id: 'cloud-review:ct_reviewed', cause: 'review', jobId: 'ct_reviewed' }),
    ]);
  });

  it('keeps externally supplied review rows and never clobbers them', async () => {
    await writeLedger([fleetRow()]);
    const external: NightlyReviewInput = {
      v: 1, id: 'external-review-1', jobId: 'RQ-TEST-1', repo: 'ashlrai/phantom',
      kind: 'review-block', updatedAt: '2026-10-25T10:00:00.000Z', body: 'Reviewer asked for a smaller diff.',
    };
    await mkdir(join(learnHome(), 'retro-input'), { recursive: true, mode: 0o700 });
    await writeFile(inputPath('review-blocks.jsonl'), `${JSON.stringify(external)}\n`, { mode: 0o600 });

    await ensureNightlyInputs({ runsDir, nowMs: NOW, cloudTasks: () => [], devinTasks: () => [] });
    const reviews = await readReviewsInput();
    expect(reviews).toEqual([expect.objectContaining({ id: 'external-review-1', body: external.body })]);
  });

  it('leaves a corrupt review-blocks.jsonl untouched so the run still fails closed', async () => {
    await writeLedger([fleetRow()]);
    const corrupt = '{"v":1,"id":"BROKEN"\n';
    await mkdir(join(learnHome(), 'retro-input'), { recursive: true, mode: 0o700 });
    await writeFile(inputPath('review-blocks.jsonl'), corrupt, { mode: 0o600 });

    await ensureNightlyInputs({ runsDir, nowMs: NOW, cloudTasks: () => [], devinTasks: () => [] });
    expect(await readFile(inputPath('review-blocks.jsonl'), 'utf8')).toBe(corrupt);
    expect((await runNightlyRetro(ENABLED, NOW)).status).toBe('unavailable');
  });

  it('suppresses task-derived rows and the review file when a task store cannot be read', async () => {
    await writeLedger([fleetRow()]);
    await ensureNightlyInputs({
      runsDir, nowMs: NOW,
      cloudTasks: () => { throw new Error('store unreadable'); },
      devinTasks: () => [],
    });
    // Fleet jobs still feed; the review file stays absent rather than asserting "none".
    expect((await readJobsInput()).map((job) => job.id)).toEqual(['RQ-TEST-1']);
    await expect(readFile(inputPath('review-blocks.jsonl'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    // Suppression is per feed attempt: the run's own feed reads the real
    // (empty) stores successfully and the night completes.
    expect((await runNightlyRetro(ENABLED, NOW)).status).toBe('completed');
  });

  it('folds a standing-reverted fleet merge to failed through the injected key set', async () => {
    await writeLedger([
      fleetRow({ url: 'https://github.com/ashlrai/phantom/pull/1234' }),
    ]);
    await ensureNightlyInputs({
      runsDir, nowMs: NOW, cloudTasks: () => [], devinTasks: () => [],
      revertedPrKeys: () => new Set(['ashlrai/phantom#1234']),
    });
    expect(await readJobsInput()).toEqual([
      { v: 1, id: 'RQ-TEST-1', repo: 'ashlrai/phantom', arm: 'work', playbook: null, status: 'failed', updatedAt: new Date(NOW).toISOString() },
    ]);
  });

  it('corrects a stored succeeded row once the merge stands reverted', async () => {
    // Written by an earlier feed before the revert was recorded: the same
    // merge timestamp, so only a newer stamp can win the latest-observation merge.
    await mkdir(join(learnHome(), 'retro-input'), { recursive: true, mode: 0o700 });
    await writeFile(inputPath(), `${JSON.stringify({
      v: 1, id: 'RQ-TEST-1', repo: 'ashlrai/phantom', arm: 'work',
      playbook: null, status: 'succeeded', updatedAt: '2026-10-25T23:00:00.000Z',
    })}\n`, { mode: 0o600 });
    await writeLedger([fleetRow({ url: 'https://github.com/ashlrai/phantom/pull/1234' })]);

    await ensureNightlyInputs({
      runsDir, nowMs: NOW, cloudTasks: () => [], devinTasks: () => [],
      revertedPrKeys: () => new Set(['ashlrai/phantom#1234']),
    });
    expect(await readJobsInput()).toEqual([
      { v: 1, id: 'RQ-TEST-1', repo: 'ashlrai/phantom', arm: 'work', playbook: null, status: 'failed', updatedAt: new Date(NOW).toISOString() },
    ]);
  });

  it('leaves merge verdicts untouched when the revert evidence cannot be read', async () => {
    await writeLedger([
      fleetRow({ url: 'https://github.com/ashlrai/phantom/pull/1234' }),
    ]);
    await ensureNightlyInputs({
      runsDir, nowMs: NOW, cloudTasks: () => [], devinTasks: () => [],
      revertedPrKeys: () => { throw new Error('revert ledger unreadable'); },
    });
    expect((await readJobsInput()).map((job) => job.status)).toEqual(['succeeded']);
  });

  it('folds outside-PR outcomes into jobs and review verdicts into review-blocks', async () => {
    await writeLedger([fleetRow()]);
    await writeOutsideJournal([
      outsideOutcome({ number: 201, agent: 'devin', reviews: { decision: 'CHANGES_REQUESTED', latest: 1 } }),
      outsideOutcome({ number: 202, agent: 'claude', model: null, reverted: 'yes' }),
      outsideClosure({ number: 203, agent: 'codex' }),
    ]);
    await ensureNightlyInputs({ runsDir, nowMs: NOW, cloudTasks: () => [], devinTasks: () => [] });

    const jobs = await readJobsInput();
    expect(jobs.map((job) => [job.id, job.arm, job.status])).toEqual(expect.arrayContaining([
      ['RQ-TEST-1', 'work', 'succeeded'],
      ['outside-pr:201', 'agent:devin', 'succeeded'],
      ['outside-pr:202', 'agent:claude', 'failed'],
      ['outside-pr:203', 'agent:codex', 'failed'],
    ]));
    const reviews = await readReviewsInput();
    expect(reviews).toEqual([
      expect.objectContaining({ id: 'outside-pr-review:201', jobId: 'outside-pr:201', repo: 'ashlrai/phantom', kind: 'review-block' }),
    ]);

    const result = await runNightlyRetro(ENABLED, NOW);
    expect(result.status).toBe('completed');
    const state = (await readNightlyState())!;
    // Community outcomes land in the same advisory priors and lessons as fleet work.
    expect(state.priors).toEqual(expect.arrayContaining([
      expect.objectContaining({ repo: 'ashlrai/phantom', arm: 'agent:devin', successes: 1, failures: 0 }),
      expect.objectContaining({ repo: 'ashlrai/phantom', arm: 'agent:claude', successes: 0, failures: 1 }),
      expect.objectContaining({ repo: 'ashlrai/phantom', arm: 'agent:codex', successes: 0, failures: 1 }),
    ]));
    expect(state.lessons).toEqual(expect.arrayContaining([
      expect.objectContaining({ cause: 'review', repo: 'ashlrai/phantom' }),
    ]));
  });

  it('still writes outside review rows when the task stores cannot be read', async () => {
    await writeLedger([fleetRow()]);
    await writeOutsideJournal([
      outsideOutcome({ number: 201, reviews: { decision: 'CHANGES_REQUESTED', latest: 1 } }),
    ]);
    await ensureNightlyInputs({
      runsDir, nowMs: NOW,
      cloudTasks: () => { throw new Error('store unreadable'); },
      devinTasks: () => { throw new Error('store unreadable'); },
    });
    // The unreadable task stores suppress only task-derived rows; the read
    // outside journal still proves its own evidence set.
    expect((await readJobsInput()).map((job) => job.id).sort()).toEqual(['RQ-TEST-1', 'outside-pr:201']);
    const reviews = await readReviewsInput();
    expect(reviews).toEqual([
      expect.objectContaining({ id: 'outside-pr-review:201', jobId: 'outside-pr:201' }),
    ]);
  });

  it('contributes no outside rows when the outcome journal is absent', async () => {
    await writeLedger([fleetRow()]);
    await ensureNightlyInputs({ runsDir, nowMs: NOW, cloudTasks: () => [], devinTasks: () => [] });
    expect((await readJobsInput()).map((job) => job.id)).toEqual(['RQ-TEST-1']);
    // A missing journal is not a looked source: with no task reviews either,
    // the empty review file still means "the task producer looked".
    expect(await readReviewsInput()).toEqual([]);
  });

  /** The termination journals the jobs feed joins: runs-root dispatch-events.log plus queue/job-stops.jsonl and queue/stuck-jobs.jsonl. */
  async function writeTerminationJournals(journals: {
    events?: readonly string[];
    stops?: readonly Record<string, unknown>[];
    ghosts?: readonly Record<string, unknown>[];
  }): Promise<void> {
    await mkdir(runsDir, { recursive: true, mode: 0o700 });
    if (journals.events !== undefined) {
      await writeFile(join(runsDir, 'dispatch-events.log'), `${journals.events.join('\n')}\n`, { mode: 0o600 });
    }
    if (journals.stops !== undefined || journals.ghosts !== undefined) {
      await mkdir(join(runsDir, 'queue'), { recursive: true, mode: 0o700 });
    }
    if (journals.stops !== undefined) {
      await writeFile(join(runsDir, 'queue', 'job-stops.jsonl'),
        `${journals.stops.map((row) => JSON.stringify(row)).join('\n')}\n`, { mode: 0o600 });
    }
    if (journals.ghosts !== undefined) {
      await writeFile(join(runsDir, 'queue', 'stuck-jobs.jsonl'),
        `${journals.ghosts.map((row) => JSON.stringify(row)).join('\n')}\n`, { mode: 0o600 });
    }
  }

  it('folds termination-journal kills into failed jobs the ledger never resolved', async () => {
    await writeLedger([
      // A watchdog-killed job: launch and exit-124 finish rows but no
      // terminal verdict — exactly what the REAP journal records.
      { event: 'launch', job: 'RQ-K1', repo: 'ashlrai/phantom', lane: 'codex', ts: '2026-10-25T20:00:00.000Z' },
      { event: 'finish', job: 'RQ-K1', repo: 'ashlrai/phantom', lane: 'codex', exit_code: 124, ts: '2026-10-25T23:50:00.000Z' },
      // A ghost-closed job: its process died before writing any verdict.
      { event: 'launch', job: 'RQ-G1', repo: 'ashlrai/phantom', lane: 'work', ts: '2026-10-25T20:00:00.000Z' },
      fleetRow(),
    ]);
    await writeTerminationJournals({
      events: ['2026-10-25T23:55:00Z REAP TIMEOUT RQ-K1 lane=codex age=3700s limit=3600s'],
      ghosts: [{ at: '2026-10-25T23:40:00Z', job: 'RQ-G1', action: 'ghost-closed' }],
    });
    await ensureNightlyInputs({ runsDir, nowMs: NOW, cloudTasks: () => [], devinTasks: () => [] });
    const jobs = await readJobsInput();
    expect(jobs.map((job) => [job.id, job.arm, job.status])).toEqual(expect.arrayContaining([
      ['RQ-K1', 'codex', 'failed'],
      ['RQ-G1', 'work', 'failed'],
      ['RQ-TEST-1', 'work', 'succeeded'],
    ]));
  });

  it('keeps recorded merges authoritative over kill stamps on either side of the verdict', async () => {
    await writeLedger([
      // The kill lands after the merge stamp — a posthumous reap of a
      // lingering process must not flip the recorded verdict.
      fleetRow({ job: 'RQ-BOTH', lane: 'codex', state: 'MERGED', ts: '2026-10-25T23:00:00.000Z' }),
      // A job killed, relaunched and merged: the later merge stands.
      { event: 'launch', job: 'RQ-RELAUNCH', repo: 'ashlrai/phantom', lane: 'codex', ts: '2026-10-25T19:00:00.000Z' },
      fleetRow({ job: 'RQ-RELAUNCH', lane: 'codex', state: 'MERGED', ts: '2026-10-25T23:00:00.000Z' }),
    ]);
    await writeTerminationJournals({
      stops: [
        { at: '2026-10-25T20:30:00Z', id: 'RQ-RELAUNCH', pids: [21], outcome: 'stopped', by: 'stuck-jobs' },
        { at: '2026-10-25T23:30:00Z', id: 'RQ-BOTH', pids: [22], outcome: 'stopped', by: 'stuck-jobs' },
      ],
    });
    await ensureNightlyInputs({ runsDir, nowMs: NOW, cloudTasks: () => [], devinTasks: () => [] });
    const jobs = await readJobsInput();
    expect(jobs.map((job) => [job.id, job.status])).toEqual(expect.arrayContaining([
      ['RQ-BOTH', 'succeeded'],
      ['RQ-RELAUNCH', 'succeeded'],
    ]));
  });

  it('emits no job for a kill the retained ledger cannot attribute', async () => {
    await writeLedger([fleetRow()]);
    await writeTerminationJournals({
      ghosts: [{ at: '2026-10-25T23:30:00Z', job: 'RQ-GHOST', action: 'ghost-closed' }],
    });
    await ensureNightlyInputs({ runsDir, nowMs: NOW, cloudTasks: () => [], devinTasks: () => [] });
    // The synthesized row carries no repo and the job has no ledger rows to
    // prove one — unknown stays unknown, never fabricated.
    expect((await readJobsInput()).map((job) => job.id)).toEqual(['RQ-TEST-1']);
  });
});
