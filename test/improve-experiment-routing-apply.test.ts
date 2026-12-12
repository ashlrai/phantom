/**
 * improve.experiment-routing-apply — the routing kind's per-job dispatch
 * consumer: labeled READY/CLAIMED router-queue lines resolve their arm's
 * policyDigest through the improve.policy-document.v1 store and declared
 * {"apply":"queue-attrs"} content rewrites bounded routing attrs —
 * tier= and preferred_lane= — on the queue attrs envelope AND the
 * matching ready.tsv rows dispatchd reads live. Hermetic: journal,
 * store, queue and ready.tsv fixtures live in mkdtemp dirs; the apply
 * path exercises the real ready.lock + before-snapshot rewrite on both
 * files.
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
  EXPERIMENT_ROUTING_APPLY_SCHEMA,
  EXPERIMENT_ROUTING_EDIT_MAX,
  mergeTierBounds,
  planExperimentRoutingApply,
  queueAttrsWithOverrides,
  queueTierBounds,
  readyRowJobId,
  readyRowSpec,
  readyRowWithOverrides,
  routingAttrsForDocument,
  specTierBounds,
  syncExperimentRoutingPolicies,
  tierWithinBounds,
} from '../src/core/improve/experiment-routing-apply.js';
import {
  canonicalPolicyDocument,
  POLICY_DOCUMENT_SCHEMA,
  putPolicyDocument,
  type PolicyDocument,
} from '../src/core/improve/policy-documents.js';

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'phm-routing-apply-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  vi.unstubAllEnvs();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const H = (c: string) => c.repeat(40).slice(0, 40);
const D = (c: string) => c.repeat(64).slice(0, 64);
const ID = 'exp-route-1';
const ID2 = 'exp-route-2';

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

function canaryRecord(
  id = ID,
  kind: ExperimentRecord['kind'] = 'routing',
  digests: { base: string; candidate: string } = { base: D('1'), candidate: D('2') },
): ExperimentRecord {
  return record({
    id,
    kind,
    state: 'canary',
    base: { headSha: H('a'), policyDigest: digests.base },
    candidate: { headSha: H('b'), policyDigest: digests.candidate, author: 'candidate-writer' },
    eval: EVAL_BOUND,
    allocation: { candidatePermille: 50, holdoutPermille: 100, minCompletedPerArm: 40, canaryPermille: 50, expandedPermille: 900 },
  });
}

function routingDoc(attrs: Record<string, unknown>, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: POLICY_DOCUMENT_SCHEMA,
    kind: 'routing',
    surface: 'queue.attrs',
    revision: 'rev-1',
    content: { apply: 'queue-attrs', attrs },
    ...over,
  };
}

function promptDoc(): Record<string, unknown> {
  return {
    schema: POLICY_DOCUMENT_SCHEMA,
    kind: 'prompt',
    surface: 'task.prompt-fragment',
    revision: 'rev-1',
    content: { apply: 'prompt-fragment', fragment: 'FRAG' },
  };
}

/** Publish documents into a store dir and return digest → canonical document. */
function publish(dir: string, docs: Record<string, unknown>[]): Map<string, PolicyDocument> {
  const out = new Map<string, PolicyDocument>();
  for (const d of docs) {
    const res = putPolicyDocument(d, { dir });
    if (!res.ok) throw new Error(`policy put failed: ${res.reason}`);
    const doc = canonicalPolicyDocument(d);
    if (doc) out.set(res.digest, doc);
  }
  return out;
}

const QUEUE = [
  '- READY RQ-RT-1 (P1, repo=phantom, tier=fast, ab=exp-route-1 arm=candidate): candidate job',
  '- READY RQ-RT-2 (P1, repo=phantom, tier=mid, preferred_lane=old-lane, ab=exp-route-1 arm=control): control job',
  '- CLAIMED 14:26 dispatchd codex RQ-RT-3 (P2, repo=phantom, ab=exp-route-1 arm=candidate): claimed job',
  '- READY RQ-RT-4 (P1, repo=phantom, ab=exp-route-1): half labeled',
  '- READY RQ-RT-5 (P1, repo=phantom, ab=exp-route-1 arm=bogus): bad arm',
  '- READY RQ-RT-6 (P1, repo=phantom, ab=exp-unknown arm=candidate): unknown experiment',
  '- READY RQ-RT-7 (P1, repo=phantom, ab=exp-route-2 arm=candidate): prompt experiment',
  '- READY RQ-RT-8 (P1, repo=phantom): unlabeled',
  '- RUNNING RQ-RT-9 (P1, repo=phantom, ab=exp-route-1 arm=candidate): running',
  'not a queue line',
  '',
].join('\n');

const SPEC = (over: Record<string, unknown> = {}) => JSON.stringify({ preferred_lane: 'old-lane', ...over });

const READY = [
  ['RQ-RT-1', 'phantom', 'codex-personal', 'fast', 'prompts/RQ-RT-1.md', SPEC()],
  ['RQ-RT-2', 'phantom', 'claude', 'mid', 'prompts/RQ-RT-2.md', SPEC()],
  ['RQ-RT-3', 'phantom', 'codex-personal', 'work', 'prompts/RQ-RT-3.md', SPEC()],
  ['RQ-OTHER', 'phantom', 'codex-personal', 'fast', 'prompts/RQ-OTHER.md', SPEC()],
  ['PARKED-DEP.codex-personal', 'RQ-RT-3', 'codex-personal', 'work', 'phantom', 'prompts/RQ-RT-3.md', SPEC()],
  ['RQ-RT-9', 'phantom', 'PARKED-MERGERATE.devin', 'fast', 'prompts/RQ-RT-9.md'],
  'not a row',
  '',
].map((r) => (Array.isArray(r) ? r.join('\t') : r)).join('\n');

/**
 * Journal one routing experiment to live exposure with arm digests pinned
 * to published documents. The document store lives beside the journal —
 * publish into the same dir before journaling so the digests resolve.
 */
function journalRoutingLive(
  state: 'canary' | 'expanded',
  docs: Record<string, unknown>[],
  id = ID,
  kind: ExperimentRecord['kind'] = 'routing',
): { dir: string; journalPath: string; digests: Map<string, PolicyDocument> } {
  const dir = tmp();
  const digests = publish(dir, docs);
  const keys = [...digests.keys()];
  const journalPath = experimentJournalPath(dir);
  const base = record({
    id,
    kind,
    base: { headSha: H('a'), policyDigest: keys[keys.length - 1]! },
    candidate: { headSha: H('b'), policyDigest: keys[0]!, author: 'candidate-writer' },
  });
  expect(registerExperiment(journalPath, base).ok).toBe(true);
  expect(advanceExperiment(journalPath, id, BIND).ok).toBe(true);
  expect(advanceExperiment(journalPath, id, { type: 'record-eval', receipt: RECEIPT }).ok).toBe(true);
  expect(advanceExperiment(journalPath, id, { type: 'open-canary', observation: SHADOW_OK }).ok).toBe(true);
  if (state === 'expanded') {
    expect(advanceExperiment(journalPath, id, { type: 'expand', outcome: CANARY_OK }).ok).toBe(true);
  }
  return { dir, journalPath, digests };
}

describe('routingAttrsForDocument', () => {
  it('extracts only the exact queue-attrs contract', () => {
    const base = canonicalPolicyDocument(routingDoc({ tier: 'work', preferred_lane: 'codex-personal' }))!;
    expect(routingAttrsForDocument(base)).toEqual({ tier: 'work', preferred_lane: 'codex-personal' });
    expect(routingAttrsForDocument(canonicalPolicyDocument(routingDoc({ tier: 'mid' }))!)).toEqual({ tier: 'mid' });

    // Wrong kind, wrong apply, missing/extra keys, empty attrs, unknown attr, bad values.
    expect(routingAttrsForDocument(canonicalPolicyDocument(routingDoc({ tier: 'work' }, { kind: 'prompt' }))!)).toBeNull();
    expect(routingAttrsForDocument(canonicalPolicyDocument(routingDoc({ tier: 'work' }, { content: { apply: 'other', attrs: { tier: 'work' } } }))!)).toBeNull();
    expect(routingAttrsForDocument(canonicalPolicyDocument(routingDoc({ tier: 'work' }, { content: { apply: 'queue-attrs' } }))!)).toBeNull();
    expect(routingAttrsForDocument(canonicalPolicyDocument(routingDoc({ tier: 'work' }, { content: { apply: 'queue-attrs', attrs: {}, extra: 1 } }))!)).toBeNull();
    expect(routingAttrsForDocument(canonicalPolicyDocument(routingDoc({}))!)).toBeNull();
    // Eligibility/identity attrs are never overridable — the whole doc refuses.
    for (const key of ['needs', 'min_tier', 'max_tier', 'max_cost_class', 'data_class', 'work_class', 'exclusive', 'repo', 'deps', 'priority', 'impact']) {
      expect(routingAttrsForDocument(canonicalPolicyDocument(routingDoc({ [key]: 'x' }))!), key).toBeNull();
    }
    expect(routingAttrsForDocument(canonicalPolicyDocument(routingDoc({ tier: 'standard' }))!)).toBeNull();
    expect(routingAttrsForDocument(canonicalPolicyDocument(routingDoc({ tier: 'work', preferred_lane: 'Bad Lane' }))!)).toBeNull();
    expect(routingAttrsForDocument(canonicalPolicyDocument(routingDoc({ tier: 'work', preferred_lane: '-leading' }))!)).toBeNull();
    expect(routingAttrsForDocument(canonicalPolicyDocument(routingDoc({ tier: 3 }))!)).toBeNull();
  });
});

describe('tier bounds', () => {
  it('reads queue-attr and spec bounds and merges strictest', () => {
    expect(queueTierBounds('P1, min_tier=work, max_tier=frontier')).toEqual({ minTier: 'work', maxTier: 'frontier', malformed: false });
    expect(queueTierBounds('min_tier=bogus')).toEqual({ minTier: undefined, maxTier: undefined, malformed: true });
    expect(queueTierBounds('max_tier=fast')).toEqual({ minTier: undefined, maxTier: 'fast', malformed: false });
    // min_tier=/max_tier= can never alias tier=.
    expect(queueTierBounds('tier=work')).toEqual({ minTier: undefined, maxTier: undefined, malformed: false });

    const merged = mergeTierBounds(
      queueTierBounds('min_tier=mid'),
      specTierBounds({ min_tier: 'work', max_tier: 'work' }),
    );
    expect(merged).toEqual({ minTier: 'work', maxTier: 'work', malformed: false });
    expect(tierWithinBounds('work', merged)).toBe(true);
    expect(tierWithinBounds('mid', merged)).toBe(false);
    expect(tierWithinBounds('frontier', merged)).toBe(false);
    expect(tierWithinBounds('fast', { malformed: true })).toBe(false);
    expect(specTierBounds({ min_tier: 3 })).toEqual({ minTier: undefined, maxTier: undefined, malformed: true });
  });
});

describe('queueAttrsWithOverrides', () => {
  const open = { malformed: false };
  it('replaces tokens in place, appends absent keys, preserves everything else', () => {
    const r = queueAttrsWithOverrides('P1, repo=phantom, tier=fast, needs=git|gh', { tier: 'work', preferred_lane: 'codex-personal' }, open);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.attrs).toBe('P1, repo=phantom, tier=work, needs=git|gh, preferred_lane=codex-personal');
    expect(r.changed).toBe(true);
    // Second pass is a no-op.
    const again = queueAttrsWithOverrides(r.attrs, { tier: 'work', preferred_lane: 'codex-personal' }, open);
    expect(again).toMatchObject({ ok: true, changed: false });

    // Absent keys append in contract order.
    const appended = queueAttrsWithOverrides('P1, repo=phantom', { preferred_lane: 'devin', tier: 'mid' }, open);
    expect(appended).toMatchObject({ ok: true, attrs: 'P1, repo=phantom, tier=mid, preferred_lane=devin' });
    // Empty attrs.
    expect(queueAttrsWithOverrides('', { tier: 'fast' }, open)).toMatchObject({ ok: true, attrs: 'tier=fast' });
  });

  it('refuses ambiguous duplicates and out-of-bounds tiers', () => {
    expect(queueAttrsWithOverrides('tier=fast, tier=mid', { tier: 'work' }, open)).toEqual({ ok: false, reason: 'ambiguous' });
    // Same-valued duplicates are all rewritten — the envelope stays single-valued.
    const dup = queueAttrsWithOverrides('tier=fast, tier=fast', { tier: 'work' }, open);
    expect(dup).toMatchObject({ ok: true, attrs: 'tier=work, tier=work' });
    expect(queueAttrsWithOverrides('P1, tier=fast', { tier: 'fast' }, { minTier: 'work', malformed: false })).toEqual({ ok: false, reason: 'out-of-bounds' });
    expect(queueAttrsWithOverrides('P1, tier=fast', { tier: 'frontier' }, { maxTier: 'work', malformed: false })).toEqual({ ok: false, reason: 'out-of-bounds' });
    // preferred_lane has no bounds.
    expect(queueAttrsWithOverrides('P1', { preferred_lane: 'devin' }, { minTier: 'frontier', malformed: false })).toMatchObject({ ok: true });
  });
});

describe('ready row helpers', () => {
  it('extracts job ids and spec columns under every row layout', () => {
    expect(readyRowJobId('RQ-1\tphantom\tdevin\twork\tp.md\t{}'.split('\t'))).toBe('RQ-1');
    expect(readyRowJobId('PARKED-DEP.devin\tRQ-2\tdevin\twork\tphantom\tp.md\t{}'.split('\t'))).toBe('RQ-2');
    expect(readyRowJobId('PARKED-MERGERATE.devin\tRQ-3\tdevin\twork\tphantom\tp.md'.split('\t'))).toBe('RQ-3');
    expect(readyRowJobId('RQ-4\tphantom\tPARKED-DEP.devin\twork\tp.md'.split('\t'))).toBe('RQ-4');

    const normal = 'RQ-1\tphantom\tdevin\twork\tp.md\t{"preferred_lane":"x"}'.split('\t');
    expect(readyRowSpec(normal)).toEqual({ index: 5, spec: { preferred_lane: 'x' } });
    // Status-first parked: spec at field 6, not field 5 (the prompt path).
    const parked = 'PARKED-DEP.devin\tRQ-2\tdevin\twork\tphantom\tp.md\t{"preferred_lane":"y"}'.split('\t');
    expect(readyRowSpec(parked)).toEqual({ index: 6, spec: { preferred_lane: 'y' } });
    // Five-field rows carry no spec — dispatchd re-derives it live.
    expect(readyRowSpec('RQ-1\tphantom\tdevin\twork\tp.md'.split('\t'))).toBeNull();
    expect(readyRowSpec('PARKED-MERGERATE.devin\tRQ-3\tdevin\twork\tphantom\tp.md'.split('\t'))).toBeNull();
    // A non-JSON spec column is absent evidence.
    expect(readyRowSpec('RQ-1\tphantom\tdevin\twork\tp.md\tnull'.split('\t'))).toBeNull();
  });

  it('rewrites tier column and spec preferred_lane', () => {
    const fields = 'RQ-1\tphantom\tdevin\twork\tp.md\t{"preferred_lane":"old","needs":["git"]}'.split('\t');
    const r = readyRowWithOverrides(fields, { tier: 'frontier', preferred_lane: 'new-lane' });
    expect(r).not.toBeNull();
    expect(r!.changed).toBe(true);
    expect(r!.hasSpec).toBe(true);
    expect(r!.fields[3]).toBe('frontier');
    expect(JSON.parse(r!.fields[5]!)).toEqual({ preferred_lane: 'new-lane', needs: ['git'] });
    // Compliant rows report unchanged.
    const same = readyRowWithOverrides(r!.fields, { tier: 'frontier', preferred_lane: 'new-lane' });
    expect(same!.changed).toBe(false);
    // Spec-less rows still take the tier column.
    const bare = readyRowWithOverrides('RQ-1\tphantom\tdevin\twork\tp.md'.split('\t'), { tier: 'mid', preferred_lane: 'x' });
    expect(bare!.fields[3]).toBe('mid');
    expect(bare!.hasSpec).toBe(false);
  });
});

describe('planExperimentRoutingApply', () => {
  it('resolves labeled lines to arm documents and plans both surfaces', () => {
    const storeDir = tmp();
    const [candDoc, baseDoc] = [
      routingDoc({ tier: 'work', preferred_lane: 'codex-personal' }),
      routingDoc({ tier: 'frontier' }),
    ];
    const digests = publish(storeDir, [candDoc, baseDoc]);
    const [candDigest, baseDigest] = [...digests.keys()];
    const experiments = [
      canaryRecord(ID, 'routing', { base: baseDigest!, candidate: candDigest! }),
      canaryRecord(ID2, 'prompt'),
    ];
    const plan = planExperimentRoutingApply({
      experiments, queueText: QUEUE, readyText: READY,
      documents: digests, storeState: 'read',
    });
    expect(plan.liveRoutingExperiments).toBe(1);
    // Labeled READY/CLAIMED lines: RT-1,2,3,4,5,6,7 (RT-8 unlabeled, RT-9 RUNNING).
    expect(plan.labeledLines).toBe(7);
    // Targets: RT-1 (candidate), RT-2 (control), RT-3 (candidate).
    expect(plan.targets).toBe(3);
    expect(plan.skipped).toEqual({
      notLiveExperiment: 1, notRoutingKind: 1, unpaired: 1, armUnusable: 1,
      docMissing: 0, docKindMismatch: 0, noContract: 0, outOfBounds: 0, ambiguousAttr: 0,
    });
    // Queue edits: all three targets change attrs.
    expect(plan.queueEdits).toHaveLength(3);
    const q1 = plan.queueEdits.find((e) => e.jobId === 'RQ-RT-1')!;
    expect(q1.arm).toBe('candidate');
    expect(q1.after).toContain('tier=work');
    expect(q1.after).toContain('preferred_lane=codex-personal');
    expect(q1.after).toContain(`ab=${ID} arm=candidate`);
    expect(q1.after).toContain('): candidate job');
    const q2 = plan.queueEdits.find((e) => e.jobId === 'RQ-RT-2')!;
    expect(q2.arm).toBe('control');
    expect(q2.after).toContain('tier=frontier');
    // The control doc declares tier only — the existing preferred_lane=old-lane
    // token stays exactly once (selective override, never a blanket rewrite).
    expect(q2.after).toContain('preferred_lane=old-lane');
    expect(q2.after.match(/preferred_lane=/g)).toHaveLength(1);
    // Ready rows: RT-1, RT-2, RT-3 normal rows + RT-3's parked row.
    const readyJobs = new Set(plan.readyEdits.map((e) => e.jobId));
    expect(readyJobs).toEqual(new Set(['RQ-RT-1', 'RQ-RT-2', 'RQ-RT-3']));
    const r1 = plan.readyEdits.find((e) => e.jobId === 'RQ-RT-1')!;
    expect(r1.before.split('\t')[3]).toBe('fast');
    expect(r1.after.split('\t')[3]).toBe('work');
    expect(JSON.parse(r1.after.split('\t')[5]!)).toMatchObject({ preferred_lane: 'codex-personal' });
    // The control row's spec keeps its lane — only the tier column moved.
    const r2 = plan.readyEdits.find((e) => e.jobId === 'RQ-RT-2')!;
    expect(r2.after.split('\t')[3]).toBe('frontier');
    expect(JSON.parse(r2.after.split('\t')[5]!)).toMatchObject({ preferred_lane: 'old-lane' });
    // The parked PARKED-DEP row for RT-3 rewrites spec at field 6.
    const parked = plan.readyEdits.find((e) => e.before.startsWith('PARKED-DEP.'))!;
    expect(parked.after.split('\t')[3]).toBe('work');
    expect(JSON.parse(parked.after.split('\t')[6]!)).toMatchObject({ preferred_lane: 'codex-personal' });
    // RT-9's PARKED-MERGERATE row is untouched — its queue line is RUNNING.
    expect(plan.readyEdits.some((e) => e.before.includes('RQ-RT-9'))).toBe(false);
    expect(plan.compliant).toBe(0);
    expect(plan.truncated).toBe(false);
  });

  it('counts compliant targets and skips honestly', () => {
    const storeDir = tmp();
    // Base and candidate must pin different digests — the record schema
    // refuses candidate-equals-base. Same attrs, different revisions.
    const digests = publish(storeDir, [
      routingDoc({ tier: 'work' }, { revision: 'cand' }),
      routingDoc({ tier: 'work' }, { revision: 'base' }),
    ]);
    const [candDigest, baseDigest] = [...digests.keys()];
    const experiments = [canaryRecord(ID, 'routing', { base: baseDigest!, candidate: candDigest! })];
    // Already-compliant queue attrs and ready rows.
    const queue = '- READY RQ-OK-1 (P1, repo=phantom, tier=work, ab=exp-route-1 arm=candidate): done\n';
    const ready = `RQ-OK-1\tphantom\tdevin\twork\tp.md\t${SPEC({ preferred_lane: 'x' })}\n`;
    // preferred_lane not declared → spec lane irrelevant; tier already work.
    const plan = planExperimentRoutingApply({
      experiments, queueText: queue, readyText: ready, documents: digests, storeState: 'read',
    });
    expect(plan.targets).toBe(1);
    expect(plan.compliant).toBe(1);
    expect(plan.queueEdits).toEqual([]);
    expect(plan.readyEdits).toEqual([]);

    // Missing store resolves nothing.
    const absent = planExperimentRoutingApply({
      experiments, queueText: queue, readyText: ready,
      documents: new Map(), storeState: 'missing',
    });
    expect(absent.skipped.docMissing).toBe(1);
    expect(absent.targets).toBe(0);

    // A routing record pinning a prompt document is a kind mismatch.
    const promptDigests = publish(storeDir, [promptDoc()]);
    const [pDigest] = [...promptDigests.keys()];
    const mismatched = planExperimentRoutingApply({
      experiments: [canaryRecord(ID, 'routing', { base: candDigest!, candidate: pDigest! })],
      queueText: queue, readyText: ready,
      documents: new Map([...digests, ...promptDigests]), storeState: 'read',
    });
    expect(mismatched.skipped.docKindMismatch).toBe(1);

    // A routing document without the contract skips as noContract.
    const plainDigests = publish(storeDir, [routingDoc({ tier: 'work' }, { content: { note: 'no contract' } })]);
    const [nDigest] = [...plainDigests.keys()];
    const noContract = planExperimentRoutingApply({
      experiments: [canaryRecord(ID, 'routing', { base: candDigest!, candidate: nDigest! })],
      queueText: queue, readyText: ready,
      documents: plainDigests, storeState: 'read',
    });
    expect(noContract.skipped.noContract).toBe(1);
  });

  it('refuses tier overrides outside effective bounds and ambiguous attrs', () => {
    const storeDir = tmp();
    // Candidate declares tier=fast — below the job's min_tier=work bound.
    // Base pins a different doc (record schema refuses equal digests).
    const digests = publish(storeDir, [
      routingDoc({ tier: 'fast' }, { revision: 'cand' }),
      routingDoc({ tier: 'frontier' }, { revision: 'base' }),
    ]);
    const [candDigest, baseDigest] = [...digests.keys()];
    const experiments = [canaryRecord(ID, 'routing', { base: baseDigest!, candidate: candDigest! })];
    const queue = '- READY RQ-B-1 (P1, repo=phantom, min_tier=work, ab=exp-route-1 arm=candidate): bounded\n';
    const ready = `RQ-B-1\tphantom\tdevin\twork\tp.md\t${SPEC({ min_tier: 'work' })}\n`;
    const plan = planExperimentRoutingApply({
      experiments, queueText: queue, readyText: ready, documents: digests, storeState: 'read',
    });
    expect(plan.skipped.outOfBounds).toBe(1);
    expect(plan.queueEdits).toEqual([]);
    expect(plan.readyEdits).toEqual([]);

    // A spec bound tighter than the queue bound still refuses — strictest wins.
    const readyTight = `RQ-B-1\tphantom\tdevin\twork\tp.md\t${SPEC({ min_tier: 'frontier' })}\n`;
    const tight = planExperimentRoutingApply({
      experiments, queueText: '- READY RQ-B-1 (P1, repo=phantom, ab=exp-route-1 arm=candidate): bounded\n',
      readyText: readyTight, documents: digests, storeState: 'read',
    });
    expect(tight.skipped.outOfBounds).toBe(1);

    // Conflicting duplicate tier= attrs refuse as ambiguous.
    const ambiguous = planExperimentRoutingApply({
      experiments, queueText: '- READY RQ-B-1 (P1, repo=phantom, tier=fast, tier=mid, ab=exp-route-1 arm=candidate): dup\n',
      readyText: '', documents: digests, storeState: 'read',
    });
    expect(ambiguous.skipped.ambiguousAttr).toBe(1);
  });

  it('caps edits per pass and reports truncation', () => {
    const storeDir = tmp();
    const digests = publish(storeDir, [
      routingDoc({ tier: 'work' }, { revision: 'cand' }),
      routingDoc({ tier: 'frontier' }, { revision: 'base' }),
    ]);
    const [candDigest, baseDigest] = [...digests.keys()];
    const experiments = [canaryRecord(ID, 'routing', { base: baseDigest!, candidate: candDigest! })];
    const jobs = Array.from({ length: EXPERIMENT_ROUTING_EDIT_MAX + 3 }, (_, i) =>
      `- READY RQ-CAP-${i} (P1, repo=phantom, tier=fast, ab=exp-route-1 arm=candidate): work\n`).join('');
    const plan = planExperimentRoutingApply({
      experiments, queueText: jobs, readyText: '', documents: digests, storeState: 'read',
    });
    expect(plan.queueEdits).toHaveLength(EXPERIMENT_ROUTING_EDIT_MAX);
    expect(plan.truncated).toBe(true);
  });
});

describe('syncExperimentRoutingPolicies', () => {
  const DEFAULT_DOCS = () => [
    routingDoc({ tier: 'work', preferred_lane: 'codex-personal' }),
    routingDoc({ tier: 'frontier' }),
  ];
  function fixture(state: 'canary' | 'expanded' = 'canary', docs = DEFAULT_DOCS()) {
    const { journalPath } = journalRoutingLive(state, docs);
    const runsDir = tmp();
    const queueDir = join(runsDir, 'queue');
    mkdirSync(queueDir, { recursive: true });
    const queuePath = join(queueDir, 'router-queue.md');
    const readyPath = join(queueDir, 'ready.tsv');
    writeFileSync(queuePath, QUEUE);
    writeFileSync(readyPath, READY);
    return { journalPath, queuePath, readyPath, runsDir };
  }

  it('plans without writing by default and reports honest states', async () => {
    const { journalPath, queuePath, readyPath } = fixture();
    const res = await syncExperimentRoutingPolicies({ journalPath, queuePath, readyPath });
    expect(res.schema).toBe(EXPERIMENT_ROUTING_APPLY_SCHEMA);
    expect(res.state).toBe('dry-run');
    expect(res.applied).toBe(false);
    expect(res.journalState).toBe('read');
    expect(res.storeState).toBe('read');
    expect(res.queueState).toBe('read');
    expect(res.readyState).toBe('read');
    expect(res.plan).not.toBeNull();
    expect(res.plan!.targets).toBe(3);
    expect(readFileSync(queuePath, 'utf8')).toBe(QUEUE);
    expect(readFileSync(readyPath, 'utf8')).toBe(READY);
  });

  it('applies queue attrs and ready rows under ready.lock and is idempotent', async () => {
    const { journalPath, queuePath, readyPath } = fixture();
    const res = await syncExperimentRoutingPolicies({ journalPath, queuePath, readyPath, apply: true });
    expect(res.state).toBe('applied');
    expect(res.applied).toBe(true);
    expect(res.plan!.queueEdits).toHaveLength(3);

    const queue = readFileSync(queuePath, 'utf8');
    const line1 = queue.split('\n').find((l) => l.includes('RQ-RT-1 '))!;
    expect(line1).toContain('tier=work');
    expect(line1).toContain('preferred_lane=codex-personal');
    expect(line1).toContain('ab=exp-route-1 arm=candidate');
    const line2 = queue.split('\n').find((l) => l.includes('RQ-RT-2 '))!;
    expect(line2).toContain('tier=frontier');
    // Control declares tier only — the incumbent lane hint survives.
    expect(line2).toContain('preferred_lane=old-lane');
    // Unlabeled, RUNNING and skip lines are untouched.
    expect(queue).toContain('- READY RQ-RT-8 (P1, repo=phantom): unlabeled');
    expect(queue).toContain('- RUNNING RQ-RT-9 (P1, repo=phantom, ab=exp-route-1 arm=candidate): running');

    const ready = readFileSync(readyPath, 'utf8');
    const rows = ready.split('\n');
    const rt1 = rows.find((r) => r.startsWith('RQ-RT-1\t'))!;
    expect(rt1.split('\t')[3]).toBe('work');
    expect(JSON.parse(rt1.split('\t')[5]!)).toMatchObject({ preferred_lane: 'codex-personal' });
    const rt3parked = rows.find((r) => r.startsWith('PARKED-DEP.'))!;
    expect(rt3parked.split('\t')[3]).toBe('work');
    expect(JSON.parse(rt3parked.split('\t')[6]!)).toMatchObject({ preferred_lane: 'codex-personal' });
    // Untouched rows keep their bytes.
    expect(rows.find((r) => r.startsWith('RQ-OTHER\t'))).toBe(READY.split('\n').find((r) => r.startsWith('RQ-OTHER\t')));
    expect(rows.find((r) => r.startsWith('RQ-RT-9\t'))).toBe(READY.split('\n').find((r) => r.startsWith('RQ-RT-9\t')));

    // Rerun: everything compliant — nothing written.
    const again = await syncExperimentRoutingPolicies({ journalPath, queuePath, readyPath, apply: true });
    expect(again.applied).toBe(false);
    expect(again.plan!.compliant).toBe(3);
    expect(again.plan!.queueEdits).toEqual([]);
    expect(again.plan!.readyEdits).toEqual([]);
    expect(readFileSync(queuePath, 'utf8')).toBe(queue);
    expect(readFileSync(readyPath, 'utf8')).toBe(ready);
  });

  it('reports not-run without live routing experiments and survives missing inputs', async () => {
    const { journalPath, queuePath, readyPath } = fixture();
    // A journal with no live exposure at all: designed absence.
    const absent = await syncExperimentRoutingPolicies({
      journalPath: experimentJournalPath(tmp()), queuePath, readyPath,
    });
    expect(absent.state).toBe('not-run');
    expect(absent.journalState).toBe('missing');
    // A live prompt-kind experiment leaves routingLive at 0 — the reason names it.
    const { journalPath: promptJournal } = journalRoutingLive(
      'canary',
      [promptDoc(), routingDoc({ tier: 'mid' }, { revision: 'base' })],
      'exp-prompt-live',
      'prompt',
    );
    const promptOnly = await syncExperimentRoutingPolicies({ journalPath: promptJournal, queuePath, readyPath });
    expect(promptOnly.state).toBe('not-run');
    expect(promptOnly.journalState).toBe('read');
    expect(promptOnly.reason).toBe('no-routing-experiments');

    // Missing ready.tsv is a designed absence: queue edits still apply.
    const res = await syncExperimentRoutingPolicies({
      journalPath, queuePath, readyPath: join(tmp(), 'absent-ready.tsv'), apply: true,
    });
    expect(res.readyState).toBe('missing');
    expect(res.applied).toBe(true);
    expect(res.plan!.readyEdits).toEqual([]);
    expect(readFileSync(queuePath, 'utf8')).toContain('tier=work');

    // Missing queue reports its state and writes nothing.
    const noQueue = await syncExperimentRoutingPolicies({
      journalPath, queuePath: join(tmp(), 'absent-queue.md'), readyPath, apply: true,
    });
    expect(noQueue.queueState).toBe('missing');
    expect(noQueue.applied).toBe(false);
    expect(noQueue.plan).toBeNull();
  });

  it('self-heals a partial write: ready lands, queue retries next pass', async () => {
    const { journalPath, queuePath, readyPath } = fixture();
    // Simulate the crashed-pass state: ready rows already carry the
    // treatment, queue attrs do not. The next pass must finish the job.
    const first = await syncExperimentRoutingPolicies({ journalPath, queuePath, readyPath, apply: true });
    expect(first.applied).toBe(true);
    // Operator reverts the queue line only — ready keeps its treatment.
    writeFileSync(queuePath, QUEUE);
    const heal = await syncExperimentRoutingPolicies({ journalPath, queuePath, readyPath, apply: true });
    expect(heal.applied).toBe(true);
    expect(heal.plan!.queueEdits).toHaveLength(3);
    expect(heal.plan!.readyEdits).toEqual([]);
    expect(readFileSync(queuePath, 'utf8')).toContain('tier=work');
    // Ready rows were never reverted — still compliant.
    expect(readFileSync(readyPath, 'utf8')).toContain('"preferred_lane":"codex-personal"');
  });
});
