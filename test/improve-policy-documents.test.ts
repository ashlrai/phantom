/**
 * improve.policy-document.v1 — the content-addressed store behind the
 * experiment plane's policyDigest fields. Hermetic: every core call
 * takes an explicit temp dir; the CLI cases stub HOME/ASHLR_HOME into a
 * mkdtemp root so the store, journal and pointer never touch the real
 * home.
 */
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { cmdImprove } from '../src/cli/improve.js';
import {
  experimentJournalPath,
  registerExperiment,
} from '../src/core/improve/experiments.js';
import {
  canonicalPolicyDocument,
  experimentPolicyResolution,
  POLICY_DOCUMENT_CONTENT_MAX_BYTES,
  POLICY_DOCUMENT_SCHEMA,
  policyDocumentDigest,
  policyDocumentStorePath,
  policyPairAssessment,
  putPolicyDocument,
  readExperimentStatusWithPolicyDocuments,
  readPolicyDocument,
  readPolicyDocumentStore,
  type PolicyArmResolution,
} from '../src/core/improve/policy-documents.js';

const H = (c: string) => c.repeat(40).slice(0, 40);
const D = (c: string) => c.repeat(64).slice(0, 64);

function doc(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: POLICY_DOCUMENT_SCHEMA,
    kind: 'routing',
    surface: 'router.weights.v1',
    revision: 'rev-1',
    content: { weights: { fast: 0.4, work: 0.6 }, exploration: 0.05 },
    ...over,
  };
}

let root: string;
let dir: string;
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

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'phm-policy-doc-')));
  dir = join(root, 'improve');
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

describe('canonicalPolicyDocument', () => {
  it('accepts a well-formed document and rejects every schema violation', () => {
    expect(canonicalPolicyDocument(doc())).not.toBeNull();
    expect(canonicalPolicyDocument(null)).toBeNull();
    expect(canonicalPolicyDocument('x')).toBeNull();
    expect(canonicalPolicyDocument(doc({ schema: 'other.v1' }))).toBeNull();
    expect(canonicalPolicyDocument(doc({ kind: 'bogus' }))).toBeNull();
    expect(canonicalPolicyDocument(doc({ surface: 'has space' }))).toBeNull();
    expect(canonicalPolicyDocument(doc({ surface: '' }))).toBeNull();
    expect(canonicalPolicyDocument(doc({ revision: '' }))).toBeNull();
    expect(canonicalPolicyDocument(doc({ revision: 'x'.repeat(257) }))).toBeNull();
    expect(canonicalPolicyDocument(doc({ revision: 'bad\nchar' }))).toBeNull();
    // Missing or extra keys refuse — the document is exact.
    const { content: _c, ...noContent } = doc();
    expect(canonicalPolicyDocument(noContent)).toBeNull();
    expect(canonicalPolicyDocument(doc({ extra: 1 }))).toBeNull();
    // Non-JSON content refuses: undefined, functions, non-finite numbers.
    expect(canonicalPolicyDocument(doc({ content: undefined }))).toBeNull();
    expect(canonicalPolicyDocument(doc({ content: () => 1 }))).toBeNull();
    expect(canonicalPolicyDocument(doc({ content: { n: Number.NaN } }))).toBeNull();
    expect(canonicalPolicyDocument(doc({ content: { n: Number.POSITIVE_INFINITY } }))).toBeNull();
    // Oversized content refuses rather than truncates.
    expect(canonicalPolicyDocument(doc({ content: 'x'.repeat(POLICY_DOCUMENT_CONTENT_MAX_BYTES) }))).toBeNull();
    expect(canonicalPolicyDocument(doc({ content: 'x'.repeat(POLICY_DOCUMENT_CONTENT_MAX_BYTES - 2) }))).not.toBeNull();
  });

  it('digests canonically — key order never changes the digest', () => {
    const a = canonicalPolicyDocument(doc())!;
    const b = canonicalPolicyDocument(doc({ content: { exploration: 0.05, weights: { work: 0.6, fast: 0.4 } } }))!;
    expect(policyDocumentDigest(a)).toBe(policyDocumentDigest(b));
    expect(policyDocumentDigest(a)).toMatch(/^[a-f0-9]{64}$/);
    const c = canonicalPolicyDocument(doc({ revision: 'rev-2' }))!;
    expect(policyDocumentDigest(c)).not.toBe(policyDocumentDigest(a));
  });
});

describe('policy document store', () => {
  it('reports missing honestly and round-trips put/list/get', () => {
    expect(readPolicyDocumentStore({ dir }).state).toBe('missing');
    const missing = readPolicyDocument(D('9'), { dir });
    expect(missing.state).toBe('missing');

    const put = putPolicyDocument(doc(), { dir });
    expect(put.ok).toBe(true);
    if (!put.ok) return;
    expect(put.stored).toBe(true);
    expect(put.digest).toBe(policyDocumentDigest(canonicalPolicyDocument(doc())!));

    // Idempotent re-publish: same digest, no second row.
    const again = putPolicyDocument(doc(), { dir });
    expect(again.ok).toBe(true);
    if (again.ok) expect(again.stored).toBe(false);
    const store = readPolicyDocumentStore({ dir });
    expect(store.state).toBe('read');
    expect(store.entries).toHaveLength(1);
    expect(store.corrupt).toBe(0);

    const got = readPolicyDocument(put.digest, { dir });
    expect(got.state).toBe('read');
    if (got.state === 'read') {
      expect(got.document.surface).toBe('router.weights.v1');
      expect(got.at).toBeTruthy();
    }
    expect(readPolicyDocument('not-a-digest', { dir }).state).toBe('invalid-digest');
    expect(readPolicyDocument(D('8'), { dir }).state).toBe('missing');
  });

  it('keeps the earliest publication stamp and sorts entries deterministically', () => {
    putPolicyDocument(doc({ surface: 'b.surface' }), { dir, now: () => '2026-01-02T00:00:00.000Z' });
    putPolicyDocument(doc({ surface: 'a.surface' }), { dir, now: () => '2026-01-01T00:00:00.000Z' });
    const store = readPolicyDocumentStore({ dir });
    expect(store.state).toBe('read');
    if (store.state !== 'read') return;
    expect(store.entries.map((e) => e.document.surface)).toEqual(['a.surface', 'b.surface']);
    expect(store.entries[0]!.at).toBe('2026-01-01T00:00:00.000Z');
  });

  it('counts corrupt lines without blinding verifiable documents', () => {
    const put = putPolicyDocument(doc(), { dir });
    expect(put.ok).toBe(true);
    if (!put.ok) return;
    const path = policyDocumentStorePath(dir);
    appendFileSync(path, 'not json\n');
    appendFileSync(path, `${JSON.stringify({ v: 1, at: '2026-01-01T00:00:00.000Z', digest: D('7'), doc: doc() })}\n`);
    const store = readPolicyDocumentStore({ dir });
    expect(store.state).toBe('read');
    expect(store.corrupt).toBe(2);
    expect(store.entries).toHaveLength(1);
    // put still works — a self-verifying append into a damaged tail is honest.
    const second = putPolicyDocument(doc({ surface: 'second.surface' }), { dir });
    expect(second.ok).toBe(true);
  });

  it('refuses to append into an unreadable or non-file store', () => {
    mkdirSync(policyDocumentStorePath(dir), { recursive: true });
    const res = putPolicyDocument(doc(), { dir });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe('store-not-file');
  });

  it('refuses invalid documents before touching the store', () => {
    const res = putPolicyDocument(doc({ kind: 'bogus' }), { dir });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe('invalid-document');
    expect(readPolicyDocumentStore({ dir }).state).toBe('missing');
  });
});

describe('experimentPolicyResolution', () => {
  const ID = 'exp-policy-1';
  function recordWithDigests(baseDigest: string, candDigest: string): Record<string, unknown> {
    return {
      schema: 'improve.experiment.v1',
      id: ID,
      ownerScope: 'phantom-fleet',
      dataClass: 'public',
      kind: 'routing',
      state: 'proposed',
      base: { headSha: H('a'), policyDigest: baseDigest },
      candidate: { headSha: H('b'), policyDigest: candDigest, author: 'candidate-writer' },
      eval: { datasetDigest: null, verifierDigest: null, reportId: null },
      metric: { name: 'merge-rate', direction: 'increase', predictedDelta: 0.05 },
      allocation: { candidatePermille: 0, holdoutPermille: 100, minCompletedPerArm: 40, canaryPermille: 50, expandedPermille: 900 },
      outcome: { observedDelta: null, reason: null },
    };
  }

  it('resolves stored and missing arm digests against the verified journal', () => {
    const baseDoc = canonicalPolicyDocument(doc({ surface: 'base.weights' }))!;
    const candDoc = canonicalPolicyDocument(doc({ surface: 'cand.weights', revision: 'rev-9' }))!;
    const basePut = putPolicyDocument(baseDoc, { dir });
    const candPut = putPolicyDocument(candDoc, { dir });
    expect(basePut.ok && candPut.ok).toBe(true);
    if (!basePut.ok || !candPut.ok) return;

    registerExperiment(experimentJournalPath(dir), recordWithDigests(basePut.digest, candPut.digest));
    const res = experimentPolicyResolution(ID, { dir });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const r = res.resolution;
    expect(r.schema).toBe('improve.experiment-policy-resolution.v1');
    expect(r.state).toBe('proposed');
    expect(r.base.state).toBe('stored');
    expect(r.base.surface).toBe('base.weights');
    expect(r.candidate.state).toBe('stored');
    expect(r.candidate.revision).toBe('rev-9');
    expect(r.store.state).toBe('read');
    expect(r.store.corrupt).toBe(0);
    // Both documents are kind 'routing' like the record; the surfaces
    // differ (base.weights vs cand.weights) — reported, never gated, so
    // the pair still underwrites a policy-effect reading.
    expect(r.assessment).toEqual({
      kind: 'routing',
      kind_mismatch: [],
      surface_match: false,
      policy_effect_basis: true,
    });
  });

  it('flags a stored document of another kind and denies the policy-effect basis', () => {
    // The record is kind 'routing' but the candidate digest resolves to a
    // 'prompt' document — resolution says stored, assessment says the
    // resolved "policy" belongs to another surface family.
    const baseDoc = canonicalPolicyDocument(doc({ surface: 'base.weights' }))!;
    const candDoc = canonicalPolicyDocument(doc({ kind: 'prompt', surface: 'system.fragment', revision: 'rev-p' }))!;
    const basePut = putPolicyDocument(baseDoc, { dir });
    const candPut = putPolicyDocument(candDoc, { dir });
    expect(basePut.ok && candPut.ok).toBe(true);
    if (!basePut.ok || !candPut.ok) return;

    registerExperiment(experimentJournalPath(dir), recordWithDigests(basePut.digest, candPut.digest));
    const res = experimentPolicyResolution(ID, { dir });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const r = res.resolution;
    expect(r.candidate.state).toBe('stored');
    expect(r.candidate.kind).toBe('prompt');
    expect(r.assessment.kind_mismatch).toEqual(['candidate']);
    expect(r.assessment.surface_match).toBe(false);
    expect(r.assessment.policy_effect_basis).toBe(false);
  });

  it('reports missing arm policies and refuses unknown experiments', () => {
    registerExperiment(experimentJournalPath(dir), recordWithDigests(D('1'), D('2')));
    const res = experimentPolicyResolution(ID, { dir });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    // The store itself is missing — arms are unknown, not guessed missing,
    // and the pair assessment stays null rather than guessing a verdict.
    expect(res.resolution.base.state).toBe('unknown');
    expect(res.resolution.candidate.state).toBe('unknown');
    expect(res.resolution.store.state).toBe('missing');
    expect(res.resolution.assessment.kind_mismatch).toEqual([]);
    expect(res.resolution.assessment.surface_match).toBeNull();
    expect(res.resolution.assessment.policy_effect_basis).toBeNull();

    putPolicyDocument(doc({ surface: 'only.candidate' }), { dir });
    const store = readPolicyDocumentStore({ dir });
    if (store.state !== 'read') throw new Error('unreachable');
    const candDigest = store.entries[0]!.digest;
    // Re-register is refused; advance the same record instead is overkill —
    // register a second experiment naming the stored digest.
    registerExperiment(experimentJournalPath(dir), {
      ...recordWithDigests(D('3'), candDigest),
      id: 'exp-policy-2',
    });
    const res2 = experimentPolicyResolution('exp-policy-2', { dir });
    expect(res2.ok).toBe(true);
    if (!res2.ok) return;
    expect(res2.resolution.candidate.state).toBe('stored');
    expect(res2.resolution.base.state).toBe('missing');
    // One arm stored, one missing — answerable, and the pair fails: the
    // base cohort ran the dispatch default, so no policy effect.
    expect(res2.resolution.assessment.policy_effect_basis).toBe(false);

    expect(experimentPolicyResolution('no-such-id', { dir }).ok).toBe(false);
    const missing = experimentPolicyResolution('exp-policy-1', { dir: join(root, 'empty') });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.reason).toBe('journal-missing');
  });
});

describe('policyPairAssessment', () => {
  const arm = (state: PolicyArmResolution['state'], kind?: string, surface?: string): PolicyArmResolution => ({
    policyDigest: D('f'),
    state,
    ...(state === 'stored' ? { kind: kind as PolicyArmResolution['kind'], surface } : {}),
  });

  it('passes a same-kind stored pair and reports surface agreement', () => {
    const a = policyPairAssessment('routing', arm('stored', 'routing', 'w.v1'), arm('stored', 'routing', 'w.v1'));
    expect(a).toEqual({ kind: 'routing', kind_mismatch: [], surface_match: true, policy_effect_basis: true });
  });

  it('reports differing surfaces without denying the basis', () => {
    const a = policyPairAssessment('routing', arm('stored', 'routing', 'w.v1'), arm('stored', 'routing', 'w.v2'));
    expect(a.surface_match).toBe(false);
    expect(a.policy_effect_basis).toBe(true);
  });

  it('flags kind mismatches on either arm and denies the basis', () => {
    const a = policyPairAssessment('prompt', arm('stored', 'routing', 'w.v1'), arm('stored', 'prompt', 'p.v1'));
    expect(a.kind_mismatch).toEqual(['base']);
    expect(a.policy_effect_basis).toBe(false);
    const b = policyPairAssessment('prompt', arm('stored', 'prompt', 'p.v1'), arm('stored', 'loop', 'l.v1'));
    expect(b.kind_mismatch).toEqual(['candidate']);
    expect(b.policy_effect_basis).toBe(false);
  });

  it('denies the basis when an arm is missing but stays null when the store did not read', () => {
    const missing = policyPairAssessment('routing', arm('missing'), arm('stored', 'routing', 'w.v1'));
    expect(missing.kind_mismatch).toEqual([]);
    expect(missing.surface_match).toBeNull();
    expect(missing.policy_effect_basis).toBe(false);
    const unknown = policyPairAssessment('routing', arm('unknown'), arm('unknown'));
    expect(unknown.policy_effect_basis).toBeNull();
    expect(unknown.surface_match).toBeNull();
  });
});

describe('readExperimentStatusWithPolicyDocuments', () => {
  function statusRecord(id: string, baseDigest: string, candDigest: string): Record<string, unknown> {
    return {
      schema: 'improve.experiment.v1',
      id,
      ownerScope: 'phantom-fleet',
      dataClass: 'public',
      kind: 'routing',
      state: 'proposed',
      base: { headSha: H('a'), policyDigest: baseDigest },
      candidate: { headSha: H('b'), policyDigest: candDigest, author: 'candidate-writer' },
      eval: { datasetDigest: null, verifierDigest: null, reportId: null },
      metric: { name: 'merge-rate', direction: 'increase', predictedDelta: 0.05 },
      allocation: { candidatePermille: 0, holdoutPermille: 100, minCompletedPerArm: 40, canaryPermille: 50, expandedPermille: 900 },
      outcome: { observedDelta: null, reason: null },
    };
  }

  it('resolves every experiment\'s pinned arm digests against the store', () => {
    const baseDoc = canonicalPolicyDocument(doc({ surface: 'base.weights' }))!;
    const candDoc = canonicalPolicyDocument(doc({ surface: 'cand.weights', revision: 'rev-9' }))!;
    const basePut = putPolicyDocument(baseDoc, { dir });
    const candPut = putPolicyDocument(candDoc, { dir });
    expect(basePut.ok && candPut.ok).toBe(true);
    if (!basePut.ok || !candPut.ok) return;

    const journalPath = experimentJournalPath(dir);
    const pointerPath = join(dir, 'active-policy.json');
    registerExperiment(journalPath, statusRecord('exp-status-a', basePut.digest, candPut.digest));
    // A second experiment pinning digests the store cannot name.
    registerExperiment(journalPath, statusRecord('exp-status-b', D('1'), D('2')));

    const report = readExperimentStatusWithPolicyDocuments({ journalPath, pointerPath });
    expect(report.schema).toBe('improve.experiment-status.v1');
    expect(report.journal.state).toBe('read');
    expect(report.policy_document_store.state).toBe('read');
    expect(report.policy_document_store.documents).toBe(2);
    expect(report.policy_document_store.corrupt).toBe(0);
    expect(report.experiments).toHaveLength(2);

    const stored = report.experiments.find((e) => e.id === 'exp-status-a')!;
    expect(stored.policyDigests).toEqual({ base: basePut.digest, candidate: candPut.digest });
    expect(stored.policy_documents.base.state).toBe('stored');
    expect(stored.policy_documents.base.surface).toBe('base.weights');
    expect(stored.policy_documents.candidate.state).toBe('stored');
    expect(stored.policy_documents.candidate.revision).toBe('rev-9');
    // Same-kind stored pair on different surfaces — a valid basis.
    expect(stored.policy_documents.assessment).toEqual({
      kind: 'routing', kind_mismatch: [], surface_match: false, policy_effect_basis: true,
    });

    const unbacked = report.experiments.find((e) => e.id === 'exp-status-b')!;
    expect(unbacked.policy_documents.base.state).toBe('missing');
    expect(unbacked.policy_documents.candidate.state).toBe('missing');
    // Neither digest resolves — answerable, and the pair has no basis.
    expect(unbacked.policy_documents.assessment.policy_effect_basis).toBe(false);
  });

  it('leaves every arm unknown when the store did not read, and reports an empty journal honestly', () => {
    const journalPath = experimentJournalPath(dir);
    const pointerPath = join(dir, 'active-policy.json');
    registerExperiment(journalPath, statusRecord('exp-status-a', D('1'), D('2')));

    const report = readExperimentStatusWithPolicyDocuments({ journalPath, pointerPath });
    expect(report.journal.state).toBe('read');
    expect(report.policy_document_store.state).toBe('missing');
    expect(report.policy_document_store.documents).toBe(0);
    expect(report.experiments).toHaveLength(1);
    expect(report.experiments[0]!.policy_documents.base.state).toBe('unknown');
    expect(report.experiments[0]!.policy_documents.candidate.state).toBe('unknown');
    expect(report.experiments[0]!.policy_documents.assessment.policy_effect_basis).toBeNull();

    const emptyDir = join(root, 'empty');
    const empty = readExperimentStatusWithPolicyDocuments({
      journalPath: experimentJournalPath(emptyDir),
      pointerPath: join(emptyDir, 'active-policy.json'),
    });
    expect(empty.journal.state).toBe('missing');
    expect(empty.experiments).toEqual([]);
    expect(empty.policy_document_store.state).toBe('missing');
  });
});

describe('phm improve experiment policy', () => {
  it('puts, lists, gets and resolves through the CLI', async () => {
    const file = writeJson('policy.json', doc());
    expect(await cmdImprove(['experiment', 'policy', 'put', file, '--json'])).toBe(0);
    const put = lastJson();
    expect(put.stored).toBe(true);
    expect(put.digest).toMatch(/^[a-f0-9]{64}$/);

    // Idempotent re-put reports already stored.
    expect(await cmdImprove(['experiment', 'policy', 'put', file])).toBe(0);
    expect(logs.at(-1)).toContain('already stored');

    expect(await cmdImprove(['experiment', 'policy', 'list', '--json'])).toBe(0);
    const list = lastJson();
    expect(list.state).toBe('read');
    expect(list.documents).toHaveLength(1);
    expect(list.documents[0].surface).toBe('router.weights.v1');

    expect(await cmdImprove(['experiment', 'policy', 'get', put.digest, '--json'])).toBe(0);
    const got = lastJson();
    expect(got.digest).toBe(put.digest);
    expect(got.document.content.weights.fast).toBe(0.4);
    expect(await cmdImprove(['experiment', 'policy', 'get', 'bogus'])).toBe(1);

    // resolve against a journaled experiment naming the stored digest.
    const record = {
      schema: 'improve.experiment.v1',
      id: 'exp-cli-policy',
      ownerScope: 'phantom-fleet',
      dataClass: 'public',
      kind: 'prompt',
      state: 'proposed',
      base: { headSha: H('a'), policyDigest: D('1') },
      candidate: { headSha: H('b'), policyDigest: put.digest, author: 'candidate-writer' },
      eval: { datasetDigest: null, verifierDigest: null, reportId: null },
      metric: { name: 'merge-rate', direction: 'increase', predictedDelta: 0.05 },
      allocation: { candidatePermille: 0, holdoutPermille: 100, minCompletedPerArm: 40, canaryPermille: 50, expandedPermille: 900 },
      outcome: { observedDelta: null, reason: null },
    };
    const recFile = writeJson('record.json', record);
    expect(await cmdImprove(['experiment', 'register', recFile, '--json'])).toBe(0);
    expect(await cmdImprove(['experiment', 'policy', 'resolve', 'exp-cli-policy', '--json'])).toBe(0);
    const res = lastJson();
    expect(res.experimentId).toBe('exp-cli-policy');
    expect(res.candidate.state).toBe('stored');
    expect(res.candidate.surface).toBe('router.weights.v1');
    expect(res.base.state).toBe('missing');
    // The record is kind 'prompt' but the stored document is kind
    // 'routing' — resolution says stored, assessment flags the mismatch
    // and denies the policy-effect basis.
    expect(res.assessment.kind).toBe('prompt');
    expect(res.assessment.kind_mismatch).toEqual(['candidate']);
    expect(res.assessment.policy_effect_basis).toBe(false);

    // The status overview resolves the same pinned digests for every experiment.
    expect(await cmdImprove(['experiment', 'status', '--json'])).toBe(0);
    const status = lastJson();
    expect(status.schema).toBe('improve.experiment-status.v1');
    expect(status.policy_document_store.state).toBe('read');
    expect(status.policy_document_store.documents).toBe(1);
    const entry = status.experiments.find((e: any) => e.id === 'exp-cli-policy');
    expect(entry.policyDigests.candidate).toBe(put.digest);
    expect(entry.policy_documents.candidate.state).toBe('stored');
    expect(entry.policy_documents.candidate.surface).toBe('router.weights.v1');
    expect(entry.policy_documents.base.state).toBe('missing');
    expect(entry.policy_documents.assessment.kind_mismatch).toEqual(['candidate']);

    // Text output surfaces the same assessment.
    logs.length = 0;
    expect(await cmdImprove(['experiment', 'policy', 'resolve', 'exp-cli-policy'])).toBe(0);
    expect(logs.join('\n')).toContain('assessment kind=prompt mismatch=[candidate]');
    logs.length = 0;
    expect(await cmdImprove(['experiment', 'status'])).toBe(0);
    expect(logs.join('\n')).toContain('basis=no');
  });

  it('refuses bad usage and unknown policy verbs', async () => {
    expect(await cmdImprove(['experiment', 'policy'])).toBe(2);
    expect(await cmdImprove(['experiment', 'policy', 'bogus'])).toBe(2);
    expect(await cmdImprove(['experiment', 'policy', 'put'])).toBe(2);
    expect(await cmdImprove(['experiment', 'policy', 'get'])).toBe(2);
    expect(await cmdImprove(['experiment', 'policy', 'resolve'])).toBe(2);
    expect(errors.some((e) => e.includes('experiment policy'))).toBe(true);
  });

  it('surfaces store and journal failures honestly', async () => {
    expect(await cmdImprove(['experiment', 'policy', 'list', '--json'])).toBe(0);
    expect(lastJson().state).toBe('missing');
    expect(await cmdImprove(['experiment', 'policy', 'resolve', 'nope', '--json'])).toBe(1);
    expect(lastJson().error).toBe('journal-missing');
  });
});
