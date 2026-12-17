/**
 * improve.experiment-policy-apply — the per-job policy consumer that
 * resolves each stamped job's arm policyDigest through the
 * improve.policy-document.v1 store and applies it before launch:
 * 'prompt' fragments append to the job's dispatch prompt file and
 * 'routing' lane hints write onto the job's preferred_lane queue
 * surfaces. Hermetic: journal, policy-document store, queue, ready.tsv,
 * jobs-ledger and prompt fixtures live in mkdtemp dirs.
 */
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EXPERIMENT_POLICY_APPLY_PLAN_SCHEMA,
  EXPERIMENT_POLICY_APPLY_SCHEMA,
  EXPERIMENT_POLICY_FRAGMENT_MAX,
  EXPERIMENT_ROUTING_APPLY_PLAN_SCHEMA,
  planExperimentPolicyApply,
  planExperimentRoutingApply,
  promptPolicyFragment,
  routingPolicyLane,
  syncExperimentPolicyApply,
} from '../src/core/improve/experiment-policy-apply.js';
import {
  advanceExperiment,
  experimentJournalPath,
  parseExperimentRecord,
  readExperimentJournal,
  registerExperiment,
  type ExperimentRecord,
} from '../src/core/improve/experiments.js';
import {
  canonicalPolicyDocument,
  policyDocumentStorePath,
  putPolicyDocument,
  readPolicyDocumentStore,
  type PolicyDocument,
} from '../src/core/improve/policy-documents.js';
import { liveExperimentRecords } from '../src/core/improve/experiment-stamp.js';
import { cmdImprove } from '../src/cli/improve.js';

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'phm-exp-apply-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  vi.unstubAllEnvs();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const H = (c: string) => c.repeat(40).slice(0, 40);
const D = (c: string) => c.repeat(64).slice(0, 64);
const ID = 'exp-apply-1';

function record(over: Record<string, unknown> = {}): ExperimentRecord {
  const parsed = parseExperimentRecord({
    schema: 'improve.experiment.v1',
    id: ID,
    ownerScope: 'phantom-fleet',
    dataClass: 'public',
    kind: 'prompt',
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

function promptDoc(surface: string, content: unknown): PolicyDocument {
  const doc = canonicalPolicyDocument({
    schema: 'improve.policy-document.v1',
    kind: 'prompt',
    surface,
    revision: 'r1',
    content,
  });
  if (!doc) throw new Error('fixture document failed validation');
  return doc;
}

function routingDoc(surface: string, content: unknown): PolicyDocument {
  const doc = canonicalPolicyDocument({
    schema: 'improve.policy-document.v1',
    kind: 'routing',
    surface,
    revision: 'r1',
    content,
  });
  if (!doc) throw new Error('fixture document failed validation');
  return doc;
}

const BASE_FRAGMENT = 'Keep the diff minimal and run the affected tests first.';
const CANDIDATE_FRAGMENT = 'Always add a regression test beside every fix.';

/**
 * One fixture dir holding the experiment journal, the policy-document
 * store, the queue, the jobs ledger and the prompts dir — the same
 * layout syncExperimentPolicyApply resolves from runsDir/journalPath.
 * Base/candidate digests come from real putPolicyDocument calls so the
 * record pins exactly what the store holds.
 */
function fixture(opts: {
  state?: 'canary' | 'expanded';
  kind?: ExperimentRecord['kind'];
  docKind?: 'prompt' | 'routing';
  baseContent?: unknown;
  candidateContent?: unknown;
  publishDocs?: boolean;
  queue?: string;
  ready?: string;
  jobs?: string;
  prompts?: Record<string, string>;
} = {}) {
  const dir = tmp();
  const journalPath = experimentJournalPath(dir);
  let baseDigest = D('1');
  let candidateDigest = D('2');
  if (opts.publishDocs !== false) {
    const makeDoc = opts.docKind === 'routing' ? routingDoc : promptDoc;
    const baseContent = opts.baseContent ?? (opts.docKind === 'routing' ? { preferred_lane: 'claude' } : { fragment: BASE_FRAGMENT });
    const candidateContent = opts.candidateContent ?? (opts.docKind === 'routing' ? { preferred_lane: 'devin' } : { fragment: CANDIDATE_FRAGMENT });
    const basePut = putPolicyDocument(makeDoc('base.fragment', baseContent), { dir });
    const candPut = putPolicyDocument(makeDoc('cand.fragment', candidateContent), { dir });
    if (basePut.ok) baseDigest = basePut.digest;
    if (candPut.ok) candidateDigest = candPut.digest;
  }
  const base = record({
    id: ID,
    kind: opts.kind ?? 'prompt',
    base: { headSha: H('a'), policyDigest: baseDigest },
    candidate: { headSha: H('b'), policyDigest: candidateDigest, author: 'candidate-writer' },
  });
  expect(registerExperiment(journalPath, base).ok).toBe(true);
  expect(advanceExperiment(journalPath, ID, BIND).ok).toBe(true);
  expect(advanceExperiment(journalPath, ID, { type: 'record-eval', receipt: RECEIPT }).ok).toBe(true);
  expect(advanceExperiment(journalPath, ID, { type: 'open-canary', observation: SHADOW_OK }).ok).toBe(true);
  if ((opts.state ?? 'canary') === 'expanded') {
    expect(advanceExperiment(journalPath, ID, { type: 'expand', outcome: CANARY_OK }).ok).toBe(true);
  }

  const runsDir = tmp();
  const queueDir = join(runsDir, 'queue');
  const promptsDir = join(queueDir, 'prompts');
  mkdirSync(promptsDir, { recursive: true });
  const queuePath = join(queueDir, 'router-queue.md');
  writeFileSync(queuePath, opts.queue ?? '');
  const readyPath = join(queueDir, 'ready.tsv');
  if (opts.ready !== undefined) writeFileSync(readyPath, opts.ready);
  const jobsDir = join(runsDir, 'metrics');
  mkdirSync(jobsDir, { recursive: true });
  const jobsPath = join(jobsDir, 'jobs.jsonl');
  writeFileSync(jobsPath, opts.jobs ?? '');
  for (const [jobId, text] of Object.entries(opts.prompts ?? {})) {
    writeFileSync(join(promptsDir, `${jobId}.md`), text);
  }
  return { dir, journalPath, runsDir, queuePath, readyPath, jobsPath, promptsDir, baseDigest, candidateDigest };
}

const QUEUE = [
  '- CLAIMED 14:26 dispatchd codex-personal RQ-APPLY-1 (P1, repo=phantom, ab=exp-apply-1 arm=candidate): candidate job',
  '- READY RQ-APPLY-2 (P1, repo=phantom, ab=exp-apply-1 arm=control): control job',
  '- READY RQ-APPLY-3 (P1, repo=phantom, ab=exp-apply-1 arm=control): already launched',
  '- READY RQ-APPLY-4 (P1, repo=phantom): unlabeled',
  '- READY RQ-APPLY-5 (P1, repo=phantom, ab=exp-other arm=candidate): foreign experiment',
  '- READY RQ-APPLY-6 (P1, repo=phantom, ab=exp-apply-1): missing arm',
  '- RUNNING RQ-APPLY-7 (P1, repo=phantom, ab=exp-apply-1 arm=candidate): running',
  'not a queue line at all',
  '',
].join('\n');

const JOBS = [
  JSON.stringify({ event: 'launch', job: 'RQ-APPLY-3', ts: '2026-01-01T00:01:00Z' }),
  '',
].join('\n');

const PROMPTS: Record<string, string> = {
  'RQ-APPLY-1': 'Job RQ-APPLY-1 prompt body.\n\nDo the task.\n',
  'RQ-APPLY-2': 'Job RQ-APPLY-2 prompt body.\n\nDo the task.',
  'RQ-APPLY-3': 'Job RQ-APPLY-3 prompt body.\n',
  'RQ-APPLY-5': 'Job RQ-APPLY-5 prompt body.\n',
  'RQ-APPLY-6': 'Job RQ-APPLY-6 prompt body.\n',
};

describe('promptPolicyFragment', () => {
  it('extracts bare-string and {fragment} content, rejects everything else', () => {
    expect(promptPolicyFragment(promptDoc('s', 'run the tests twice'))).toBe('run the tests twice');
    expect(promptPolicyFragment(promptDoc('s', { fragment: 'add a regression test' }))).toBe('add a regression test');
    expect(promptPolicyFragment(promptDoc('s', { fragment: '  padded  ' }))).toBe('padded');
    expect(promptPolicyFragment(promptDoc('s', { other: 'no fragment key' }))).toBeNull();
    expect(promptPolicyFragment(promptDoc('s', 42))).toBeNull();
    expect(promptPolicyFragment(promptDoc('s', ''))).toBeNull();
    expect(promptPolicyFragment(promptDoc('s', '   '))).toBeNull();
    expect(promptPolicyFragment(promptDoc('s', 'x'.repeat(EXPERIMENT_POLICY_FRAGMENT_MAX + 1)))).toBeNull();
    expect(promptPolicyFragment(promptDoc('s', 'has\ttab'))).toBeNull();
    expect(promptPolicyFragment(promptDoc('s', 'line one\nline two'))).toBe('line one\nline two');
    // A non-prompt document never yields a fragment even when content matches.
    const routing = canonicalPolicyDocument({
      schema: 'improve.policy-document.v1', kind: 'routing', surface: 's', revision: 'r',
      content: { fragment: 'not a prompt' },
    })!;
    expect(promptPolicyFragment(routing)).toBeNull();
  });
});

describe('planExperimentPolicyApply', () => {
  function liveRecords(f: ReturnType<typeof fixture>) {
    return liveExperimentRecords(readExperimentJournal(f.journalPath));
  }

  it('plans per-arm overlays only for live prompt-kind stamped jobs', () => {
    const f = fixture({ queue: QUEUE });
    const store = readPolicyDocumentStore({ dir: f.dir });
    const plan = planExperimentPolicyApply({
      experiments: liveRecords(f),
      queueText: QUEUE,
      executedJobIds: new Set(['RQ-APPLY-3']),
      store,
    });
    expect(plan.schema).toBe(EXPERIMENT_POLICY_APPLY_PLAN_SCHEMA);
    expect(plan.experiments).toHaveLength(1);
    expect(plan.experiments[0]!.id).toBe(ID);
    expect(plan.experiments[0]!.base.resolution).toBe('fragment');
    expect(plan.experiments[0]!.candidate.resolution).toBe('fragment');
    expect(plan.counts.labeled).toBe(5);
    expect(plan.counts.running).toBe(1);
    expect(plan.counts.foreignExperiment).toBe(1);
    expect(plan.counts.badArm).toBe(1);
    expect(plan.counts.executed).toBe(1);
    expect(plan.counts.planned).toBe(2);
    const byJob = new Map(plan.overlays.map((o) => [o.jobId, o]));
    expect(byJob.get('RQ-APPLY-1')!.arm).toBe('candidate');
    expect(byJob.get('RQ-APPLY-1')!.fragment).toBe(CANDIDATE_FRAGMENT);
    expect(byJob.get('RQ-APPLY-1')!.policyDigest).toBe(f.candidateDigest);
    expect(byJob.get('RQ-APPLY-2')!.arm).toBe('control');
    expect(byJob.get('RQ-APPLY-2')!.fragment).toBe(BASE_FRAGMENT);
    expect(byJob.get('RQ-APPLY-2')!.policyDigest).toBe(f.baseDigest);
    expect(plan.overlaysTruncated).toBe(false);
  });

  it('counts policy resolution outcomes honestly per arm', () => {
    // Candidate doc is prompt-kind but not fragment-shaped; base digest has
    // no stored document (publishDocs:false leaves D('1')/D('2') unstored).
    const f = fixture({
      queue: '- READY RQ-X-1 (P1, repo=phantom, ab=exp-apply-1 arm=candidate): t\n- READY RQ-X-2 (P1, repo=phantom, ab=exp-apply-1 arm=control): t\n',
      publishDocs: false,
    });
    const store = readPolicyDocumentStore({ dir: f.dir });
    const plan = planExperimentPolicyApply({
      experiments: liveRecords(f), queueText: '- READY RQ-X-1 (P1, repo=phantom, ab=exp-apply-1 arm=candidate): t\n- READY RQ-X-2 (P1, repo=phantom, ab=exp-apply-1 arm=control): t\n',
      store,
    });
    // Store is 'missing' (no file) — every digest resolves unknown, never default.
    expect(plan.counts.policyUnknown).toBe(2);
    expect(plan.counts.planned).toBe(0);
    expect(plan.overlays).toEqual([]);
    expect(plan.experiments[0]!.base.resolution).toBe('unknown');
    expect(plan.experiments[0]!.candidate.resolution).toBe('unknown');
  });

  it('distinguishes default, mismatch and invalid resolutions', () => {
    const dir = tmp();
    // Store read fine but holds nothing for the pinned digests → 'default'.
    putPolicyDocument(promptDoc('other.surface', { fragment: 'unrelated' }), { dir });
    const journalPath = experimentJournalPath(dir);
    const base = record({ id: ID });
    expect(registerExperiment(journalPath, base).ok).toBe(true);
    expect(advanceExperiment(journalPath, ID, BIND).ok).toBe(true);
    expect(advanceExperiment(journalPath, ID, { type: 'record-eval', receipt: RECEIPT }).ok).toBe(true);
    expect(advanceExperiment(journalPath, ID, { type: 'open-canary', observation: SHADOW_OK }).ok).toBe(true);
    const store = readPolicyDocumentStore({ dir });
    const queueText = '- READY RQ-D-1 (P1, repo=phantom, ab=exp-apply-1 arm=candidate): t\n- READY RQ-D-2 (P1, repo=phantom, ab=exp-apply-1 arm=control): t\n';
    const plan = planExperimentPolicyApply({
      experiments: liveExperimentRecords(readExperimentJournal(journalPath)),
      queueText,
      store,
    });
    expect(plan.counts.policyDefault).toBe(2);
    expect(plan.counts.planned).toBe(0);

    // Now store docs that resolve to mismatch and invalid.
    const routingDoc = canonicalPolicyDocument({
      schema: 'improve.policy-document.v1', kind: 'routing', surface: 'weights', revision: 'r', content: {},
    })!;
    const routingPut = putPolicyDocument(routingDoc, { dir });
    const badPrompt = canonicalPolicyDocument({
      schema: 'improve.policy-document.v1', kind: 'prompt', surface: 'bad', revision: 'r', content: { nope: 1 },
    })!;
    const badPut = putPolicyDocument(badPrompt, { dir });
    expect(routingPut.ok && badPut.ok).toBe(true);
    // Re-journal is not possible (ids are unique); instead build records
    // directly for the pure plan — live exposure is the caller's input.
    const mismatchRec = record({
      id: 'exp-mismatch', state: 'canary', eval: EVAL_BOUND,
      base: { headSha: H('a'), policyDigest: badPut.ok ? badPut.digest : D('9') },
      candidate: { headSha: H('b'), policyDigest: routingPut.ok ? routingPut.digest : D('8'), author: 'w' },
      allocation: { candidatePermille: 50, holdoutPermille: 100, minCompletedPerArm: 40, canaryPermille: 50, expandedPermille: 900 },
    });
    const queueText2 = '- READY RQ-M-1 (P1, repo=phantom, ab=exp-mismatch arm=candidate): t\n- READY RQ-M-2 (P1, repo=phantom, ab=exp-mismatch arm=control): t\n';
    const plan2 = planExperimentPolicyApply({
      experiments: [mismatchRec],
      queueText: queueText2,
      store: readPolicyDocumentStore({ dir }),
    });
    expect(plan2.counts.policyMismatch).toBe(1);   // candidate → routing doc
    expect(plan2.counts.policyInvalid).toBe(1);   // control → prompt doc, no fragment
    expect(plan2.counts.planned).toBe(0);
    expect(plan2.experiments[0]!.candidate.resolution).toBe('mismatch');
    expect(plan2.experiments[0]!.base.resolution).toBe('invalid');
  });

  it('allocates nothing for non-prompt live kinds and honors the overlay cap', () => {
    const f = fixture({ kind: 'routing', queue: QUEUE });
    const plan = planExperimentPolicyApply({
      experiments: liveRecords(f),
      queueText: QUEUE,
      store: readPolicyDocumentStore({ dir: f.dir }),
    });
    expect(plan.experiments).toEqual([]);
    expect(plan.counts.labeled).toBe(5);
    expect(plan.counts.foreignExperiment).toBe(5);
    expect(plan.counts.planned).toBe(0);

    const g = fixture({ queue: QUEUE });
    const capped = planExperimentPolicyApply({
      experiments: liveRecords(g),
      queueText: QUEUE,
      store: readPolicyDocumentStore({ dir: g.dir }),
      maxOverlays: 1,
    });
    expect(capped.overlays).toHaveLength(1);
    expect(capped.overlaysTruncated).toBe(true);
  });
});

describe('routingPolicyLane', () => {
  it('extracts lane hints and rejects non-lane content', () => {
    expect(routingPolicyLane(routingDoc('s', 'claude'))).toBe('claude');
    expect(routingPolicyLane(routingDoc('s', { preferred_lane: 'devin' }))).toBe('devin');
    expect(routingPolicyLane(routingDoc('s', { preferred_lane: 'devin', weights: { a: 1 } }))).toBe('devin');
    expect(routingPolicyLane(routingDoc('s', { other: 'x' }))).toBeNull();
    expect(routingPolicyLane(routingDoc('s', 42))).toBeNull();
    expect(routingPolicyLane(routingDoc('s', 'Bad Lane!'))).toBeNull();
    expect(routingPolicyLane(routingDoc('s', '-leading-dash'))).toBeNull();
    // Local pins and the no-preference sentinel never become hints.
    expect(routingPolicyLane(routingDoc('s', 'codex-local'))).toBeNull();
    expect(routingPolicyLane(routingDoc('s', 'omlx'))).toBeNull();
    expect(routingPolicyLane(routingDoc('s', 'any'))).toBeNull();
    expect(routingPolicyLane(routingDoc('s', { preferred_lane: 'codex-local' }))).toBeNull();
    expect(routingPolicyLane(routingDoc('s', 'claude-api'))).toBe('claude-api');
    // A non-routing document never yields a lane even when content matches.
    expect(routingPolicyLane(promptDoc('s', { preferred_lane: 'claude' }))).toBeNull();
    expect(routingPolicyLane(promptDoc('s', 'claude'))).toBeNull();
  });
});

describe('planExperimentRoutingApply', () => {
  function liveRecords(f: ReturnType<typeof fixture>) {
    return liveExperimentRecords(readExperimentJournal(f.journalPath));
  }

  const ROUTE_QUEUE = [
    '- READY RQ-R-1 (P1, repo=phantom, ab=exp-apply-1 arm=candidate): cand',
    '- READY RQ-R-2 (P1, repo=phantom, ab=exp-apply-1 arm=control, preferred_lane=old-lane): ctrl stale hint',
    '- READY RQ-R-3 (P1, repo=phantom, ab=exp-apply-1 arm=control): ctrl2',
    '- READY RQ-R-4 (P1, repo=phantom): unlabeled',
    '- RUNNING RQ-R-5 (P1, repo=phantom, ab=exp-apply-1 arm=candidate): running',
    '',
  ].join('\n');

  const ROUTE_READY = [
    'RQ-R-1\tashlrai/phantom\tdevin\tfrontier\tprompts/RQ-R-1.md\t{"needs":["git"]}',
    'RQ-R-2\tashlrai/phantom\tdevin\tfrontier\tprompts/RQ-R-2.md\t{"preferred_lane":"devin","needs":["git"]}',
    'RQ-R-3\tashlrai/phantom\tclaude\tfrontier\tprompts/RQ-R-3.md',
    'RQ-R-9\tashlrai/phantom\tdevin\tfrontier\tprompts/RQ-R-9.md\t{"needs":[]}',
    '',
  ].join('\n');

  function routeFixture(opts: Parameters<typeof fixture>[0] = {}) {
    return fixture({ kind: 'routing', docKind: 'routing', queue: ROUTE_QUEUE, ready: ROUTE_READY, ...opts });
  }

  it('plans per-arm lane hints onto envelope attrs and spec cells', () => {
    const f = routeFixture();
    const store = readPolicyDocumentStore({ dir: f.dir });
    const plan = planExperimentRoutingApply({
      experiments: liveRecords(f),
      queueText: ROUTE_QUEUE,
      readyText: ROUTE_READY,
      store,
    });
    expect(plan.schema).toBe(EXPERIMENT_ROUTING_APPLY_PLAN_SCHEMA);
    expect(plan.experiments).toHaveLength(1);
    expect(plan.experiments[0]!.base.resolution).toBe('lane');
    expect(plan.experiments[0]!.candidate.resolution).toBe('lane');
    expect(plan.counts.labeled).toBe(3);
    expect(plan.counts.running).toBe(1);
    expect(plan.counts.resolved).toBe(3);
    expect(plan.counts.planned).toBe(3);
    expect(plan.counts.queueEdits).toBe(3);
    expect(plan.counts.readyEdits).toBe(2);
    expect(plan.counts.readyAlready).toBe(0);
    expect(plan.counts.readyNoRow).toBe(0);
    expect(plan.counts.readyInvalid).toBe(0);
    expect(plan.editsTruncated).toBe(false);

    // Envelope edits: append where no lane attr exists, replace where one does.
    const q1 = plan.queueEdits.find((e) => e.jobId === 'RQ-R-1')!;
    expect(q1.preferredLane).toBe('devin');
    expect(q1.after).toContain('arm=candidate, preferred_lane=devin');
    const q2 = plan.queueEdits.find((e) => e.jobId === 'RQ-R-2')!;
    expect(q2.preferredLane).toBe('claude');
    expect(q2.after).toContain('preferred_lane=claude');
    expect(q2.after).not.toContain('old-lane');
    const q3 = plan.queueEdits.find((e) => e.jobId === 'RQ-R-3')!;
    expect(q3.after).toContain('arm=control, preferred_lane=claude');

    // Spec-cell edits carry only the spec cell rewrite.
    const r1 = plan.readyEdits.find((e) => e.jobId === 'RQ-R-1')!;
    expect(r1.after).toContain('{"needs":["git"],"preferred_lane":"devin"}');
    const r2 = plan.readyEdits.find((e) => e.jobId === 'RQ-R-2')!;
    expect(r2.after).toContain('{"preferred_lane":"claude","needs":["git"]}');
    // The spec-less RQ-R-3 row is delegated to the envelope edit.
    expect(plan.readyEdits.some((e) => e.jobId === 'RQ-R-3')).toBe(false);
  });

  it('counts already-covered surfaces and delegates spec-less rows to the envelope', () => {
    const queue = [
      '- READY RQ-A-1 (P1, repo=phantom, ab=exp-apply-1 arm=candidate, preferred_lane=devin): t',
      '- READY RQ-A-2 (P1, repo=phantom, ab=exp-apply-1 arm=control, pool=claude): t',
      '',
    ].join('\n');
    const ready = [
      'RQ-A-1\tashlrai/phantom\tdevin\tfrontier\tprompts/RQ-A-1.md\t{"preferred_lane":"devin"}',
      'RQ-A-2\tashlrai/phantom\tclaude\tfrontier\tprompts/RQ-A-2.md',
      '',
    ].join('\n');
    const f = routeFixture({ queue, ready });
    const plan = planExperimentRoutingApply({
      experiments: liveRecords(f),
      queueText: queue,
      readyText: ready,
      store: readPolicyDocumentStore({ dir: f.dir }),
    });
    // pool=claude already expresses the control arm's lane via
    // from_envelope precedence — no envelope edit needed.
    expect(plan.counts.queueAlready).toBe(2);
    expect(plan.counts.readyAlready).toBe(1);
    expect(plan.counts.alreadyCovered).toBe(2);
    expect(plan.counts.planned).toBe(0);
    expect(plan.queueEdits).toEqual([]);
    expect(plan.readyEdits).toEqual([]);
    expect(plan.editsTruncated).toBe(false);
  });

  it('distinguishes default, unknown, mismatch and invalid arm resolutions', () => {
    // Store read fine but holds nothing for the pinned digests → 'default'.
    const f = routeFixture({ publishDocs: false });
    putPolicyDocument(routingDoc('unrelated', { preferred_lane: 'devin' }), { dir: f.dir });
    const planDefault = planExperimentRoutingApply({
      experiments: liveRecords(f),
      queueText: ROUTE_QUEUE,
      readyText: ROUTE_READY,
      store: readPolicyDocumentStore({ dir: f.dir }),
    });
    expect(planDefault.counts.policyDefault).toBe(3);
    expect(planDefault.counts.resolved).toBe(0);
    expect(planDefault.queueEdits).toEqual([]);

    // Missing store → every digest 'unknown', nothing planned.
    const g = routeFixture({ publishDocs: false });
    const planUnknown = planExperimentRoutingApply({
      experiments: liveRecords(g),
      queueText: ROUTE_QUEUE,
      readyText: ROUTE_READY,
      store: readPolicyDocumentStore({ dir: g.dir }),
    });
    expect(planUnknown.counts.policyUnknown).toBe(3);
    expect(planUnknown.counts.planned).toBe(0);

    // Routing-kind record pinned to prompt documents → 'mismatch'.
    const h = routeFixture({ docKind: 'prompt' });
    const planMismatch = planExperimentRoutingApply({
      experiments: liveRecords(h),
      queueText: ROUTE_QUEUE,
      readyText: ROUTE_READY,
      store: readPolicyDocumentStore({ dir: h.dir }),
    });
    expect(planMismatch.counts.policyMismatch).toBe(3);
    expect(planMismatch.counts.planned).toBe(0);

    // Routing documents whose content is not lane-shaped → 'invalid'.
    const i = routeFixture({
      baseContent: { preferred_lane: 'codex-local' },
      candidateContent: 'not a lane!!',
    });
    const planInvalid = planExperimentRoutingApply({
      experiments: liveRecords(i),
      queueText: ROUTE_QUEUE,
      readyText: ROUTE_READY,
      store: readPolicyDocumentStore({ dir: i.dir }),
    });
    expect(planInvalid.counts.policyInvalid).toBe(3);
    expect(planInvalid.counts.planned).toBe(0);
    expect(planInvalid.experiments[0]!.base.resolution).toBe('invalid');
    expect(planInvalid.experiments[0]!.candidate.resolution).toBe('invalid');
  });

  it('honors the edit cap and reports truncation honestly', () => {
    const f = routeFixture();
    const plan = planExperimentRoutingApply({
      experiments: liveRecords(f),
      queueText: ROUTE_QUEUE,
      readyText: ROUTE_READY,
      store: readPolicyDocumentStore({ dir: f.dir }),
      maxEdits: 1,
    });
    // First job's envelope edit lands; everything after is withheld.
    expect(plan.queueEdits).toHaveLength(1);
    expect(plan.readyEdits).toHaveLength(0);
    expect(plan.editsTruncated).toBe(true);
    expect(plan.counts.planned).toBe(1);
    expect(plan.counts.uncovered).toBe(2);
  });

  it('counts invalid spec cells and uncovered jobs without repairing them', () => {
    const queue = [
      '- READY RQ-B-1 (P1, repo=phantom, ab=exp-apply-1 arm=candidate, preferred_lane=devin): t',
      '- READY RQ-B-2 (P1, repo=phantom, ab=exp-apply-1 arm=control): t',
      '',
    ].join('\n');
    const ready = [
      'RQ-B-1\tashlrai/phantom\tdevin\tfrontier\tprompts/RQ-B-1.md\t{"bogus_key":1}',
      'RQ-B-2\tashlrai/phantom\tclaude\tfrontier\tprompts/RQ-B-2.md\tnot-json',
      '',
    ].join('\n');
    const f = routeFixture({ queue, ready });
    const plan = planExperimentRoutingApply({
      experiments: liveRecords(f),
      queueText: queue,
      readyText: ready,
      store: readPolicyDocumentStore({ dir: f.dir }),
    });
    // RQ-B-1's envelope already carries the lane but its cell is a foreign
    // spec shape — nothing emitted, honestly uncovered. RQ-B-2's dead cell
    // does not block its envelope edit.
    expect(plan.counts.queueAlready).toBe(1);
    expect(plan.counts.readyInvalid).toBe(2);
    expect(plan.counts.uncovered).toBe(1);
    expect(plan.counts.alreadyCovered).toBe(0);
    expect(plan.counts.planned).toBe(1);
    expect(plan.queueEdits.map((e) => e.jobId)).toEqual(['RQ-B-2']);
    expect(plan.readyEdits).toEqual([]);
  });

  it('plans envelope edits alone when no ready text was read', () => {
    const f = routeFixture();
    const plan = planExperimentRoutingApply({
      experiments: liveRecords(f),
      queueText: ROUTE_QUEUE,
      readyText: null,
      store: readPolicyDocumentStore({ dir: f.dir }),
    });
    expect(plan.counts.queueEdits).toBe(3);
    expect(plan.counts.readyEdits).toBe(0);
    expect(plan.counts.readyNoRow).toBe(0);
    expect(plan.counts.readyInvalid).toBe(0);
    expect(plan.counts.planned).toBe(3);
  });
});

describe('syncExperimentPolicyApply', () => {
  it('plans without writing by default and reports honest states', async () => {
    const f = fixture({ queue: QUEUE, jobs: JOBS, prompts: PROMPTS });
    const res = await syncExperimentPolicyApply({ runsDir: f.runsDir, journalPath: f.journalPath });
    expect(res.schema).toBe(EXPERIMENT_POLICY_APPLY_SCHEMA);
    expect(res.applied).toBe(false);
    expect(res.files).toBeNull();
    expect(res.journalState).toBe('read');
    expect(res.storeState).toBe('read');
    expect(res.liveExperiments).toBe(1);
    expect(res.livePromptExperiments).toBe(1);
    expect(res.liveRoutingExperiments).toBe(0);
    expect(res.queueState).toBe('read');
    expect(res.jobsState).toBe('read');
    expect(res.readyState).toBe('not-read');
    expect(res.plan).not.toBeNull();
    expect(res.plan!.counts.planned).toBe(2);
    expect(res.routingPlan).toBeNull();
    // Nothing was written.
    expect(readFileSync(join(f.promptsDir, 'RQ-APPLY-1.md'), 'utf8')).toBe(PROMPTS['RQ-APPLY-1']);
    expect(readFileSync(join(f.promptsDir, 'RQ-APPLY-2.md'), 'utf8')).toBe(PROMPTS['RQ-APPLY-2']);
  });

  it('appends each arm its own fragment, idempotently, and skips executed/foreign jobs', async () => {
    const f = fixture({ queue: QUEUE, jobs: JOBS, prompts: PROMPTS });
    const res = await syncExperimentPolicyApply({ runsDir: f.runsDir, journalPath: f.journalPath, apply: true });
    expect(res.applied).toBe(true);
    expect(res.files).not.toBeNull();
    expect(res.files!.applied).toBe(2);
    expect(res.files!.alreadyApplied).toBe(0);
    expect(res.files!.promptMissing).toBe(0);

    const candidatePrompt = readFileSync(join(f.promptsDir, 'RQ-APPLY-1.md'), 'utf8');
    expect(candidatePrompt).toContain('Job RQ-APPLY-1 prompt body.');
    expect(candidatePrompt).toContain(`EXPERIMENT POLICY ab=${ID} arm=candidate surface=cand.fragment`);
    expect(candidatePrompt).toContain(CANDIDATE_FRAGMENT);
    expect(candidatePrompt).toContain('=== END EXPERIMENT POLICY ===');

    const controlPrompt = readFileSync(join(f.promptsDir, 'RQ-APPLY-2.md'), 'utf8');
    // No trailing newline in the fixture — the overlay still lands on its own line.
    expect(controlPrompt).toContain('Do the task.\n');
    expect(controlPrompt).toContain(`EXPERIMENT POLICY ab=${ID} arm=control surface=base.fragment`);
    expect(controlPrompt).toContain(BASE_FRAGMENT);

    // Executed, foreign, bad-arm and unlabeled jobs are untouched.
    for (const jobId of ['RQ-APPLY-3', 'RQ-APPLY-5', 'RQ-APPLY-6']) {
      expect(readFileSync(join(f.promptsDir, `${jobId}.md`), 'utf8')).toBe(PROMPTS[jobId]);
    }
    // RQ-APPLY-4 has no prompt file fixture — nothing was created for it.
    expect(() => readFileSync(join(f.promptsDir, 'RQ-APPLY-4.md'), 'utf8')).toThrow();

    // Rerun: markers make every overlay a no-op.
    const again = await syncExperimentPolicyApply({ runsDir: f.runsDir, journalPath: f.journalPath, apply: true });
    expect(again.files!.applied).toBe(0);
    expect(again.files!.alreadyApplied).toBe(2);
    expect(readFileSync(join(f.promptsDir, 'RQ-APPLY-1.md'), 'utf8')).toBe(candidatePrompt);
    expect(readFileSync(join(f.promptsDir, 'RQ-APPLY-2.md'), 'utf8')).toBe(controlPrompt);
  });

  it('reports missing prompt files and missing inputs honestly', async () => {
    const f = fixture({ queue: QUEUE, jobs: JOBS, prompts: { 'RQ-APPLY-1': PROMPTS['RQ-APPLY-1']! } });
    const res = await syncExperimentPolicyApply({ runsDir: f.runsDir, journalPath: f.journalPath, apply: true });
    expect(res.files!.applied).toBe(1);
    expect(res.files!.promptMissing).toBe(1);

    // Missing queue: honest state, no plan.
    const missingQueue = await syncExperimentPolicyApply({
      runsDir: f.runsDir, journalPath: f.journalPath,
      queuePath: join(f.runsDir, 'queue', 'absent.md'),
    });
    expect(missingQueue.queueState).toBe('missing');
    expect(missingQueue.plan).toBeNull();

    // Missing jobs ledger: no execution evidence — every labeled job is a candidate.
    const missingJobs = await syncExperimentPolicyApply({
      runsDir: f.runsDir, journalPath: f.journalPath,
      jobsPath: join(f.runsDir, 'metrics', 'absent.jsonl'),
    });
    expect(missingJobs.jobsState).toBe('missing');
    expect(missingJobs.plan!.counts.executed).toBe(0);
    // Without the launch row RQ-APPLY-3 is eligible too — three overlays.
    expect(missingJobs.plan!.counts.planned).toBe(3);

    // No live prompt exposure: the pass stops before touching queue or jobs.
    const quiet = tmp();
    const quietJournal = experimentJournalPath(quiet);
    registerExperiment(quietJournal, record({ kind: 'routing' }));
    const idle = await syncExperimentPolicyApply({ journalPath: quietJournal, runsDir: f.runsDir });
    expect(idle.liveExperiments).toBe(0);
    expect(idle.livePromptExperiments).toBe(0);
    expect(idle.liveRoutingExperiments).toBe(0);
    expect(idle.plan).toBeNull();
    expect(idle.routingPlan).toBeNull();
    expect(idle.queueState).toBe('not-read');
    expect(idle.jobsState).toBe('not-read');
  });

  it('resolves store state honestly: missing store means unknown, never default', async () => {
    const f = fixture({ queue: QUEUE, jobs: JOBS, prompts: PROMPTS, publishDocs: false });
    const res = await syncExperimentPolicyApply({ runsDir: f.runsDir, journalPath: f.journalPath });
    expect(res.storeState).toBe('missing');
    expect(res.plan!.counts.policyUnknown).toBe(2);
    expect(res.plan!.counts.planned).toBe(0);
  });

  it('writes routing lane hints onto queue surfaces under ready.lock, idempotently', async () => {
    const queue = [
      '- READY RQ-R-1 (P1, repo=phantom, ab=exp-apply-1 arm=candidate): cand',
      '- READY RQ-R-2 (P1, repo=phantom, ab=exp-apply-1 arm=control, preferred_lane=old-lane): ctrl',
      '- READY RQ-R-3 (P1, repo=phantom, ab=exp-apply-1 arm=control): ctrl2',
      '',
    ].join('\n');
    const ready = [
      'RQ-R-1\tashlrai/phantom\tdevin\tfrontier\tprompts/RQ-R-1.md\t{"needs":["git"]}',
      'RQ-R-2\tashlrai/phantom\tdevin\tfrontier\tprompts/RQ-R-2.md\t{"preferred_lane":"devin"}',
      'RQ-R-3\tashlrai/phantom\tclaude\tfrontier\tprompts/RQ-R-3.md',
      '',
    ].join('\n');
    const f = fixture({ kind: 'routing', docKind: 'routing', queue, ready, jobs: '' });

    // Dry run: the plan is computed, nothing is written.
    const dry = await syncExperimentPolicyApply({ runsDir: f.runsDir, journalPath: f.journalPath });
    expect(dry.applied).toBe(false);
    expect(dry.liveRoutingExperiments).toBe(1);
    expect(dry.livePromptExperiments).toBe(0);
    expect(dry.readyState).toBe('read');
    expect(dry.routingPlan).not.toBeNull();
    expect(dry.routingPlan!.counts.planned).toBe(3);
    expect(dry.routingFiles).toBeNull();
    expect(readFileSync(f.queuePath, 'utf8')).toBe(queue);
    expect(readFileSync(f.readyPath, 'utf8')).toBe(ready);

    const res = await syncExperimentPolicyApply({ runsDir: f.runsDir, journalPath: f.journalPath, apply: true });
    expect(res.applied).toBe(true);
    expect(res.error).toBeUndefined();
    expect(res.routingFiles).not.toBeNull();
    expect(res.routingFiles!.queueWrites).toBe(1);
    expect(res.routingFiles!.readyWrites).toBe(1);
    expect(res.routingFiles!.pending).toBe(0);
    expect(res.routingFiles!.writeFailed).toBe(0);

    const queueAfter = readFileSync(f.queuePath, 'utf8');
    expect(queueAfter).toContain('arm=candidate, preferred_lane=devin');
    expect(queueAfter).toContain('arm=control, preferred_lane=claude');
    expect(queueAfter).not.toContain('old-lane');
    const readyAfter = readFileSync(f.readyPath, 'utf8');
    expect(readyAfter).toContain('{"needs":["git"],"preferred_lane":"devin"}');
    expect(readyAfter).toContain('{"preferred_lane":"claude"}');
    // The spec-less RQ-R-3 row was delegated to its envelope — untouched.
    expect(readyAfter.split('\n')[2]).toBe('RQ-R-3\tashlrai/phantom\tclaude\tfrontier\tprompts/RQ-R-3.md');

    // Rerun: every surface already carries the arm lane — zero writes.
    const again = await syncExperimentPolicyApply({ runsDir: f.runsDir, journalPath: f.journalPath, apply: true });
    expect(again.applied).toBe(false);
    expect(again.routingPlan!.counts.alreadyCovered).toBe(3);
    expect(again.routingPlan!.counts.planned).toBe(0);
    expect(again.routingFiles!.attempts).toBe(1);
    expect(again.routingFiles!.queueWrites).toBe(0);
    expect(again.routingFiles!.readyWrites).toBe(0);
    expect(again.routingFiles!.pending).toBe(0);
    expect(readFileSync(f.queuePath, 'utf8')).toBe(queueAfter);
    expect(readFileSync(f.readyPath, 'utf8')).toBe(readyAfter);
  });

  it('reports a missing ready.tsv as zero rows — envelope coverage only', async () => {
    const queue = '- READY RQ-M-1 (P1, repo=phantom, ab=exp-apply-1 arm=candidate): t\n';
    const f = fixture({ kind: 'routing', docKind: 'routing', queue, jobs: '' });
    const res = await syncExperimentPolicyApply({ runsDir: f.runsDir, journalPath: f.journalPath });
    expect(res.readyState).toBe('missing');
    expect(res.routingPlan).not.toBeNull();
    expect(res.routingPlan!.counts.readyNoRow).toBe(1);
    expect(res.routingPlan!.counts.queueEdits).toBe(1);
    expect(res.routingPlan!.counts.readyEdits).toBe(0);
  });
});

describe('phm improve experiment apply', () => {
  let logs: string[];
  let errors: string[];

  async function withEnv<T>(fn: (f: ReturnType<typeof fixture>) => Promise<T>): Promise<T> {
    const f = fixture({ queue: QUEUE, jobs: JOBS, prompts: PROMPTS });
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'phm-exp-apply-home-')));
    dirs.push(home);
    vi.stubEnv('HOME', home);
    vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
    vi.stubEnv('ASHLR_RUNS_DIR', f.runsDir);
    mkdirSync(join(home, '.ashlr', 'improve'), { recursive: true });
    writeFileSync(experimentJournalPath(), readFileSync(f.journalPath, 'utf8'));
    writeFileSync(policyDocumentStorePath(), readFileSync(policyDocumentStorePath(f.dir), 'utf8'));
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
    await withEnv(async () => {
      expect(await cmdImprove(['experiment', 'apply', '--bogus'])).toBe(2);
      expect(errors.some((e) => e.includes('phm improve experiment apply'))).toBe(true);

      expect(await cmdImprove(['experiment', 'apply', '--json'])).toBe(0);
      const report = JSON.parse(logs.at(-1)!);
      expect(report.schema).toBe(EXPERIMENT_POLICY_APPLY_SCHEMA);
      expect(report.applied).toBe(false);
      expect(report.livePromptExperiments).toBe(1);
      expect(report.plan.counts.planned).toBe(2);
      expect(report.files).toBeNull();
    });
  });

  it('writes overlays with --apply and stays idempotent', async () => {
    await withEnv(async (f) => {
      expect(await cmdImprove(['experiment', 'apply', '--apply', '--json'])).toBe(0);
      const report = JSON.parse(logs.at(-1)!);
      expect(report.applied).toBe(true);
      expect(report.files.applied).toBe(2);
      const prompt = readFileSync(join(f.promptsDir, 'RQ-APPLY-1.md'), 'utf8');
      expect(prompt).toContain(`EXPERIMENT POLICY ab=${ID} arm=candidate`);
      expect(prompt).toContain(CANDIDATE_FRAGMENT);
    });
  });
});
