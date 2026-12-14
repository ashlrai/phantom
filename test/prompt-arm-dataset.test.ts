/**
 * prompt-arm eval dataset — fold trajectory records into a router-eval.v1
 * dataset whose candidates are prompt-variant arms.
 *
 * Covers the TrajectoryRecord -> dataset-line mapping (stamp validation,
 * outcome vocabulary, eligibility gating, honest skips), the
 * prompt_class_id cohort grouping `phm eval prompts` applies, the
 * dataset text round-trip through parseRouterEvalDataset, and the
 * `phm eval dataset --prompt-arms` CLI seam (deps-injected reads/writes).
 */
import { describe, expect, it } from 'vitest';

import { cmdEvalDataset } from '../src/cli/eval-dataset.js';
import {
  promptArmDatasetText,
  trajectoryPromptArmDatasetJobs,
} from '../src/core/eval/prompt-arm-dataset.js';
import { evaluatePromptExperiment } from '../src/core/eval/prompt-ab.js';
import { parseRouterEvalDataset, type RouterEvalDataset } from '../src/core/eval/router-eval.js';
import { PROMPT_AB_DEFAULT_SPEC } from '../src/core/eval/prompt-variants.js';
import type { TrajectoryRecord, TrajectoryTerminalOutcome } from '../src/core/autonomy/trajectory-records.js';

const SPEC = PROMPT_AB_DEFAULT_SPEC;

function record(over: Partial<TrajectoryRecord> = {}): TrajectoryRecord {
  return {
    version: 1,
    id: 'traj-1',
    key: 'k1',
    startedAt: '2026-11-01T00:00:00.000Z',
    latestAt: '2026-11-01T01:00:00.000Z',
    terminalOutcome: 'merged',
    repo: 'ashlrai/phantom',
    tier: 'frontier',
    routeSnapshot: { promptVariant: { arm: 'prompt:adaptive', classId: 'docs', mode: 'ab' } },
    runEventSummary: { costUsd: 1.25, tokensIn: 1000, tokensOut: 500, durationMs: 60000 },
    coverage: { dispatch: true, proposal: true, evidence: false, decision: false, agentAction: false, skillUse: false },
    timeline: [],
    ...over,
  };
}

describe('trajectoryPromptArmDatasetJobs', () => {
  it('emits one dataset line per stamped learning-eligible record', () => {
    const out = trajectoryPromptArmDatasetJobs([record()], SPEC);
    expect(out.emitted).toBe(1);
    expect(out.considered).toBe(1);
    expect(out.counts).toEqual({ merged: 1, closed: 0, failed: 0, held: 0, pending: 0 });
    expect(out.jobs[0]).toEqual({
      v: 1,
      id: 'traj-1',
      at: '2026-11-01T00:00:00.000Z',
      repo: 'ashlrai/phantom',
      tier: 'frontier',
      candidates: ['prompt:plain', 'prompt:adaptive'],
      chosen: 'prompt:adaptive',
      outcome: 'merged',
      prompt_class_id: 'docs',
      prompt_arm_mode: 'ab',
      costUsd: 1.25,
      tokens: 1500,
      wallTimeMs: 60000,
    });
  });

  it.each<[TrajectoryTerminalOutcome, string]>([
    ['merged', 'merged'],
    ['rejected', 'closed'],
    ['failed', 'failed'],
    ['cancelled', 'closed'],
    ['handoff', 'pending'],
    ['pending', 'pending'],
    ['unknown', 'pending'],
  ])('maps terminal outcome %s to dataset outcome %s', (terminal, outcome) => {
    const out = trajectoryPromptArmDatasetJobs([record({ terminalOutcome: terminal, id: `t-${terminal}` })], SPEC);
    expect(out.jobs).toHaveLength(1);
    expect(out.jobs[0]!.outcome).toBe(outcome);
    expect(out.jobs[0]!.chosen).toBe('prompt:adaptive');
  });

  it('a realized revert never rewrites the recorded merge', () => {
    const out = trajectoryPromptArmDatasetJobs(
      [record({ realizedOutcome: 'reverted' })],
      SPEC,
    );
    expect(out.jobs[0]!.outcome).toBe('merged');
  });

  it('omits usage fields that were never recorded — unknown stays absent', () => {
    const out = trajectoryPromptArmDatasetJobs(
      [record({ runEventSummary: { tokensIn: 700 } })],
      SPEC,
    );
    const line = out.jobs[0]!;
    expect(line.tokens).toBeUndefined();
    expect(line.costUsd).toBeUndefined();
    expect(line.wallTimeMs).toBeUndefined();
  });

  it('sums tokens only when both halves are recorded', () => {
    const both = trajectoryPromptArmDatasetJobs(
      [record({ runEventSummary: { tokensIn: 10, tokensOut: 5 } })], SPEC,
    );
    expect(both.jobs[0]!.tokens).toBe(15);
  });

  it('skips records with no dispatch coverage or incomplete joins', () => {
    const noDispatch = trajectoryPromptArmDatasetJobs(
      [record({ id: 'a', coverage: { dispatch: false, proposal: true, evidence: false, decision: false, agentAction: false, skillUse: false } })],
      SPEC,
    );
    expect(noDispatch.jobs).toHaveLength(0);
    expect(noDispatch.skipped.ineligible).toBe(1);

    const noProposal = trajectoryPromptArmDatasetJobs(
      [record({ id: 'b', coverage: { dispatch: true, proposal: false, evidence: false, decision: false, agentAction: false, skillUse: false } })],
      SPEC,
    );
    expect(noProposal.jobs).toHaveLength(0);
    expect(noProposal.skipped.ineligible).toBe(1);

    const conflict = trajectoryPromptArmDatasetJobs(
      [record({ id: 'c', terminalCarrierConflict: true })],
      SPEC,
    );
    expect(conflict.jobs).toHaveLength(0);
    expect(conflict.skipped.ineligible).toBe(1);
  });

  it('a no-proposal record without the exact terminal join stays out of the dataset', () => {
    const out = trajectoryPromptArmDatasetJobs(
      [record({ terminalOutcome: 'no-proposal' })],
      SPEC,
    );
    expect(out.jobs).toHaveLength(0);
    expect(out.skipped.ineligible).toBe(1);
  });

  it('skips unstamped records — a dispatch outside the experiment is not a control', () => {
    const out = trajectoryPromptArmDatasetJobs(
      [record({ routeSnapshot: {} })],
      SPEC,
    );
    expect(out.jobs).toHaveLength(0);
    expect(out.skipped.noStamp).toBe(1);
  });

  it('skips malformed stamps rather than guessing', () => {
    const cases: Array<[string, unknown]> = [
      ['empty arm', { arm: '', classId: 'docs', mode: 'ab' }],
      ['bad mode', { arm: 'prompt:adaptive', classId: 'docs', mode: 'sideways' }],
      ['missing classId', { arm: 'prompt:adaptive', mode: 'ab' }],
      ['non-object', 'prompt:adaptive'],
    ];
    for (const [name, promptVariant] of cases) {
      const out = trajectoryPromptArmDatasetJobs(
        [record({ routeSnapshot: { promptVariant: promptVariant as never } })],
        SPEC,
      );
      expect(out.jobs, name).toHaveLength(0);
      expect(out.skipped.invalidStamp, name).toBe(1);
    }
  });

  it('skips stamps from a different experiment spec', () => {
    const out = trajectoryPromptArmDatasetJobs(
      [record({ routeSnapshot: { promptVariant: { arm: 'prompt:adaptive', classId: 'billing', mode: 'ab' } } })],
      SPEC,
    );
    expect(out.jobs).toHaveLength(0);
    expect(out.skipped.unknownClass).toBe(1);
  });

  it('skips stamps naming an arm the current spec no longer offers', () => {
    const out = trajectoryPromptArmDatasetJobs(
      [record({ routeSnapshot: { promptVariant: { arm: 'prompt:retired', classId: 'docs', mode: 'ab' } } })],
      SPEC,
    );
    expect(out.jobs).toHaveLength(0);
    expect(out.skipped.armNotInSpec).toBe(1);
  });

  it('deduplicates records by id — first wins', () => {
    const first = record({ terminalOutcome: 'merged' });
    const second = record({ terminalOutcome: 'failed' });
    const out = trajectoryPromptArmDatasetJobs([first, second], SPEC);
    expect(out.emitted).toBe(1);
    expect(out.jobs[0]!.outcome).toBe('merged');
    expect(out.skipped.duplicate).toBe(1);
    expect(out.considered).toBe(1);
  });

  it('accepts a promoted-mode stamp the same way', () => {
    const out = trajectoryPromptArmDatasetJobs(
      [record({ routeSnapshot: { promptVariant: { arm: 'prompt:plain', classId: 'tests', mode: 'promoted' } } })],
      SPEC,
    );
    expect(out.jobs[0]).toMatchObject({
      candidates: ['prompt:plain', 'prompt:adaptive'],
      chosen: 'prompt:plain',
      prompt_class_id: 'tests',
      prompt_arm_mode: 'promoted',
    });
  });
});

describe('promptArmDatasetText', () => {
  it('round-trips through parseRouterEvalDataset with prompt_class_id intact', () => {
    const computation = trajectoryPromptArmDatasetJobs([record()], SPEC);
    const text = promptArmDatasetText(computation, new Date('2026-11-02T00:00:00Z'));
    const ds = parseRouterEvalDataset(text);
    expect(ds.jobs).toHaveLength(1);
    expect(ds.jobs[0]).toMatchObject({
      id: 'traj-1',
      chosen: 'prompt:adaptive',
      outcome: 'merged',
      prompt_class_id: 'docs',
      candidates: ['prompt:plain', 'prompt:adaptive'],
    });
    expect(ds.meta.note).toContain('prompt-arm');
  });
});

// ---------------------------------------------------------------------------
// evaluatePromptExperiment — prompt_class_id cohort grouping
// ---------------------------------------------------------------------------

function datasetJob(over: Record<string, unknown>): RouterEvalDataset['jobs'][number] {
  return {
    id: 'j',
    candidates: ['prompt:plain', 'prompt:adaptive'],
    chosen: 'prompt:adaptive',
    outcome: 'merged',
    ...over,
  } as RouterEvalDataset['jobs'][number];
}

describe('evaluatePromptExperiment prompt_class_id grouping', () => {
  const ds = (jobs: RouterEvalDataset['jobs']): RouterEvalDataset => ({
    meta: { id: 't' },
    sha256: 'abc',
    jobs,
  });

  it('groups stamped lines by the recorded class, not re-derived matchers', () => {
    // task text would classify 'secrets', but the dispatch recorded 'docs'.
    const report = evaluatePromptExperiment(ds([
      datasetJob({ id: 'a', task: 'rotate the api secrets', prompt_class_id: 'docs' }),
      datasetJob({ id: 'b', task: 'unrelated work', prompt_class_id: 'docs' }),
      datasetJob({ id: 'c', task: 'docs link audit' }),
    ]), SPEC, { now: '2026-11-02T00:00:00Z' });
    const docs = report.classes.find((c) => c.classId === 'docs')!;
    const secrets = report.classes.find((c) => c.classId === 'secrets')!;
    expect(docs.jobs).toBe(3);
    expect(secrets.jobs).toBe(0);
  });

  it('excludes stamped lines whose class matches no spec class', () => {
    const report = evaluatePromptExperiment(ds([
      datasetJob({ id: 'a', prompt_class_id: 'billing' }),
      datasetJob({ id: 'b', task: 'docs link audit' }),
    ]), SPEC, { now: '2026-11-02T00:00:00Z' });
    expect(report.classes.every((c) => c.jobs <= 1)).toBe(true);
    expect(report.classes.find((c) => c.classId === 'docs')!.jobs).toBe(1);
  });

  it('lines without prompt_class_id still classify through spec matchers', () => {
    const report = evaluatePromptExperiment(ds([
      datasetJob({ id: 'a', task: 'fix the flaky vitest shard' }),
    ]), SPEC, { now: '2026-11-02T00:00:00Z' });
    expect(report.classes.find((c) => c.classId === 'tests')!.jobs).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// cmdEvalDataset --prompt-arms
// ---------------------------------------------------------------------------

describe('cmdEvalDataset --prompt-arms', () => {
  function harness(records: TrajectoryRecord[]) {
    const written: Record<string, string> = {};
    const stdout: string[] = [];
    const stderr: string[] = [];
    const trajectoryOpts: Array<{ windowHours?: number; limit?: number; asOfMs?: number }> = [];
    const run = (args: string[]) => cmdEvalDataset(args, {
      listTrajectories: (opts) => { trajectoryOpts.push(opts); return records; },
      writeFile: (path, text) => { written[path] = text; },
      out: (t) => stdout.push(t),
      err: (t) => stderr.push(t),
      now: () => new Date('2026-11-02T00:00:00Z'),
    });
    return { run, written, stdout, stderr, trajectoryOpts };
  }

  it('--out writes a parseable dataset stamped with prompt_class_id', async () => {
    const { run, written, stdout } = harness([record()]);
    expect(await run(['--prompt-arms', '--out', '/tmp/arms.jsonl'])).toBe(0);
    const ds = parseRouterEvalDataset(written['/tmp/arms.jsonl']!);
    expect(ds.jobs).toHaveLength(1);
    expect(ds.jobs[0]!.prompt_class_id).toBe('docs');
    expect(ds.jobs[0]!.chosen).toBe('prompt:adaptive');
    expect(stdout.join('\n')).toContain('wrote 1 prompt-arm job lines');
  });

  it('prints the dataset to stdout without --out', async () => {
    const { run, stdout } = harness([record()]);
    expect(await run(['--prompt-arms'])).toBe(0);
    const ds = parseRouterEvalDataset(stdout.join('\n'));
    expect(ds.jobs).toHaveLength(1);
  });

  it('--json reports the fold summary with skip tallies', async () => {
    const { run, stdout } = harness([
      record(),
      record({ id: 'traj-2', routeSnapshot: {} }),
      record({ id: 'traj-3', routeSnapshot: { promptVariant: { arm: 'prompt:adaptive', classId: 'billing', mode: 'ab' } } }),
    ]);
    expect(await run(['--prompt-arms', '--json'])).toBe(0);
    const summary = JSON.parse(stdout.join('\n')) as Record<string, unknown>;
    expect(summary).toMatchObject({
      schema: 'phm.eval-dataset.v1',
      mode: 'prompt-arms',
      jobs: 1,
      considered: 3,
    });
    expect(summary['skipped']).toMatchObject({ noStamp: 1, unknownClass: 1 });
    expect(summary['trajectories']).toEqual({ windowHours: 720, limit: 2000 });
  });

  it('passes --window-hours and --limit through to the trajectory read', async () => {
    const { run, trajectoryOpts } = harness([]);
    expect(await run(['--prompt-arms', '--window-hours', '48', '--limit', '50', '--json'])).toBe(0);
    expect(trajectoryOpts[0]).toMatchObject({ windowHours: 48, limit: 50 });
  });

  it('loads a custom experiment spec from --spec', async () => {
    const custom = JSON.stringify({
      v: 1,
      id: 'custom-exp',
      classes: [{ id: 'billing', match: { task: 'invoice' }, control: 'prompt:plain', challengers: ['prompt:adaptive'] }],
    });
    const files: Record<string, string> = { '/tmp/spec.json': custom };
    const out: string[] = [];
    const stamped = record({
      routeSnapshot: { promptVariant: { arm: 'prompt:adaptive', classId: 'billing', mode: 'ab' } },
    });
    const code = await cmdEvalDataset(['--prompt-arms', '--spec', '/tmp/spec.json', '--json'], {
      listTrajectories: () => [stamped],
      readFile: (p) => files[p]!,
      writeFile: () => {},
      out: (t) => out.push(t),
      err: () => {},
      now: () => new Date('2026-11-02T00:00:00Z'),
    });
    expect(code).toBe(0);
    const summary = JSON.parse(out.join('\n')) as Record<string, unknown>;
    expect(summary['jobs']).toBe(1);
    expect(summary['skipped']).toMatchObject({ unknownClass: 0 });
  });

  it('rejects --runs-dir and --lane with --prompt-arms', async () => {
    const { run, stderr } = harness([]);
    expect(await run(['--prompt-arms', '--runs-dir', '/tmp/x'])).toBe(2);
    expect(stderr.join('\n')).toContain('--prompt-arms reads trajectory records');
  });

  it('rejects a non-positive --limit', async () => {
    const { run, stderr } = harness([]);
    expect(await run(['--prompt-arms', '--limit', '0'])).toBe(2);
    expect(stderr.join('\n')).toContain('--limit requires a positive integer');
  });
});
