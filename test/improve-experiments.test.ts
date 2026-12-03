/**
 * improve.experiments — the improve.experiment.v1 state machine, its
 * digest-chained journal and the atomic active-policy pointer.
 * Hermetic: every test works inside a mkdtemp dir; nothing touches the
 * real home or any live policy surface.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ACTIVE_POLICY_SCHEMA,
  EXPERIMENT_SCHEMA,
  advanceExperiment,
  authorizedCandidatePermille,
  createExperiment,
  experimentJournalPath,
  experimentRecordDigest,
  parseExperimentRecord,
  readActivePolicy,
  readExperimentJournal,
  registerExperiment,
  writeActivePolicy,
} from '../src/core/improve/experiments.js';

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'phm-exp-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const H = (c: string) => c.repeat(40).slice(0, 40); // 40-hex git sha
const D = (c: string) => c.repeat(64).slice(0, 64); // 64-hex digest

function baseRecord(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: EXPERIMENT_SCHEMA,
    id: 'exp-routing-weights-1',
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

function journal(): { dir: string; journalPath: string; pointerPath: string } {
  const dir = tmp();
  return { dir, journalPath: experimentJournalPath(dir), pointerPath: join(dir, 'active-policy.json') };
}

function registered(j = journal()) {
  const reg = registerExperiment(j.journalPath, baseRecord());
  expect(reg.ok).toBe(true);
  return j;
}

describe('improve.experiment.v1 record validation', () => {
  it('accepts a well-formed proposed record and refuses exposure before it is earned', () => {
    expect(createExperiment(baseRecord()).ok).toBe(true);
    expect(createExperiment(baseRecord({ state: 'canary' })).ok).toBe(false);
    expect(
      createExperiment(
        baseRecord({
          allocation: { candidatePermille: 50, holdoutPermille: 100, minCompletedPerArm: 40, canaryPermille: 50, expandedPermille: 900 },
        }),
      ).ok,
    ).toBe(false);
    expect(createExperiment(baseRecord({ eval: { datasetDigest: D('3'), verifierDigest: null, reportId: null } })).ok).toBe(false);
    expect(createExperiment(baseRecord({ base: { headSha: H('a'), policyDigest: D('2') } })).ok).toBe(false);
    expect(
      createExperiment(baseRecord({ metric: { name: 'x', direction: 'increase', predictedDelta: -0.1 } })).ok,
    ).toBe(false);
  });

  it('refuses a record whose claimed exposure disagrees with its state', () => {
    const forged = baseRecord({
      state: 'shadow',
      allocation: { candidatePermille: 50, holdoutPermille: 100, minCompletedPerArm: 40, canaryPermille: 50, expandedPermille: 900 },
    });
    expect(parseExperimentRecord(forged)).toBeNull();
    const forgedCanary = baseRecord({
      state: 'canary',
      eval: { datasetDigest: D('3'), verifierDigest: D('4'), reportId: 'r' },
      allocation: { candidatePermille: 999, holdoutPermille: 100, minCompletedPerArm: 40, canaryPermille: 50, expandedPermille: 900 },
    });
    expect(parseExperimentRecord(forgedCanary)).toBeNull();
  });
});

describe('guarded transitions', () => {
  it('walks proposed -> evaluating -> shadow -> canary -> expanded', () => {
    const j = registered();
    let r = advanceExperiment(j.journalPath, 'exp-routing-weights-1', { type: 'begin-evaluation', ...EVAL_BIND });
    expect(r.ok && r.record.state).toBe('evaluating');
    r = advanceExperiment(j.journalPath, 'exp-routing-weights-1', { type: 'record-eval', receipt: RECEIPT });
    expect(r.ok && r.record.state).toBe('shadow');
    expect(authorizedCandidatePermille(r.record!)).toBe(0);
    r = advanceExperiment(j.journalPath, 'exp-routing-weights-1', { type: 'open-canary', observation: SHADOW_OK });
    expect(r.ok && r.record.state).toBe('canary');
    expect(authorizedCandidatePermille(r.record!)).toBe(50);
    r = advanceExperiment(j.journalPath, 'exp-routing-weights-1', { type: 'expand', outcome: CANARY_OK });
    expect(r.ok && r.record.state).toBe('expanded');
    expect(authorizedCandidatePermille(r.record!)).toBe(900);
    const read = readExperimentJournal(j.journalPath);
    expect(read.state).toBe('read');
    if (read.state === 'read') expect(read.rows).toHaveLength(5);
  });

  it('refuses stale head, stale dataset and candidate-authored verdicts', () => {
    const j = registered();
    advanceExperiment(j.journalPath, 'exp-routing-weights-1', { type: 'begin-evaluation', ...EVAL_BIND });
    for (const [patch, reason] of [
      [{ headSha: H('c') }, 'stale-head'],
      [{ datasetDigest: D('9') }, 'stale-dataset'],
      [{ verifierDigest: D('9') }, 'stale-verifier'],
      [{ reportId: 'other-report' }, 'stale-report'],
      [{ verifier: 'candidate-writer' }, 'candidate-authored-verdict'],
      [{ verdict: 'regressed' as const }, 'verdict-regressed'],
      [{ verdict: 'inconclusive' as const }, 'verdict-inconclusive'],
    ] as const) {
      const r = advanceExperiment(j.journalPath, 'exp-routing-weights-1', {
        type: 'record-eval',
        receipt: { ...RECEIPT, ...patch },
      });
      expect(r.ok).toBe(false);
      expect(r.reason).toBe(reason);
    }
    // Nothing was journaled by the refusals.
    const read = readExperimentJournal(j.journalPath);
    expect(read.state === 'read' && read.rows).toHaveLength(2);
  });

  it('refuses an underpowered canary and an unmet bound; inconclusive never expands', () => {
    const j = registered();
    advanceExperiment(j.journalPath, 'exp-routing-weights-1', { type: 'begin-evaluation', ...EVAL_BIND });
    advanceExperiment(j.journalPath, 'exp-routing-weights-1', { type: 'record-eval', receipt: RECEIPT });
    advanceExperiment(j.journalPath, 'exp-routing-weights-1', { type: 'open-canary', observation: SHADOW_OK });
    expect(
      advanceExperiment(j.journalPath, 'exp-routing-weights-1', {
        type: 'expand',
        outcome: { ...CANARY_OK, completedPerArm: { candidate: 39, control: 40 } },
      }).reason,
    ).toBe('underpowered-canary');
    expect(
      advanceExperiment(j.journalPath, 'exp-routing-weights-1', {
        type: 'expand',
        outcome: { ...CANARY_OK, observedDelta: null },
      }).reason,
    ).toBe('inconclusive-outcome');
    expect(
      advanceExperiment(j.journalPath, 'exp-routing-weights-1', {
        type: 'expand',
        outcome: { ...CANARY_OK, observedDelta: 0.01 },
      }).reason,
    ).toBe('bound-not-met');
    expect(
      advanceExperiment(j.journalPath, 'exp-routing-weights-1', {
        type: 'expand',
        outcome: { ...CANARY_OK, guardrailBreaches: 1 },
      }).reason,
    ).toBe('guardrail-breach');
  });

  it('Stop freezes exposure-increasing transitions but never containment', () => {
    const j = registered();
    advanceExperiment(j.journalPath, 'exp-routing-weights-1', { type: 'begin-evaluation', ...EVAL_BIND });
    advanceExperiment(j.journalPath, 'exp-routing-weights-1', { type: 'record-eval', receipt: RECEIPT });
    const stopped = { guards: { stopped: true } };
    expect(
      advanceExperiment(j.journalPath, 'exp-routing-weights-1', { type: 'open-canary', observation: SHADOW_OK }, stopped).reason,
    ).toBe('stop-frozen');
    // Reach canary without the guard, then freeze expansion.
    advanceExperiment(j.journalPath, 'exp-routing-weights-1', { type: 'open-canary', observation: SHADOW_OK });
    expect(
      advanceExperiment(j.journalPath, 'exp-routing-weights-1', { type: 'expand', outcome: CANARY_OK }, stopped).reason,
    ).toBe('stop-frozen');
    const c = advanceExperiment(j.journalPath, 'exp-routing-weights-1', { type: 'contain', reason: 'stop invoked' }, stopped);
    expect(c.ok && c.record.state).toBe('contained');
    expect(authorizedCandidatePermille(c.record!)).toBe(0);
  });

  it('contained cannot re-expand; close and fail are terminal', () => {
    const j = registered();
    advanceExperiment(j.journalPath, 'exp-routing-weights-1', { type: 'begin-evaluation', ...EVAL_BIND });
    advanceExperiment(j.journalPath, 'exp-routing-weights-1', { type: 'record-eval', receipt: RECEIPT });
    advanceExperiment(j.journalPath, 'exp-routing-weights-1', { type: 'open-canary', observation: SHADOW_OK });
    advanceExperiment(j.journalPath, 'exp-routing-weights-1', { type: 'contain', reason: 'guardrail' });
    expect(
      advanceExperiment(j.journalPath, 'exp-routing-weights-1', { type: 'expand', outcome: CANARY_OK }).reason,
    ).toBe('not-canary');
    const closed = advanceExperiment(j.journalPath, 'exp-routing-weights-1', { type: 'close', reason: 'done' });
    expect(closed.ok && closed.record.state).toBe('closed');
    expect(advanceExperiment(j.journalPath, 'exp-routing-weights-1', { type: 'fail', reason: 'x' }).reason).toBe('terminal-state');
  });

  it('replayed transition evidence is idempotent and writes no second row', () => {
    const j = registered();
    const ev = { type: 'begin-evaluation' as const, ...EVAL_BIND };
    advanceExperiment(j.journalPath, 'exp-routing-weights-1', ev);
    const replay = advanceExperiment(j.journalPath, 'exp-routing-weights-1', ev);
    expect(replay.ok && replay.replayed).toBe(true);
    const read = readExperimentJournal(j.journalPath);
    expect(read.state === 'read' && read.rows).toHaveLength(2);
    // The same evidence is always a replay; a different event on the
    // moved-on state still refuses honestly.
    const again = advanceExperiment(j.journalPath, 'exp-routing-weights-1', ev);
    expect(again.ok && again.replayed).toBe(true);
    expect(
      advanceExperiment(j.journalPath, 'exp-routing-weights-1', {
        type: 'begin-evaluation',
        datasetDigest: D('7'),
        verifierDigest: D('8'),
        reportId: 'other',
      }).reason,
    ).toBe('not-proposed');
  });
});

describe('journal integrity', () => {
  it('missing journal reads missing; malformed or tampered rows read corrupt', () => {
    const j = journal();
    expect(readExperimentJournal(j.journalPath).state).toBe('missing');
    registered(j);
    const text = readFileSync(j.journalPath, 'utf8');
    const lines = text.trim().split('\n');
    // Tamper with the first row's payload: digest no longer verifies.
    const tampered = JSON.parse(lines[0]!);
    tampered.record.metric.name = 'forged';
    writeFileSync(j.journalPath, `${JSON.stringify(tampered)}\n${lines.slice(1).join('\n')}\n`);
    expect(readExperimentJournal(j.journalPath).state).toBe('corrupt');
    // Restore, then drop the middle row: the prev chain breaks.
    writeFileSync(j.journalPath, `${lines.join('\n')}\n`);
    expect(readExperimentJournal(j.journalPath).state).toBe('read');
    advanceExperiment(j.journalPath, 'exp-routing-weights-1', { type: 'begin-evaluation', ...EVAL_BIND });
    advanceExperiment(j.journalPath, 'exp-routing-weights-1', { type: 'record-eval', receipt: RECEIPT });
    const lines2 = readFileSync(j.journalPath, 'utf8').trim().split('\n');
    expect(lines2).toHaveLength(3);
    writeFileSync(j.journalPath, `${lines2.filter((_, i) => i !== 1).join('\n')}\n`);
    expect(readExperimentJournal(j.journalPath).state).toBe('corrupt');
    // Corrupt journal refuses writes too.
    expect(
      advanceExperiment(j.journalPath, 'exp-routing-weights-1', { type: 'fail-eval', reason: 'x' }).reason,
    ).toBe('journal-corrupt');
  });
});

describe('active-policy pointer', () => {
  function toExpanded(j: ReturnType<typeof journal>) {
    advanceExperiment(j.journalPath, 'exp-routing-weights-1', { type: 'begin-evaluation', ...EVAL_BIND });
    advanceExperiment(j.journalPath, 'exp-routing-weights-1', { type: 'record-eval', receipt: RECEIPT });
    advanceExperiment(j.journalPath, 'exp-routing-weights-1', { type: 'open-canary', observation: SHADOW_OK });
    advanceExperiment(j.journalPath, 'exp-routing-weights-1', { type: 'expand', outcome: CANARY_OK });
  }

  it('activates only an expanded experiment, never by its own candidate author', () => {
    const j = registered();
    expect(writeActivePolicy(j.pointerPath, j.journalPath, 'exp-routing-weights-1', 'activator').reason).toBe('not-expanded');
    toExpanded(j);
    expect(writeActivePolicy(j.pointerPath, j.journalPath, 'exp-routing-weights-1', 'candidate-writer').reason).toBe(
      'candidate-self-activation',
    );
    const w = writeActivePolicy(j.pointerPath, j.journalPath, 'exp-routing-weights-1', 'activator');
    expect(w.ok).toBe(true);
    const read = readActivePolicy(j.pointerPath, j.journalPath);
    expect(read.state).toBe('read');
    if (read.state === 'read') {
      expect(read.pointer.schema).toBe(ACTIVE_POLICY_SCHEMA);
      expect(read.pointer.experimentId).toBe('exp-routing-weights-1');
    }
    // Idempotent: same activation writes nothing new.
    expect(writeActivePolicy(j.pointerPath, j.journalPath, 'exp-routing-weights-1', 'activator').ok).toBe(true);
  });

  it('containment after activation revokes the pointer on verified read', () => {
    const j = registered();
    toExpanded(j);
    writeActivePolicy(j.pointerPath, j.journalPath, 'exp-routing-weights-1', 'activator');
    advanceExperiment(j.journalPath, 'exp-routing-weights-1', { type: 'contain', reason: 'regression' });
    expect(readActivePolicy(j.pointerPath, j.journalPath).state).toBe('corrupt');
    expect(readActivePolicy(j.pointerPath).state).toBe('read'); // unverified read still parses
  });

  it('tampered pointer or unknown schema reads as no policy', () => {
    const j = registered();
    toExpanded(j);
    writeActivePolicy(j.pointerPath, j.journalPath, 'exp-routing-weights-1', 'activator');
    const good = JSON.parse(readFileSync(j.pointerPath, 'utf8'));
    writeFileSync(j.pointerPath, JSON.stringify({ ...good, policyDigest: D('f') }));
    expect(readActivePolicy(j.pointerPath, j.journalPath).state).toBe('corrupt');
    writeFileSync(j.pointerPath, JSON.stringify({ schema: 'improve.active-policy.v0', experimentId: 'x' }));
    expect(readActivePolicy(j.pointerPath, j.journalPath).state).toBe('corrupt');
    rmSync(j.pointerPath);
    expect(readActivePolicy(j.pointerPath, j.journalPath).state).toBe('missing');
  });
});

describe('record digest stability', () => {
  it('digests are canonical: key order does not change the digest', () => {
    const a = createExperiment(baseRecord());
    expect(a.ok).toBe(true);
    if (a.ok) {
      const rec = a.record as unknown as Record<string, unknown>;
      const reordered: Record<string, unknown> = {};
      for (const k of Object.keys(rec).reverse()) reordered[k] = rec[k];
      expect(experimentRecordDigest(parseExperimentRecord(reordered)!)).toBe(experimentRecordDigest(a.record));
    }
  });
});
