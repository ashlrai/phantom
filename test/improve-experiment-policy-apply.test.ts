/**
 * improve.experiment-policy-apply — the prompt-kind dispatch consumer:
 * labeled READY/CLAIMED queue lines resolve their arm's policyDigest
 * through the improve.policy-document.v1 store and declared
 * {"apply":"prompt-fragment"} content lands on queue/prompts/<job>.md.
 * Hermetic: journal, store, queue and prompt fixtures live in mkdtemp
 * dirs; the apply path exercises the real tmp+rename prompt rewrite.
 */
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  advanceExperiment,
  experimentJournalPath,
  parseExperimentRecord,
  registerExperiment,
  type ExperimentRecord,
} from '../src/core/improve/experiments.js';
import {
  applyExperimentPromptPolicies,
  EXPERIMENT_POLICY_APPLY_SCHEMA,
  POLICY_PROMPT_FRAGMENT_MAX_CHARS,
  promptFragmentForDocument,
  promptPolicyMarker,
  promptWithFragment,
} from '../src/core/improve/experiment-policy-apply.js';
import {
  canonicalPolicyDocument,
  POLICY_DOCUMENT_SCHEMA,
  putPolicyDocument,
} from '../src/core/improve/policy-documents.js';
import { syncExperimentStamps } from '../src/core/improve/experiment-stamp.js';

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'phm-policy-apply-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  vi.unstubAllEnvs();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const H = (c: string) => c.repeat(40).slice(0, 40);
const D = (c: string) => c.repeat(64).slice(0, 64);
const ID = 'exp-prompt-1';
const ID2 = 'exp-prompt-2';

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

function canaryRecord(id = ID, digests: { base: string; candidate: string } = { base: D('1'), candidate: D('2') }): ExperimentRecord {
  return record({
    id,
    kind: 'prompt',
    state: 'canary',
    base: { headSha: H('a'), policyDigest: digests.base },
    candidate: { headSha: H('b'), policyDigest: digests.candidate, author: 'candidate-writer' },
    eval: EVAL_BOUND,
    allocation: { candidatePermille: 50, holdoutPermille: 100, minCompletedPerArm: 40, canaryPermille: 50, expandedPermille: 900 },
  });
}

function routingRecord(id = 'exp-route-9'): ExperimentRecord {
  return record({
    id,
    kind: 'routing',
    state: 'canary',
    eval: EVAL_BOUND,
    allocation: { candidatePermille: 50, holdoutPermille: 100, minCompletedPerArm: 40, canaryPermille: 50, expandedPermille: 900 },
  });
}

function promptDoc(fragment: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: POLICY_DOCUMENT_SCHEMA,
    kind: 'prompt',
    surface: 'task.prompt-fragment',
    revision: 'rev-1',
    content: { apply: 'prompt-fragment', fragment },
    ...over,
  };
}

/** Publish documents into a store dir and return their digests. */
function publish(dir: string, docs: Record<string, unknown>[]): string[] {
  return docs.map((d) => {
    const res = putPolicyDocument(d, { dir });
    if (!res.ok) throw new Error(`policy put failed: ${res.reason}`);
    return res.digest;
  });
}

const QUEUE = [
  '- READY RQ-PP-1 (P1, repo=phantom, ab=exp-prompt-1 arm=candidate): candidate job',
  '- READY RQ-PP-2 (P1, repo=phantom, ab=exp-prompt-1 arm=control): control job',
  '- READY RQ-PP-3 (P1, repo=phantom, ab=exp-prompt-1): half labeled',
  '- READY RQ-PP-4 (P1, repo=phantom, ab=exp-prompt-1 arm=bogus): bad arm',
  '- READY RQ-PP-5 (P1, repo=phantom, ab=exp-unknown arm=candidate): unknown experiment',
  '- READY RQ-PP-6 (P1, repo=phantom, ab=exp-route-9 arm=candidate): routing experiment',
  '- READY RQ-PP-7 (P1, repo=phantom): unlabeled',
  '- RUNNING RQ-PP-8 (P1, repo=phantom, ab=exp-prompt-1 arm=candidate): running',
  '- CLAIMED 14:26 dispatchd codex RQ-PP-9 (P1, repo=phantom, ab=exp-prompt-1 arm=control): claimed',
  'not a queue line',
  '',
].join('\n');

function fixture(opts: { experiments?: ExperimentRecord[]; queueText?: string } = {}) {
  const storeDir = tmp();
  const runsDir = tmp();
  const promptsDir = join(runsDir, 'queue', 'prompts');
  mkdirSync(promptsDir, { recursive: true });
  const [baseDigest, candDigest] = publish(storeDir, [
    promptDoc('BASE-FRAGMENT: keep the diff small.'),
    promptDoc('CAND-FRAGMENT: write a regression test first.'),
  ]);
  const experiments = opts.experiments ?? [
    canaryRecord(ID, { base: baseDigest, candidate: candDigest }),
    routingRecord(),
  ];
  return { storeDir, runsDir, promptsDir, baseDigest, candDigest, experiments, queueText: opts.queueText ?? QUEUE };
}

function writePrompt(promptsDir: string, jobId: string, text: string): void {
  writeFileSync(join(promptsDir, `${jobId}.md`), text);
}

describe('promptFragmentForDocument', () => {
  it('extracts only the exact prompt-fragment contract', () => {
    const ok = canonicalPolicyDocument(promptDoc('do the thing\nwith lines'))!;
    expect(promptFragmentForDocument(ok)).toBe('do the thing\nwith lines');

    const routing = canonicalPolicyDocument(promptDoc('x', { kind: 'routing' }))!;
    expect(promptFragmentForDocument(routing)).toBeNull();
    expect(promptFragmentForDocument(canonicalPolicyDocument(promptDoc('x', { content: { apply: 'other', fragment: 'x' } }))!)).toBeNull();
    expect(promptFragmentForDocument(canonicalPolicyDocument(promptDoc('x', { content: { apply: 'prompt-fragment' } }))!)).toBeNull();
    expect(promptFragmentForDocument(canonicalPolicyDocument(promptDoc('x', { content: { apply: 'prompt-fragment', fragment: '' } }))!)).toBeNull();
    expect(promptFragmentForDocument(canonicalPolicyDocument(promptDoc('x', { content: { apply: 'prompt-fragment', fragment: 42 } }))!)).toBeNull();
    expect(promptFragmentForDocument(canonicalPolicyDocument(promptDoc('x', { content: { apply: 'prompt-fragment', fragment: 'x'.repeat(POLICY_PROMPT_FRAGMENT_MAX_CHARS + 1) } }))!)).toBeNull();
    expect(promptFragmentForDocument(canonicalPolicyDocument(promptDoc('x', { content: { apply: 'prompt-fragment', fragment: 'a\rb' } }))!)).toBeNull();
    expect(promptFragmentForDocument(canonicalPolicyDocument(promptDoc('x', { content: { apply: 'prompt-fragment', fragment: 'a\x00b' } }))!)).toBeNull();
    expect(promptFragmentForDocument(canonicalPolicyDocument(promptDoc('x', { content: { apply: 'prompt-fragment', fragment: 'a\tb\nc' } }))!)).toBe('a\tb\nc');
    // Extra keys refuse — a second directive is never silently dropped.
    expect(promptFragmentForDocument(canonicalPolicyDocument(promptDoc('x', { content: { apply: 'prompt-fragment', fragment: 'x', position: 'prepend' } }))!)).toBeNull();
  });
});

describe('promptWithFragment', () => {
  const app = { experimentId: ID, arm: 'candidate' as const, policyDigest: D('2'), fragment: 'FRAG' };
  it('appends under a marker and is idempotent', () => {
    const once = promptWithFragment('Job body.\n', app);
    expect(once).not.toBeNull();
    expect(once).toContain('Job body.');
    expect(once).toContain(`<!-- ${promptPolicyMarker(ID, 'candidate', D('2'))} -->`);
    expect(once).toContain('FRAG');
    // Second application is a no-op.
    expect(promptWithFragment(once!, app)).toBeNull();
    // Empty and unterminated content both get a clean separator.
    expect(promptWithFragment('', app)).toBe(`<!-- ${promptPolicyMarker(ID, 'candidate', D('2'))} -->\nFRAG\n`);
    expect(promptWithFragment('no newline', app)).toContain('no newline\n\n<!--');
  });
});

describe('applyExperimentPromptPolicies', () => {
  it('resolves labeled lines to arm documents and appends fragments on apply', async () => {
    const { storeDir, promptsDir, baseDigest, candDigest, experiments } = fixture();
    for (const job of ['RQ-PP-1', 'RQ-PP-2', 'RQ-PP-9']) {
      writePrompt(promptsDir, job, `Job ${job} (pool codex, tier work, repo phantom). Task:\n\n${job} (P1, repo=phantom): do work.\n`);
    }
    const dry = await applyExperimentPromptPolicies({
      experiments, queueText: QUEUE, storeDir, promptsDir,
    });
    expect(dry.schema).toBe(EXPERIMENT_POLICY_APPLY_SCHEMA);
    expect(dry.state).toBe('dry-run');
    expect(dry.storeState).toBe('read');
    expect(dry.livePromptExperiments).toBe(1);
    // Labeled READY/CLAIMED lines: PP-1,2,3,4,5,6,9 (PP-7 unlabeled, PP-8 RUNNING).
    expect(dry.labeledLines).toBe(7);
    // Targets: PP-1 (candidate), PP-2 (control), PP-9 (control) — PP-3 unpaired,
    // PP-4 bad arm, PP-5 unknown exp, PP-6 routing-kind.
    expect(dry.targets).toBe(3);
    expect(dry.skipped).toEqual({
      notLiveExperiment: 1, notPromptKind: 1, unpaired: 1, armUnusable: 1,
      docMissing: 0, docKindMismatch: 0, noContract: 0,
    });
    // Dry-run wrote nothing.
    expect(readFileSync(join(promptsDir, 'RQ-PP-1.md'), 'utf8')).not.toContain('experiment-policy:');

    const res = await applyExperimentPromptPolicies({
      experiments, queueText: QUEUE, storeDir, promptsDir, apply: true,
    });
    expect(res.state).toBe('applied');
    expect(res.applied).toBe(3);
    const p1 = readFileSync(join(promptsDir, 'RQ-PP-1.md'), 'utf8');
    expect(p1).toContain(`<!-- experiment-policy:${ID}:candidate:${candDigest} -->`);
    expect(p1).toContain('CAND-FRAGMENT: write a regression test first.');
    const p2 = readFileSync(join(promptsDir, 'RQ-PP-2.md'), 'utf8');
    expect(p2).toContain(`<!-- experiment-policy:${ID}:control:${baseDigest} -->`);
    expect(p2).toContain('BASE-FRAGMENT: keep the diff small.');
    // The task line is untouched — task_hash identity survives.
    expect(p1).toContain(`${'RQ-PP-1'} (P1, repo=phantom): do work.`);
    // Missing prompt file counts honestly.
    const res2 = await applyExperimentPromptPolicies({
      experiments,
      queueText: '- READY RQ-PP-10 (P1, repo=phantom, ab=exp-prompt-1 arm=candidate): no prompt file\n',
      storeDir, promptsDir, apply: true,
    });
    expect(res2.missingPrompt).toBe(1);
    expect(res2.applied).toBe(0);
  });

  it('is idempotent and self-heals a wiped fragment', async () => {
    const { storeDir, promptsDir, experiments } = fixture();
    writePrompt(promptsDir, 'RQ-PP-1', 'prompt body\n');
    const queueText = '- READY RQ-PP-1 (P1, repo=phantom, ab=exp-prompt-1 arm=candidate): job\n';
    const first = await applyExperimentPromptPolicies({ experiments, queueText, storeDir, promptsDir, apply: true });
    expect(first.applied).toBe(1);
    const stamped = readFileSync(join(promptsDir, 'RQ-PP-1.md'), 'utf8');
    expect(stamped).toContain('experiment-policy:');

    const second = await applyExperimentPromptPolicies({ experiments, queueText, storeDir, promptsDir, apply: true });
    expect(second.applied).toBe(0);
    expect(second.alreadyApplied).toBe(1);
    expect(readFileSync(join(promptsDir, 'RQ-PP-1.md'), 'utf8')).toBe(stamped);

    // restock-style rewrite drops the fragment; the next pass restores it.
    writePrompt(promptsDir, 'RQ-PP-1', 'prompt body\n');
    const third = await applyExperimentPromptPolicies({ experiments, queueText, storeDir, promptsDir, apply: true });
    expect(third.applied).toBe(1);
    expect(readFileSync(join(promptsDir, 'RQ-PP-1.md'), 'utf8')).toContain('experiment-policy:');
  });

  it('counts doc-missing, kind-mismatch and no-contract skips honestly', async () => {
    const storeDir = tmp();
    const runsDir = tmp();
    const promptsDir = join(runsDir, 'queue', 'prompts');
    mkdirSync(promptsDir, { recursive: true });
    // Candidate digest resolves to a routing doc; base digest resolves to
    // a prompt doc with no contract; a third experiment's digest is absent.
    const [routingDigest, plainDigest] = publish(storeDir, [
      promptDoc('x', { kind: 'routing', content: { apply: 'prompt-fragment', fragment: 'F' } }),
      { schema: POLICY_DOCUMENT_SCHEMA, kind: 'prompt', surface: 's', revision: 'r', content: { note: 'no contract' } },
    ]);
    const experiments = [
      canaryRecord(ID, { base: plainDigest, candidate: routingDigest }),
      canaryRecord(ID2, { base: D('7'), candidate: D('8') }),
    ];
    const queueText = [
      `- READY RQ-M-1 (P1, repo=phantom, ab=${ID} arm=candidate): routing doc`,
      `- READY RQ-M-2 (P1, repo=phantom, ab=${ID} arm=control): no contract`,
      `- READY RQ-M-3 (P1, repo=phantom, ab=${ID2} arm=candidate): absent digest`,
      '',
    ].join('\n');
    const res = await applyExperimentPromptPolicies({ experiments, queueText, storeDir, promptsDir, apply: true });
    expect(res.targets).toBe(0);
    expect(res.skipped.docKindMismatch).toBe(1);
    expect(res.skipped.noContract).toBe(1);
    expect(res.skipped.docMissing).toBe(1);
    expect(res.applied).toBe(0);
  });

  it('reports an absent or unverifiable store without guessing', async () => {
    const { promptsDir, experiments } = fixture();
    const emptyDir = tmp();
    const res = await applyExperimentPromptPolicies({
      experiments, queueText: QUEUE, storeDir: emptyDir, promptsDir, apply: true,
    });
    expect(res.storeState).toBe('missing');
    // Every resolved digest is docMissing — no documents were ever stored.
    expect(res.targets).toBe(0);
    expect(res.skipped.docMissing).toBe(3);

    const notDir = join(tmp(), 'a-file');
    writeFileSync(notDir, 'x');
    const bad = await applyExperimentPromptPolicies({
      experiments, queueText: QUEUE, storeDir: notDir, promptsDir, apply: true,
    });
    expect(bad.storeState).not.toBe('read');
    expect(bad.targets).toBe(0);
  });

  it('returns not-run when no live prompt experiments exist', async () => {
    const { storeDir, promptsDir } = fixture();
    const res = await applyExperimentPromptPolicies({
      experiments: [routingRecord()], queueText: QUEUE, storeDir, promptsDir, apply: true,
    });
    expect(res.state).toBe('not-run');
    expect(res.reason).toBe('no-prompt-experiments');
    expect(res.livePromptExperiments).toBe(0);
  });
});

describe('syncExperimentStamps prompt-policy phase', () => {
  /** Journal a kind:'prompt' experiment to canary into an existing state dir. */
  function journalPromptLive(stateDir: string, digests: { base: string; candidate: string }): string {
    const journalPath = experimentJournalPath(stateDir);
    const base = record({
      id: ID,
      kind: 'prompt',
      base: { headSha: H('a'), policyDigest: digests.base },
      candidate: { headSha: H('b'), policyDigest: digests.candidate, author: 'candidate-writer' },
    });
    expect(registerExperiment(journalPath, base).ok).toBe(true);
    expect(advanceExperiment(journalPath, ID, BIND).ok).toBe(true);
    expect(advanceExperiment(journalPath, ID, { type: 'record-eval', receipt: RECEIPT }).ok).toBe(true);
    expect(advanceExperiment(journalPath, ID, { type: 'open-canary', observation: SHADOW_OK }).ok).toBe(true);
    return journalPath;
  }

  it('stamps labels and appends arm fragments in one apply pass', async () => {
    // The stamp resolves the document store beside the journal, so the
    // policy documents publish into the same state dir.
    const stateDir = tmp();
    const [baseDigest, candDigest] = publish(stateDir, [
      promptDoc('BASE-FRAGMENT'),
      promptDoc('CAND-FRAGMENT'),
    ]);
    const journalPath = journalPromptLive(stateDir, { base: baseDigest, candidate: candDigest });
    const runsDir = tmp();
    const queueDir = join(runsDir, 'queue');
    mkdirSync(join(queueDir, 'prompts'), { recursive: true });
    const queuePath = join(queueDir, 'router-queue.md');
    writeFileSync(queuePath, '- READY RQ-J-1 (P1, repo=phantom): do the work\n');
    writeFileSync(join(queueDir, 'prompts', 'RQ-J-1.md'), 'Job RQ-J-1 prompt body.\n');
    const jobsDir = join(runsDir, 'metrics');
    mkdirSync(jobsDir, { recursive: true });
    const jobsPath = join(jobsDir, 'jobs.jsonl');
    writeFileSync(jobsPath, '{"event":"enqueue","job":"RQ-J-1"}\n');

    // Dry run: labels planned, prompt untouched.
    const dry = await syncExperimentStamps({ runsDir, journalPath, queuePath, jobsPath });
    expect(dry.plan!.counts.stamped).toBe(1);
    expect(dry.promptPolicy.state).toBe('dry-run');
    expect(dry.promptPolicy.targets).toBe(1);
    expect(readFileSync(join(queueDir, 'prompts', 'RQ-J-1.md'), 'utf8')).not.toContain('experiment-policy:');

    const res = await syncExperimentStamps({ runsDir, journalPath, queuePath, jobsPath, apply: true });
    expect(res.applied).toBe(true);
    expect(res.promptPolicy.state).toBe('applied');
    expect(res.promptPolicy.applied).toBe(1);
    const queueText = readFileSync(queuePath, 'utf8');
    expect(queueText).toContain(`ab=${ID} arm=`);
    const arm = /arm=(candidate|control)/.exec(queueText)![1] as 'candidate' | 'control';
    const digest = arm === 'candidate' ? candDigest : baseDigest;
    const fragment = arm === 'candidate' ? 'CAND-FRAGMENT' : 'BASE-FRAGMENT';
    const prompt = readFileSync(join(queueDir, 'prompts', 'RQ-J-1.md'), 'utf8');
    expect(prompt).toContain(`<!-- experiment-policy:${ID}:${arm}:${digest} -->`);
    expect(prompt).toContain(fragment);
    expect(prompt).toContain('Job RQ-J-1 prompt body.');

    // Second pass: label already on the line, fragment already in the
    // prompt — both folds are no-ops.
    const again = await syncExperimentStamps({ runsDir, journalPath, queuePath, jobsPath, apply: true });
    expect(again.plan!.counts.stamped).toBe(0);
    expect(again.promptPolicy.applied).toBe(0);
    expect(again.promptPolicy.alreadyApplied).toBe(1);
    expect(readFileSync(join(queueDir, 'prompts', 'RQ-J-1.md'), 'utf8')).toBe(prompt);
  });

  it('reports not-run promptPolicy when no live exposure exists', async () => {
    const dir = tmp();
    const journalPath = experimentJournalPath(dir);
    registerExperiment(journalPath, record());
    const runsDir = tmp();
    const res = await syncExperimentStamps({ runsDir, journalPath });
    expect(res.liveExperiments).toBe(0);
    expect(res.promptPolicy.state).toBe('not-run');
    expect(res.promptPolicy.livePromptExperiments).toBe(0);
  });
});
