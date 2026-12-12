/**
 * improve.experiment-routing-apply — the 'routing'-kind per-arm policy
 * consumer: it reconciles each stamped queue line's preferred_lane hint
 * to the lane its arm's policyDigest resolves to. Hermetic: journal,
 * policy-document store and queue fixtures live in mkdtemp dirs; the
 * apply path exercises the real ready.lock + before-snapshot rewrite.
 */
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  armRoutingPoliciesForRecords,
  preferredLaneAttr,
  preferredLaneMatches,
  preferredLaneTokenCount,
  planExperimentRoutingApply,
  routingPolicyLane,
  setPreferredLaneAttr,
  syncExperimentRoutingApply,
} from '../src/core/improve/experiment-routing-apply.js';
import {
  advanceExperiment,
  experimentJournalPath,
  parseExperimentRecord,
  readExperimentJournal,
  registerExperiment,
  type ExperimentRecord,
} from '../src/core/improve/experiments.js';
import {
  POLICY_DOCUMENT_SCHEMA,
  putPolicyDocument,
  readPolicyDocumentStore,
} from '../src/core/improve/policy-documents.js';
import { liveExperimentRecords } from '../src/core/improve/experiment-stamp.js';

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'phm-exp-route-'));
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

function policyDoc(kind: string, content: unknown, surface = 'router.prefs.v1'): Record<string, unknown> {
  return {
    schema: POLICY_DOCUMENT_SCHEMA,
    kind,
    surface,
    revision: 'rev-1',
    content,
  };
}

/** Publish a routing doc and return its canonical digest. */
function putDoc(dir: string, content: unknown, kind = 'routing'): string {
  const res = putPolicyDocument(policyDoc(kind, content), { dir });
  if (!res.ok) throw new Error(`policy put failed: ${res.reason}`);
  return res.digest;
}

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

/**
 * A live 'canary' routing experiment whose base/candidate policyDigests
 * are real stored documents. baseDoc/candidateDoc are putPolicyDocument
 * payloads (content objects); their digests feed the record.
 */
function liveRouting(dir: string, opts: {
  baseContent?: unknown;
  candidateContent?: unknown;
  kind?: string;
  state?: 'canary' | 'expanded';
  id?: string;
} = {}): { journalPath: string; baseDigest: string; candidateDigest: string } {
  const id = opts.id ?? ID;
  const kind = opts.kind ?? 'routing';
  const baseDigest = putDoc(dir, opts.baseContent ?? { preferredLane: 'codex' }, kind);
  const candidateDigest = putDoc(dir, opts.candidateContent ?? { preferredLane: 'devin' }, kind);
  const journalPath = experimentJournalPath(dir);
  const base = record({
    id, kind: kind as ExperimentRecord['kind'],
    base: { headSha: H('a'), policyDigest: baseDigest },
    candidate: { headSha: H('b'), policyDigest: candidateDigest, author: 'candidate-writer' },
  });
  expect(registerExperiment(journalPath, base).ok).toBe(true);
  expect(advanceExperiment(journalPath, id, BIND).ok).toBe(true);
  expect(advanceExperiment(journalPath, id, { type: 'record-eval', receipt: RECEIPT }).ok).toBe(true);
  expect(advanceExperiment(journalPath, id, { type: 'open-canary', observation: SHADOW_OK }).ok).toBe(true);
  if (opts.state === 'expanded') {
    expect(advanceExperiment(journalPath, id, { type: 'expand', outcome: CANARY_OK }).ok).toBe(true);
  }
  return { journalPath, baseDigest, candidateDigest };
}

const QUEUE = [
  '- READY RQ-RT-1 (P0, pool=codex, tier=work, repo=phantom): candidate arm job',
  '- CLAIMED 14:26 dispatchd codex-personal RQ-RT-2 (P1, repo=phantom, ab=exp-route-1 arm=control): control arm job',
  '- RUNNING RQ-RT-3 (P1, repo=phantom, ab=exp-route-1 arm=candidate): already executing',
  '- READY RQ-RT-4 (P1, repo=phantom, ab=exp-dead arm=control): dead experiment',
  '- READY RQ-RT-5 (P1, repo=phantom, ab=exp-route-1): missing arm',
  '- READY RQ-RT-6 (P1, repo=phantom, arm=bogus, ab=exp-route-1): bad arm',
  '- READY RQ-RT-7 (): empty attrs',
  '- READY RQ-RT-8 (P1, repo=phantom, ab=exp-route-1 arm=candidate, preferred_lane=gemini): foreign preferred_lane',
  'not a queue line at all',
  '',
].join('\n');

/** runsDir-shaped fixture: <dir>/queue/router-queue.md + journal + store under <dir>. */
function fixture(opts: Parameters<typeof liveRouting>[1] = {}) {
  const dir = tmp();
  const { journalPath } = liveRouting(dir, opts);
  const queueDir = join(dir, 'queue');
  mkdirSync(queueDir, { recursive: true });
  const queuePath = join(queueDir, 'router-queue.md');
  writeFileSync(queuePath, QUEUE);
  return { dir, journalPath, queuePath };
}

describe('routingPolicyLane', () => {
  it('extracts a valid preferredLane and treats absent/null as no-preference', () => {
    expect(routingPolicyLane({ kind: 'routing', content: { preferredLane: 'devin' } })).toEqual({ ok: true, lane: 'devin' });
    expect(routingPolicyLane({ kind: 'routing', content: {} })).toEqual({ ok: true, lane: null });
    expect(routingPolicyLane({ kind: 'routing', content: { preferredLane: null } })).toEqual({ ok: true, lane: null });
    expect(routingPolicyLane({ kind: 'routing', content: { preferredLane: 'Devin' } })).toEqual({ ok: false, reason: 'invalid-content' });
    expect(routingPolicyLane({ kind: 'routing', content: { preferredLane: 'bad lane' } })).toEqual({ ok: false, reason: 'invalid-content' });
    expect(routingPolicyLane({ kind: 'routing', content: 'not-an-object' })).toEqual({ ok: false, reason: 'invalid-content' });
    expect(routingPolicyLane({ kind: 'prompt', content: { preferredLane: 'devin' } })).toEqual({ ok: false, reason: 'wrong-kind' });
  });
});

describe('preferred_lane attr helpers', () => {
  it('detects, counts and rewrites preferred_lane attrs preserving the rest', () => {
    expect(preferredLaneAttr('P0, pool=codex, tier=work')).toBeNull();
    expect(preferredLaneAttr('P0, pool=codex, preferred_lane=devin')).toBe('devin');
    expect(preferredLaneTokenCount('a=1, preferred_lane=x, preferred_lane=y')).toBe(2);
    expect(preferredLaneMatches('P0, pool=codex', null)).toBe(true);
    expect(preferredLaneMatches('P0, pool=codex, preferred_lane=devin', 'devin')).toBe(true);
    expect(preferredLaneMatches('P0, pool=codex, preferred_lane=gemini', 'devin')).toBe(false);
    expect(preferredLaneMatches('P0, pool=codex', 'devin')).toBe(false);

    expect(setPreferredLaneAttr('P0, pool=codex, tier=work', 'devin')).toBe('P0, pool=codex, tier=work, preferred_lane=devin');
    expect(setPreferredLaneAttr('P0, pool=codex, preferred_lane=gemini', 'devin')).toBe('P0, pool=codex, preferred_lane=devin');
    expect(setPreferredLaneAttr('P0, pool=codex, preferred_lane=devin', null)).toBe('P0, pool=codex');
    expect(setPreferredLaneAttr('', 'devin')).toBe('preferred_lane=devin');
    expect(setPreferredLaneAttr('', null)).toBe('');
    // Multi-token field keeps its non-preferred_lane remainder.
    expect(setPreferredLaneAttr('P0, preferred_lane=x pool=y, repo=z', null)).toBe('P0, pool=y, repo=z');
  });
});

describe('planExperimentRoutingApply', () => {
  it('plans preferred_lane edits only for stamped live routing-experiment lines', () => {
    const dir = tmp();
    const { journalPath } = liveRouting(dir);
    const journal = readExperimentJournal(journalPath);
    const live = liveExperimentRecords(journal);
    const store = readPolicyDocumentStore({ dir });
    const armRoutings = armRoutingPoliciesForRecords(live, store);
    const plan = planExperimentRoutingApply({ queueText: QUEUE, experiments: live, armRoutings });

    // READY/CLAIMED labeled lines: RT-2, RT-4(dead), RT-5(partial),
    // RT-6(bad arm), RT-8 — five. RUNNING RT-3 is status-filtered first.
    expect(plan.counts.labeled).toBe(5);
    expect(plan.counts.partial).toBe(1);
    expect(plan.counts.notLive).toBe(1);
    expect(plan.counts.badArm).toBe(1);
    // Only the two stamped live routing lines are eligible; the rest untouched.
    expect(plan.counts.edited).toBe(2);
    const byJob = new Map(plan.edits.map((e) => [e.jobId, e]));
    // control arm resolves base doc {preferredLane:'codex'} → preferred_lane=codex
    expect(byJob.get('RQ-RT-2')?.lane).toBe('codex');
    expect(byJob.get('RQ-RT-2')?.after).toContain('preferred_lane=codex');
    // candidate arm resolves candidate doc {preferredLane:'devin'}; the
    // foreign preferred_lane=gemini is replaced by the arm's lane.
    expect(byJob.get('RQ-RT-8')?.lane).toBe('devin');
    expect(byJob.get('RQ-RT-8')?.after).toContain('preferred_lane=devin');
    expect(byJob.get('RQ-RT-8')?.after).not.toContain('preferred_lane=gemini');
    // Untouched lines stay byte-identical (not in edits).
    expect(plan.edits.every((e) => e.jobId === 'RQ-RT-2' || e.jobId === 'RQ-RT-8')).toBe(true);
  });

  it('strips preferred_lane when the arm resolves to no lane', () => {
    const dir = tmp();
    // Distinct docs (identical content would collide on one digest) that
    // both declare no preferredLane → incumbent on both arms.
    liveRouting(dir, { baseContent: { preferredLane: null }, candidateContent: { note: 'incumbent' } });
    const journal = readExperimentJournal(experimentJournalPath(dir));
    const live = liveExperimentRecords(journal);
    const store = readPolicyDocumentStore({ dir });
    const armRoutings = armRoutingPoliciesForRecords(live, store);
    const q = [
      '- READY RQ-X-1 (P1, repo=phantom, ab=exp-route-1 arm=candidate, preferred_lane=devin): stamped',
      '- READY RQ-X-2 (P1, repo=phantom, ab=exp-route-1 arm=control): clean',
    ].join('\n');
    const plan = planExperimentRoutingApply({ queueText: q, experiments: live, armRoutings });
    expect(plan.counts.edited).toBe(1);
    expect(plan.edits[0]!.jobId).toBe('RQ-X-1');
    expect(plan.edits[0]!.after).not.toContain('preferred_lane=');
    expect(plan.edits[0]!.after).toContain('ab=exp-route-1 arm=candidate');
    expect(plan.edits[0]!.after).toContain('repo=phantom');
  });

  it('is idempotent — a second plan over rewritten text produces no edits', () => {
    const dir = tmp();
    liveRouting(dir);
    const journal = readExperimentJournal(experimentJournalPath(dir));
    const live = liveExperimentRecords(journal);
    const store = readPolicyDocumentStore({ dir });
    const armRoutings = armRoutingPoliciesForRecords(live, store);
    const first = planExperimentRoutingApply({ queueText: QUEUE, experiments: live, armRoutings });
    const rewritten = QUEUE.split('\n').map((l, i) => {
      const e = first.edits.find((x) => x.line === i);
      return e ? e.after : l;
    }).join('\n');
    const second = planExperimentRoutingApply({ queueText: rewritten, experiments: live, armRoutings });
    expect(second.counts.edited).toBe(0);
    expect(second.counts.unchanged).toBe(first.counts.eligible);
  });
});

describe('syncExperimentRoutingApply', () => {
  it('applies preferred_lane reconciliation to the queue under apply:true', async () => {
    const { dir, journalPath, queuePath } = fixture();
    const result = await syncExperimentRoutingApply({
      runsDir: dir, journalPath, queuePath, stateDir: dir, apply: true,
    });
    expect(result.applied).toBe(true);
    expect(result.journalState).toBe('read');
    expect(result.storeState).toBe('read');
    expect(result.queueState).toBe('read');
    expect(result.liveExperiments).toBe(1);
    expect(result.plan?.counts.edited).toBe(2);
    const text = readFileSync(queuePath, 'utf8');
    const lines = text.split('\n');
    // RQ-RT-2 control → base lane codex; RQ-RT-8 candidate → devin.
    expect(lines[1]).toContain('preferred_lane=codex');
    expect(lines[7]).toContain('preferred_lane=devin');
    expect(lines[7]).not.toContain('preferred_lane=gemini');
    // Untouched statuses/labels preserved.
    expect(lines[2]).toContain('RUNNING');
    expect(lines[3]).toContain('ab=exp-dead');
    expect(lines[1]).toContain('ab=exp-route-1 arm=control');
  });

  it('is a read-only plan without apply', async () => {
    const { dir, journalPath, queuePath } = fixture();
    const before = readFileSync(queuePath, 'utf8');
    const result = await syncExperimentRoutingApply({
      runsDir: dir, journalPath, queuePath, stateDir: dir, apply: false,
    });
    expect(result.applied).toBe(false);
    expect(result.plan?.counts.edited).toBe(2);
    expect(readFileSync(queuePath, 'utf8')).toBe(before);
  });

  it('fails closed on an unverifiable store — zero edits, queue untouched', async () => {
    const { dir, journalPath, queuePath } = fixture();
    // Make the store path a directory → readPolicyDocumentStore reports
    // 'not-file' → no arm policy resolves → zero intents, zero writes.
    rmSync(join(dir, 'policy-documents.jsonl'), { force: true });
    mkdirSync(join(dir, 'policy-documents.jsonl'));
    const result = await syncExperimentRoutingApply({
      runsDir: dir, journalPath, queuePath, stateDir: dir, apply: true,
    });
    expect(result.storeState).toBe('not-file');
    expect(result.plan).toBeNull();
    expect(result.applied).toBe(false);
    // The foreign preferred_lane=gemini hint is left exactly as found.
    expect(readFileSync(queuePath, 'utf8')).toContain('preferred_lane=gemini');
  });

  it('strips stale hints when the store is verified-empty (missing)', async () => {
    const dir = tmp();
    // Journal a live experiment but leave the store absent → 'missing'.
    const { journalPath } = liveRouting(dir);
    // Remove the store file entirely.
    rmSync(join(dir, 'policy-documents.jsonl'), { force: true });
    const queueDir = join(dir, 'queue');
    mkdirSync(queueDir, { recursive: true });
    const queuePath = join(queueDir, 'router-queue.md');
    writeFileSync(queuePath, [
      '- READY RQ-M-1 (P1, repo=phantom, ab=exp-route-1 arm=candidate, preferred_lane=devin): stamped',
      '',
    ].join('\n'));
    const result = await syncExperimentRoutingApply({
      runsDir: dir, journalPath, queuePath, stateDir: dir, apply: true,
    });
    expect(result.storeState).toBe('missing');
    expect(result.applied).toBe(true);
    const text = readFileSync(queuePath, 'utf8');
    expect(text).not.toContain('preferred_lane=');
    expect(text).toContain('ab=exp-route-1 arm=candidate');
  });

  it('does nothing when the journal has no live routing experiments', async () => {
    const dir = tmp();
    const queueDir = join(dir, 'queue');
    mkdirSync(queueDir, { recursive: true });
    const queuePath = join(queueDir, 'router-queue.md');
    writeFileSync(queuePath, QUEUE);
    const result = await syncExperimentRoutingApply({
      runsDir: dir, journalPath: experimentJournalPath(dir), queuePath, stateDir: dir, apply: true,
    });
    expect(result.journalState).toBe('missing');
    expect(result.applied).toBe(false);
    expect(result.plan).toBeNull();
    expect(readFileSync(queuePath, 'utf8')).toBe(QUEUE);
  });
});
