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
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { discoverBacklog } from '../src/core/improve/discover.js';
import {
  EXPERIMENT_STALLED_MS,
  classifyExperimentTransition,
  experimentBacklogItems,
  foldExperimentRows,
  foldLiveExposureExperiments,
  foldStalledExperiments,
} from '../src/core/improve/experiment-backlog.js';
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
function drive(j: Journal, id: string, kind: Kind, registerAt: string, steps: Step[]): void {
  const reg = registerExperiment(j.journalPath, record(id, kind), { now: () => registerAt });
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

  it('emits only the unallocated-exposure item for a healthy verified pointer', async () => {
    const j = journal();
    // Walk one experiment to expanded, then activate it as a different actor.
    drive(j, 'exp-good', 'routing', daysAgo(3), [
      bindEval(daysAgo(3)), recordEval(daysAgo(3, 1)), openCanary(daysAgo(3, 2)), expand(daysAgo(3, 3)),
    ]);
    const w = writeActivePolicy(j.pointerPath, j.journalPath, 'exp-good', 'activation-writer', { now: () => daysAgo(1) });
    expect(w.ok).toBe(true);
    const items = await experimentBacklogItems({ repo: REPO, journalPath: j.journalPath, pointerPath: j.pointerPath, now: NOW });
    // The pointer verifies, so no pointer-health item; expanded is the
    // deployed goal state, so no stall item either — but the granted
    // live exposure has no consumer, which is exactly the new cell.
    expect(items.filter((i) => i.id.startsWith('improve-exp-policy-'))).toHaveLength(0);
    expect(items.filter((i) => i.id.startsWith('improve-exp-stalled-'))).toHaveLength(0);
    const unallocated = items.filter((i) => i.id.startsWith('improve-exp-unallocated-'));
    expect(unallocated).toHaveLength(1);
    expect(unallocated[0]!.priority).toBe(2);
    expect(unallocated[0]!.prompt).toContain('exp-good');
    expect(unallocated[0]!.prompt).toContain('900‰');
    expect(unallocated[0]!.prompt).toContain('active-policy pointer names exp-good');
    expect(unallocated[0]!.prompt).toContain('no allocation path consumes');
  });

  it('emits the unallocated-exposure item for a canary with no pointer', async () => {
    const j = journal();
    drive(j, 'exp-canary-live', 'prompt', daysAgo(2), [
      bindEval(daysAgo(2)), recordEval(daysAgo(2, 1)), openCanary(daysAgo(2, 2)),
    ]);
    // A pre-live experiment grants nothing and stays quiet.
    drive(j, 'exp-shadow', 'skill', daysAgo(1), [bindEval(daysAgo(1)), recordEval(daysAgo(1, 1))]);
    const items = await experimentBacklogItems({ repo: REPO, journalPath: j.journalPath, pointerPath: j.pointerPath, now: NOW });
    const unallocated = items.filter((i) => i.id.startsWith('improve-exp-unallocated-'));
    expect(unallocated).toHaveLength(1);
    expect(unallocated[0]!.prompt).toContain('exp-canary-live');
    expect(unallocated[0]!.prompt).toContain('prompt policy');
    expect(unallocated[0]!.prompt).toContain('50‰');
    expect(unallocated[0]!.prompt).toContain('canary');
    expect(unallocated[0]!.prompt).not.toContain('exp-shadow');
    expect(unallocated[0]!.prompt).not.toContain('active-policy pointer names');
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
    // A still-live canary alongside them keeps the cell lit.
    drive(j, 'exp-canary-in', 'skill', daysAgo(1), [
      bindEval(daysAgo(1)), recordEval(daysAgo(1, 1)), openCanary(daysAgo(1, 2)),
    ]);
    const read = readExperimentJournal(j.journalPath);
    expect(read.state).toBe('read');
    if (read.state !== 'read') return;
    const live = foldLiveExposureExperiments(read.rows);
    expect(live.map((e) => e.id)).toEqual(['exp-canary-in']);
    expect(live[0]!.state).toBe('canary');
    expect(live[0]!.permille).toBe(50);
    const items = await experimentBacklogItems({ repo: REPO, journalPath: j.journalPath, pointerPath: j.pointerPath, now: NOW });
    const unallocated = items.filter((i) => i.id.startsWith('improve-exp-unallocated-'));
    expect(unallocated).toHaveLength(1);
    expect(unallocated[0]!.prompt).toContain('exp-canary-in');
    expect(unallocated[0]!.prompt).not.toContain('exp-canary-out');
    expect(unallocated[0]!.prompt).not.toContain('exp-expanded-out');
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
});
