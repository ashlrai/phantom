/**
 * improve.experiment-ops — the operator surface over improve.experiment.v1:
 * read-only status/plan projections and the dry-run-by-default guarded
 * writes behind `phm improve experiment register|status|plan|advance|
 * activate`. Hermetic: ops tests pin journal/pointer/hold into mkdtemp
 * dirs; CLI tests ride the suite's isolated ASHLR_HOME.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EXPERIMENT_SCHEMA,
  activePolicyPath,
  experimentJournalPath,
  readActivePolicy,
  readExperimentJournal,
} from '../src/core/improve/experiments.js';
import {
  EXPERIMENT_PLAN_SCHEMA,
  EXPERIMENT_STATUS_SCHEMA,
  buildExperimentEvent,
  experimentActivate,
  experimentAdvance,
  experimentPlanView,
  experimentRegister,
  experimentStatusView,
} from '../src/core/improve/experiment-ops.js';
import { cmdImprove } from '../src/cli/improve.js';

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'phm-exp-ops-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const H = (c: string) => c.repeat(40).slice(0, 40);
const D = (c: string) => c.repeat(64).slice(0, 64);
const ID = 'exp-routing-weights-1';

function baseRecord(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: EXPERIMENT_SCHEMA,
    id: ID,
    ownerScope: 'phantom-fleet',
    dataClass: 'public',
    kind: 'routing',
    state: 'proposed',
    base: { headSha: H('a'), policyDigest: D('1') },
    candidate: { headSha: H('b'), policyDigest: D('2'), author: 'candidate-writer' },
    eval: { datasetDigest: null, verifierDigest: null, reportId: null },
    metric: { name: 'merge-rate', direction: 'increase', predictedDelta: 0.05 },
    allocation: {
      candidatePermille: 0,
      holdoutPermille: 100,
      minCompletedPerArm: 40,
      canaryPermille: 50,
      expandedPermille: 900,
    },
    outcome: { observedDelta: null, reason: null },
    ...over,
  };
}

function paths() {
  const dir = tmp();
  return { journalPath: experimentJournalPath(dir), pointerPath: activePolicyPath(dir) };
}
const noHold = () => Promise.resolve(false);
const held = () => Promise.resolve(true);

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

describe('status and plan projections', () => {
  it('reports an honest empty source when the journal is missing', async () => {
    const p = paths();
    const view = await experimentStatusView({ ...p, hold: noHold });
    expect(view.schema).toBe(EXPERIMENT_STATUS_SCHEMA);
    expect(view.journal.state).toBe('missing');
    expect(view.journal.experiments).toBe(0);
    expect(view.activePolicy.state).toBe('missing');
    expect(view.activePolicy.verified).toBe(false);
    expect(view.hold).toBe(false);
    expect(view.experiments).toEqual([]);
  });

  it('surfaces hold and per-experiment state after registration', async () => {
    const p = paths();
    expect(experimentRegister(baseRecord(), { ...p, apply: true }).ok).toBe(true);
    const view = await experimentStatusView({ ...p, hold: held });
    expect(view.hold).toBe(true);
    expect(view.journal.state).toBe('read');
    expect(view.journal.experiments).toBe(1);
    const e = view.experiments[0]!;
    expect(e.id).toBe(ID);
    expect(e.state).toBe('proposed');
    expect(e.candidatePermille).toBe(0);
    expect(e.evalBound).toBe(false);
    expect(e.outcome.observedDelta).toBeNull();
  });

  it('plan names the transitions each state still accepts and their evidence', async () => {
    const p = paths();
    experimentRegister(baseRecord(), { ...p, apply: true });
    const plan = await experimentPlanView({ ...p, hold: noHold });
    expect(plan.schema).toBe(EXPERIMENT_PLAN_SCHEMA);
    const e = plan.experiments[0]!;
    expect(e.terminal).toBe(false);
    expect(e.next.map((n) => n.event)).toEqual(['begin-evaluation', 'fail']);
    expect(e.next[0]!.needs).toContain('datasetDigest');
    // Walk to evaluating; the plan then demands a bound eval receipt.
    const adv = await experimentAdvance(ID, { type: 'begin-evaluation', ...EVAL_BIND }, { ...p, apply: true });
    expect(adv.ok).toBe(true);
    const plan2 = await experimentPlanView({ ...p, hold: noHold });
    expect(plan2.experiments[0]!.next.map((n) => n.event)).toEqual([
      'record-eval', 'fail-eval', 'contain', 'close', 'fail',
    ]);
  });

  it('a corrupt journal yields zero experiments and an unverified pointer', async () => {
    const p = paths();
    experimentRegister(baseRecord(), { ...p, apply: true });
    const text = readFileSync(p.journalPath, 'utf8');
    const tampered = JSON.parse(text.trim().split('\n')[0]!);
    tampered.record.metric.name = 'forged';
    writeFileSync(p.journalPath, `${JSON.stringify(tampered)}\n`);
    const view = await experimentStatusView({ ...p, hold: noHold });
    expect(view.journal.state).toBe('corrupt');
    expect(view.journal.experiments).toBe(0);
    expect(view.experiments).toEqual([]);
  });
});

describe('guarded register', () => {
  it('dry run validates without writing; apply journals the genesis row', () => {
    const p = paths();
    const dry = experimentRegister(baseRecord(), { ...p });
    expect(dry.ok).toBe(true);
    if (dry.ok) {
      expect(dry.applied).toBe(false);
      expect(dry.record?.id).toBe(ID);
      expect(dry.record?.state).toBe('proposed');
    }
    expect(readExperimentJournal(p.journalPath).state).toBe('missing');
    const applied = experimentRegister(baseRecord(), { ...p, apply: true });
    expect(applied.ok && applied.applied).toBe(true);
    const read = readExperimentJournal(p.journalPath);
    expect(read.state === 'read' && read.rows).toHaveLength(1);
  });

  it('refuses malformed records and duplicates honestly', () => {
    const p = paths();
    expect(experimentRegister({ nope: true }, { ...p, apply: true })).toEqual({
      ok: false, applied: false, reason: 'invalid-record',
    });
    experimentRegister(baseRecord(), { ...p, apply: true });
    expect(experimentRegister(baseRecord(), { ...p, apply: true })).toEqual({
      ok: false, applied: false, reason: 'experiment-exists',
    });
  });
});

describe('guarded advance', () => {
  it('dry run plans the transition without appending; apply journals it', async () => {
    const p = paths();
    experimentRegister(baseRecord(), { ...p, apply: true });
    const event = { type: 'begin-evaluation' as const, ...EVAL_BIND };
    const dry = await experimentAdvance(ID, event, { ...p });
    expect(dry.ok).toBe(true);
    if (dry.ok) {
      expect(dry.applied).toBe(false);
      expect(dry.record?.state).toBe('evaluating');
    }
    let read = readExperimentJournal(p.journalPath);
    expect(read.state === 'read' && read.rows).toHaveLength(1);
    const applied = await experimentAdvance(ID, event, { ...p, apply: true });
    expect(applied.ok && applied.applied).toBe(true);
    read = readExperimentJournal(p.journalPath);
    expect(read.state === 'read' && read.rows).toHaveLength(2);
    // Re-applying the same evidence replays without a second row.
    const replay = await experimentAdvance(ID, event, { ...p, apply: true });
    expect(replay.ok && replay.replayed).toBe(true);
    read = readExperimentJournal(p.journalPath);
    expect(read.state === 'read' && read.rows).toHaveLength(2);
  });

  it('refuses unknown experiments and lets the state machine refuse bad transitions', async () => {
    const p = paths();
    experimentRegister(baseRecord(), { ...p, apply: true });
    expect(
      (await experimentAdvance('exp-nope', { type: 'fail', reason: 'x' }, { ...p, apply: true })),
    ).toEqual({ ok: false, applied: false, reason: 'unknown-experiment' });
    // record-eval before begin-evaluation is not-evaluating, in dry run too.
    const bad = await experimentAdvance(ID, { type: 'record-eval', receipt: RECEIPT as never }, { ...p });
    expect(bad).toEqual({ ok: false, applied: false, reason: 'not-evaluating' });
    const missing = await experimentAdvance(ID, { type: 'fail', reason: 'x' }, { ...p, journalPath: join(tmp(), 'absent.jsonl') });
    expect(missing.ok).toBe(false);
  });

  it('forwards the unattended hold as stopped: exposure freezes, containment does not', async () => {
    const p = paths();
    experimentRegister(baseRecord(), { ...p, apply: true });
    const evalEvent = { type: 'begin-evaluation' as const, ...EVAL_BIND };
    const receiptEvent = { type: 'record-eval' as const, receipt: RECEIPT };
    await experimentAdvance(ID, evalEvent, { ...p, apply: true });
    await experimentAdvance(ID, receiptEvent, { ...p, apply: true });
    const canaryEvent = { type: 'open-canary' as const, observation: SHADOW_OK };
    for (const apply of [false, true]) {
      const frozen = await experimentAdvance(ID, canaryEvent, { ...p, apply, hold: held });
      expect(frozen).toEqual({ ok: false, applied: false, reason: 'stop-frozen' });
    }
    // Evidence-recording and containment transitions still pass under the hold.
    const contained = await experimentAdvance(ID, { type: 'contain', reason: 'stop invoked' }, { ...p, apply: true, hold: held });
    expect(contained.ok && contained.record?.state).toBe('contained');
  });
});

describe('guarded activate', () => {
  async function toExpanded(p: ReturnType<typeof paths>) {
    for (const [type, payload] of [
      ['begin-evaluation', EVAL_BIND],
      ['record-eval', { receipt: RECEIPT }],
      ['open-canary', { observation: SHADOW_OK }],
      ['expand', { outcome: CANARY_OK }],
    ] as const) {
      const built = buildExperimentEvent(type, payload as never);
      expect(built.ok).toBe(true);
      if (built.ok) expect((await experimentAdvance(ID, built.event, { ...p, apply: true })).ok).toBe(true);
    }
  }

  it('refuses before expansion, self-activation and under the hold', async () => {
    const p = paths();
    experimentRegister(baseRecord(), { ...p, apply: true });
    expect(await experimentActivate(ID, 'activator', { ...p, apply: true })).toEqual({
      ok: false, applied: false, reason: 'not-expanded',
    });
    await toExpanded(p);
    expect(await experimentActivate(ID, 'candidate-writer', { ...p, apply: true })).toEqual({
      ok: false, applied: false, reason: 'candidate-self-activation',
    });
    expect(await experimentActivate(ID, 'activator', { ...p, apply: true, hold: held })).toEqual({
      ok: false, applied: false, reason: 'unattended-hold',
    });
    expect(await experimentActivate(ID, 'bad actor!', { ...p, apply: true })).toEqual({
      ok: false, applied: false, reason: 'invalid-actor',
    });
    expect(readActivePolicy(p.pointerPath, p.journalPath).state).toBe('missing');
  });

  it('dry run previews the pointer; apply publishes a journal-verified one', async () => {
    const p = paths();
    experimentRegister(baseRecord(), { ...p, apply: true });
    await toExpanded(p);
    const dry = await experimentActivate(ID, 'activator', { ...p });
    expect(dry.ok).toBe(true);
    if (dry.ok) {
      expect(dry.applied).toBe(false);
      expect(dry.pointer?.experimentId).toBe(ID);
      expect(dry.pointer?.activatedBy).toBe('activator');
    }
    expect(readActivePolicy(p.pointerPath, p.journalPath).state).toBe('missing');
    const applied = await experimentActivate(ID, 'activator', { ...p, apply: true });
    expect(applied.ok && applied.applied).toBe(true);
    const read = readActivePolicy(p.pointerPath, p.journalPath);
    expect(read.state).toBe('read');
    if (read.state === 'read') expect(read.pointer.policyDigest).toBe(D('2'));
  });
});

describe('buildExperimentEvent', () => {
  it('requires each event type its evidence fields and names unknown types', () => {
    expect(buildExperimentEvent('begin-evaluation', { datasetDigest: D('3') })).toEqual({
      ok: false, reason: 'missing-verifier-digest',
    });
    expect(buildExperimentEvent('record-eval', {})).toEqual({ ok: false, reason: 'missing-receipt' });
    expect(buildExperimentEvent('open-canary', { observation: [] })).toEqual({ ok: false, reason: 'missing-observation' });
    expect(buildExperimentEvent('expand', {})).toEqual({ ok: false, reason: 'missing-outcome' });
    expect(buildExperimentEvent('fail', {})).toEqual({ ok: false, reason: 'missing-reason' });
    expect(buildExperimentEvent('bogus', {})).toEqual({ ok: false, reason: 'unknown-event:bogus' });
    const ok = buildExperimentEvent('contain', { reason: 'why' });
    expect(ok.ok && ok.event).toEqual({ type: 'contain', reason: 'why' });
  });
});

describe('phm improve experiment CLI', () => {
  function recordFile(): string {
    const file = join(tmp(), 'record.json');
    writeFileSync(file, JSON.stringify(baseRecord()));
    return file;
  }
  const log = () => vi.spyOn(console, 'log').mockImplementation(() => {});
  const err = () => vi.spyOn(console, 'error').mockImplementation(() => {});

  it('dispatches status/plan as read-only JSON views', async () => {
    const out = log();
    expect(await cmdImprove(['experiment', 'status', '--json'])).toBe(0);
    const status = JSON.parse(String(out.mock.calls[0]?.[0]));
    expect(status.schema).toBe(EXPERIMENT_STATUS_SCHEMA);
    expect(status.journal.state).toBe('missing');
    expect(await cmdImprove(['experiment', 'plan', '--json'])).toBe(0);
    const plan = JSON.parse(String(out.mock.calls[1]?.[0]));
    expect(plan.schema).toBe(EXPERIMENT_PLAN_SCHEMA);
  });

  it('register dry-runs by default and --apply journals through the real store', async () => {
    const file = recordFile();
    const out = log();
    expect(await cmdImprove(['experiment', 'register', file])).toBe(0);
    expect(String(out.mock.calls[0]?.[0])).toContain('dry-run');
    expect(await cmdImprove(['experiment', 'register', file, '--apply', '--json'])).toBe(0);
    const applied = JSON.parse(String(out.mock.calls[1]?.[0]));
    expect(applied.ok && applied.applied).toBe(true);
    // The write landed under the isolated ASHLR_HOME, visible to status.
    expect(await cmdImprove(['experiment', 'status', '--json'])).toBe(0);
    const status = JSON.parse(String(out.mock.calls[2]?.[0]));
    expect(status.journal.experiments).toBe(1);
  });

  it('advance validates event shape and flags before touching the journal', async () => {
    err();
    expect(await cmdImprove(['experiment'])).toBe(2);
    expect(await cmdImprove(['experiment', 'bogus'])).toBe(2);
    expect(await cmdImprove(['experiment', 'advance', ID])).toBe(2);
    expect(await cmdImprove(['experiment', 'advance', ID, '--event', 'bogus'])).toBe(2);
    expect(await cmdImprove(['experiment', 'advance', ID, '--event', 'record-eval', '--receipt', 'not-json'])).toBe(2);
    expect(await cmdImprove(['experiment', 'advance', ID, '--event', 'fail', '--reason', 'x', '--bogus'])).toBe(2);
    expect(await cmdImprove(['experiment', 'activate', ID])).toBe(2);
    expect(await cmdImprove(['experiment', 'status', '--bogus'])).toBe(2);
  });

  it('advance reports refusals with exit 1 and never writes on dry run', async () => {
    const out = log();
    const file = recordFile();
    await cmdImprove(['experiment', 'register', file, '--apply']);
    out.mockClear();
    // record-eval before begin-evaluation refuses in dry run.
    expect(
      await cmdImprove(['experiment', 'advance', ID, '--event', 'record-eval', '--receipt', JSON.stringify(RECEIPT)]),
    ).toBe(1);
    expect(String(out.mock.calls[0]?.[0])).toContain('not-evaluating');
    // begin-evaluation dry run reports the planned record, journal stays at 1 row.
    expect(
      await cmdImprove([
        'experiment', 'advance', ID, '--event', 'begin-evaluation',
        '--dataset-digest', D('3'), '--verifier-digest', D('4'), '--report-id', 'passk-report-1',
      ]),
    ).toBe(0);
    expect(String(out.mock.calls[1]?.[0])).toContain('dry-run');
    expect(await cmdImprove(['experiment', 'status', '--json'])).toBe(0);
    const status = JSON.parse(String(out.mock.calls[2]?.[0]));
    expect(status.journal.rows).toBe(1);
    expect(status.experiments[0].state).toBe('proposed');
  });
});
