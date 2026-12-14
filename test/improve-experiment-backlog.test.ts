/**
 * improve.experiment-backlog — the improve.experiment.v1 journal's
 * recurring adverse evidence and store health folded into
 * self-improvement backlog items. Hermetic: every test works inside a
 * mkdtemp dir and builds journals through the real
 * registerExperiment/advanceExperiment writers, so the digest chain
 * is genuine; nothing touches the real home.
 */
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { discoverBacklog } from '../src/core/improve/discover.js';
import {
  EXPERIMENT_STALLED_MS,
  classifyExperimentTransition,
  experimentBacklogItems,
  foldExperimentArmProgress,
  foldExperimentRows,
  foldExperimentStampLabels,
  foldLiveExposureExperiments,
  foldLiveExposurePolicyDocs,
  foldStalledExperiments,
} from '../src/core/improve/experiment-backlog.js';
import type { RouterOutcome } from '../src/core/router/outcomes.js';
import {
  putPolicyDocument,
  readPolicyDocumentStore,
} from '../src/core/improve/policy-documents.js';
import {
  EXPERIMENT_SCHEMA,
  activePolicyPath,
  advanceExperiment,
  experimentJournalPath,
  readExperimentJournal,
  registerExperiment,
  writeActivePolicy,
  type ExperimentEvent,
} from '../src/core/improve/experiments.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

let home: string;
let saved: { HOME?: string; ASHLR_HOME?: string };
beforeEach(() => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME };
  delete process.env.ASHLR_HOME;
  home = realpathSync(mkdtempSync(join(tmpdir(), 'improve-exp-backlog-')));
  process.env.HOME = home;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  rmSync(home, { recursive: true, force: true });
});

const NOW = new Date('2026-12-03T12:00:00Z');
const NOW_MS = NOW.getTime();
const REPO = 'ashlrai/phantom';
const iso = (ms: number): string => new Date(ms).toISOString();
const daysAgo = (days: number, hours = 0): string => iso(NOW_MS - days * 86_400_000 + hours * 3_600_000);

const H = (c: string) => c.repeat(40).slice(0, 40);
const D = (c: string) => c.repeat(64).slice(0, 64);

type Kind = 'routing' | 'prompt' | 'skill' | 'loop';

function record(id: string, kind: Kind = 'routing'): Record<string, unknown> {
  return {
    schema: EXPERIMENT_SCHEMA,
    id,
    ownerScope: 'phantom-fleet',
    dataClass: 'public',
    kind,
    state: 'proposed',
    base: { headSha: H('a'), policyDigest: D('1') },
    candidate: { headSha: H('b'), policyDigest: D('2'), author: 'candidate-writer' },
    eval: { datasetDigest: null, verifierDigest: null, reportId: null },
    metric: { name: 'merge-rate', direction: 'increase', predictedDelta: 0.05 },
    allocation: { candidatePermille: 0, holdoutPermille: 100, minCompletedPerArm: 40, canaryPermille: 50, expandedPermille: 900 },
    outcome: { observedDelta: null, reason: null },
  };
}

const EVAL_BIND = { datasetDigest: D('3'), verifierDigest: D('4'), reportId: 'passk-report-1' };
const RECEIPT = {
  reportId: 'passk-report-1',
  datasetDigest: D('3'),
  verifierDigest: D('4'),
  headSha: H('b'),
  verifier: 'evaluator-agent',
  verdict: 'improved' as const,
};
const SHADOW_OK = { windowComplete: true, guardrailBreaches: 0, observedDelta: 0.02 };
const CANARY_OK = {
  windowComplete: true,
  guardrailBreaches: 0,
  completedPerArm: { candidate: 40, control: 41 },
  observedDelta: 0.06,
};

/** record() with a small per-arm floor so fixture cohorts can reach it. */
function lowFloorRecord(id: string, kind: Kind = 'routing', floor = 2): Record<string, unknown> {
  const rec = record(id, kind);
  (rec['allocation'] as Record<string, unknown>)['minCompletedPerArm'] = floor;
  return rec;
}

const JOBS_TS = '2026-12-01T00:00:00Z';
/**
 * Claim+finish row pairs per arm — the jobs.jsonl shape
 * readRouterOutcomes folds into per-job outcomes. `completed` of each
 * arm's `jobs` get a finish row carrying exit_code (a terminal
 * verdict); the rest stay claimed with no verdict.
 */
function armJobLines(id: string, arms: Record<string, { jobs: number; completed: number }>): string[] {
  const rows: string[] = [];
  for (const [arm, spec] of Object.entries(arms)) {
    for (let i = 0; i < spec.jobs; i++) {
      const job = `job-${id}-${arm}-${i}`;
      rows.push(JSON.stringify({ event: 'claim', job, lane: 'codex', ab: id, arm, ts: JOBS_TS }));
      if (i < spec.completed) {
        rows.push(JSON.stringify({ event: 'finish', job, lane: 'codex', ab: id, arm, exit_code: 0, outcome: 'MERGED', ts: JOBS_TS }));
      }
    }
  }
  return rows;
}

function writeJobsFile(path: string, lines: readonly string[]): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${lines.join('\n')}\n`);
  return path;
}

/** jobs.jsonl under <runsDir>/metrics — the layout both the stamp tail read and the outcome fold resolve. */
function writeArmJobs(runsDir: string, id: string, arms: Record<string, { jobs: number; completed: number }>): string {
  return writeJobsFile(join(runsDir, 'metrics', 'jobs.jsonl'), armJobLines(id, arms));
}

interface Journal {
  dir: string;
  journalPath: string;
  pointerPath: string;
}
/** A journal inside the per-test home so afterEach cleans it. */
function journal(): Journal {
  const dir = mkdtempSync(join(home, 'j-'));
  return { dir, journalPath: experimentJournalPath(dir), pointerPath: activePolicyPath(dir) };
}

interface Step { at: string; event: ExperimentEvent }
const step = (at: string, event: ExperimentEvent): Step => ({ at, event });
const bindEval = (at: string): Step => step(at, { type: 'begin-evaluation', ...EVAL_BIND });
const recordEval = (at: string): Step => step(at, { type: 'record-eval', receipt: RECEIPT });
const openCanary = (at: string): Step => step(at, { type: 'open-canary', observation: SHADOW_OK });
const expand = (at: string): Step => step(at, { type: 'expand', outcome: CANARY_OK });
const failEval = (at: string, reason = 'verifier-died'): Step => step(at, { type: 'fail-eval', reason });
const fail = (at: string, reason = 'operator-stop'): Step => step(at, { type: 'fail', reason });
const contain = (at: string, reason = 'guardrail-breach'): Step => step(at, { type: 'contain', reason });
const close = (at: string, reason = 'policy-retired'): Step => step(at, { type: 'close', reason });

/**
 * Register one experiment at `registerAt`, then apply each step through
 * the real guarded writer. Every step must be accepted — a refused
 * transition fails the test loudly rather than folding guessed rows.
 */
function drive(j: Journal, id: string, kind: Kind, registerAt: string, steps: Step[], rec?: Record<string, unknown>): void {
  const reg = registerExperiment(j.journalPath, rec ?? record(id, kind), { now: () => registerAt });
  expect(reg.ok).toBe(true);
  for (const s of steps) {
    const r = advanceExperiment(j.journalPath, id, s.event, { now: () => s.at });
    expect(r.ok).toBe(true);
  }
}

/** Convenience: register + walk proposed → evaluating → failed. */
const failAt = (j: Journal, id: string, kind: Kind, evalAt: string, failAtMs: string, reason = 'verifier-died'): void => {
  drive(j, id, kind, evalAt, [bindEval(evalAt), failEval(failAtMs, reason)]);
};

describe('classifyExperimentTransition', () => {
  it('classifies live exits, pre-live adverse landings and neutral progression disjointly', () => {
    expect(classifyExperimentTransition({ from: 'canary', to: 'contained' })).toBe('live-withdrawn');
    expect(classifyExperimentTransition({ from: 'canary', to: 'closed' })).toBe('live-withdrawn');
    expect(classifyExperimentTransition({ from: 'canary', to: 'failed' })).toBe('live-withdrawn');
    expect(classifyExperimentTransition({ from: 'expanded', to: 'contained' })).toBe('live-withdrawn');
    expect(classifyExperimentTransition({ from: 'expanded', to: 'closed' })).toBe('live-withdrawn');
    expect(classifyExperimentTransition({ from: 'expanded', to: 'failed' })).toBe('live-withdrawn');
    // canary → expanded is the success progression, never adverse.
    expect(classifyExperimentTransition({ from: 'canary', to: 'expanded' })).toBeNull();
    expect(classifyExperimentTransition({ from: 'expanded', to: 'expanded' })).toBeNull();
    expect(classifyExperimentTransition({ from: 'shadow', to: 'contained' })).toBe('contained');
    expect(classifyExperimentTransition({ from: 'evaluating', to: 'contained' })).toBe('contained');
    expect(classifyExperimentTransition({ from: 'contained', to: 'failed' })).toBe('failed');
    expect(classifyExperimentTransition({ from: 'proposed', to: 'failed' })).toBe('failed');
    expect(classifyExperimentTransition({ from: 'evaluating', to: 'failed' })).toBe('failed');
    // Neutral: registrations, eval bindings, verdicts, grants, expansions, pre-live closes.
    expect(classifyExperimentTransition({ from: null, to: 'proposed' })).toBeNull();
    expect(classifyExperimentTransition({ from: 'proposed', to: 'evaluating' })).toBeNull();
    expect(classifyExperimentTransition({ from: 'evaluating', to: 'shadow' })).toBeNull();
    expect(classifyExperimentTransition({ from: 'shadow', to: 'canary' })).toBeNull();
    expect(classifyExperimentTransition({ from: 'evaluating', to: 'closed' })).toBeNull();
    expect(classifyExperimentTransition({ from: 'shadow', to: 'closed' })).toBeNull();
    expect(classifyExperimentTransition({ from: 'contained', to: 'closed' })).toBeNull();
  });
});

describe('foldExperimentRows / foldStalledExperiments', () => {
  it('folds adverse transitions into (outcome, kind) cells inside the window only', () => {
    const j = journal();
    // Three pre-live eval failures on routing across three days.
    failAt(j, 'exp-fail-1', 'routing', daysAgo(1), daysAgo(1, 2));
    failAt(j, 'exp-fail-2', 'routing', daysAgo(2), daysAgo(2, 2));
    drive(j, 'exp-fail-3', 'routing', daysAgo(4), [bindEval(daysAgo(4)), fail(daysAgo(4, 2), 'operator-stop')]);
    // One failure outside the window — never counts.
    failAt(j, 'exp-fail-old', 'routing', daysAgo(9), daysAgo(9, 2), 'old');
    // Two prompt failures — under the row bar.
    failAt(j, 'exp-fail-p1', 'prompt', daysAgo(1), daysAgo(1, 3), 'x');
    failAt(j, 'exp-fail-p2', 'prompt', daysAgo(2), daysAgo(2, 3), 'x');
    const read = readExperimentJournal(j.journalPath);
    expect(read.state).toBe('read');
    if (read.state !== 'read') return;
    const fold = foldExperimentRows(read.rows, NOW_MS);
    const failedRouting = fold.get('failed routing');
    expect(failedRouting?.track.rows).toBe(3);
    expect(failedRouting?.track.days.size).toBe(3);
    expect(failedRouting?.track.ids.size).toBe(3);
    expect(fold.get('failed prompt')?.track.rows).toBe(2);
    expect(fold.has('live-withdrawn routing')).toBe(false);
    expect(fold.has('contained routing')).toBe(false);
  });

  it('detects stalled non-terminal experiments and ignores live, contained and fresh ones', () => {
    const j = journal();
    // Stalled: evaluating for 10 days, proposed for 11, canary for 9.
    drive(j, 'exp-stall-eval', 'routing', daysAgo(10), [bindEval(daysAgo(10))]);
    const regOnly = registerExperiment(j.journalPath, record('exp-stall-registered', 'prompt'), { now: () => daysAgo(11) });
    expect(regOnly.ok).toBe(true);
    drive(j, 'exp-stall-canary', 'skill', daysAgo(9), [
      bindEval(daysAgo(9)), recordEval(daysAgo(9, 1)), openCanary(daysAgo(9, 2)),
    ]);
    // Not stalled: expanded is the deployed goal state even when old.
    drive(j, 'exp-live-expanded', 'loop', daysAgo(20), [
      bindEval(daysAgo(20)), recordEval(daysAgo(19)), openCanary(daysAgo(18)), expand(daysAgo(17)),
    ]);
    // Not stalled: contained already surfaced through its event cell.
    drive(j, 'exp-contained', 'routing', daysAgo(12), [
      bindEval(daysAgo(12)), recordEval(daysAgo(11)), contain(daysAgo(10)),
    ]);
    // Not stalled: fresh evaluating.
    drive(j, 'exp-fresh', 'routing', daysAgo(1), [bindEval(daysAgo(1))]);
    const read = readExperimentJournal(j.journalPath);
    expect(read.state).toBe('read');
    if (read.state !== 'read') return;
    const stalled = foldStalledExperiments(read.rows, NOW_MS);
    const ids = stalled.map((s) => s.id).sort();
    expect(ids).toEqual(['exp-stall-canary', 'exp-stall-eval', 'exp-stall-registered']);
    expect(stalled.find((s) => s.id === 'exp-stall-eval')?.state).toBe('evaluating');
    expect(stalled.find((s) => s.id === 'exp-stall-registered')?.state).toBe('proposed');
    expect(stalled.find((s) => s.id === 'exp-stall-canary')?.state).toBe('canary');
    // Oldest quiet first.
    expect(stalled[0]!.id).toBe('exp-stall-registered');
    // Sanity: the bound is the documented week.
    expect(EXPERIMENT_STALLED_MS).toBe(7 * 86_400_000);
  });

  it('counts a withdrawn live experiment once — post-live bookkeeping is not a pre-live failure', () => {
    const j = journal();
    // expanded → contained → failed: the containment is the
    // live-withdrawn row; the later fail is bookkeeping of the same
    // demise and must not inflate the pre-live 'failed' cell.
    drive(j, 'exp-postlive', 'routing', daysAgo(3), [
      bindEval(daysAgo(3)), recordEval(daysAgo(3, 1)), openCanary(daysAgo(3, 2)), expand(daysAgo(3, 3)),
      contain(daysAgo(2)), fail(daysAgo(1), 'post-mortem'),
    ]);
    const read = readExperimentJournal(j.journalPath);
    expect(read.state).toBe('read');
    if (read.state !== 'read') return;
    const fold = foldExperimentRows(read.rows, NOW_MS);
    expect(fold.get('live-withdrawn routing')?.track.rows).toBe(1);
    expect(fold.has('failed routing')).toBe(false);
    expect(fold.has('contained routing')).toBe(false);
  });
});

describe('foldExperimentStampLabels', () => {
  it('counts distinct job ids per live experiment and ignores everything else', () => {
    const liveIds = new Set(['exp-a', 'exp-b']);
    const text = [
      JSON.stringify({ job: 'job-1', event: 'claim', ab: 'exp-a', arm: 'candidate' }),
      JSON.stringify({ job: 'job-1', event: 'finish', ab: 'exp-a', arm: 'candidate' }),
      JSON.stringify({ job_id: 'job-2', event: 'claim', ab: 'exp-b', arm: 'control' }),
      JSON.stringify({ job: 'job-3', event: 'claim', ab: 'exp-a' }),
      // Not a live experiment — ignored even though it is tag-shaped.
      JSON.stringify({ job: 'job-4', event: 'claim', ab: 'exp-other', arm: 'candidate' }),
      // Fails the outcome fold's JOB_TAG bound — invisible to experiment-arms too.
      JSON.stringify({ job: 'job-5', event: 'claim', ab: `exp-${'x'.repeat(80)}`, arm: 'candidate' }),
      // Live label but no resolvable job id.
      JSON.stringify({ event: 'claim', ab: 'exp-a', arm: 'candidate' }),
      JSON.stringify({ job: 'job-6', event: 'claim' }),
      '{"job":"job-7","ab":"exp-b","arm":"candidate"',
      'not json',
      '',
    ].join('\n');
    const fold = foldExperimentStampLabels(text, liveIds);
    expect(fold.labeledRows).toBe(5);
    expect(fold.rowsWithoutJobId).toBe(1);
    expect(fold.jobsByExperiment.get('exp-a')?.size).toBe(2);
    expect(fold.jobsByExperiment.get('exp-a')?.has('job-1')).toBe(true);
    expect(fold.jobsByExperiment.get('exp-a')?.has('job-3')).toBe(true);
    expect(fold.jobsByExperiment.get('exp-b')?.size).toBe(1);
    expect(fold.jobsByExperiment.get('exp-b')?.has('job-2')).toBe(true);
    expect(fold.jobsByExperiment.has('exp-other')).toBe(false);
  });

  it('returns an empty fold for empty or unlabeled text', () => {
    const fold = foldExperimentStampLabels('', new Set(['exp-a']));
    expect(fold.labeledRows).toBe(0);
    expect(fold.rowsWithoutJobId).toBe(0);
    expect(fold.jobsByExperiment.size).toBe(0);
    expect(fold.armAnomalies.size).toBe(0);
  });

  it('tallies arm-label anomalies per live experiment and ignores clean or foreign rows', () => {
    const liveIds = new Set(['exp-a', 'exp-b']);
    const text = [
      // Clean stamped vocabulary — no anomaly.
      JSON.stringify({ job: 'job-1', event: 'claim', ab: 'exp-a', arm: 'candidate' }),
      JSON.stringify({ job: 'job-2', event: 'claim', ab: 'exp-b', arm: 'control' }),
      // exp-a: one row with no arm attribute at all, one empty, one non-string.
      JSON.stringify({ job: 'job-3', event: 'claim', ab: 'exp-a' }),
      JSON.stringify({ job: 'job-4', event: 'claim', ab: 'exp-a', arm: '  ' }),
      JSON.stringify({ job: 'job-5', event: 'claim', ab: 'exp-a', arm: 7 }),
      // exp-b: two rows carrying the same foreign arm value, one a different one.
      JSON.stringify({ job: 'job-6', event: 'claim', ab: 'exp-b', arm: 'variant-b' }),
      JSON.stringify({ job: 'job-7', event: 'finish', ab: 'exp-b', arm: 'variant-b' }),
      JSON.stringify({ job: 'job-8', event: 'claim', ab: 'exp-b', arm: 'none' }),
      // Foreign experiment id — its drifted arm is not this feed's evidence.
      JSON.stringify({ job: 'job-9', event: 'claim', ab: 'exp-other', arm: 'bogus' }),
      // Live id past the JOB_TAG bound never reaches the fold at all.
      JSON.stringify({ job: 'job-10', event: 'claim', ab: `exp-${'x'.repeat(80)}`, arm: 'bogus' }),
      '',
    ].join('\n');
    const fold = foldExperimentStampLabels(text, liveIds);
    expect(fold.labeledRows).toBe(8);
    const a = fold.armAnomalies.get('exp-a');
    expect(a).toBeDefined();
    expect(a!.missing).toBe(3);
    expect(a!.unexpected).toBe(0);
    expect(a!.values).toEqual([]);
    const b = fold.armAnomalies.get('exp-b');
    expect(b).toBeDefined();
    expect(b!.missing).toBe(0);
    expect(b!.unexpected).toBe(3);
    expect(b!.values).toEqual([
      { value: 'variant-b', rows: 2 },
      { value: 'none', rows: 1 },
    ]);
    expect(fold.armAnomalies.has('exp-other')).toBe(false);
    // The allocation fold is unchanged: anomalies are label evidence,
    // not a reason to drop the stamped-job count.
    expect(fold.jobsByExperiment.get('exp-a')?.size).toBe(4);
    expect(fold.jobsByExperiment.get('exp-b')?.size).toBe(4);
  });
});

describe('foldLiveExposurePolicyDocs', () => {
  const liveAt = (id: string, digest: string) => [{
    id, state: 'canary' as const, kind: 'routing' as const, permille: 50,
    candidatePolicyDigest: digest, lastMs: NOW_MS,
  }];

  it('resolves stored and missing candidate digests against a read store', () => {
    const put = putPolicyDocument({
      schema: 'improve.policy-document.v1',
      kind: 'routing',
      surface: 'lane-weights',
      revision: 'rev-1',
      content: { lanes: { fast: { weight: 2 } } },
    }, { dir: home });
    expect(put.ok).toBe(true);
    if (!put.ok) return;
    const store = readPolicyDocumentStore({ dir: home });
    expect(store.state).toBe('read');
    const docs = foldLiveExposurePolicyDocs(
      [...liveAt('exp-stored', put.digest), ...liveAt('exp-missing', D('2'))],
      store,
    );
    expect(docs.store).toBe('read');
    expect(docs.corrupt).toBe(0);
    expect(docs.candidate.get('exp-stored')).toBe('stored');
    expect(docs.candidate.get('exp-missing')).toBe('missing');
  });

  it('treats an absent store as provably empty and an unreadable one as unknown', () => {
    const live = liveAt('exp-x', D('2'));
    const absent = foldLiveExposurePolicyDocs(live, { state: 'missing', path: 'p', entries: [], corrupt: 0 });
    expect(absent.store).toBe('missing');
    expect(absent.candidate.get('exp-x')).toBe('missing');
    const broken = foldLiveExposurePolicyDocs(live, { state: 'unreadable', path: 'p', entries: [], corrupt: 0 });
    expect(broken.store).toBe('unreadable');
    expect(broken.candidate.get('exp-x')).toBe('unknown');
    const huge = foldLiveExposurePolicyDocs(live, { state: 'too-large', path: 'p', entries: [], corrupt: 0 });
    expect(huge.candidate.get('exp-x')).toBe('unknown');
  });
});

describe('foldExperimentArmProgress', () => {
  const outcome = (over: Record<string, unknown>): RouterOutcome =>
    ({ ab: null, arm: null, exit_code: null, task_outcome: null, merged: null, ...over }) as RouterOutcome;

  it('counts per-arm jobs and terminal verdicts against the recorded floor', () => {
    const floors = new Map([['exp-a', 2], ['exp-b', 5]]);
    const outcomes = [
      // exp-a candidate: two finished jobs — both completed.
      outcome({ ab: 'exp-a', arm: 'candidate', exit_code: 0 }),
      outcome({ ab: 'exp-a', arm: 'candidate', merged: true }),
      // exp-a control: one finished, one still open — one completed.
      outcome({ ab: 'exp-a', arm: 'control', task_outcome: 'done' }),
      outcome({ ab: 'exp-a', arm: 'control' }),
      // exp-a labeled row with a foreign arm — 'other', never an arm.
      outcome({ ab: 'exp-a', arm: 'treatment', exit_code: 0 }),
      outcome({ ab: 'exp-a', arm: null, exit_code: 0 }),
      // exp-b: labeled but every arm unfinished.
      outcome({ ab: 'exp-b', arm: 'candidate' }),
      outcome({ ab: 'exp-b', arm: 'control' }),
      // Unlabeled and non-live labels contribute nothing.
      outcome({ ab: null, arm: 'candidate', exit_code: 0 }),
      outcome({ ab: 'exp-gone', arm: 'candidate', exit_code: 0 }),
    ];
    const fold = foldExperimentArmProgress(outcomes, floors);
    const a = fold.get('exp-a');
    expect(a).toBeDefined();
    expect(a!.labeled).toBe(6);
    expect(a!.candidate).toEqual({ jobs: 2, completed: 2 });
    expect(a!.control).toEqual({ jobs: 2, completed: 1 });
    expect(a!.other).toBe(2);
    expect(a!.floor).toBe(2);
    const b = fold.get('exp-b');
    expect(b!.labeled).toBe(2);
    expect(b!.candidate).toEqual({ jobs: 1, completed: 0 });
    expect(b!.control).toEqual({ jobs: 1, completed: 0 });
    expect(b!.floor).toBe(5);
    expect(fold.has('exp-gone')).toBe(false);
  });

  it('returns an empty fold when nothing labeled matches a live floor', () => {
    const fold = foldExperimentArmProgress(
      [outcome({ ab: 'exp-a', arm: 'candidate', exit_code: 0 })],
      new Map([['exp-b', 3]]),
    );
    expect(fold.size).toBe(0);
    expect(foldExperimentArmProgress([], new Map([['exp-a', 1]])).size).toBe(0);
  });
});

describe('experimentBacklogItems', () => {
  it('emits recurring pre-live failures per kind at the bar', async () => {
    const j = journal();
    failAt(j, 'exp-fail-1', 'routing', daysAgo(1), daysAgo(1, 2));
    failAt(j, 'exp-fail-2', 'routing', daysAgo(2), daysAgo(2, 2));
    failAt(j, 'exp-fail-3', 'routing', daysAgo(4), daysAgo(4, 2));
    const items = await experimentBacklogItems({ repo: REPO, journalPath: j.journalPath, pointerPath: j.pointerPath, now: NOW });
    const failed = items.filter((i) => i.id.startsWith('improve-exp-failed-'));
    expect(failed).toHaveLength(1);
    expect(failed[0]!.priority).toBe(3);
    expect(failed[0]!.prompt).toContain('routing policy');
    expect(failed[0]!.prompt).toContain('3 adverse transition(s)');
    expect(items.every((i) => validBacklogItem(i) !== null)).toBe(true);
  });

  it('emits contained cells for pre-live safety exits', async () => {
    const j = journal();
    for (const [i, day] of [1, 2, 4].entries()) {
      drive(j, `exp-contain-${i}`, 'skill', daysAgo(day), [
        bindEval(daysAgo(day)), recordEval(daysAgo(day, 1)), contain(daysAgo(day, 2)),
      ]);
    }
    const items = await experimentBacklogItems({ repo: REPO, journalPath: j.journalPath, pointerPath: j.pointerPath, now: NOW });
    const contained = items.filter((i) => i.id.startsWith('improve-exp-contained-'));
    expect(contained).toHaveLength(1);
    expect(contained[0]!.priority).toBe(3);
    expect(contained[0]!.prompt).toContain('learned-skill policy');
    expect(contained[0]!.prompt).toContain('3 adverse transition(s)');
  });

  it('emits live-withdrawn at priority 2 when live exposure ends repeatedly', async () => {
    const j = journal();
    // Two canaries contained + one expanded closed, across days.
    drive(j, 'exp-canary-1', 'prompt', daysAgo(3), [
      bindEval(daysAgo(3)), recordEval(daysAgo(3, 1)), openCanary(daysAgo(3, 2)), contain(daysAgo(3, 3)),
    ]);
    drive(j, 'exp-canary-2', 'prompt', daysAgo(2), [
      bindEval(daysAgo(2)), recordEval(daysAgo(2, 1)), openCanary(daysAgo(2, 2)), contain(daysAgo(2, 3)),
    ]);
    drive(j, 'exp-expanded-close', 'prompt', daysAgo(6), [
      bindEval(daysAgo(6)), recordEval(daysAgo(6, 1)), openCanary(daysAgo(6, 2)), expand(daysAgo(6, 3)), close(daysAgo(1)),
    ]);
    // Control: a canary that expanded and stayed live folds nothing.
    drive(j, 'exp-expanded-live', 'prompt', daysAgo(5), [
      bindEval(daysAgo(5)), recordEval(daysAgo(5, 1)), openCanary(daysAgo(5, 2)), expand(daysAgo(5, 3)),
    ]);
    const items = await experimentBacklogItems({ repo: REPO, journalPath: j.journalPath, pointerPath: j.pointerPath, now: NOW });
    const withdrawn = items.filter((i) => i.id.startsWith('improve-exp-live-withdrawn-'));
    expect(withdrawn).toHaveLength(1);
    expect(withdrawn[0]!.priority).toBe(2);
    expect(withdrawn[0]!.prompt).toContain('live candidate exposure ended');
    // The canary→expanded success progression folded nothing, and no
    // pre-live cells fired for this journal.
    expect(items.filter((i) => i.id.startsWith('improve-exp-failed-'))).toHaveLength(0);
    expect(items.filter((i) => i.id.startsWith('improve-exp-contained-'))).toHaveLength(0);
  });

  it('emits the stalled item for quiet non-terminal experiments', async () => {
    const j = journal();
    registerExperiment(j.journalPath, record('exp-old-proposed', 'skill'), { now: () => daysAgo(12) });
    drive(j, 'exp-old-eval', 'loop', daysAgo(9), [bindEval(daysAgo(9))]);
    // A fresh experiment does not stall.
    drive(j, 'exp-fresh', 'routing', daysAgo(1), [bindEval(daysAgo(1))]);
    const items = await experimentBacklogItems({ repo: REPO, journalPath: j.journalPath, pointerPath: j.pointerPath, now: NOW });
    const stalled = items.filter((i) => i.id.startsWith('improve-exp-stalled-'));
    expect(stalled).toHaveLength(1);
    expect(stalled[0]!.priority).toBe(3);
    expect(stalled[0]!.prompt).toContain('2 experiment(s) stalled');
    expect(stalled[0]!.prompt).toContain('exp-old-proposed');
    expect(stalled[0]!.prompt).toContain('exp-old-eval');
    expect(stalled[0]!.prompt).not.toContain('exp-fresh');
  });

  it('emits the journal-health item and nothing else on an unverifiable journal', async () => {
    const j = journal();
    mkdirSync(j.dir, { recursive: true });
    writeFileSync(j.journalPath, '{"schema":"improve.experiment-journal.v1","v":1,"seq":1,"bogus":true}\n');
    const items = await experimentBacklogItems({ repo: REPO, journalPath: j.journalPath, pointerPath: j.pointerPath, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toMatch(/^improve-exp-journal-[0-9a-f]{16}$/);
    expect(items[0]!.priority).toBe(2);
    expect(items[0]!.prompt).toContain('cannot be read as a verified chain');
    expect(items[0]!.prompt).toContain('corrupt');
  });

  it('emits the pointer-health item when the pointer cannot verify against an intact journal', async () => {
    const j = journal();
    drive(j, 'exp-live', 'routing', daysAgo(1), [bindEval(daysAgo(1))]);
    // A pointer naming an experiment that is not expanded.
    writeFileSync(j.pointerPath, JSON.stringify({
      schema: 'improve.active-policy.v1',
      experimentId: 'exp-live',
      digest: D('9'),
      policyDigest: D('2'),
      activatedAt: daysAgo(1),
      activatedBy: 'operator',
    }));
    const items = await experimentBacklogItems({ repo: REPO, journalPath: j.journalPath, pointerPath: j.pointerPath, now: NOW });
    const policy = items.filter((i) => i.id.startsWith('improve-exp-policy-'));
    expect(policy).toHaveLength(1);
    expect(policy[0]!.priority).toBe(2);
    expect(policy[0]!.prompt).toContain('cannot be verified');
  });

  it('emits the pointer-health item for an orphaned pointer with no journal', async () => {
    const j = journal();
    writeFileSync(j.pointerPath, JSON.stringify({
      schema: 'improve.active-policy.v1',
      experimentId: 'exp-ghost',
      digest: D('9'),
      policyDigest: D('2'),
      activatedAt: daysAgo(1),
      activatedBy: 'operator',
    }));
    const items = await experimentBacklogItems({ repo: REPO, journalPath: j.journalPath, pointerPath: j.pointerPath, now: NOW });
    const policy = items.filter((i) => i.id.startsWith('improve-exp-policy-'));
    expect(policy).toHaveLength(1);
    expect(policy[0]!.prompt).toContain('the journal is absent');
  });

  it('emits the flowing live-exposure item when every live experiment shows stamped jobs', async () => {
    const j = journal();
    // Publish the candidate policy document the experiment's digest pins,
    // so the flowing cell isolates the missing consumer as the only gap.
    const put = putPolicyDocument({
      schema: 'improve.policy-document.v1',
      kind: 'routing',
      surface: 'lane-weights',
      revision: 'rev-1',
      content: { lanes: { fast: { weight: 2 } } },
    }, { dir: j.dir });
    expect(put.ok).toBe(true);
    if (!put.ok) return;
    const rec = record('exp-good', 'routing');
    (rec['candidate'] as Record<string, unknown>)['policyDigest'] = put.digest;
    // Walk one experiment to expanded, then activate it as a different actor.
    drive(j, 'exp-good', 'routing', daysAgo(3), [
      bindEval(daysAgo(3)), recordEval(daysAgo(3, 1)), openCanary(daysAgo(3, 2)), expand(daysAgo(3, 3)),
    ], rec);
    const w = writeActivePolicy(j.pointerPath, j.journalPath, 'exp-good', 'activation-writer', { now: () => daysAgo(1) });
    expect(w.ok).toBe(true);
    // The jobs ledger carries stamped work for the live experiment.
    const jobsPath = join(j.dir, 'jobs.jsonl');
    writeFileSync(jobsPath, [
      JSON.stringify({ job: 'job-a1', event: 'claim', ab: 'exp-good', arm: 'candidate' }),
      JSON.stringify({ job: 'job-a1', event: 'finish', ab: 'exp-good', arm: 'candidate' }),
      JSON.stringify({ job: 'job-b2', event: 'claim', ab: 'exp-good', arm: 'control' }),
      JSON.stringify({ job: 'job-c3', event: 'claim', ab: 'other-experiment', arm: 'candidate' }),
      JSON.stringify({ job: 'job-d4', event: 'claim' }),
      'not json at all',
      '',
    ].join('\n'));
    const items = await experimentBacklogItems({ repo: REPO, journalPath: j.journalPath, pointerPath: j.pointerPath, jobsPath, now: NOW });
    // The pointer verifies, so no pointer-health item; expanded is the
    // deployed goal state, so no stall item either — the live-exposure
    // cell reports flowing measurement into the missing application
    // consumer at priority 3.
    expect(items.filter((i) => i.id.startsWith('improve-exp-policy-'))).toHaveLength(0);
    expect(items.filter((i) => i.id.startsWith('improve-exp-stalled-'))).toHaveLength(0);
    const live = items.filter((i) => i.id.startsWith('improve-exp-live-exposure-'));
    expect(live).toHaveLength(1);
    expect(live[0]!.priority).toBe(3);
    expect(live[0]!.prompt).toContain('exp-good');
    expect(live[0]!.prompt).toContain('900‰');
    expect(live[0]!.prompt).toContain('active-policy pointer names exp-good');
    expect(live[0]!.prompt).toContain('2 stamped job(s)');
    expect(live[0]!.prompt).toContain('no consumer applies the candidate policy');
    expect(live[0]!.prompt).toContain('measurement are flowing');
    // The stored candidate digest isolates the consumer as the only gap.
    expect(live[0]!.prompt).toContain('1 live candidate policyDigest(s) resolve \'stored\', 0 \'missing\'');
    expect(live[0]!.prompt).toContain('every live candidate policyDigest resolves to a stored improve.policy-document.v1 document');
  });

  it('emits the missing-document live-exposure item when stamped arms resolve no stored policy', async () => {
    const j = journal();
    drive(j, 'exp-nodoc', 'routing', daysAgo(2), [
      bindEval(daysAgo(2)), recordEval(daysAgo(2, 1)), openCanary(daysAgo(2, 2)),
    ]);
    const jobsPath = join(j.dir, 'jobs.jsonl');
    writeFileSync(jobsPath, JSON.stringify({ job: 'job-1', event: 'claim', ab: 'exp-nodoc', arm: 'candidate' }) + '\n');
    const items = await experimentBacklogItems({ repo: REPO, journalPath: j.journalPath, pointerPath: j.pointerPath, jobsPath, now: NOW });
    const live = items.filter((i) => i.id.startsWith('improve-exp-live-exposure-'));
    expect(live).toHaveLength(1);
    expect(live[0]!.priority).toBe(3);
    expect(live[0]!.title).toContain('no stored document');
    expect(live[0]!.title).toContain('1 of 1');
    expect(live[0]!.prompt).toContain('exp-nodoc');
    expect(live[0]!.prompt).toContain('resolve \'missing\'');
    expect(live[0]!.prompt).toContain('policy put');
    expect(live[0]!.prompt).toContain('store file is absent');
    expect(live[0]!.prompt).toContain('permanently vacuous');
  });

  it('names only the missing-digest experiments inside a mixed flowing cell', async () => {
    const j = journal();
    const put = putPolicyDocument({
      schema: 'improve.policy-document.v1',
      kind: 'routing',
      surface: 'lane-weights',
      revision: 'rev-1',
      content: { lanes: { fast: { weight: 2 } } },
    }, { dir: j.dir });
    expect(put.ok).toBe(true);
    if (!put.ok) return;
    const storedRec = record('exp-stored', 'routing');
    (storedRec['candidate'] as Record<string, unknown>)['policyDigest'] = put.digest;
    drive(j, 'exp-stored', 'routing', daysAgo(2), [
      bindEval(daysAgo(2)), recordEval(daysAgo(2, 1)), openCanary(daysAgo(2, 2)),
    ], storedRec);
    drive(j, 'exp-nostore', 'prompt', daysAgo(1), [
      bindEval(daysAgo(1)), recordEval(daysAgo(1, 1)), openCanary(daysAgo(1, 2)),
    ]);
    const jobsPath = join(j.dir, 'jobs.jsonl');
    writeFileSync(jobsPath, [
      JSON.stringify({ job: 'job-1', event: 'claim', ab: 'exp-stored', arm: 'candidate' }),
      JSON.stringify({ job: 'job-2', event: 'claim', ab: 'exp-nostore', arm: 'candidate' }),
      '',
    ].join('\n'));
    const items = await experimentBacklogItems({ repo: REPO, journalPath: j.journalPath, pointerPath: j.pointerPath, jobsPath, now: NOW });
    const live = items.filter((i) => i.id.startsWith('improve-exp-live-exposure-'));
    expect(live).toHaveLength(1);
    expect(live[0]!.title).toContain('no stored document (1 of 2)');
    expect(live[0]!.prompt).toContain('Missing candidate digests: exp-nostore.');
    expect(live[0]!.prompt).toContain('1 live candidate policyDigest(s) resolve \'stored\', 1 \'missing\'');
    expect(live[0]!.prompt).toContain('The other 1 experiment(s) resolve \'stored\'');
  });

  it('keeps the consumer claim with unknown resolution when the store cannot be read', async () => {
    const j = journal();
    drive(j, 'exp-canary-live', 'routing', daysAgo(2), [
      bindEval(daysAgo(2)), recordEval(daysAgo(2, 1)), openCanary(daysAgo(2, 2)),
    ]);
    // A directory where the store file belongs reads 'not-file'.
    mkdirSync(join(j.dir, 'policy-documents.jsonl'));
    const jobsPath = join(j.dir, 'jobs.jsonl');
    writeFileSync(jobsPath, JSON.stringify({ job: 'job-1', event: 'claim', ab: 'exp-canary-live', arm: 'candidate' }) + '\n');
    const items = await experimentBacklogItems({ repo: REPO, journalPath: j.journalPath, pointerPath: j.pointerPath, jobsPath, now: NOW });
    const live = items.filter((i) => i.id.startsWith('improve-exp-live-exposure-'));
    expect(live).toHaveLength(1);
    expect(live[0]!.priority).toBe(3);
    expect(live[0]!.title).toContain('no consumer applies the candidate policy');
    expect(live[0]!.prompt).not.toContain('no stored document');
    expect(live[0]!.prompt).toContain("store returned 'not-file'");
    expect(live[0]!.prompt).toContain('resolve is unknown');
  });

  it('emits no live-exposure item when stamped prompt-kind arms resolve stored and the consumer is landed', async () => {
    const j = journal();
    // A prompt-kind candidate document the experiment's digest pins.
    const put = putPolicyDocument({
      schema: 'improve.policy-document.v1',
      kind: 'prompt',
      surface: 'system-prompt',
      revision: 'rev-1',
      content: { fragment: 'Prefer small diffs.' },
    }, { dir: j.dir });
    expect(put.ok).toBe(true);
    if (!put.ok) return;
    const rec = record('exp-prompt-live', 'prompt');
    (rec['candidate'] as Record<string, unknown>)['policyDigest'] = put.digest;
    drive(j, 'exp-prompt-live', 'prompt', daysAgo(2), [
      bindEval(daysAgo(2)), recordEval(daysAgo(2, 1)), openCanary(daysAgo(2, 2)),
    ], rec);
    const jobsPath = join(j.dir, 'jobs.jsonl');
    writeFileSync(jobsPath, [
      JSON.stringify({ job: 'job-1', event: 'claim', ab: 'exp-prompt-live', arm: 'candidate' }),
      JSON.stringify({ job: 'job-2', event: 'claim', ab: 'exp-prompt-live', arm: 'control' }),
      '',
    ].join('\n'));
    const items = await experimentBacklogItems({ repo: REPO, journalPath: j.journalPath, pointerPath: j.pointerPath, jobsPath, now: NOW });
    // Stamped + stored + 'prompt' has a landed consumer — no gap to file.
    expect(items.filter((i) => i.id.startsWith('improve-exp-live-exposure-'))).toHaveLength(0);
  });

  it('reports the unreadable store for prompt-kind live exposure whose consumer fails closed', async () => {
    const j = journal();
    drive(j, 'exp-prompt-live', 'prompt', daysAgo(2), [
      bindEval(daysAgo(2)), recordEval(daysAgo(2, 1)), openCanary(daysAgo(2, 2)),
    ]);
    // A directory where the store file belongs reads 'not-file'.
    mkdirSync(join(j.dir, 'policy-documents.jsonl'));
    const jobsPath = join(j.dir, 'jobs.jsonl');
    writeFileSync(jobsPath, JSON.stringify({ job: 'job-1', event: 'claim', ab: 'exp-prompt-live', arm: 'candidate' }) + '\n');
    const items = await experimentBacklogItems({ repo: REPO, journalPath: j.journalPath, pointerPath: j.pointerPath, jobsPath, now: NOW });
    const live = items.filter((i) => i.id.startsWith('improve-exp-live-exposure-'));
    expect(live).toHaveLength(1);
    expect(live[0]!.priority).toBe(3);
    expect(live[0]!.title).toContain('did not read');
    expect(live[0]!.prompt).toContain("store returned 'not-file'");
    expect(live[0]!.prompt).toContain('experiment-policy-apply');
    expect(live[0]!.prompt).not.toContain('no consumer applies the candidate policy');
  });

  it('scopes the no-consumer item to kinds without a landed consumer in a mixed flowing cell', async () => {
    const j = journal();
    const put = putPolicyDocument({
      schema: 'improve.policy-document.v1',
      kind: 'routing',
      surface: 'lane-weights',
      revision: 'rev-1',
      content: { lanes: { fast: { weight: 2 } } },
    }, { dir: j.dir });
    expect(put.ok).toBe(true);
    if (!put.ok) return;
    const routingRec = record('exp-route', 'routing');
    (routingRec['candidate'] as Record<string, unknown>)['policyDigest'] = put.digest;
    drive(j, 'exp-route', 'routing', daysAgo(2), [
      bindEval(daysAgo(2)), recordEval(daysAgo(2, 1)), openCanary(daysAgo(2, 2)),
    ], routingRec);
    // The prompt-kind experiment's digest must also resolve 'stored' or
    // the missing-document item fires instead of the consumer one.
    const putPrompt = putPolicyDocument({
      schema: 'improve.policy-document.v1',
      kind: 'prompt',
      surface: 'system-prompt',
      revision: 'rev-1',
      content: { fragment: 'Prefer small diffs.' },
    }, { dir: j.dir });
    expect(putPrompt.ok).toBe(true);
    if (!putPrompt.ok) return;
    const promptRec = record('exp-prompt', 'prompt');
    (promptRec['candidate'] as Record<string, unknown>)['policyDigest'] = putPrompt.digest;
    drive(j, 'exp-prompt', 'prompt', daysAgo(1), [
      bindEval(daysAgo(1)), recordEval(daysAgo(1, 1)), openCanary(daysAgo(1, 2)),
    ], promptRec);
    const jobsPath = join(j.dir, 'jobs.jsonl');
    writeFileSync(jobsPath, [
      JSON.stringify({ job: 'job-1', event: 'claim', ab: 'exp-route', arm: 'candidate' }),
      JSON.stringify({ job: 'job-2', event: 'claim', ab: 'exp-prompt', arm: 'candidate' }),
      '',
    ].join('\n'));
    const items = await experimentBacklogItems({ repo: REPO, journalPath: j.journalPath, pointerPath: j.pointerPath, jobsPath, now: NOW });
    const live = items.filter((i) => i.id.startsWith('improve-exp-live-exposure-'));
    expect(live).toHaveLength(1);
    expect(live[0]!.title).toContain('routing');
    expect(live[0]!.title).toContain('no consumer applies the candidate policy');
    expect(live[0]!.title).toContain('(1 of 2)');
    // Only the routing experiment is named as consumer-less; exp-prompt
    // still appears in the exposure line but never in the unapplied set.
    expect(live[0]!.prompt).toContain('kind(s) (exp-route)');
    expect(live[0]!.prompt).toContain('experiment-policy-apply');
  });

  it('emits the starving live-exposure item when the ledger reads but shows no stamped jobs', async () => {
    const j = journal();
    drive(j, 'exp-canary-live', 'prompt', daysAgo(2), [
      bindEval(daysAgo(2)), recordEval(daysAgo(2, 1)), openCanary(daysAgo(2, 2)),
    ]);
    // A pre-live experiment grants nothing and stays quiet.
    drive(j, 'exp-shadow', 'skill', daysAgo(1), [bindEval(daysAgo(1)), recordEval(daysAgo(1, 1))]);
    // The ledger exists and reads, but no row carries the live id's label.
    const jobsPath = join(j.dir, 'jobs.jsonl');
    writeFileSync(jobsPath, [
      JSON.stringify({ job: 'job-a1', event: 'claim', ab: 'exp-shadow', arm: 'candidate' }),
      JSON.stringify({ job: 'job-b2', event: 'claim' }),
      '',
    ].join('\n'));
    const items = await experimentBacklogItems({ repo: REPO, journalPath: j.journalPath, pointerPath: j.pointerPath, jobsPath, now: NOW });
    const live = items.filter((i) => i.id.startsWith('improve-exp-live-exposure-'));
    expect(live).toHaveLength(1);
    expect(live[0]!.priority).toBe(2);
    expect(live[0]!.title).toContain('no stamped jobs');
    expect(live[0]!.prompt).toContain('exp-canary-live');
    expect(live[0]!.prompt).toContain('prompt policy');
    expect(live[0]!.prompt).toContain('50‰');
    expect(live[0]!.prompt).toContain('canary');
    expect(live[0]!.prompt).toContain('0 stamped job(s)');
    expect(live[0]!.prompt).toContain('starving channel');
    expect(live[0]!.prompt).not.toContain('exp-shadow');
    expect(live[0]!.prompt).not.toContain('active-policy pointer names');
  });

  it('emits the arm-labels item when a live experiment\'s labeled rows carry a foreign or missing arm', async () => {
    const j = journal();
    drive(j, 'exp-canary-live', 'routing', daysAgo(2), [
      bindEval(daysAgo(2)), recordEval(daysAgo(2, 1)), openCanary(daysAgo(2, 2)),
    ]);
    drive(j, 'exp-canary-clean', 'prompt', daysAgo(1), [
      bindEval(daysAgo(1)), recordEval(daysAgo(1, 1)), openCanary(daysAgo(1, 2)),
    ]);
    const jobsPath = join(j.dir, 'jobs.jsonl');
    writeFileSync(jobsPath, [
      // exp-canary-live: stamped work reached the ledger, but two rows
      // lost their arm= attribute and one carries a foreign value.
      JSON.stringify({ job: 'job-a1', event: 'claim', ab: 'exp-canary-live', arm: 'candidate' }),
      JSON.stringify({ job: 'job-a2', event: 'claim', ab: 'exp-canary-live' }),
      JSON.stringify({ job: 'job-a3', event: 'finish', ab: 'exp-canary-live', arm: 'treatment' }),
      // exp-canary-clean: only the stamped vocabulary.
      JSON.stringify({ job: 'job-b1', event: 'claim', ab: 'exp-canary-clean', arm: 'control' }),
      // A non-live experiment's drifted arm is not this feed's evidence.
      JSON.stringify({ job: 'job-c1', event: 'claim', ab: 'exp-gone', arm: 'bogus' }),
      '',
    ].join('\n'));
    const items = await experimentBacklogItems({ repo: REPO, journalPath: j.journalPath, pointerPath: j.pointerPath, jobsPath, now: NOW });
    const anomalies = items.filter((i) => i.id.startsWith('improve-exp-arm-labels-'));
    expect(anomalies).toHaveLength(1);
    expect(anomalies[0]!.priority).toBe(3);
    expect(anomalies[0]!.prompt).toContain('exp-canary-live');
    expect(anomalies[0]!.prompt).toContain('1 with no arm=');
    expect(anomalies[0]!.prompt).toContain("'treatment'×1");
    expect(anomalies[0]!.prompt).toContain('completedPerArm');
    expect(anomalies[0]!.prompt).not.toContain('exp-canary-clean');
    expect(anomalies[0]!.prompt).not.toContain('exp-gone');
    // The live-exposure verdict still emits beside it — the anomaly is
    // a sibling integrity cell, not a replacement.
    const live = items.filter((i) => i.id.startsWith('improve-exp-live-exposure-'));
    expect(live).toHaveLength(1);
    expect(live[0]!.prompt).toContain('3 stamped job(s)');
    expect(items.every((i) => validBacklogItem(i) !== null)).toBe(true);
  });

  it('emits no arm-labels item when every labeled row carries the stamped vocabulary', async () => {
    const j = journal();
    drive(j, 'exp-canary-live', 'routing', daysAgo(2), [
      bindEval(daysAgo(2)), recordEval(daysAgo(2, 1)), openCanary(daysAgo(2, 2)),
    ]);
    const jobsPath = join(j.dir, 'jobs.jsonl');
    writeFileSync(jobsPath, [
      JSON.stringify({ job: 'job-a1', event: 'claim', ab: 'exp-canary-live', arm: 'candidate' }),
      JSON.stringify({ job: 'job-a2', event: 'claim', ab: 'exp-canary-live', arm: 'control' }),
      // Rows for a different live experiment id that is not live.
      JSON.stringify({ job: 'job-b1', event: 'claim', ab: 'exp-retired', arm: 'bogus' }),
      '',
    ].join('\n'));
    const items = await experimentBacklogItems({ repo: REPO, journalPath: j.journalPath, pointerPath: j.pointerPath, jobsPath, now: NOW });
    expect(items.filter((i) => i.id.startsWith('improve-exp-arm-labels-'))).toHaveLength(0);
  });

  it('emits the queue-stamps item when stamped work dispatched without its ab= label reaching jobs.jsonl', async () => {
    const j = journal();
    drive(j, 'exp-live', 'routing', daysAgo(2), [
      bindEval(daysAgo(2)), recordEval(daysAgo(2, 1)), openCanary(daysAgo(2, 2)),
    ]);
    const runsDir = join(j.dir, 'runs');
    const queueDir = join(runsDir, 'queue');
    mkdirSync(queueDir, { recursive: true });
    writeFileSync(join(queueDir, 'router-queue.md'), [
      '- CLAIMED job-good (P1, repo=phantom, ab=exp-live arm=candidate): labeled dispatch',
      '- CLAIMED job-bad (P1, repo=phantom, ab=exp-live arm=control): lost dispatch',
      '- READY job-pend (P1, repo=phantom, ab=exp-live arm=candidate): still queued',
      '- READY job-plain (P1, repo=phantom): unstamped work',
    ].join('\n'));
    writeJobsFile(join(runsDir, 'metrics', 'jobs.jsonl'), [
      // job-good dispatched with the label pair on every row.
      JSON.stringify({ event: 'claim', job: 'job-good', lane: 'codex', ab: 'exp-live', arm: 'candidate', ts: JOBS_TS }),
      JSON.stringify({ event: 'finish', job: 'job-good', lane: 'codex', ab: 'exp-live', arm: 'candidate', exit_code: 0, outcome: 'MERGED', ts: JOBS_TS }),
      // job-bad dispatched with NO row carrying ab= — the plumbing gap.
      JSON.stringify({ event: 'claim', job: 'job-bad', lane: 'codex', ts: JOBS_TS }),
      JSON.stringify({ event: 'finish', job: 'job-bad', lane: 'codex', exit_code: 0, outcome: 'MERGED', ts: JOBS_TS }),
      // job-pend has only a pre-dispatch row — not counted as dispatched.
      JSON.stringify({ event: 'enqueue', job: 'job-pend', lane: 'codex', ab: 'exp-live', arm: 'candidate', ts: JOBS_TS }),
    ]);
    const items = await experimentBacklogItems({ repo: REPO, journalPath: j.journalPath, pointerPath: j.pointerPath, runsDir, now: NOW });
    const stamps = items.filter((i) => i.id.startsWith('improve-exp-queue-stamps-'));
    expect(stamps).toHaveLength(1);
    expect(stamps[0]!.priority).toBe(3);
    expect(stamps[0]!.prompt).toContain('exp-live');
    expect(stamps[0]!.prompt).toContain('1 of 2 dispatched stamped job(s)');
    expect(stamps[0]!.prompt).toContain('unlabeled_dispatched');
    expect(stamps[0]!.prompt).toContain('queueStampCoverageFor');
    expect(items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    // The live-exposure cell still reports flowing beside it — partial
    // label loss is invisible to its labeled-job count, which is why
    // this cell exists.
    const live = items.filter((i) => i.id.startsWith('improve-exp-live-exposure-'));
    expect(live).toHaveLength(1);
    expect(live[0]!.prompt).toContain('flowing');
  });

  it('emits no queue-stamps item when every dispatched stamped job kept its label', async () => {
    const j = journal();
    drive(j, 'exp-live', 'routing', daysAgo(2), [
      bindEval(daysAgo(2)), recordEval(daysAgo(2, 1)), openCanary(daysAgo(2, 2)),
    ]);
    const runsDir = join(j.dir, 'runs');
    const queueDir = join(runsDir, 'queue');
    mkdirSync(queueDir, { recursive: true });
    writeFileSync(join(queueDir, 'router-queue.md'), [
      '- CLAIMED job-good (P1, repo=phantom, ab=exp-live arm=candidate): labeled',
      '- CLAIMED job-bad (P1, repo=phantom, ab=exp-live arm=control): also labeled',
    ].join('\n'));
    writeJobsFile(join(runsDir, 'metrics', 'jobs.jsonl'), [
      JSON.stringify({ event: 'claim', job: 'job-good', lane: 'codex', ab: 'exp-live', arm: 'candidate', ts: JOBS_TS }),
      JSON.stringify({ event: 'claim', job: 'job-bad', lane: 'codex', ab: 'exp-live', arm: 'control', ts: JOBS_TS }),
    ]);
    const items = await experimentBacklogItems({ repo: REPO, journalPath: j.journalPath, pointerPath: j.pointerPath, runsDir, now: NOW });
    expect(items.filter((i) => i.id.startsWith('improve-exp-queue-stamps-'))).toHaveLength(0);
  });

  it('emits no queue-stamps item when the queue file itself cannot be read', async () => {
    const j = journal();
    drive(j, 'exp-live', 'routing', daysAgo(2), [
      bindEval(daysAgo(2)), recordEval(daysAgo(2, 1)), openCanary(daysAgo(2, 2)),
    ]);
    const runsDir = join(j.dir, 'runs');
    // Stamped work in the ledger but no queue file — the join cannot
    // prove coverage, so unknown stays unknown and nothing emits.
    writeJobsFile(join(runsDir, 'metrics', 'jobs.jsonl'), [
      JSON.stringify({ event: 'claim', job: 'job-good', lane: 'codex', ab: 'exp-live', arm: 'candidate', ts: JOBS_TS }),
    ]);
    const items = await experimentBacklogItems({ repo: REPO, journalPath: j.journalPath, pointerPath: j.pointerPath, runsDir, now: NOW });
    expect(items.filter((i) => i.id.startsWith('improve-exp-queue-stamps-'))).toHaveLength(0);
  });

  it('emits the unverifiable live-exposure item when the jobs ledger cannot be read', async () => {
    const j = journal();
    drive(j, 'exp-canary-live', 'routing', daysAgo(2), [
      bindEval(daysAgo(2)), recordEval(daysAgo(2, 1)), openCanary(daysAgo(2, 2)),
    ]);
    // jobsPath points at a file that does not exist — 'missing'.
    const items = await experimentBacklogItems({
      repo: REPO, journalPath: j.journalPath, pointerPath: j.pointerPath,
      jobsPath: join(j.dir, 'no-such-jobs.jsonl'), now: NOW,
    });
    const live = items.filter((i) => i.id.startsWith('improve-exp-live-exposure-'));
    expect(live).toHaveLength(1);
    expect(live[0]!.priority).toBe(2);
    expect(live[0]!.title).toContain('cannot be verified');
    expect(live[0]!.prompt).toContain('exp-canary-live');
    expect(live[0]!.prompt).toContain('could not be read');
    expect(live[0]!.prompt).toContain('is absent');
    expect(live[0]!.prompt).not.toContain('stamped job(s)');
  });

  it('folds live exposure from latest records only — withdrawn or closed experiments drop out', async () => {
    const j = journal();
    // canary → contained: exposure ended, nothing live remains.
    drive(j, 'exp-canary-out', 'routing', daysAgo(3), [
      bindEval(daysAgo(3)), recordEval(daysAgo(3, 1)), openCanary(daysAgo(3, 2)), contain(daysAgo(3, 3)),
    ]);
    // expanded → closed: same.
    drive(j, 'exp-expanded-out', 'loop', daysAgo(4), [
      bindEval(daysAgo(4)), recordEval(daysAgo(4, 1)), openCanary(daysAgo(4, 2)), expand(daysAgo(4, 3)), close(daysAgo(2)),
    ]);
    // A still-live canary alongside them keeps the cell lit. The kind must
    // have a per-job dispatch surface (routing/prompt) for the stamped-work
    // evidence to apply — a skill/loop live experiment reports through the
    // no-job-surface cell instead (covered separately below).
    drive(j, 'exp-canary-in', 'prompt', daysAgo(1), [
      bindEval(daysAgo(1)), recordEval(daysAgo(1, 1)), openCanary(daysAgo(1, 2)),
    ]);
    const read = readExperimentJournal(j.journalPath);
    expect(read.state).toBe('read');
    if (read.state !== 'read') return;
    const live = foldLiveExposureExperiments(read.rows);
    expect(live.map((e) => e.id)).toEqual(['exp-canary-in']);
    expect(live[0]!.state).toBe('canary');
    expect(live[0]!.permille).toBe(50);
    const jobsPath = join(j.dir, 'jobs.jsonl');
    writeFileSync(jobsPath, JSON.stringify({ job: 'job-z9', event: 'claim', ab: 'exp-canary-in', arm: 'candidate' }) + '\n');
    const items = await experimentBacklogItems({ repo: REPO, journalPath: j.journalPath, pointerPath: j.pointerPath, jobsPath, now: NOW });
    const liveItems = items.filter((i) => i.id.startsWith('improve-exp-live-exposure-'));
    expect(liveItems).toHaveLength(1);
    expect(liveItems[0]!.prompt).toContain('exp-canary-in');
    expect(liveItems[0]!.prompt).not.toContain('exp-canary-out');
    expect(liveItems[0]!.prompt).not.toContain('exp-expanded-out');
    expect(liveItems[0]!.prompt).not.toContain('exp-canary-out');
  });

  it('emits the no-job-surface item for live kinds the stamp channel cannot measure', async () => {
    const j = journal();
    drive(j, 'exp-skill-live', 'skill', daysAgo(2), [
      bindEval(daysAgo(2)), recordEval(daysAgo(2, 1)), openCanary(daysAgo(2, 2)),
    ]);
    drive(j, 'exp-loop-live', 'loop', daysAgo(3), [
      bindEval(daysAgo(3)), recordEval(daysAgo(3, 1)), openCanary(daysAgo(3, 2)), expand(daysAgo(3, 3)),
    ]);
    const jobsPath = join(j.dir, 'jobs.jsonl');
    writeFileSync(jobsPath, JSON.stringify({ job: 'job-x', event: 'claim' }) + '\n');
    const items = await experimentBacklogItems({ repo: REPO, journalPath: j.journalPath, pointerPath: j.pointerPath, jobsPath, now: NOW });
    // No measurable (per-job) live experiment remains, so the stamped-work
    // cell stays silent — a zero labeled cohort is structural here, not a
    // starving channel.
    expect(items.filter((i) => i.id.startsWith('improve-exp-live-exposure-'))).toHaveLength(0);
    const noSurface = items.filter((i) => i.id.startsWith('improve-exp-no-job-surface-'));
    expect(noSurface).toHaveLength(1);
    expect(noSurface[0]!.priority).toBe(3);
    expect(noSurface[0]!.title).toContain('no per-job dispatch surface');
    expect(noSurface[0]!.prompt).toContain('exp-skill-live');
    expect(noSurface[0]!.prompt).toContain('exp-loop-live');
    expect(noSurface[0]!.prompt).toContain('EXPERIMENT_PER_JOB_KINDS');
    expect(items.every((i) => validBacklogItem(i) !== null)).toBe(true);
  });

  it('keeps the starving channel and no-job-surface cells distinct for mixed live kinds', async () => {
    const j = journal();
    drive(j, 'exp-prompt-starve', 'prompt', daysAgo(2), [
      bindEval(daysAgo(2)), recordEval(daysAgo(2, 1)), openCanary(daysAgo(2, 2)),
    ]);
    drive(j, 'exp-skill-live', 'skill', daysAgo(1), [
      bindEval(daysAgo(1)), recordEval(daysAgo(1, 1)), openCanary(daysAgo(1, 2)),
    ]);
    const jobsPath = join(j.dir, 'jobs.jsonl');
    writeFileSync(jobsPath, JSON.stringify({ job: 'job-x', event: 'claim' }) + '\n');
    const items = await experimentBacklogItems({ repo: REPO, journalPath: j.journalPath, pointerPath: j.pointerPath, jobsPath, now: NOW });
    // The per-job prompt experiment starves honestly; the skill experiment
    // is reported by its own cell, never folded into the starving verdict.
    const live = items.filter((i) => i.id.startsWith('improve-exp-live-exposure-'));
    expect(live).toHaveLength(1);
    expect(live[0]!.title).toContain('no stamped jobs');
    expect(live[0]!.prompt).toContain('exp-prompt-starve');
    expect(live[0]!.prompt).not.toContain('exp-skill-live');
    const noSurface = items.filter((i) => i.id.startsWith('improve-exp-no-job-surface-'));
    expect(noSurface).toHaveLength(1);
    expect(noSurface[0]!.prompt).toContain('exp-skill-live');
    expect(noSurface[0]!.prompt).not.toContain('exp-prompt-starve');
  });

  it('emits nothing for a missing journal and only for the fleet repository', async () => {
    const j = journal();
    expect(await experimentBacklogItems({ repo: REPO, journalPath: j.journalPath, pointerPath: j.pointerPath, now: NOW })).toEqual([]);
    failAt(j, 'exp-fail-1', 'routing', daysAgo(1), daysAgo(1, 2));
    failAt(j, 'exp-fail-2', 'routing', daysAgo(2), daysAgo(2, 2));
    failAt(j, 'exp-fail-3', 'routing', daysAgo(4), daysAgo(4, 2));
    registerExperiment(j.journalPath, record('exp-stall', 'prompt'), { now: () => daysAgo(12) });
    expect(await experimentBacklogItems({ repo: 'ashlrai/lexicon', journalPath: j.journalPath, pointerPath: j.pointerPath, now: NOW })).toEqual([]);
    expect(await experimentBacklogItems({ repo: '', journalPath: j.journalPath, pointerPath: j.pointerPath, now: NOW })).toEqual([]);
    const items = await experimentBacklogItems({ repo: 'AshlrAI/Phantom', journalPath: j.journalPath, pointerPath: j.pointerPath, now: NOW });
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((i) => i.repo === 'AshlrAI/Phantom')).toBe(true);
  });

  it('derives stable ids so a refresh re-adds nothing', async () => {
    const j = journal();
    failAt(j, 'exp-fail-1', 'routing', daysAgo(1), daysAgo(1, 2));
    failAt(j, 'exp-fail-2', 'routing', daysAgo(2), daysAgo(2, 2));
    failAt(j, 'exp-fail-3', 'routing', daysAgo(4), daysAgo(4, 2));
    registerExperiment(j.journalPath, record('exp-stall', 'prompt'), { now: () => daysAgo(12) });
    const first = await experimentBacklogItems({ repo: REPO, journalPath: j.journalPath, pointerPath: j.pointerPath, now: NOW });
    const second = await experimentBacklogItems({ repo: REPO, journalPath: j.journalPath, pointerPath: j.pointerPath, now: NOW });
    expect(first.length).toBeGreaterThan(0);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
  });

  it('honours the item limit', async () => {
    const j = journal();
    failAt(j, 'exp-fail-1', 'routing', daysAgo(1), daysAgo(1, 2));
    failAt(j, 'exp-fail-2', 'routing', daysAgo(2), daysAgo(2, 2));
    failAt(j, 'exp-fail-3', 'routing', daysAgo(4), daysAgo(4, 2));
    for (const [i, day] of [1, 2, 4].entries()) {
      failAt(j, `exp-fail-p${i}`, 'prompt', daysAgo(day), daysAgo(day, 3), 'x');
    }
    registerExperiment(j.journalPath, record('exp-stall', 'skill'), { now: () => daysAgo(12) });
    const items = await experimentBacklogItems({ repo: REPO, journalPath: j.journalPath, pointerPath: j.pointerPath, now: NOW, limit: 2 });
    expect(items).toHaveLength(2);
  });

  it('appends experiment items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    try {
      const dir = join(home, '.ashlr', 'improve');
      mkdirSync(dir, { recursive: true });
      const j: Journal = { dir, journalPath: experimentJournalPath(dir), pointerPath: activePolicyPath(dir) };
      failAt(j, 'exp-fail-1', 'routing', daysAgo(1), daysAgo(1, 2));
      failAt(j, 'exp-fail-2', 'routing', daysAgo(2), daysAgo(2, 2));
      failAt(j, 'exp-fail-3', 'routing', daysAgo(4), daysAgo(4, 2));
      registerExperiment(j.journalPath, record('exp-stall', 'prompt'), { now: () => daysAgo(12) });
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog(REPO, { gh: greenGh });
      const mine = first.items.filter((i) => i.id.startsWith('improve-exp-'));
      expect(mine.length).toBeGreaterThan(0);
      expect(mine.some((i) => i.id.startsWith('improve-exp-failed-'))).toBe(true);
      expect(mine.some((i) => i.id.startsWith('improve-exp-stalled-'))).toBe(true);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(mine)).toBe(mine.length);
      const second = await discoverBacklog(REPO, { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('improve-exp-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('improve-exp-'))).toHaveLength(mine.length);
    } finally {
      vi.useRealTimers();
    }
  });

  it('emits the arm-floor item when a canary cohort reaches the per-arm completion floor', async () => {
    const j = journal();
    drive(j, 'exp-floor-1', 'routing', daysAgo(2), [
      bindEval(daysAgo(2)), recordEval(daysAgo(2, 1)), openCanary(daysAgo(2, 2)),
    ], lowFloorRecord('exp-floor-1', 'routing', 2));
    // jobs.jsonl sits under <runsDir>/metrics — jobsPath alone implies
    // the runs dir for the outcome fold, no runsDir override needed.
    const runsDir = join(j.dir, 'runs');
    const jobsPath = writeArmJobs(runsDir, 'exp-floor-1', {
      candidate: { jobs: 2, completed: 2 },
      control: { jobs: 2, completed: 2 },
    });
    const items = await experimentBacklogItems({ repo: REPO, journalPath: j.journalPath, pointerPath: j.pointerPath, jobsPath, now: NOW });
    const floor = items.filter((i) => i.id.startsWith('improve-exp-arm-floor-'));
    expect(floor).toHaveLength(1);
    expect(floor[0]!.priority).toBe(3);
    expect(floor[0]!.prompt).toContain('exp-floor-1');
    expect(floor[0]!.prompt).toContain('candidate 2/2 completed of 2 job(s)');
    expect(floor[0]!.prompt).toContain('control 2/2 completed of 2 job(s)');
    expect(floor[0]!.prompt).toContain('minCompletedPerArm');
    expect(floor[0]!.prompt).toContain('observedDelta');
    expect(floor[0]!.prompt).toContain('experiment observe');
    expect(items.filter((i) => i.id.startsWith('improve-exp-arm-void-'))).toHaveLength(0);
    expect(items.every((i) => validBacklogItem(i) !== null)).toBe(true);
  });

  it('emits the arm-void item when exactly one arm shows zero completed verdicts', async () => {
    const j = journal();
    drive(j, 'exp-void-1', 'prompt', daysAgo(2), [
      bindEval(daysAgo(2)), recordEval(daysAgo(2, 1)), openCanary(daysAgo(2, 2)),
    ], lowFloorRecord('exp-void-1', 'prompt', 2));
    const runsDir = join(j.dir, 'runs');
    const jobsPath = writeArmJobs(runsDir, 'exp-void-1', {
      candidate: { jobs: 2, completed: 2 },
      // Control jobs are claimed but carry no terminal verdict yet.
      control: { jobs: 2, completed: 0 },
    });
    const items = await experimentBacklogItems({ repo: REPO, journalPath: j.journalPath, pointerPath: j.pointerPath, jobsPath, now: NOW });
    const voided = items.filter((i) => i.id.startsWith('improve-exp-arm-void-'));
    expect(voided).toHaveLength(1);
    expect(voided[0]!.priority).toBe(3);
    expect(voided[0]!.prompt).toContain('exp-void-1');
    expect(voided[0]!.prompt).toContain('candidate 2/2 completed of 2 job(s)');
    expect(voided[0]!.prompt).toContain('control 0/2 completed of 2 job(s)');
    expect(voided[0]!.prompt).toContain('experiment observe');
    expect(items.filter((i) => i.id.startsWith('improve-exp-arm-floor-'))).toHaveLength(0);
  });

  it('emits no arm-progress item while both arms accumulate below the floor', async () => {
    const j = journal();
    drive(j, 'exp-growing-1', 'routing', daysAgo(1), [
      bindEval(daysAgo(1)), recordEval(daysAgo(1, 1)), openCanary(daysAgo(1, 2)),
    ], lowFloorRecord('exp-growing-1', 'routing', 4));
    const runsDir = join(j.dir, 'runs');
    const jobsPath = writeArmJobs(runsDir, 'exp-growing-1', {
      candidate: { jobs: 2, completed: 1 },
      control: { jobs: 2, completed: 1 },
    });
    const items = await experimentBacklogItems({ repo: REPO, journalPath: j.journalPath, pointerPath: j.pointerPath, jobsPath, now: NOW });
    expect(items.filter((i) => i.id.startsWith('improve-exp-arm-floor-'))).toHaveLength(0);
    expect(items.filter((i) => i.id.startsWith('improve-exp-arm-void-'))).toHaveLength(0);
    // The live-exposure cell still reports the flowing channel beside them.
    expect(items.filter((i) => i.id.startsWith('improve-exp-live-exposure-'))).toHaveLength(1);
  });

  it('emits no arm-floor item for an already-expanded experiment', async () => {
    const j = journal();
    drive(j, 'exp-expanded-1', 'loop', daysAgo(3), [
      bindEval(daysAgo(3)), recordEval(daysAgo(3, 1)), openCanary(daysAgo(3, 2)), expand(daysAgo(3, 3)),
    ], lowFloorRecord('exp-expanded-1', 'loop', 2));
    const runsDir = join(j.dir, 'runs');
    const jobsPath = writeArmJobs(runsDir, 'exp-expanded-1', {
      candidate: { jobs: 3, completed: 3 },
      control: { jobs: 3, completed: 3 },
    });
    const items = await experimentBacklogItems({ repo: REPO, journalPath: j.journalPath, pointerPath: j.pointerPath, jobsPath, now: NOW });
    // 'expanded' is the deployed goal state — its floor was met to get
    // here, so only a canary approaching the expand decision reports.
    expect(items.filter((i) => i.id.startsWith('improve-exp-arm-floor-'))).toHaveLength(0);
    expect(items.filter((i) => i.id.startsWith('improve-exp-arm-void-'))).toHaveLength(0);
  });

  it('emits no arm-progress item when the outcome fold cannot resolve the runs dir', async () => {
    const j = journal();
    drive(j, 'exp-noruns-1', 'routing', daysAgo(2), [
      bindEval(daysAgo(2)), recordEval(daysAgo(2, 1)), openCanary(daysAgo(2, 2)),
    ], lowFloorRecord('exp-noruns-1', 'routing', 2));
    // jobsPath is readable for the stamp tail but sits outside a
    // metrics/ directory, so the outcome fold falls back to the default
    // runs dir — missing under the fake home — and progress stays
    // unverifiable rather than guessed.
    const jobsPath = writeJobsFile(join(j.dir, 'jobs.jsonl'), armJobLines('exp-noruns-1', {
      candidate: { jobs: 2, completed: 2 },
      control: { jobs: 2, completed: 2 },
    }));
    const items = await experimentBacklogItems({ repo: REPO, journalPath: j.journalPath, pointerPath: j.pointerPath, jobsPath, now: NOW });
    expect(items.filter((i) => i.id.startsWith('improve-exp-arm-floor-'))).toHaveLength(0);
    expect(items.filter((i) => i.id.startsWith('improve-exp-arm-void-'))).toHaveLength(0);
    // The stamp tail still proved flowing — the live-exposure cell emits.
    expect(items.filter((i) => i.id.startsWith('improve-exp-live-exposure-'))).toHaveLength(1);
  });

  // -- apply-pass write failures (metrics/improve-experiment-policy-apply.jsonl) --

  const applyPassJournalPath = (runsDir: string): string =>
    join(runsDir, 'metrics', 'improve-experiment-policy-apply.jsonl');

  /** Raw {v:1, at, state, signals[], detail} rows — the persisted contract the cell validates. */
  function writeApplyPassRows(
    runsDir: string,
    rows: ReadonlyArray<{ at: string; signals?: string[]; state?: string; detail?: string }>,
  ): void {
    const path = applyPassJournalPath(runsDir);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${rows.map((r) => JSON.stringify({
      v: 1,
      at: r.at,
      state: r.state ?? ((r.signals ?? []).length > 0 ? 'degraded' : 'ok'),
      signals: r.signals ?? [],
      detail: r.detail ?? '',
    })).join('\n')}\n`);
  }

  it('emits the apply-writes item when prompt-overlay write failures recur across days', async () => {
    const j = journal();
    const runsDir = join(j.dir, 'runs');
    const path = applyPassJournalPath(runsDir);
    mkdirSync(dirname(path), { recursive: true });
    const row = (at: string, signals: string[] = [], detail = ''): string => JSON.stringify({
      v: 1, at, state: signals.length > 0 ? 'degraded' : 'ok', signals, detail,
    });
    writeFileSync(path, [
      row('2026-12-01T10:00:00.000Z', ['write-failed'], 'fApplied=1 fWriteFailed=2 src=journal:read store:read queue:read jobs:read'),
      row('2026-12-02T09:00:00.000Z', ['write-failed'], 'fWriteFailed=1'),
      row('2026-12-03T08:00:00.000Z', ['write-failed'], 'fWriteFailed=3'),
      // A clean pass OLDER than the last signal is not recovery.
      row('2026-12-03T07:00:00.000Z'),
      // Malformed and foreign rows are counted, never folded.
      row('not-a-date'),
      'garbage line',
      '{"v":2,"at":"2026-12-03T09:00:00.000Z","state":"ok","signals":[],"detail":""}',
      '',
    ].join('\n'));
    const items = await experimentBacklogItems({ repo: REPO, journalPath: j.journalPath, pointerPath: j.pointerPath, runsDir, now: NOW });
    const writes = items.filter((i) => i.id.startsWith('improve-exp-apply-writes-'));
    expect(writes).toHaveLength(1);
    expect(writes[0]!.priority).toBe(3);
    expect(writes[0]!.prompt).toContain("'write-failed'");
    expect(writes[0]!.prompt).toContain('3 adverse pass row(s)');
    expect(writes[0]!.prompt).toContain('EXPERIMENT POLICY ab=');
    expect(writes[0]!.prompt).toContain('malformed row(s) skipped');
    expect(items.every((i) => validBacklogItem(i) !== null)).toBe(true);
  });

  it('emits no apply-writes item below the recurring bar or inside a single UTC day', async () => {
    const j = journal();
    const runsDir = join(j.dir, 'runs');
    writeApplyPassRows(runsDir, [
      { at: '2026-12-02T09:00:00.000Z', signals: ['write-failed'] },
      { at: '2026-12-03T08:00:00.000Z', signals: ['write-failed'] },
    ]);
    const below = await experimentBacklogItems({ repo: REPO, journalPath: j.journalPath, pointerPath: j.pointerPath, runsDir, now: NOW });
    expect(below.filter((i) => i.id.startsWith('improve-exp-apply-writes-'))).toHaveLength(0);

    const runsDir2 = join(j.dir, 'runs2');
    writeApplyPassRows(runsDir2, [
      { at: '2026-12-03T01:00:00.000Z', signals: ['write-failed'] },
      { at: '2026-12-03T05:00:00.000Z', signals: ['write-failed'] },
      { at: '2026-12-03T09:00:00.000Z', signals: ['write-failed'] },
    ]);
    const sameDay = await experimentBacklogItems({ repo: REPO, journalPath: j.journalPath, pointerPath: j.pointerPath, runsDir: runsDir2, now: NOW });
    expect(sameDay.filter((i) => i.id.startsWith('improve-exp-apply-writes-'))).toHaveLength(0);
  });

  it('suppresses the apply-writes item once a clean pass lands after the last failure', async () => {
    const j = journal();
    const runsDir = join(j.dir, 'runs');
    writeApplyPassRows(runsDir, [
      { at: '2026-12-01T10:00:00.000Z', signals: ['write-failed'] },
      { at: '2026-12-02T09:00:00.000Z', signals: ['write-failed'] },
      { at: '2026-12-03T08:00:00.000Z', signals: ['write-failed'] },
      // The write path recovered: a signal-free pass newer than the last failure.
      { at: '2026-12-03T10:00:00.000Z' },
    ]);
    const items = await experimentBacklogItems({ repo: REPO, journalPath: j.journalPath, pointerPath: j.pointerPath, runsDir, now: NOW });
    expect(items.filter((i) => i.id.startsWith('improve-exp-apply-writes-'))).toHaveLength(0);
  });

  it('suppresses the apply-writes item when the last failure aged out of the recency bound', async () => {
    const j = journal();
    const runsDir = join(j.dir, 'runs');
    writeApplyPassRows(runsDir, [
      { at: '2026-11-30T10:00:00.000Z', signals: ['write-failed'] },
      { at: '2026-12-01T09:00:00.000Z', signals: ['write-failed'] },
      // Last sighting 26h before NOW — inside the 7-day window but past the 24h recency bound.
      { at: '2026-12-02T10:00:00.000Z', signals: ['write-failed'] },
    ]);
    const items = await experimentBacklogItems({ repo: REPO, journalPath: j.journalPath, pointerPath: j.pointerPath, runsDir, now: NOW });
    expect(items.filter((i) => i.id.startsWith('improve-exp-apply-writes-'))).toHaveLength(0);
  });

  it('emits nothing for a missing apply-pass journal and no item for a non-fleet repository', async () => {
    const j = journal();
    const missing = await experimentBacklogItems({ repo: REPO, journalPath: j.journalPath, pointerPath: j.pointerPath, runsDir: join(j.dir, 'runs'), now: NOW });
    expect(missing).toHaveLength(0);

    const runsDir = join(j.dir, 'runs');
    writeApplyPassRows(runsDir, [
      { at: '2026-12-01T10:00:00.000Z', signals: ['write-failed'] },
      { at: '2026-12-02T09:00:00.000Z', signals: ['write-failed'] },
      { at: '2026-12-03T08:00:00.000Z', signals: ['write-failed'] },
    ]);
    const foreign = await experimentBacklogItems({ repo: 'someone/else', journalPath: j.journalPath, pointerPath: j.pointerPath, runsDir, now: NOW });
    expect(foreign).toHaveLength(0);
  });

  it('emits the degraded item when the apply-pass journal cannot be read', async () => {
    const j = journal();
    const runsDir = join(j.dir, 'runs');
    // A directory at the journal path — present but not a regular file.
    mkdirSync(applyPassJournalPath(runsDir), { recursive: true });
    const items = await experimentBacklogItems({ repo: REPO, journalPath: j.journalPath, pointerPath: j.pointerPath, runsDir, now: NOW });
    const degraded = items.filter((i) => i.id.startsWith('improve-exp-apply-pass-journal-'));
    expect(degraded).toHaveLength(1);
    expect(degraded[0]!.priority).toBe(3);
    expect(degraded[0]!.prompt).toContain('cannot be read');
    expect(items.every((i) => validBacklogItem(i) !== null)).toBe(true);
  });

  // -- stamp-pass journal degraded state (metrics/improve-experiment-stamp.jsonl) --

  const stampPassJournalPath = (runsDir: string): string =>
    join(runsDir, 'metrics', 'improve-experiment-stamp.jsonl');

  it('emits the degraded item when the stamp-pass journal cannot be read', async () => {
    const j = journal();
    const runsDir = join(j.dir, 'runs');
    // A directory at the journal path — present but not a regular file.
    mkdirSync(stampPassJournalPath(runsDir), { recursive: true });
    const items = await experimentBacklogItems({ repo: REPO, journalPath: j.journalPath, pointerPath: j.pointerPath, runsDir, now: NOW });
    const degraded = items.filter((i) => i.id.startsWith('improve-exp-stamp-pass-journal-'));
    expect(degraded).toHaveLength(1);
    expect(degraded[0]!.priority).toBe(3);
    expect(degraded[0]!.prompt).toContain('cannot be read');
    expect(degraded[0]!.prompt).toContain('improve-experiment-stamp.jsonl');
    expect(items.every((i) => validBacklogItem(i) !== null)).toBe(true);
  });

  it('emits nothing for a missing or readable stamp-pass journal — its signals stay owned elsewhere', async () => {
    const j = journal();
    const missing = await experimentBacklogItems({ repo: REPO, journalPath: j.journalPath, pointerPath: j.pointerPath, runsDir: join(j.dir, 'runs'), now: NOW });
    expect(missing.filter((i) => i.id.startsWith('improve-exp-stamp-pass-journal-'))).toHaveLength(0);

    // A readable journal whose rows carry the pass's own adverse signals
    // (src-jobs-missing, pass-error) folds no stamp-pass item: those
    // signals are owned by this feed's cells and tick-health, exactly as
    // the apply-pass fold documents for its own journal.
    const runsDir = join(j.dir, 'runs');
    const path = stampPassJournalPath(runsDir);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, [
      JSON.stringify({ v: 1, at: '2026-12-01T10:00:00.000Z', state: 'degraded', signals: ['src-jobs-missing'], detail: 'src=journal:read queue:read jobs:missing' }),
      JSON.stringify({ v: 1, at: '2026-12-02T09:00:00.000Z', state: 'degraded', signals: ['src-jobs-missing'], detail: 'src=journal:read queue:read jobs:missing' }),
      JSON.stringify({ v: 1, at: '2026-12-03T08:00:00.000Z', state: 'error', signals: ['pass-error'], detail: 'experiment-stamp: queue changed' }),
      '',
    ].join('\n'));
    const items = await experimentBacklogItems({ repo: REPO, journalPath: j.journalPath, pointerPath: j.pointerPath, runsDir, now: NOW });
    expect(items.filter((i) => i.id.startsWith('improve-exp-stamp-pass-journal-'))).toHaveLength(0);
    expect(items.every((i) => validBacklogItem(i) !== null)).toBe(true);
  });
});
