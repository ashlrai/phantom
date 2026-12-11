/**
 * improve.experiment-policy-apply — the first per-kind dispatch consumer:
 * a live prompt-kind experiment's arm policyDigest resolves through the
 * policy-document store into a marked section of the job's
 * queue/prompts/<id>.md, reconciled every stamp pass. Hermetic: stores,
 * journals, queues and prompt files all live in mkdtemp dirs.
 */
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EXPERIMENT_POLICY_MARKER,
  EXPERIMENT_POLICY_PROMPT_MAX_BYTES,
  PROMPT_POLICY_FRAGMENT_MAX_BYTES,
  armPoliciesForRecords,
  desiredPolicyPrompt,
  planPolicyApply,
  policySectionText,
  promptPolicyFragment,
  reconcilePolicyPrompts,
  stripPolicySections,
  type ArmPolicyMap,
  type ExperimentPolicyIntent,
} from '../src/core/improve/experiment-policy-apply.js';
import { syncExperimentStamps } from '../src/core/improve/experiment-stamp.js';
import { experimentArmForTask } from '../src/core/improve/activation.js';
import {
  advanceExperiment,
  experimentJournalPath,
  experimentStates,
  parseExperimentRecord,
  readExperimentJournal,
  registerExperiment,
  type ExperimentRecord,
} from '../src/core/improve/experiments.js';
import {
  POLICY_DOCUMENT_SCHEMA,
  canonicalPolicyDocument,
  policyDocumentDigest,
  putPolicyDocument,
  type PolicyDocumentStoreRead,
} from '../src/core/improve/policy-documents.js';

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'phm-exp-policy-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const H = (c: string) => c.repeat(40).slice(0, 40);
const D = (c: string) => c.repeat(64).slice(0, 64);
const ID = 'exp-policy-1';
const ID2 = 'exp-policy-2';
const ID3 = 'exp-policy-3';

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

function policyDoc(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: POLICY_DOCUMENT_SCHEMA,
    kind: 'prompt',
    surface: 'prompt.dispatch.v1',
    revision: 'rev-1',
    content: { fragment: 'CANDIDATE POLICY TEXT' },
    ...over,
  };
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

/** Store a prompt document and return its digest — the value a record's policyDigest pins. */
function storeDoc(dir: string, fragment: string, over: Record<string, unknown> = {}): string {
  const put = putPolicyDocument(policyDoc({ content: { fragment }, ...over }), { dir });
  if (!put.ok) throw new Error(`fixture put failed: ${put.reason}`);
  return put.digest;
}

/** Journal one experiment to 'canary' and return its verified record. */
function journalCanary(rec: ExperimentRecord): string {
  const dir = tmp();
  const journalPath = experimentJournalPath(dir);
  expect(registerExperiment(journalPath, rec).ok).toBe(true);
  expect(advanceExperiment(journalPath, rec.id, BIND).ok).toBe(true);
  expect(advanceExperiment(journalPath, rec.id, { type: 'record-eval', receipt: RECEIPT }).ok).toBe(true);
  expect(advanceExperiment(journalPath, rec.id, { type: 'open-canary', observation: SHADOW_OK }).ok).toBe(true);
  return journalPath;
}

// ---------------------------------------------------------------------------
// promptPolicyFragment — the content contract
// ---------------------------------------------------------------------------

describe('promptPolicyFragment', () => {
  it('accepts a string fragment (including the explicit empty no-overlay) and refuses every other shape', () => {
    expect(promptPolicyFragment({ kind: 'prompt', content: { fragment: 'RULES' } })).toEqual({ ok: true, fragment: 'RULES' });
    expect(promptPolicyFragment({ kind: 'prompt', content: { fragment: '' } })).toEqual({ ok: true, fragment: '' });
    expect(promptPolicyFragment({ kind: 'prompt', content: { fragment: 'a\nb\tc' } })).toEqual({ ok: true, fragment: 'a\nb\tc' });
    expect(promptPolicyFragment({ kind: 'routing', content: { fragment: 'RULES' } })).toEqual({ ok: false, reason: 'wrong-kind' });
    expect(promptPolicyFragment({ kind: 'prompt', content: 'RULES' })).toEqual({ ok: false, reason: 'invalid-content' });
    expect(promptPolicyFragment({ kind: 'prompt', content: null })).toEqual({ ok: false, reason: 'invalid-content' });
    expect(promptPolicyFragment({ kind: 'prompt', content: [1, 2] })).toEqual({ ok: false, reason: 'invalid-content' });
    expect(promptPolicyFragment({ kind: 'prompt', content: {} })).toEqual({ ok: false, reason: 'invalid-content' });
    expect(promptPolicyFragment({ kind: 'prompt', content: { fragment: 42 } })).toEqual({ ok: false, reason: 'invalid-content' });
    // The marker can never ride inside a fragment — it would forge the block.
    expect(promptPolicyFragment({ kind: 'prompt', content: { fragment: `x ${EXPERIMENT_POLICY_MARKER} y` } })).toEqual({ ok: false, reason: 'invalid-content' });
    expect(promptPolicyFragment({ kind: 'prompt', content: { fragment: 'bad\x07char' } })).toEqual({ ok: false, reason: 'invalid-content' });
    expect(promptPolicyFragment({ kind: 'prompt', content: { fragment: 'x'.repeat(PROMPT_POLICY_FRAGMENT_MAX_BYTES + 1) } })).toEqual({ ok: false, reason: 'invalid-content' });
    expect(promptPolicyFragment({ kind: 'prompt', content: { fragment: 'x'.repeat(PROMPT_POLICY_FRAGMENT_MAX_BYTES) } })).toEqual({ ok: true, fragment: 'x'.repeat(PROMPT_POLICY_FRAGMENT_MAX_BYTES) });
  });
});

// ---------------------------------------------------------------------------
// Section text + strip + desired — the pure rewrite rules
// ---------------------------------------------------------------------------

describe('policy section text', () => {
  const section = policySectionText({
    experimentId: ID, arm: 'candidate', policyDigest: D('2'),
    surface: 'prompt.dispatch.v1', fragment: 'EXTRA RULES',
  });

  it('builds one marked open/close block and strips complete and orphan sections', () => {
    expect(section).toBe(
      `<!-- ${EXPERIMENT_POLICY_MARKER} v1 id="${ID}" arm="candidate" digest="${D('2')}" surface="prompt.dispatch.v1" -->\n` +
      'EXTRA RULES\n<!-- /' + EXPERIMENT_POLICY_MARKER + ' -->',
    );
    const prompt = `Do the task.\n\n${section}\n`;
    expect(stripPolicySections(prompt)).toBe('Do the task.\n\n');
    // An orphaned open marker drops its tail — a torn section is not fragment text.
    expect(stripPolicySections(`Keep.\n<!-- ${EXPERIMENT_POLICY_MARKER} v1 id="x" arm="control" -->\ndangling`)).toBe('Keep.\n');
    expect(stripPolicySections('no sections here\n')).toBe('no sections here\n');
  });

  it('desiredPolicyPrompt is a fixed point: reconcile twice, write once', () => {
    const once = desiredPolicyPrompt('Do the task.\n', section);
    expect(once).toBe(`Do the task.\n\n${section}\n`);
    expect(desiredPolicyPrompt(once, section)).toBe(once);
    // Section replacement: a different desired section fully replaces the old one.
    const other = policySectionText({ experimentId: ID, arm: 'control', policyDigest: D('1'), surface: null, fragment: 'BASE RULES' });
    const swapped = desiredPolicyPrompt(once, other);
    expect(swapped).toContain('arm="control"');
    expect(swapped).not.toContain('EXTRA RULES');
    expect(desiredPolicyPrompt(swapped, other)).toBe(swapped);
    // Null section strips and normalizes trailing whitespace to one newline.
    expect(desiredPolicyPrompt(once, null)).toBe('Do the task.\n');
    expect(desiredPolicyPrompt('Clean.\n', null)).toBe('Clean.\n');
    expect(desiredPolicyPrompt('', null)).toBe('');
    expect(desiredPolicyPrompt(once, null)).toBe(desiredPolicyPrompt(desiredPolicyPrompt(once, null), null));
  });
});

// ---------------------------------------------------------------------------
// armPoliciesForRecords — digest → document resolution, once per pass
// ---------------------------------------------------------------------------

describe('armPoliciesForRecords', () => {
  const docA = canonicalPolicyDocument(policyDoc({ content: { fragment: 'A' } }))!;
  const docB = canonicalPolicyDocument(policyDoc({ kind: 'routing', surface: 'router.weights.v1', content: { weights: {} } }))!;
  const docC = canonicalPolicyDocument(policyDoc({ content: { notFragment: true } }))!;
  const store = (state: PolicyDocumentStoreRead['state'], entries: PolicyDocumentStoreRead['entries']): PolicyDocumentStoreRead =>
    ({ state, path: '/fixture/store.jsonl', entries, corrupt: 0 }) as PolicyDocumentStoreRead;
  const entry = (document: typeof docA, at = '2026-01-01T00:00:00.000Z') =>
    ({ digest: policyDocumentDigest(document), document, at });

  it('resolves each arm digest honestly and skips non-prompt kinds', () => {
    const rec = record({
      id: ID,
      base: { headSha: H('a'), policyDigest: policyDocumentDigest(docA) },
      candidate: { headSha: H('b'), policyDigest: policyDocumentDigest(docB), author: 'candidate-writer' },
    });
    const routing = record({ id: ID2, kind: 'routing' });
    const map = armPoliciesForRecords(
      [rec, routing],
      store('read', [entry(docA), entry(docB), entry(docC)]),
    );
    expect(map.has(ID)).toBe(true);
    expect(map.has(ID2)).toBe(false);
    const arms = map.get(ID)!;
    expect(arms.base.resolution).toBe('stored');
    expect(arms.base.fragment).toBe('A');
    // A routing-kind document at a prompt experiment's digest is wrong-kind evidence.
    expect(arms.candidate.resolution).toBe('wrong-kind');
    expect(arms.candidate.fragment).toBeNull();
    // A prompt document without a usable fragment is invalid-content.
    const rec2 = record({
      id: ID3,
      base: { headSha: H('a'), policyDigest: policyDocumentDigest(docC) },
      candidate: { headSha: H('b'), policyDigest: D('9'), author: 'candidate-writer' },
    });
    const map2 = armPoliciesForRecords([rec2], store('read', [entry(docC)]));
    expect(map2.get(ID3)!.base.resolution).toBe('invalid-content');
    expect(map2.get(ID3)!.candidate.resolution).toBe('missing');
  });

  it('an honest-empty store resolves every digest missing; an unverifiable store resolves nothing', () => {
    const rec = record();
    const empty = armPoliciesForRecords([rec], store('missing', []));
    expect(empty.get(ID)!.base.resolution).toBe('missing');
    expect(empty.get(ID)!.candidate.resolution).toBe('missing');
    for (const state of ['unreadable', 'not-file', 'too-large'] as const) {
      expect(armPoliciesForRecords([rec], store(state, [])).size).toBe(0);
    }
  });
});

// ---------------------------------------------------------------------------
// planPolicyApply — which labeled lines get which desired section
// ---------------------------------------------------------------------------

const QUEUE = [
  '- READY RQ-PA-1 (P1, repo=phantom, ab=exp-policy-1 arm=candidate): candidate work',
  '- CLAIMED RQ-PA-2 (P1, repo=phantom, ab=exp-policy-1 arm=control): control work',
  '- READY RQ-PA-3 (P1, repo=phantom, ab=exp-gone arm=candidate): dead experiment',
  '- READY RQ-PA-4 (P1, repo=phantom, ab=exp-policy-1): partial label',
  '- READY RQ-PA-5 (P1, repo=phantom, ab=exp-policy-1 arm=bogus): bad arm value',
  '- READY RQ-PA-6 (P1, repo=phantom, ab=exp-policy-2 arm=candidate): routing-kind live',
  '- READY RQ-PA-7 (P1, repo=phantom, ab=exp-policy-3 arm=control): unmapped prompt-kind',
  '- READY RQ-PA-8 (P1, repo=phantom): unlabeled',
  '- RUNNING RQ-PA-9 (P1, repo=phantom, ab=exp-policy-1 arm=candidate): running',
  '',
].join('\n');

function armMap(): ArmPolicyMap {
  return new Map([[ID, {
    base: { policyDigest: D('1'), resolution: 'missing', fragment: null, surface: null, revision: null },
    candidate: {
      policyDigest: D('2'), resolution: 'stored', fragment: 'DO THE CANDIDATE THING',
      surface: 'prompt.dispatch.v1', revision: 'rev-9',
    },
  }]]);
}

describe('planPolicyApply', () => {
  const experiments = [
    record({ id: ID }),
    record({ id: ID2, kind: 'routing' }),
    record({ id: ID3 }),
  ];

  it('plans one intent per eligible labeled line and leaves foreign evidence untouched', () => {
    const plan = planPolicyApply({ queueText: QUEUE, experiments, armPolicies: armMap() });
    expect(plan.counts).toEqual({ labeled: 7, eligible: 2, notLive: 1, otherKind: 2, partial: 1, badArm: 1 });
    expect(plan.truncated).toBe(false);
    expect(plan.intents.map((i) => i.jobId)).toEqual(['RQ-PA-1', 'RQ-PA-2']);
    const [cand, ctrl] = plan.intents;
    expect(cand!.line).toBe(0);
    expect(cand!.experimentId).toBe(ID);
    expect(cand!.arm).toBe('candidate');
    expect(cand!.resolution).toBe('stored');
    expect(cand!.section).toContain('DO THE CANDIDATE THING');
    expect(cand!.section).toContain(`arm="candidate"`);
    expect(cand!.section).toContain(`digest="${D('2')}"`);
    // Control resolves the base digest — missing from the store, so the
    // desired state is NO section (the incumbent prompt is the base arm).
    expect(ctrl!.arm).toBe('control');
    expect(ctrl!.resolution).toBe('missing');
    expect(ctrl!.section).toBeNull();
    expect(ctrl!.policyDigest).toBe(D('1'));
  });

  it('honors the inspect cap without losing the eligible count', () => {
    const plan = planPolicyApply({ queueText: QUEUE, experiments, armPolicies: armMap(), inspectMax: 1 });
    expect(plan.intents).toHaveLength(1);
    expect(plan.counts.eligible).toBe(2);
    expect(plan.truncated).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// reconcilePolicyPrompts — bounded atomic file application
// ---------------------------------------------------------------------------

function intent(jobId: string, section: string | null, over: Partial<ExperimentPolicyIntent> = {}): ExperimentPolicyIntent {
  return {
    line: 0, jobId, experimentId: ID, kind: 'prompt',
    arm: section === null ? 'control' : 'candidate',
    section, resolution: section === null ? 'missing' : 'stored',
    policyDigest: D('2'), surface: 'prompt.dispatch.v1',
    ...over,
  };
}

const CANDIDATE_SECTION = policySectionText({
  experimentId: ID, arm: 'candidate', policyDigest: D('2'),
  surface: 'prompt.dispatch.v1', fragment: 'EXTRA RULES',
});

describe('reconcilePolicyPrompts', () => {
  function promptsDir(): string {
    const dir = join(tmp(), 'prompts');
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  it('applies the desired section atomically and is a no-op on rerun', () => {
    const dir = promptsDir();
    const path = join(dir, 'RQ-R-1.md');
    writeFileSync(path, 'Do the task.\n');
    const first = reconcilePolicyPrompts({ intents: [intent('RQ-R-1', CANDIDATE_SECTION)], promptsDir: dir });
    expect(first).toMatchObject({ inspected: 1, applied: 1, stripped: 0, unchanged: 0, missing: 0, errors: 0 });
    const desired = desiredPolicyPrompt('Do the task.\n', CANDIDATE_SECTION);
    expect(readFileSync(path, 'utf8')).toBe(desired);
    expect(readFileSync(path, 'utf8')).toContain(`<!-- ${EXPERIMENT_POLICY_MARKER}`);
    const second = reconcilePolicyPrompts({ intents: [intent('RQ-R-1', CANDIDATE_SECTION)], promptsDir: dir });
    expect(second).toMatchObject({ inspected: 1, applied: 0, unchanged: 1 });
    expect(readFileSync(path, 'utf8')).toBe(desired);
  });

  it('strips a stale section when the arm resolves to no fragment, and leaves clean files alone', () => {
    const dir = promptsDir();
    const stale = join(dir, 'RQ-R-2.md');
    writeFileSync(stale, desiredPolicyPrompt('Base prompt.\n', CANDIDATE_SECTION));
    const clean = join(dir, 'RQ-R-3.md');
    writeFileSync(clean, 'Already clean.\n');
    const summary = reconcilePolicyPrompts({
      intents: [intent('RQ-R-2', null), intent('RQ-R-3', null)],
      promptsDir: dir,
    });
    expect(summary).toMatchObject({ inspected: 2, stripped: 1, unchanged: 1, applied: 0 });
    expect(readFileSync(stale, 'utf8')).toBe('Base prompt.\n');
    expect(readFileSync(clean, 'utf8')).toBe('Already clean.\n');
  });

  it('replaces a wrong-arm section with the desired one', () => {
    const dir = promptsDir();
    const path = join(dir, 'RQ-R-4.md');
    const wrong = policySectionText({
      experimentId: ID, arm: 'control', policyDigest: D('1'), surface: null, fragment: 'OLD',
    });
    writeFileSync(path, desiredPolicyPrompt('Work.\n', wrong));
    reconcilePolicyPrompts({ intents: [intent('RQ-R-4', CANDIDATE_SECTION)], promptsDir: dir });
    const text = readFileSync(path, 'utf8');
    expect(text).toContain('arm="candidate"');
    expect(text).toContain('EXTRA RULES');
    expect(text).not.toContain('OLD');
  });

  it('reports missing, non-file and oversized prompts without writing them', () => {
    const dir = promptsDir();
    const missing = join(dir, 'RQ-R-5.md');
    const link = join(dir, 'RQ-R-6.md');
    symlinkSync(missing, link);
    const asDir = join(dir, 'RQ-R-7.md');
    mkdirSync(asDir);
    const huge = join(dir, 'RQ-R-8.md');
    writeFileSync(huge, 'x'.repeat(EXPERIMENT_POLICY_PROMPT_MAX_BYTES + 1));
    const summary = reconcilePolicyPrompts({
      intents: [
        intent('RQ-R-5', CANDIDATE_SECTION),
        intent('RQ-R-6', CANDIDATE_SECTION),
        intent('RQ-R-7', CANDIDATE_SECTION),
        intent('RQ-R-8', CANDIDATE_SECTION),
      ],
      promptsDir: dir,
    });
    expect(summary).toMatchObject({ inspected: 4, missing: 1, notFile: 2, tooLarge: 1, applied: 0, errors: 0 });
    expect(readFileSync(huge, 'utf8')).toHaveLength(EXPERIMENT_POLICY_PROMPT_MAX_BYTES + 1);
  });

  it('defers writes past writeMax and inspections past inspectMax, in queue order', () => {
    const dir = promptsDir();
    for (const j of ['RQ-W-1', 'RQ-W-2', 'RQ-W-3']) writeFileSync(join(dir, `${j}.md`), 'Work.\n');
    const intents = ['RQ-W-1', 'RQ-W-2', 'RQ-W-3'].map((j) => intent(j, CANDIDATE_SECTION));
    const capped = reconcilePolicyPrompts({ intents, promptsDir: dir, writeMax: 1 });
    expect(capped).toMatchObject({ inspected: 3, applied: 1, deferred: 2, writesTruncated: true });
    expect(readFileSync(join(dir, 'RQ-W-1.md'), 'utf8')).toContain(EXPERIMENT_POLICY_MARKER);
    expect(readFileSync(join(dir, 'RQ-W-2.md'), 'utf8')).toBe('Work.\n');
    const inspected = reconcilePolicyPrompts({ intents, promptsDir: dir, inspectMax: 2 });
    expect(inspected.inspected).toBe(2);
    expect(inspected.truncated).toBe(true);
  });

  it('reports a missing or non-directory prompts root as errors and never creates it', () => {
    const absent = join(tmp(), 'no-such-prompts');
    const summary = reconcilePolicyPrompts({ intents: [intent('RQ-X-1', CANDIDATE_SECTION)], promptsDir: absent });
    expect(summary).toMatchObject({ inspected: 1, errors: 1, applied: 0 });
    const notDir = join(tmp(), 'prompts-file');
    writeFileSync(notDir, 'x');
    const again = reconcilePolicyPrompts({ intents: [intent('RQ-X-1', CANDIDATE_SECTION)], promptsDir: notDir });
    expect(again.errors).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// syncExperimentStamps — the wired pass: labels + policy application
// ---------------------------------------------------------------------------

const QUEUE_JOBS = ['RQ-INT-1', 'RQ-INT-2', 'RQ-INT-3', 'RQ-INT-4', 'RQ-INT-5', 'RQ-INT-6'];

function runsFixture(jobs: string[]): { runsDir: string; queuePath: string; jobsPath: string; promptsDir: string } {
  const runsDir = tmp();
  const queueDir = join(runsDir, 'queue');
  mkdirSync(join(queueDir, 'prompts'), { recursive: true });
  mkdirSync(join(runsDir, 'metrics'), { recursive: true });
  const queuePath = join(queueDir, 'router-queue.md');
  writeFileSync(queuePath, [
    ...jobs.map((j) => `- READY ${j} (P1, repo=phantom): do work for ${j}`),
    // A line labeled for a dead experiment keeps whatever policy it had — sticky.
    '- READY RQ-INT-DEAD (P1, repo=phantom, ab=exp-dead arm=control): dead cohort',
    '',
  ].join('\n'));
  const jobsPath = join(runsDir, 'metrics', 'jobs.jsonl');
  writeFileSync(jobsPath, '\n');
  return { runsDir, queuePath, jobsPath, promptsDir: join(queueDir, 'prompts') };
}

describe('syncExperimentStamps policy application', () => {
  function livePromptExperiment(stateDir: string): { journalPath: string; rec: ExperimentRecord } {
    const baseDigest = storeDoc(stateDir, 'BASE POLICY TEXT');
    const candDigest = storeDoc(stateDir, 'CANDIDATE POLICY TEXT', { revision: 'rev-2' });
    const proposed = record({
      base: { headSha: H('a'), policyDigest: baseDigest },
      candidate: { headSha: H('b'), policyDigest: candDigest, author: 'candidate-writer' },
    });
    const journalPath = journalCanary(proposed);
    // The journaled canary record is what the pass allocates against —
    // read it back so arm expectations use the live candidatePermille.
    const rec = experimentStates(readExperimentJournal(journalPath)).get(ID)!;
    expect(rec.state).toBe('canary');
    return { journalPath, rec };
  }

  function seedPrompts(promptsDir: string, jobs: string[], text = 'Original prompt body.\n'): void {
    for (const j of jobs) writeFileSync(join(promptsDir, `${j}.md`), text);
  }

  it('stamps arms and reconciles each labeled job prompt to its arm policy, idempotently', async () => {
    const stateDir = tmp();
    const { journalPath, rec } = livePromptExperiment(stateDir);
    const { runsDir, queuePath, jobsPath, promptsDir } = runsFixture(QUEUE_JOBS);
    seedPrompts(promptsDir, [...QUEUE_JOBS, 'RQ-INT-DEAD']);
    // The dead cohort's prompt carries a stale section — it must survive untouched.
    const deadSection = policySectionText({
      experimentId: 'exp-dead', arm: 'control', policyDigest: D('7'), surface: null, fragment: 'DEAD POLICY',
    });
    writeFileSync(join(promptsDir, 'RQ-INT-DEAD.md'), desiredPolicyPrompt('Original prompt body.\n', deadSection));

    const res = await syncExperimentStamps({ journalPath, queuePath, jobsPath, runsDir, stateDir, apply: true });
    expect(res.error).toBeUndefined();
    expect(res.applied).toBe(true);
    expect(res.policy).not.toBeNull();
    expect(res.policy!.storeState).toBe('read');
    // Both arms resolve stored documents, so every labeled job's prompt is rewritten once.
    expect(res.policy!.intents).toBe(QUEUE_JOBS.length);
    expect(res.policy!.applied).toBe(QUEUE_JOBS.length);
    expect(res.policy!.stripped).toBe(0);

    const queue = readFileSync(queuePath, 'utf8');
    // Every stamped job's prompt carries exactly its own arm's resolved fragment.
    for (const job of QUEUE_JOBS) {
      const line = queue.split('\n').find((l) => l.includes(` ${job} `));
      expect(line).toBeDefined();
      const arm = /\barm=(\S+?)[),\s]/.exec(`${line!.match(/\(([^)]*)\)/)![1]})`)![1];
      const decision = experimentArmForTask(rec, job);
      expect(decision.ok).toBe(true);
      if (decision.ok && decision.labels) expect(arm).toBe(decision.labels.arm);
      const prompt = readFileSync(join(promptsDir, `${job}.md`), 'utf8');
      expect(prompt).toContain(`id="${ID}"`);
      expect(prompt).toContain(`arm="${arm}"`);
      if (arm === 'candidate') {
        expect(prompt).toContain('CANDIDATE POLICY TEXT');
        expect(prompt).toContain(`digest="${rec.candidate.policyDigest}"`);
      } else {
        expect(prompt).toContain('BASE POLICY TEXT');
        expect(prompt).toContain(`digest="${rec.base.policyDigest}"`);
      }
      expect(prompt.startsWith('Original prompt body.')).toBe(true);
    }
    // Sticky: the dead experiment's labeled line and prompt are byte-identical.
    const deadLine = queue.split('\n').find((l) => l.includes('RQ-INT-DEAD'))!;
    expect(deadLine).toContain('ab=exp-dead arm=control');
    expect(readFileSync(join(promptsDir, 'RQ-INT-DEAD.md'), 'utf8')).toBe(
      desiredPolicyPrompt('Original prompt body.\n', deadSection),
    );

    // Rerun: labels already present, prompts already desired — zero writes.
    const again = await syncExperimentStamps({ journalPath, queuePath, jobsPath, runsDir, stateDir, apply: true });
    expect(again.plan!.counts.stamped).toBe(0);
    expect(again.policy!.applied).toBe(0);
    expect(again.policy!.stripped).toBe(0);
    expect(again.policy!.unchanged).toBe(again.policy!.inspected);
    expect(again.policy!.inspected).toBe(again.policy!.intents);
  });

  it('dry run plans intents but touches no prompt file', async () => {
    const stateDir = tmp();
    const { journalPath } = livePromptExperiment(stateDir);
    const { runsDir, queuePath, jobsPath, promptsDir } = runsFixture(QUEUE_JOBS);
    seedPrompts(promptsDir, QUEUE_JOBS);
    const before = readFileSync(join(promptsDir, 'RQ-INT-1.md'), 'utf8');
    const queueBefore = readFileSync(queuePath, 'utf8');
    const res = await syncExperimentStamps({ journalPath, queuePath, jobsPath, runsDir, stateDir });
    expect(res.applied).toBe(false);
    expect(res.policy!.intents).toBeGreaterThan(0);
    expect(res.policy!.applied).toBe(0);
    expect(readFileSync(join(promptsDir, 'RQ-INT-1.md'), 'utf8')).toBe(before);
    expect(readFileSync(queuePath, 'utf8')).toBe(queueBefore);
  });

  it('a missing store strips stale sections; an unverifiable store touches nothing', async () => {
    const stateDir = tmp();
    const { journalPath, rec } = livePromptExperiment(stateDir);
    const { runsDir, queuePath, jobsPath, promptsDir } = runsFixture(QUEUE_JOBS);
    seedPrompts(promptsDir, QUEUE_JOBS);
    // Pre-label one line and seed its prompt with a section that must strip
    // once the store can no longer resolve the digest.
    const queueText = readFileSync(queuePath, 'utf8').replace(
      `- READY RQ-INT-1 (P1, repo=phantom):`,
      `- READY RQ-INT-1 (P1, repo=phantom, ab=${ID} arm=candidate):`,
    );
    writeFileSync(queuePath, queueText);
    const stale = policySectionText({
      experimentId: ID, arm: 'candidate', policyDigest: rec.candidate.policyDigest,
      surface: 'prompt.dispatch.v1', fragment: 'CANDIDATE POLICY TEXT',
    });
    writeFileSync(join(promptsDir, 'RQ-INT-1.md'), desiredPolicyPrompt('Original prompt body.\n', stale));

    // Empty stateDir → 'missing' store → every digest resolves missing → strip.
    const emptyDir = tmp();
    const stripped = await syncExperimentStamps({ journalPath, queuePath, jobsPath, runsDir, stateDir: emptyDir, apply: true });
    expect(stripped.policy!.storeState).toBe('missing');
    expect(stripped.policy!.stripped).toBeGreaterThanOrEqual(1);
    expect(readFileSync(join(promptsDir, 'RQ-INT-1.md'), 'utf8')).toBe('Original prompt body.\n');
    expect(readFileSync(join(promptsDir, 'RQ-INT-1.md'), 'utf8')).not.toContain(EXPERIMENT_POLICY_MARKER);

    // Re-apply a section, then make the store unverifiable (a directory
    // where the jsonl belongs reads 'not-file') — the pass must plan no
    // intents and write nothing.
    writeFileSync(join(promptsDir, 'RQ-INT-1.md'), desiredPolicyPrompt('Original prompt body.\n', stale));
    const badDir = tmp();
    mkdirSync(join(badDir, 'policy-documents.jsonl'));
    const blind = await syncExperimentStamps({ journalPath, queuePath, jobsPath, runsDir, stateDir: badDir, apply: true });
    expect(blind.policy!.storeState).toBe('not-file');
    expect(blind.policy!.intents).toBe(0);
    expect(readFileSync(join(promptsDir, 'RQ-INT-1.md'), 'utf8')).toContain(EXPERIMENT_POLICY_MARKER);
  });
});
