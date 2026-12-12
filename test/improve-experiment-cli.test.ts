/**
 * `phm improve experiment` — the operator surface over improve.experiment.v1.
 * Hermetic: each test stubs HOME/ASHLR_HOME into a mkdtemp root, so the
 * experiment journal, the active-policy pointer and the KILL sentinel all
 * live inside the fixture and nothing touches the real home.
 */
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cmdImprove } from '../src/cli/improve.js';
import {
  advanceExperiment,
  experimentJournalPath,
  readExperimentJournal,
  registerExperiment,
} from '../src/core/improve/experiments.js';
import { killSwitchPath } from '../src/core/sandbox/policy.js';

const H = (c: string) => c.repeat(40).slice(0, 40);
const D = (c: string) => c.repeat(64).slice(0, 64);
const ID = 'exp-cli-1';

function baseRecord(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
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
  };
}

const BEGIN = { type: 'begin-evaluation' as const, datasetDigest: D('3'), verifierDigest: D('4'), reportId: 'passk-report-1' };
const RECEIPT = {
  reportId: 'passk-report-1',
  datasetDigest: D('3'),
  verifierDigest: D('4'),
  headSha: H('b'),
  verifier: 'evaluator-agent',
  verdict: 'improved' as const,
};
const SHADOW_OBS = { windowComplete: true, guardrailBreaches: 0, observedDelta: 0.02 };
const CANARY_OUT = {
  windowComplete: true,
  guardrailBreaches: 0,
  completedPerArm: { candidate: 40, control: 41 },
  observedDelta: 0.06,
};

let root: string;
let logs: string[];
let errors: string[];

function writeJson(name: string, value: unknown): string {
  const path = join(root, name);
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
  return path;
}

function lastJson(): any {
  const line = logs.at(-1);
  expect(line).toBeDefined();
  return JSON.parse(line!);
}

function journalRows(): number {
  const read = readExperimentJournal(experimentJournalPath());
  return read.state === 'read' ? read.rows.length : 0;
}

function toShadow(): void {
  registerExperiment(experimentJournalPath(), baseRecord());
  advanceExperiment(experimentJournalPath(), ID, BEGIN);
  advanceExperiment(experimentJournalPath(), ID, { type: 'record-eval', receipt: RECEIPT });
}

function toExpanded(): void {
  toShadow();
  advanceExperiment(experimentJournalPath(), ID, { type: 'open-canary', observation: SHADOW_OBS });
  advanceExperiment(experimentJournalPath(), ID, { type: 'expand', outcome: CANARY_OUT });
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'phm-exp-cli-')));
  vi.stubEnv('HOME', root);
  vi.stubEnv('ASHLR_HOME', join(root, '.ashlr'));
  mkdirSync(join(root, '.ashlr'), { recursive: true, mode: 0o700 });
  logs = [];
  errors = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(' ')); });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('phm improve experiment usage', () => {
  it('refuses a missing or unknown verb and bad options with usage', async () => {
    expect(await cmdImprove(['experiment'])).toBe(2);
    expect(await cmdImprove(['experiment', 'bogus'])).toBe(2);
    expect(await cmdImprove(['experiment', 'advance', ID])).toBe(2);
    expect(await cmdImprove(['experiment', 'status', '--bogus'])).toBe(2);
    expect(await cmdImprove(['experiment', 'activate', ID])).toBe(2);
    expect(errors.some((e) => e.includes('phm improve experiment status'))).toBe(true);
  });

  it('lists every dispatched experiment verb in the top-level improve usage', async () => {
    // The bare `phm improve` usage line advertises the experiment verbs as a
    // <a|b|…> alternation; it once omitted observe and policy while the
    // dispatcher, EXPERIMENT_USAGE and the agent docs all carried them.
    // Keep the alternation in lockstep with the experiment() switch.
    expect(await cmdImprove([])).toBe(2);
    const usage = errors.join('\n');
    const line = usage.split('\n').find((l) => l.includes('phm improve experiment <'));
    expect(line).toBeDefined();
    const alternation = /experiment <([^>]+)>/.exec(line!)?.[1];
    expect(alternation).toBeDefined();
    const verbs = alternation!.split('|');
    expect(verbs).toEqual([
      'status', 'plan', 'register', 'advance', 'activate',
      'assign', 'observe', 'stamp', 'policy',
    ]);
    // Every advertised verb is a real dispatch case — none falls to unknown.
    for (const verb of verbs) {
      errors.length = 0;
      await cmdImprove(['experiment', verb]);
      expect(errors.join('\n')).not.toContain(`unknown experiment verb: ${verb}`);
    }
  });
});

describe('phm improve experiment status', () => {
  it('reports a missing journal and pointer honestly', async () => {
    expect(await cmdImprove(['experiment', 'status', '--json'])).toBe(0);
    const report = lastJson();
    expect(report.schema).toBe('improve.experiment-status.v1');
    expect(report.journal.state).toBe('missing');
    expect(report.journal.head).toBeNull();
    expect(report.pointer.file).toBe('missing');
    expect(report.pointer.verified).toBe(false);
    expect(report.experiments).toEqual([]);
  });

  it('lists the journaled experiment with its verified pointer', async () => {
    toExpanded();
    expect(await cmdImprove(['experiment', 'activate', ID, '--actor', 'activator-agent', '--json'])).toBe(0);
    const pointer = lastJson().pointer;
    expect(pointer.experimentId).toBe(ID);
    expect(pointer.activatedBy).toBe('activator-agent');
    expect(await cmdImprove(['experiment', 'status', '--json'])).toBe(0);
    const report = lastJson();
    expect(report.journal.state).toBe('read');
    expect(report.journal.rows).toBe(5);
    expect(report.pointer.file).toBe('read');
    expect(report.pointer.verified).toBe(true);
    expect(report.experiments).toHaveLength(1);
    expect(report.experiments[0].state).toBe('expanded');
    expect(report.experiments[0].candidatePermille).toBe(900);
    // No policy documents published: the store is absent, so both arm
    // digests resolve 'unknown' — never a guessed 'missing' or 'stored'.
    expect(report.experiments[0].policy.base.state).toBe('unknown');
    expect(report.experiments[0].policy.candidate.state).toBe('unknown');
    expect(report.experiments[0].policy.base.policyDigest).toBe(D('1'));
    expect(report.experiments[0].policy.candidate.policyDigest).toBe(D('2'));
  });

  it('resolves each arm policyDigest against the document store', async () => {
    const docFile = writeJson('policy.json', {
      schema: 'improve.policy-document.v1',
      kind: 'routing',
      surface: 'router.weights.v1',
      revision: 'rev-1',
      content: { weights: { fast: 0.4 } },
    });
    expect(await cmdImprove(['experiment', 'policy', 'put', docFile, '--json'])).toBe(0);
    const digest = lastJson().digest as string;
    registerExperiment(experimentJournalPath(), {
      ...baseRecord({
        id: 'exp-status-policy',
        candidate: { headSha: H('b'), policyDigest: digest, author: 'candidate-writer' },
      }),
    });
    expect(await cmdImprove(['experiment', 'status', '--json'])).toBe(0);
    const report = lastJson();
    const entry = report.experiments.find((e: any) => e.id === 'exp-status-policy');
    expect(entry.policy.candidate.state).toBe('stored');
    expect(entry.policy.candidate.surface).toBe('router.weights.v1');
    expect(entry.policy.candidate.kind).toBe('routing');
    expect(entry.policy.base.state).toBe('missing');
    expect(entry.policy.base.policyDigest).toBe(D('1'));
  });
});

describe('phm improve experiment plan/register/advance', () => {
  it('plans a record without writing, registers it, then previews and applies a transition', async () => {
    const recordFile = writeJson('record.json', baseRecord());
    expect(await cmdImprove(['experiment', 'plan', recordFile, '--json'])).toBe(0);
    const plan = lastJson();
    expect(plan.ok).toBe(true);
    expect(plan.record.id).toBe(ID);
    expect(plan.journalState).toBe('missing');
    expect(plan.alreadyRegistered).toBe(false);
    expect(journalRows()).toBe(0);

    expect(await cmdImprove(['experiment', 'register', recordFile, '--json'])).toBe(0);
    expect(lastJson()).toMatchObject({ ok: true, id: ID, state: 'proposed' });
    expect(journalRows()).toBe(1);
    // Re-registration of the same id refuses honestly.
    expect(await cmdImprove(['experiment', 'register', recordFile, '--json'])).toBe(1);
    expect(lastJson()).toMatchObject({ ok: false, error: 'experiment-exists' });

    const eventFile = writeJson('begin.json', BEGIN);
    // Dry run previews proposed -> evaluating and writes nothing.
    expect(await cmdImprove(['experiment', 'advance', ID, '--event', eventFile, '--json'])).toBe(0);
    expect(lastJson()).toMatchObject({ ok: true, applied: false, from: 'proposed', to: 'evaluating' });
    expect(journalRows()).toBe(1);

    expect(await cmdImprove(['experiment', 'advance', ID, '--event', eventFile, '--apply', '--json'])).toBe(0);
    expect(lastJson()).toMatchObject({ ok: true, applied: true, state: 'evaluating', replayed: false });
    expect(journalRows()).toBe(2);
    // Re-applying the same event evidence replays without a second row.
    expect(await cmdImprove(['experiment', 'advance', ID, '--event', eventFile, '--apply', '--json'])).toBe(0);
    expect(lastJson()).toMatchObject({ ok: true, replayed: true });
    expect(journalRows()).toBe(2);
  });

  it('refuses unknown experiments, malformed events and unreadable input files', async () => {
    const eventFile = writeJson('begin.json', BEGIN);
    expect(await cmdImprove(['experiment', 'advance', 'no-such-id', '--event', eventFile, '--apply', '--json'])).toBe(1);
    expect(lastJson()).toMatchObject({ ok: false, error: 'unknown-experiment' });
    const badEvent = writeJson('bad.json', { type: 'explode' });
    toShadow();
    expect(await cmdImprove(['experiment', 'advance', ID, '--event', badEvent, '--apply', '--json'])).toBe(1);
    expect(lastJson()).toMatchObject({ ok: false, error: 'invalid-event: unknown-event-type' });
    expect(await cmdImprove(['experiment', 'advance', ID, '--event', join(root, 'absent.json'), '--apply', '--json'])).toBe(1);
    expect(lastJson().ok).toBe(false);
  });
});

describe('phm improve experiment activate + Stop guard', () => {
  it('publishes the pointer only for an expanded experiment by a different actor', async () => {
    toExpanded();
    expect(await cmdImprove(['experiment', 'activate', ID, '--actor', 'candidate-writer', '--json'])).toBe(1);
    expect(lastJson()).toMatchObject({ ok: false, error: 'candidate-self-activation' });
    expect(await cmdImprove(['experiment', 'activate', ID, '--actor', 'activator-agent', '--json'])).toBe(0);
    expect(lastJson().pointer.experimentId).toBe(ID);
    // A second experiment that never expanded cannot activate.
    registerExperiment(experimentJournalPath(), baseRecord({ id: 'exp-cli-2' }));
    expect(await cmdImprove(['experiment', 'activate', 'exp-cli-2', '--actor', 'activator-agent', '--json'])).toBe(1);
    expect(lastJson()).toMatchObject({ ok: false, error: 'not-expanded' });
  });

  it('Stop freezes exposure-increasing transitions in both plan and apply, never containment', async () => {
    toShadow();
    const canaryFile = writeJson('canary.json', { type: 'open-canary', observation: SHADOW_OBS });
    const containFile = writeJson('contain.json', { type: 'contain', reason: 'stop invoked' });
    writeFileSync(killSwitchPath(), 'kill switch active\n', { mode: 0o600 });
    try {
      // Dry-run plan sees the same stop-frozen refusal the apply would hit.
      expect(await cmdImprove(['experiment', 'advance', ID, '--event', canaryFile, '--json'])).toBe(1);
      expect(lastJson()).toMatchObject({ ok: false, error: 'stop-frozen' });
      expect(await cmdImprove(['experiment', 'advance', ID, '--event', canaryFile, '--apply', '--json'])).toBe(1);
      expect(lastJson()).toMatchObject({ ok: false, error: 'stop-frozen' });
      // Containment is the safety exit and still applies while stopped.
      expect(await cmdImprove(['experiment', 'advance', ID, '--event', containFile, '--apply', '--json'])).toBe(0);
      expect(lastJson()).toMatchObject({ ok: true, state: 'contained' });
      const read = readExperimentJournal(experimentJournalPath());
      expect(read.state === 'read' && read.rows).toHaveLength(4);
    } finally {
      rmSync(killSwitchPath(), { force: true });
    }
  });
});

describe('phm improve experiment assign', () => {
  it('refuses missing args, both selectors and unknown options with usage', async () => {
    expect(await cmdImprove(['experiment', 'assign'])).toBe(2);
    expect(await cmdImprove(['experiment', 'assign', ID])).toBe(2);
    expect(await cmdImprove(['experiment', 'assign', ID, '--task', 't-1', '--tasks', 'x.json'])).toBe(2);
    expect(await cmdImprove(['experiment', 'assign', ID, '--task', 't-1', '--bogus'])).toBe(2);
    expect(errors.some((e) => e.includes('phm improve experiment assign'))).toBe(true);
  });

  it('reports the deterministic arm and dispatch labels for one task id', async () => {
    toExpanded();
    expect(await cmdImprove(['experiment', 'assign', ID, '--task', 'task-42', '--json'])).toBe(0);
    const res = lastJson();
    expect(res.state).toBe('read');
    expect(res.journalState).toBe('read');
    const a = res.assignment;
    expect(a.schema).toBe('improve.experiment-assignment.v1');
    expect(a.experimentId).toBe(ID);
    expect(a.state).toBe('expanded');
    expect(a.candidatePermille).toBe(900);
    expect(['candidate', 'control']).toContain(a.arm);
    expect(a.labels).toEqual({ ab: ID, arm: a.arm });
    expect(a.candidatePolicyDigest).toBe(D('2'));
    expect(a.basePolicyDigest).toBe(D('1'));
    // Human output names the same arm and label pair.
    expect(await cmdImprove(['experiment', 'assign', ID, '--task', 'task-42'])).toBe(0);
    expect(logs.at(-1)).toContain('arm=');
  });

  it('assigns arm=none with no labels while the experiment holds no exposure', async () => {
    registerExperiment(experimentJournalPath(), baseRecord());
    expect(await cmdImprove(['experiment', 'assign', ID, '--task', 'task-1', '--json'])).toBe(0);
    const a = lastJson().assignment;
    expect(a.state).toBe('proposed');
    expect(a.arm).toBe('none');
    expect(a.labels).toBeNull();
    expect(a.candidatePermille).toBe(0);
  });

  it('plans a cohort from a task-id JSON file with per-arm counts', async () => {
    toExpanded();
    const tasksFile = writeJson('tasks.json', Array.from({ length: 120 }, (_, i) => `job-${i}`));
    expect(await cmdImprove(['experiment', 'assign', ID, '--tasks', tasksFile, '--json'])).toBe(0);
    const res = lastJson();
    expect(res.state).toBe('read');
    const p = res.plan;
    expect(p.schema).toBe('improve.experiment-assignment-plan.v1');
    expect(p.total).toBe(120);
    expect(p.counts.candidate + p.counts.control + p.counts.none).toBe(120);
    expect(p.counts.none).toBe(0);
    expect(p.assignments).toHaveLength(120);
    // A non-array file and an unknown experiment refuse honestly.
    const badFile = writeJson('bad-tasks.json', { ids: ['x'] });
    expect(await cmdImprove(['experiment', 'assign', ID, '--tasks', badFile, '--json'])).toBe(1);
    expect(lastJson()).toMatchObject({ ok: false });
    expect(await cmdImprove(['experiment', 'assign', 'exp-nope', '--task', 't-1', '--json'])).toBe(1);
    expect(lastJson()).toMatchObject({ ok: false, error: 'unknown-experiment' });
  });
});
