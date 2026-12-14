/**
 * m356.skill-retrieval.test.ts - bounded shadow-only verified skill selection.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SkillCard } from '../src/core/types.js';
import { attestSkillCard, skillCardContentHash } from '../src/core/fleet/skill-attestation.js';
import { signSkillCardAttestation } from '../src/core/foundry/provenance.js';
import {
  inspectVerifiedSkillCorpus,
  rankSkillRetrievalCandidates,
  SKILL_RETRIEVAL_POLICY_VERSION,
  selectVerifiedSkills,
  verifiedSkillReleaseProofs,
} from '../src/core/fleet/skill-retrieval.js';

let previousHome: string | undefined;
let home: string;

const CREDIT_RELEASE_LABEL = 'post-merge-credit-release-v1' as const;
const CREDIT_RELEASE_TAG = 'credit:released-v1' as const;
const RELEASED_TOKEN = `post-merge-credit-release-v1:${'a'.repeat(24)}:${'b'.repeat(24)}`;

// Simulates the ops gate opening: hasReleasedPostMergeCredit answers true
// only for the one signed-token fixture label, exactly like the real verifier
// does for a correctly-signed release token while every other labelBasis —
// bare literals, caller strings, absent fields — still answers false.
const mockHasReleasedPostMergeCredit = vi.fn(
  (labelBasis: unknown) => labelBasis === RELEASED_TOKEN,
);
vi.mock('../src/core/fleet/post-merge-credit.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/fleet/post-merge-credit.js')>();
  return {
    ...actual,
    hasReleasedPostMergeCredit: (labelBasis: unknown) => mockHasReleasedPostMergeCredit(labelBasis),
  };
});

function releasedTags(...tags: string[]): string[] {
  return [CREDIT_RELEASE_TAG, ...tags];
}

beforeEach(() => {
  previousHome = process.env.HOME;
  home = mkdtempSync(join(tmpdir(), 'ashlr-m356-skill-retrieval-'));
  process.env.HOME = home;
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
});

function card(overrides: Partial<SkillCard> = {}): SkillCard {
  const unsigned: SkillCard = {
    schemaVersion: 1,
    skillId: 'skill.verify-typescript',
    revision: 1,
    ts: '2026-07-10T12:00:00.000Z',
    name: 'Verify TypeScript changes',
    summary: 'Run focused typecheck and tests before broader verification.',
    status: 'verified',
    source: 'verified-proposal',
    tags: releasedTags('typescript', 'verification'),
    taskKinds: ['typescript-change'],
    commandKinds: ['typecheck', 'test'],
    verification: {
      passed: true,
      commandKinds: ['typecheck', 'test'],
      diffHash: 'a'.repeat(64),
      evidenceCount: 3,
    },
    proposalId: 'proposal-fixture',
    labelBasis: CREDIT_RELEASE_LABEL,
    ...overrides,
  };
  const signed = attestSkillCard(unsigned);
  return signed ?? unsigned;
}

/**
 * A card carrying the signed release token as labelBasis, attested directly
 * (the shape attestPostMergeCreditSkillCard produces once the ops gate opens:
 * generic attestSkillCard refuses credit-carrying cards, so the fixture signs
 * the same contentHash/attestation payload itself).
 */
function creditReleasedCard(overrides: Partial<SkillCard> = {}): SkillCard {
  const unsigned: SkillCard = {
    schemaVersion: 1,
    skillId: 'skill.verify-typescript',
    revision: 1,
    ts: '2026-07-10T12:00:00.000Z',
    name: 'Verify TypeScript changes',
    summary: 'Run focused typecheck and tests before broader verification.',
    status: 'verified',
    source: 'verified-proposal',
    tags: ['typescript', 'verification'],
    taskKinds: ['typescript-change'],
    commandKinds: ['typecheck', 'test'],
    verification: {
      passed: true,
      commandKinds: ['typecheck', 'test'],
      diffHash: 'a'.repeat(64),
      evidenceCount: 3,
    },
    proposalId: 'proposal-fixture',
    labelBasis: RELEASED_TOKEN,
    ...overrides,
  };
  const contentHash = skillCardContentHash(unsigned);
  const attestation = signSkillCardAttestation({
    contentHash,
    skillId: unsigned.skillId,
    revision: unsigned.revision,
    proposalId: unsigned.proposalId!,
    diffHash: unsigned.verification!.diffHash!,
  });
  if (!attestation) throw new Error('failed to sign fixture card');
  return { ...unsigned, contentHash, attestation };
}

describe('M356 verified skill retrieval', () => {
  it('shares one deterministic metadata-only scoring kernel with offline calibration', () => {
    const candidates = [
      {
        candidateId: 'b'.repeat(64),
        name: 'Documentation workflow',
        summary: 'Update markdown documentation.',
        tags: ['docs'],
        taskKinds: ['documentation'],
        commandKinds: ['lint'],
      },
      {
        candidateId: 'a'.repeat(64),
        name: 'Dependency security repair',
        summary: 'Audit vulnerable dependencies and run security tests.',
        tags: ['security', 'dependencies'],
        taskKinds: ['dependency-repair'],
        commandKinds: ['test'],
      },
    ];
    const query = { title: 'Repair a security dependency', tags: ['security'] };

    expect(rankSkillRetrievalCandidates(candidates, query)).toEqual([
      {
        candidateId: 'a'.repeat(64),
        rank: 1,
        score: 0.944444,
        matchedFields: ['taskKinds', 'tags', 'name', 'summary'],
      },
    ]);
    expect(JSON.stringify(rankSkillRetrievalCandidates(candidates, query)))
      .not.toContain('Dependency security repair');
  });

  it('fails closed on malformed, duplicate, tainted, and accessor scoring candidates', () => {
    const valid = {
      candidateId: 'a'.repeat(64),
      name: 'Security repair',
      summary: 'Run dependency tests.',
      tags: ['security'],
      taskKinds: ['dependency-repair'],
      commandKinds: ['test'],
    };
    const accessor = Object.defineProperty({ ...valid }, 'name', {
      enumerable: true,
      get() {
        return 'Security repair';
      },
    });
    const unknown = { ...valid, eligible: true };
    const symbol = { ...valid, [Symbol('authority')]: true };
    const sparse = new Array(1) as unknown[];

    expect(rankSkillRetrievalCandidates([valid, valid], { title: 'security' })).toEqual([]);
    expect(rankSkillRetrievalCandidates([{ ...valid, candidateId: '' }], { title: 'security' }))
      .toEqual([]);
    expect(rankSkillRetrievalCandidates([{ ...valid, summary: 'RAW_PROMPT_FIELD_CANARY' }],
      { title: 'security' })).toEqual([]);
    expect(rankSkillRetrievalCandidates([accessor], { title: 'security' })).toEqual([]);
    expect(rankSkillRetrievalCandidates([unknown], { title: 'security' })).toEqual([]);
    expect(rankSkillRetrievalCandidates([symbol], { title: 'security' })).toEqual([]);
    expect(rankSkillRetrievalCandidates(sparse, { title: 'security' })).toEqual([]);
  });

  it('preserves bounded runtime IDs and reads each query field once', () => {
    const reads = { title: 0 };
    const query = Object.defineProperty({}, 'title', {
      enumerable: true,
      get() {
        reads.title += 1;
        return 'security';
      },
    });
    const candidates = ['skill/security', 'Security workflow'].map((candidateId) => ({
      candidateId,
      name: 'Security repair',
      summary: '',
      tags: [],
      taskKinds: [],
      commandKinds: [],
    }));

    expect(rankSkillRetrievalCandidates(candidates, query)).toEqual([
      {
        candidateId: 'Security workflow',
        rank: 1,
        score: 0.666667,
        matchedFields: ['name'],
      },
      {
        candidateId: 'skill/security',
        rank: 2,
        score: 0.666667,
        matchedFields: ['name'],
      },
    ]);
    expect(reads.title).toBe(1);
  });

  it('does not treat a generic attestation over release metadata as release authority', () => {
    const { contentHash: _contentHash, attestation: _attestation, ...unsigned } = card();
    const signed = attestSkillCard(unsigned);

    expect(signed).not.toBeNull();
    expect(selectVerifiedSkills([signed!], { title: 'Verify TypeScript changes' }))
      .toMatchObject({ eligibleCount: 0, selectedSkillIds: [], selected: [] });
  });

  it.each([
    'POST-MERGE-CREDIT-RELEASE-V1',
    ' post-merge-credit-release-v1 ',
  ])('treats non-canonical release-label spelling as non-authoritative: %s', (labelBasis) => {
    const { contentHash: _contentHash, attestation: _attestation, ...unsigned } = card({
      labelBasis,
    });
    const signed = attestSkillCard(unsigned);

    expect(signed).not.toBeNull();
    expect(selectVerifiedSkills([signed!], { title: 'Verify TypeScript changes' }))
      .toMatchObject({ eligibleCount: 0, selectedSkillIds: [] });
  });

  it('selects a card whose signed release token the credit verifier confirms', () => {
    const released = creditReleasedCard();
    const selection = selectVerifiedSkills([released], { title: 'Verify TypeScript changes' });

    expect(selection).toMatchObject({
      mode: 'shadow',
      policyVersion: SKILL_RETRIEVAL_POLICY_VERSION,
      consideredCount: 1,
      eligibleCount: 1,
      selectedSkillIds: ['skill.verify-typescript'],
    });
    expect(selection.selected[0]).toMatchObject({
      skillId: 'skill.verify-typescript',
      status: 'verified',
      source: 'verified-proposal',
      creditReleased: true,
    });
    expect(inspectVerifiedSkillCorpus([released]))
      .toEqual({ considered: 1, current: 1, eligible: 1, conflicting: 0 });
  });

  it('returns release proofs only for currently eligible cards', () => {
    const proven = creditReleasedCard({ skillId: 'skill.proven' });
    const unproven = card({ skillId: 'skill.unproven' });
    const revoked = creditReleasedCard({ skillId: 'skill.revoked-proof', status: 'revoked' });

    expect(verifiedSkillReleaseProofs([proven, unproven, revoked])).toEqual([
      { skillId: 'skill.proven', revision: 1, contentHash: proven.contentHash },
    ]);
    // The proof set is exactly the eligible set the selector draws from:
    // every selected skillId the selector can emit is covered, and nothing
    // else is.
    const selection = selectVerifiedSkills([proven, unproven, revoked], { title: 'Verify TypeScript changes' });
    expect(selection.selectedSkillIds.every((id) =>
      verifiedSkillReleaseProofs([proven, unproven, revoked])
        .some((proof) => proof.skillId === id))).toBe(true);
  });

  it('returns no proofs for unreleased, malformed or absent corpora', () => {
    expect(verifiedSkillReleaseProofs([card()])).toEqual([]);
    expect(verifiedSkillReleaseProofs([])).toEqual([]);
    expect(verifiedSkillReleaseProofs(null)).toEqual([]);
    expect(verifiedSkillReleaseProofs(undefined)).toEqual([]);
    expect(verifiedSkillReleaseProofs([creditReleasedCard({ labelBasis: `${RELEASED_TOKEN}x` })])).toEqual([]);
  });

  it('keeps release-token cards ineligible when any other gate fails', () => {
    const revoked = creditReleasedCard({ skillId: 'skill.revoked', status: 'revoked' });
    const manual = creditReleasedCard({ skillId: 'skill.manual', source: 'manual' });
    const failed = creditReleasedCard({
      skillId: 'skill.failed',
      verification: { passed: false, commandKinds: ['typecheck'], diffHash: 'a'.repeat(64), evidenceCount: 3 },
    });
    const tampered = { ...creditReleasedCard({ skillId: 'skill.tampered' }), summary: 'tampered after attestation' };

    expect(selectVerifiedSkills(
      [revoked, manual, failed, tampered],
      { title: 'Verify TypeScript changes' },
    )).toMatchObject({ eligibleCount: 0, selectedSkillIds: [], selected: [] });
    expect(inspectVerifiedSkillCorpus([revoked, manual, failed, tampered]))
      .toEqual({ considered: 3, current: 3, eligible: 0, conflicting: 0 });
  });

  it('still rejects a release token the credit verifier does not confirm', () => {
    // Well-formed attestation over a labelBasis one character off the signed
    // token: the card verifies, but the release claim does not.
    const forged = creditReleasedCard({ labelBasis: `${RELEASED_TOKEN}x` });

    expect(selectVerifiedSkills([forged], { title: 'Verify TypeScript changes' }))
      .toMatchObject({ eligibleCount: 0, selectedSkillIds: [] });
  });

  it('inspects signed lifecycle eligibility without query or card text', () => {
    const inspection = inspectVerifiedSkillCorpus([
      card({ skillId: 'skill.eligible' }),
      card({ skillId: 'skill.revoked', revision: 1 }),
      card({ skillId: 'skill.revoked', revision: 2, status: 'revoked' }),
      card({ skillId: 'skill.manual', source: 'manual' }),
      card({ skillId: 'skill.candidate', status: 'candidate' }),
      { ...card({ skillId: 'skill.tampered' }), summary: 'tampered after attestation' },
    ]);

    expect(inspection).toEqual({ considered: 5, current: 4, eligible: 0, conflicting: 0 });
    expect(Object.keys(inspection).sort()).toEqual(['conflicting', 'considered', 'current', 'eligible']);
    expect(JSON.stringify(inspection)).not.toContain('skill.');
  });

  it('quarantines conflicting latest revisions while preserving exact replays', () => {
    const exact = card({ skillId: 'skill.exact', revision: 3 });
    const inspection = inspectVerifiedSkillCorpus([
      card({ skillId: 'skill.conflict', revision: 1 }),
      card({ skillId: 'skill.conflict', revision: 2, name: 'First current value' }),
      card({ skillId: 'skill.conflict', revision: 2, name: 'Second current value' }),
      exact,
      exact,
    ]);

    expect(inspection).toEqual({ considered: 5, current: 1, eligible: 0, conflicting: 1 });
  });

  it('keeps every generic-signed release attempt ineligible', () => {
    const cards = [
      card({ skillId: 'skill.released' }),
      card({ skillId: 'skill.legacy', labelBasis: 'evidence-policy' }),
      card({ skillId: 'skill.missing-label', labelBasis: undefined }),
      card({ skillId: 'skill.realized-only', labelBasis: 'realized-merge-v1' }),
      card({
        skillId: 'skill.missing-tag',
        tags: ['typescript', 'verification'],
      }),
    ];

    expect(inspectVerifiedSkillCorpus(cards)).toEqual({
      considered: 5,
      current: 5,
      eligible: 0,
      conflicting: 0,
    });
    const selection = selectVerifiedSkills(cards, {
      title: 'Verify TypeScript changes',
      tags: ['typescript', 'verification'],
    });
    expect(selection.eligibleCount).toBe(0);
    expect(selection.selectedSkillIds).toEqual([]);
    expect(selection.selected).toEqual([]);
  });

  it('fails closed for absent and hostile corpus inputs', () => {
    const hostile = new Proxy(card(), {
      get() {
        throw new Error('hostile getter');
      },
    });
    const empty = { considered: 0, current: 0, eligible: 0, conflicting: 0 };

    expect(inspectVerifiedSkillCorpus(undefined)).toEqual(empty);
    expect(inspectVerifiedSkillCorpus([hostile])).toEqual(empty);
  });

  it('selects no generic-signed released cards in shadow mode', () => {
    const result = selectVerifiedSkills([
      card({ skillId: 'skill.z', name: 'TypeScript test workflow' }),
      card({ skillId: 'skill.a', name: 'TypeScript verification workflow' }),
      card({ skillId: 'skill.m', name: 'TypeScript lint workflow' }),
      card({ skillId: 'skill.manual', source: 'manual' }),
      card({ skillId: 'skill.imported', source: 'imported' }),
      card({ skillId: 'skill.candidate', status: 'candidate' }),
      card({ skillId: 'skill.unpassed', verification: { passed: false } }),
    ], {
      title: 'Repair TypeScript verification tests',
      tags: ['typescript', 'test'],
      route: { backend: 'codex', tier: 'frontier' },
    });

    expect(result).toMatchObject({
      mode: 'shadow',
      policyVersion: SKILL_RETRIEVAL_POLICY_VERSION,
      eligibleCount: 0,
    });
    expect(result.selected).toEqual([]);
    expect(result.selectedSkillIds).toEqual([]);
  });

  it('uses bounded metadata relevance instead of input order', () => {
    const cards = [
      card({
        skillId: 'skill.docs',
        name: 'Documentation workflow',
        summary: 'Update markdown documentation.',
        tags: releasedTags('docs'),
        taskKinds: ['documentation'],
      }),
      card({
        skillId: 'skill.security',
        name: 'Dependency security repair',
        summary: 'Audit vulnerable dependencies and run security tests.',
        tags: releasedTags('security', 'dependencies'),
        taskKinds: ['dependency-repair'],
      }),
    ];
    const query = { title: 'Repair a security dependency', tags: ['security'] };

    expect(selectVerifiedSkills(cards, query).selectedSkillIds).toEqual([]);
    expect(selectVerifiedSkills([...cards].reverse(), query)).toEqual(selectVerifiedSkills(cards, query));
  });

  it('orders equal scores deterministically across permutations', () => {
    const cards = ['skill.c', 'skill.a', 'skill.b'].map((skillId) => card({
      skillId,
      name: 'Focused verification',
      summary: 'Run tests.',
      tags: releasedTags('verification'),
      taskKinds: ['typescript-change'],
    }));
    const query = { title: 'TypeScript verification' };
    const expected = selectVerifiedSkills(cards, query);

    expect(expected.selectedSkillIds).toEqual([]);
    expect(selectVerifiedSkills([cards[2]!, cards[0]!, cards[1]!], query)).toEqual(expected);
    expect(selectVerifiedSkills([cards[1]!, cards[2]!, cards[0]!], query)).toEqual(expected);
  });

  it('uses only the latest revision and fails closed on conflicting duplicate revisions', () => {
    const result = selectVerifiedSkills([
      card({ skillId: 'skill.latest', revision: 1, name: 'Old docs workflow', tags: releasedTags('docs') }),
      card({ skillId: 'skill.latest', revision: 2, name: 'Current security workflow', tags: releasedTags('security') }),
      card({ skillId: 'skill.revoked', revision: 1, tags: releasedTags('security') }),
      card({ skillId: 'skill.revoked', revision: 2, status: 'revoked', tags: releasedTags('security') }),
      card({ skillId: 'skill.deprecated', revision: 1, tags: releasedTags('security') }),
      card({ skillId: 'skill.deprecated', revision: 2, status: 'deprecated', tags: releasedTags('security') }),
      card({ skillId: 'skill.conflict', revision: 4, tags: releasedTags('security') }),
      card({ skillId: 'skill.conflict', revision: 4, name: 'Conflicting immutable row', tags: releasedTags('security') }),
      card({ skillId: 'skill.exact', revision: 3, tags: releasedTags('security') }),
      card({ skillId: 'skill.exact', revision: 3, tags: releasedTags('security') }),
    ], { title: 'Security workflow', tags: ['security'] });

    expect(result.selectedSkillIds).toEqual([]);
    expect(result.eligibleCount).toBe(0);
  });

  it('requires complete verification provenance and rejects skill chains', () => {
    const missingAttestation = { ...card({ skillId: 'skill.unsigned' }), attestation: undefined };
    const tampered = { ...card({ skillId: 'skill.tampered' }), summary: 'Changed after signing.' };
    const result = selectVerifiedSkills([
      card({ skillId: 'skill.eligible' }),
      missingAttestation,
      tampered,
      card({ skillId: 'skill.no-commands', commandKinds: [] }),
      card({
        skillId: 'skill.no-verification-commands',
        verification: { passed: true, commandKinds: [], diffHash: 'sha256:x', evidenceCount: 1 },
      }),
      card({
        skillId: 'skill.no-diff-hash',
        verification: { passed: true, commandKinds: ['test'], evidenceCount: 1 },
      }),
      card({
        skillId: 'skill.no-evidence',
        verification: { passed: true, commandKinds: ['test'], diffHash: 'sha256:x', evidenceCount: 0 },
      }),
      card({ skillId: 'skill.no-proposal', proposalId: undefined }),
      card({
        skillId: 'skill.chain',
        routeSnapshot: { selectedSkillIds: [], skillMode: 'shadow' },
      }),
    ], { title: 'Verify TypeScript changes', tags: ['verification'] });

    expect(result.eligibleCount).toBe(0);
    expect(result.selectedSkillIds).toEqual([]);
  });

  it('skips malformed, empty, and hostile records without throwing', () => {
    const hostile = new Proxy(card(), {
      get() {
        throw new Error('hostile getter');
      },
    });
    const malformed: unknown[] = [
      null,
      {},
      card({ skillId: '' }),
      card({ name: '' }),
      card({ revision: 0 }),
      card({ revision: Number.NaN }),
      card({ ts: 'not-a-timestamp' }),
      { ...card(), tags: 'security' },
      hostile,
    ];

    expect(selectVerifiedSkills(malformed, { title: 'verification' }).selected).toEqual([]);
    expect(selectVerifiedSkills([], { title: 'verification' }).selected).toEqual([]);
    expect(selectVerifiedSkills([card()], {})).toMatchObject({ selected: [], eligibleCount: 0 });
    expect(selectVerifiedSkills(null, { title: 'verification' }).selected).toEqual([]);
  });

  it('never returns forbidden payload fields or poison embedded in metadata', () => {
    const canaries = {
      rawPrompt: 'RAW_PROMPT_FIELD_CANARY',
      rawDiff: 'RAW_DIFF_FIELD_CANARY',
      stdout: 'RAW_STDOUT_FIELD_CANARY',
      stderr: 'RAW_STDERR_FIELD_CANARY',
      env: 'RAW_ENV_FIELD_CANARY',
      fileContents: 'RAW_FILE_CONTENTS_FIELD_CANARY',
      argv: 'RAW_ARGV_FIELD_CANARY',
      commandOutput: 'RAW_COMMAND_OUTPUT_FIELD_CANARY',
    };
    const selectedWithUnknownFields = { ...card({ skillId: 'skill.clean' }), ...canaries } as never;
    const poisonedSummary = card({
      skillId: 'skill.poisoned',
      name: 'Security verification',
      summary: 'security security diff --git a/private.ts b/private.ts\n+secret contents',
      tags: releasedTags('security'),
    });
    const secret = 'ghp_1234567890abcdefABCDEF';
    const secretMetadata = card({
      skillId: 'skill.secret',
      name: `Security token=${secret}`,
      tags: releasedTags('security'),
    });

    const result = selectVerifiedSkills(
      [selectedWithUnknownFields, poisonedSummary, secretMetadata],
      {
        title: 'Security verification RAW_PROMPT_QUERY_CANARY',
        detail: 'stdout contained RAW_STDOUT_QUERY_CANARY',
        tags: ['security'],
      },
    );
    const serialized = JSON.stringify(result);

    expect(result.selectedSkillIds).toEqual([]);
    for (const [field, canary] of Object.entries(canaries)) {
      expect(serialized).not.toContain(`"${field}"`);
      expect(serialized).not.toContain(canary);
    }
    expect(serialized).not.toContain('RAW_PROMPT_QUERY_CANARY');
    expect(serialized).not.toContain('RAW_STDOUT_QUERY_CANARY');
    expect(serialized).not.toContain('diff --git');
    expect(serialized).not.toContain('secret contents');
    expect(serialized).not.toContain(secret);
  });

  it('bounds hostile metadata and output summaries', () => {
    const manyTags = Array.from({ length: 1_000 }, (_, index) => `typescript-tag-${index}`);
    const huge = 'typescript '.repeat(10_000);
    const result = selectVerifiedSkills([
      card({
        skillId: 'skill.huge',
        name: huge,
        summary: huge,
        tags: releasedTags(...manyTags),
        taskKinds: manyTags,
        commandKinds: manyTags,
      }),
      ...Array.from({ length: 20 }, (_, index) => card({ skillId: `skill.${index}` })),
    ], {
      title: huge,
      detail: huge,
      tags: manyTags,
    });

    expect(result.selected.length).toBeLessThanOrEqual(2);
    expect(result.selected).toEqual([]);
    expect(JSON.stringify(result).length).toBeLessThan(2_000);
  });
});
