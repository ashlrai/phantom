/**
 * improve.experiment-stamp — the queue/dispatch writer that resolves each
 * queued task's arm through activation.ts and stamps the ab=/arm= labels
 * dispatchd copies onto jobs.jsonl rows. Hermetic: journal, queue and
 * jobs-ledger fixtures live in mkdtemp dirs; the apply path exercises the
 * real ready.lock + before-snapshot rewrite.
 */
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EXPERIMENT_STAMP_EDIT_MAX,
  EXPERIMENT_STAMP_PLAN_SCHEMA,
  EXPERIMENT_STAMP_SCHEMA,
  liveExperimentRecords,
  planExperimentStamps,
  syncExperimentStamps,
} from '../src/core/improve/experiment-stamp.js';
import { experimentArmForTask } from '../src/core/improve/activation.js';
import {
  advanceExperiment,
  experimentJournalPath,
  parseExperimentRecord,
  readExperimentJournal,
  registerExperiment,
  type ExperimentRecord,
} from '../src/core/improve/experiments.js';
import { cmdImprove } from '../src/cli/improve.js';

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'phm-exp-stamp-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  vi.unstubAllEnvs();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const H = (c: string) => c.repeat(40).slice(0, 40);
const D = (c: string) => c.repeat(64).slice(0, 64);
const ID = 'exp-stamp-1';
const ID2 = 'exp-stamp-2';

function record(over: Record<string, unknown> = {}): ExperimentRecord {
  const parsed = parseExperimentRecord({
    schema: 'improve.experiment.v1',
    id: ID,
    ownerScope: 'phantom-fleet',
    dataClass: 'public',
    kind: 'routing',
    state: 'proposed',
    base: { headSha: H('a'), policyDigest: D('1') },
    candidate: { headSha: H('b'), policyDigest: D('2'), author: 'candidate-writer' },
    eval: { datasetDigest: null, verifierDigest: null, reportId: null },
    metric: { name: 'merge-rate', direction: 'increase', predictedDelta: 0.05 },
    allocation: { candidatePermille: 0, holdoutPermille: 100, minCompletedPerArm: 40, canaryPermille: 50, expandedPermille: 900 },
    outcome: { observedDelta: null, reason: null },
    ...over,
  });
  if (!parsed) throw new Error('fixture record failed validation');
  return parsed;
}

const EVAL_BOUND = { datasetDigest: D('3'), verifierDigest: D('4'), reportId: 'passk-1' };
const BIND = { type: 'begin-evaluation' as const, ...EVAL_BOUND };
const RECEIPT = {
  reportId: 'passk-1',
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

/** Journal one experiment to 'canary' (or 'expanded') and return its verified record. */
function journalLive(state: 'canary' | 'expanded', id = ID, over: Record<string, unknown> = {}): { dir: string; journalPath: string } {
  const dir = tmp();
  const journalPath = experimentJournalPath(dir);
  const base = record({ id, ...over });
  expect(registerExperiment(journalPath, base).ok).toBe(true);
  expect(advanceExperiment(journalPath, id, BIND).ok).toBe(true);
  expect(advanceExperiment(journalPath, id, { type: 'record-eval', receipt: RECEIPT }).ok).toBe(true);
  expect(advanceExperiment(journalPath, id, { type: 'open-canary', observation: SHADOW_OK }).ok).toBe(true);
  if (state === 'expanded') {
    expect(advanceExperiment(journalPath, id, { type: 'expand', outcome: CANARY_OK }).ok).toBe(true);
  }
  return { dir, journalPath };
}

function canaryRecord(id = ID, kind: ExperimentRecord['kind'] = 'routing'): ExperimentRecord {
  return record({
    id,
    kind,
    state: 'canary',
    eval: EVAL_BOUND,
    allocation: { candidatePermille: 50, holdoutPermille: 100, minCompletedPerArm: 40, canaryPermille: 50, expandedPermille: 900 },
  });
}

function expandedRecord(id = ID, kind: ExperimentRecord['kind'] = 'routing'): ExperimentRecord {
  return record({
    id,
    kind,
    state: 'expanded',
    eval: EVAL_BOUND,
    allocation: { candidatePermille: 900, holdoutPermille: 100, minCompletedPerArm: 40, canaryPermille: 50, expandedPermille: 900 },
  });
}

const QUEUE = [
  '- READY RQ-STAMP-1 (P0, pool=codex, tier=work, repo=phantom): do the first thing. Acceptance: tests green.',
  '- CLAIMED 14:26 dispatchd codex-personal RQ-STAMP-2 (P1, repo=phantom): claimed but not launched',
  '- RUNNING RQ-STAMP-3 (P1, repo=phantom): already executing',
  '- READY RQ-STAMP-4 (P1, repo=phantom, ab=exp-old arm=control): previously labeled',
  '- READY RQ-STAMP-5 (P1, repo=phantom, arm=candidate): half labeled',
  '- DONE-NOOP RQ-STAMP-6 (P1, repo=phantom): finished noop',
  '- READY RQ-STAMP-7 (): empty attrs',
  '- READY RQ-STAMP-8 (P2 FLAGSHIP, repo=phantom, deps=RQ-STAMP-1): depends on first',
  'not a queue line at all',
  '',
].join('\n');

/** runsDir-shaped fixture: <dir>/queue/router-queue.md + <dir>/metrics/jobs.jsonl + journal. */
function fixture(state: 'canary' | 'expanded' = 'canary') {
  const { journalPath } = journalLive(state);
  const dir = tmp();
  const queueDir = join(dir, 'queue');
  mkdirSync(queueDir, { recursive: true });
  const queuePath = join(queueDir, 'router-queue.md');
  writeFileSync(queuePath, QUEUE);
  const jobsDir = join(dir, 'metrics');
  mkdirSync(jobsDir, { recursive: true });
  const jobsPath = join(jobsDir, 'jobs.jsonl');
  writeFileSync(jobsPath, [
    JSON.stringify({ event: 'enqueue', job: 'RQ-STAMP-1', ts: '2026-01-01T00:00:00Z' }),
    JSON.stringify({ event: 'launch', job: 'RQ-STAMP-9', ts: '2026-01-01T00:01:00Z' }),
    JSON.stringify({ event: 'finish', job: 'RQ-STAMP-9', ts: '2026-01-01T01:00:00Z' }),
    'not json',
    '',
  ].join('\n'));
  return { journalPath, queuePath, jobsPath, dir };
}

describe('planExperimentStamps', () => {
  it('stamps READY and CLAIMED lines with the arm activation assigns, preserving the line', () => {
    const experiments = [canaryRecord()];
    const plan = planExperimentStamps({ experiments, queueText: QUEUE });
    expect(plan.schema).toBe(EXPERIMENT_STAMP_PLAN_SCHEMA);
    expect(plan.counts.lines).toBe(QUEUE.split('\n').length);
    // Candidates: STAMP-1,2,4,5,7,8 (RUNNING/DONE-NOOP/non-line excluded). 4+5 already labeled.
    expect(plan.counts.candidates).toBe(6);
    expect(plan.counts.alreadyLabeled).toBe(2);
    expect(plan.counts.running).toBe(1);
    expect(plan.counts.stamped).toBe(4);
    const byJob = new Map(plan.edits.map((e) => [e.jobId, e]));
    for (const jobId of ['RQ-STAMP-1', 'RQ-STAMP-2', 'RQ-STAMP-7', 'RQ-STAMP-8']) {
      const edit = byJob.get(jobId);
      expect(edit, jobId).toBeDefined();
      const decision = experimentArmForTask(experiments[0]!, jobId);
      expect(decision.ok).toBe(true);
      if (!decision.ok || !decision.labels) continue;
      expect(edit!.experimentId).toBe(ID);
      expect(edit!.arm).toBe(decision.arm);
      expect(edit!.bucket).toBe(decision.bucket);
      expect(edit!.candidatePermille).toBe(50);
      expect(edit!.after).toContain(`ab=${ID} arm=${decision.labels.arm}`);
      // Everything outside the attribute envelope is byte-identical.
      expect(edit!.before.replace(/\(.*\)/, '')).toBe(edit!.after.replace(/\(.*\)/, ''));
    }
    // Empty attrs get labels without a leading comma.
    expect(byJob.get('RQ-STAMP-7')!.after).toContain('(ab=');
    // Non-empty attrs get ', ab=… arm=…' appended inside the parens.
    expect(byJob.get('RQ-STAMP-1')!.after).toContain(', ab=');
    expect(byJob.get('RQ-STAMP-1')!.after).toContain('): do the first thing.');
  });

  it('skips jobs the ledger proves dispatched and never rewrites labeled lines', () => {
    const plan = planExperimentStamps({
      experiments: [canaryRecord()],
      queueText: QUEUE,
      executedJobIds: new Set(['RQ-STAMP-1', 'RQ-STAMP-8']),
    });
    expect(plan.counts.executed).toBe(2);
    expect(plan.counts.stamped).toBe(2);
    expect(plan.edits.map((e) => e.jobId).sort()).toEqual(['RQ-STAMP-2', 'RQ-STAMP-7']);
  });

  it('partitions jobs deterministically across concurrent live experiments', () => {
    const expanded = expandedRecord(ID);
    const canary = canaryRecord(ID2);
    const jobs = Array.from({ length: 40 }, (_, i) => `- READY RQ-PART-${i} (P1, repo=phantom): work ${i}`);
    const queueText = jobs.join('\n');
    const planA = planExperimentStamps({ experiments: [expanded, canary], queueText });
    const planB = planExperimentStamps({ experiments: [expanded, canary], queueText });
    expect(planA.edits).toEqual(planB.edits);
    expect(planA.counts.stamped).toBe(40);
    const slots = new Set(planA.edits.map((e) => e.experimentId));
    expect(slots.size).toBe(2);
    for (const edit of planA.edits) {
      const record = edit.experimentId === ID ? expanded : canary;
      const decision = experimentArmForTask(record, edit.jobId);
      expect(decision.ok).toBe(true);
      if (!decision.ok || !decision.labels) continue;
      expect(edit.arm).toBe(decision.arm);
      expect(edit.after).toContain(`ab=${edit.experimentId} arm=${edit.arm}`);
    }
    // Reordering the live set re-partitions: slot order is the seniority order.
    const swapped = planExperimentStamps({ experiments: [canary, expanded], queueText });
    expect(swapped.edits.map((e) => e.experimentId)).not.toEqual(planA.edits.map((e) => e.experimentId));
  });

  it('stamps nothing without live exposure and respects the edit cap', () => {
    const none = planExperimentStamps({ experiments: [], queueText: QUEUE });
    expect(none.counts.stamped).toBe(0);
    expect(none.edits).toEqual([]);
    const shadowOnly = planExperimentStamps({ experiments: [record({ state: 'shadow', eval: EVAL_BOUND })], queueText: QUEUE });
    expect(shadowOnly.counts.stamped).toBe(0);

    const many = Array.from({ length: EXPERIMENT_STAMP_EDIT_MAX + 5 }, (_, i) => `- READY RQ-CAP-${i} (P1, repo=phantom): work`);
    const capped = planExperimentStamps({ experiments: [canaryRecord()], queueText: many.join('\n') });
    expect(capped.edits).toHaveLength(EXPERIMENT_STAMP_EDIT_MAX);
    expect(capped.counts.stamped).toBe(EXPERIMENT_STAMP_EDIT_MAX);
    expect(capped.editsTruncated).toBe(true);
  });

  it('never allocates jobs to kinds without a per-job dispatch surface', () => {
    // 'skill' and 'loop' policy is not a property of one dispatched job —
    // stamping their labels would fold identical-behavior arms into the
    // per-arm outcome tallies expand reads.
    const skill = canaryRecord(ID2, 'skill');
    const loop = expandedRecord('exp-loop-1', 'loop');
    const plan = planExperimentStamps({ experiments: [skill, loop], queueText: QUEUE });
    expect(plan.counts.stamped).toBe(0);
    expect(plan.edits).toEqual([]);
    expect(plan.noJobSurfaceExperiments).toBe(2);
    expect(plan.experiments.map((e) => e.jobSurface)).toEqual([false, false]);
  });

  it('partitions only across per-job kinds and reports the rest', () => {
    const routing = canaryRecord(ID);               // per-job
    const prompt = expandedRecord(ID2, 'prompt');   // per-job
    const skill = canaryRecord('exp-skill-1', 'skill');
    const jobs = Array.from({ length: 30 }, (_, i) => `- READY RQ-MIX-${i} (P1, repo=phantom): work ${i}`);
    const queueText = jobs.join('\n');
    const plan = planExperimentStamps({ experiments: [routing, prompt, skill], queueText });
    expect(plan.noJobSurfaceExperiments).toBe(1);
    expect(plan.experiments.find((e) => e.id === 'exp-skill-1')!.jobSurface).toBe(false);
    expect(plan.experiments.find((e) => e.id === ID)!.jobSurface).toBe(true);
    // Every stamped job lands on a per-job experiment — never the skill one,
    // and the cohort partition is over the two per-job records only.
    expect(plan.edits).toHaveLength(30);
    const ids = new Set(plan.edits.map((e) => e.experimentId));
    expect(ids).toEqual(new Set([ID, ID2]));
    for (const edit of plan.edits) {
      expect(edit.experimentId).not.toBe('exp-skill-1');
      const record = edit.experimentId === ID ? routing : prompt;
      const decision = experimentArmForTask(record, edit.jobId);
      expect(decision.ok).toBe(true);
      if (!decision.ok || !decision.labels) continue;
      expect(edit.arm).toBe(decision.arm);
    }
  });
});

describe('liveExperimentRecords', () => {
  it('returns canary/expanded records in seniority order and nothing otherwise', () => {
    const { journalPath } = journalLive('canary');
    const read = readExperimentJournal(journalPath);
    const live = liveExperimentRecords(read);
    expect(live).toHaveLength(1);
    expect(live[0]!.id).toBe(ID);
    expect(live[0]!.state).toBe('canary');

    const missing = liveExperimentRecords(readExperimentJournal(join(tmp(), 'none.jsonl')));
    expect(missing).toEqual([]);
  });
});

describe('syncExperimentStamps', () => {
  it('plans without writing by default and reports honest states', async () => {
    const { journalPath, queuePath, jobsPath } = fixture();
    const res = await syncExperimentStamps({ journalPath, queuePath, jobsPath });
    expect(res.schema).toBe(EXPERIMENT_STAMP_SCHEMA);
    expect(res.applied).toBe(false);
    expect(res.journalState).toBe('read');
    expect(res.liveExperiments).toBe(1);
    expect(res.queueState).toBe('read');
    expect(res.jobsState).toBe('read');
    expect(res.plan).not.toBeNull();
    expect(res.plan!.counts.stamped).toBe(4);
    expect(readFileSync(queuePath, 'utf8')).toBe(QUEUE);
  });

  it('applies stamps under ready.lock and is idempotent on rerun', async () => {
    const { journalPath, queuePath, jobsPath } = fixture();
    const res = await syncExperimentStamps({ journalPath, queuePath, jobsPath, apply: true });
    expect(res.applied).toBe(true);
    expect(res.plan!.counts.stamped).toBe(4);
    const stamped = readFileSync(queuePath, 'utf8');
    expect(stamped).toContain('ab=exp-stamp-1 arm=');
    expect(stamped).not.toBe(QUEUE);
    // Every originally eligible line now carries exactly one label pair.
    for (const jobId of ['RQ-STAMP-1', 'RQ-STAMP-2', 'RQ-STAMP-7', 'RQ-STAMP-8']) {
      const line = stamped.split('\n').find((l) => l.includes(` ${jobId} `));
      expect(line).toBeDefined();
      expect(line).toContain(`ab=${ID} arm=`);
    }
    // Rerun: all stamped lines are already labeled — nothing new is written.
    const again = await syncExperimentStamps({ journalPath, queuePath, jobsPath, apply: true });
    expect(again.plan!.counts.stamped).toBe(0);
    expect(again.plan!.counts.alreadyLabeled).toBe(6);
    expect(readFileSync(queuePath, 'utf8')).toBe(stamped);
  });

  it('honors the executed set from the jobs tail and missing inputs', async () => {
    const { journalPath, queuePath, jobsPath, dir } = fixture();
    // RQ-STAMP-1 has only an enqueue row (pre-dispatch) — still stampable;
    // add a launch row for RQ-STAMP-2 so it drops out of the cohort.
    writeFileSync(jobsPath, [
      JSON.stringify({ event: 'launch', job: 'RQ-STAMP-2', ts: '2026-01-01T00:01:00Z' }),
      '',
    ].join('\n'));
    const res = await syncExperimentStamps({ journalPath, queuePath, jobsPath });
    expect(res.plan!.counts.executed).toBe(1);
    expect(res.plan!.edits.map((e) => e.jobId).sort()).toEqual(['RQ-STAMP-1', 'RQ-STAMP-7', 'RQ-STAMP-8']);

    // Missing queue: honest state, no plan edits, no throw. The jobs
    // ledger was never reached — 'not-read', not a phantom 'error'.
    const missingQueue = await syncExperimentStamps({
      journalPath, queuePath: join(dir, 'queue', 'absent.md'), jobsPath,
    });
    expect(missingQueue.queueState).toBe('missing');
    expect(missingQueue.jobsState).toBe('not-read');
    expect(missingQueue.plan).toBeNull();

    // Missing jobs ledger: no execution evidence — every candidate is stampable.
    const missingJobs = await syncExperimentStamps({
      journalPath, queuePath, jobsPath: join(dir, 'metrics', 'absent.jsonl'),
    });
    expect(missingJobs.jobsState).toBe('missing');
    expect(missingJobs.plan!.counts.stamped).toBe(4);

    // No live exposure: the pass stops before touching queue or jobs.
    const quiet = tmp();
    const quietJournal = experimentJournalPath(quiet);
    registerExperiment(quietJournal, record());
    const idle = await syncExperimentStamps({ journalPath: quietJournal, queuePath, jobsPath });
    expect(idle.liveExperiments).toBe(0);
    expect(idle.plan).toBeNull();
    expect(idle.queueState).toBe('not-read');
    expect(idle.jobsState).toBe('not-read');
  });

  it('reports a live no-job-surface experiment without stamping it, even under --apply', async () => {
    // A 'skill' experiment in live exposure stays journaled but its kind has
    // no per-job dispatch surface, so the pass allocates it no queue lines.
    const { journalPath } = journalLive('canary', ID, { kind: 'skill' });
    const dir = tmp();
    const queueDir = join(dir, 'queue');
    mkdirSync(queueDir, { recursive: true });
    const queuePath = join(queueDir, 'router-queue.md');
    writeFileSync(queuePath, QUEUE);
    const jobsDir = join(dir, 'metrics');
    mkdirSync(jobsDir, { recursive: true });
    const jobsPath = join(jobsDir, 'jobs.jsonl');
    writeFileSync(jobsPath, '');

    const res = await syncExperimentStamps({ journalPath, queuePath, jobsPath, apply: true });
    expect(res.liveExperiments).toBe(1);
    expect(res.plan).not.toBeNull();
    expect(res.plan!.noJobSurfaceExperiments).toBe(1);
    expect(res.plan!.experiments[0]!.jobSurface).toBe(false);
    expect(res.plan!.counts.stamped).toBe(0);
    expect(res.applied).toBe(false);
    expect(readFileSync(queuePath, 'utf8')).toBe(QUEUE);
  });
});

describe('phm improve experiment stamp', () => {
  let logs: string[];
  let errors: string[];

  interface CliFixture {
    journalPath: string;
    queuePath: string;
    jobsPath: string;
    runsDir: string;
  }

  /**
   * Stub HOME/ASHLR_HOME/ASHLR_RUNS_DIR into one fixture: the experiment
   * journal rows are copied under the stubbed $ASHLR_HOME/improve (the
   * digest chain is self-contained), and queue/metrics live under the
   * stubbed runs dir. Restores env and console in finally.
   */
  async function withEnv<T>(fn: (f: CliFixture) => Promise<T>): Promise<T> {
    const { journalPath, queuePath, jobsPath } = fixture();
    const f: CliFixture = {
      journalPath, queuePath, jobsPath,
      runsDir: join(queuePath, '..', '..'),
    };
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'phm-exp-stamp-home-')));
    dirs.push(home);
    vi.stubEnv('HOME', home);
    vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
    vi.stubEnv('ASHLR_RUNS_DIR', f.runsDir);
    mkdirSync(join(home, '.ashlr', 'improve'), { recursive: true });
    writeFileSync(experimentJournalPath(), readFileSync(journalPath, 'utf8'));
    logs = [];
    errors = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')); });
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(' ')); });
    try {
      return await fn(f);
    } finally {
      vi.restoreAllMocks();
    }
  }

  it('refuses bad options and reports the dry-run plan', async () => {
    await withEnv(async (f) => {
      expect(await cmdImprove(['experiment', 'stamp', '--bogus'])).toBe(2);
      expect(errors.some((e) => e.includes('phm improve experiment stamp'))).toBe(true);

      expect(await cmdImprove(['experiment', 'stamp', '--json'])).toBe(0);
      const report = JSON.parse(logs.at(-1)!);
      expect(report.schema).toBe(EXPERIMENT_STAMP_SCHEMA);
      expect(report.applied).toBe(false);
      expect(report.liveExperiments).toBe(1);
      expect(report.plan.counts.stamped).toBe(4);
      expect(report.plan.experiments[0].id).toBe(ID);
      expect(readFileSync(f.queuePath, 'utf8')).toBe(QUEUE);
    });
  });

  it('applies with --apply through the real queue rewrite', async () => {
    await withEnv(async (f) => {
      expect(await cmdImprove(['experiment', 'stamp', '--apply', '--json'])).toBe(0);
      const report = JSON.parse(logs.at(-1)!);
      expect(report.applied).toBe(true);
      const stamped = readFileSync(f.queuePath, 'utf8');
      expect(stamped).toContain(`ab=${ID} arm=`);
      expect(stamped).not.toBe(QUEUE);
      // Second apply is a no-op: every eligible line is already labeled.
      logs = [];
      expect(await cmdImprove(['experiment', 'stamp', '--apply', '--json'])).toBe(0);
      const again = JSON.parse(logs.at(-1)!);
      expect(again.plan.counts.stamped).toBe(0);
      expect(readFileSync(f.queuePath, 'utf8')).toBe(stamped);
    });
  });
});
