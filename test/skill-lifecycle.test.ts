/**
 * skill-lifecycle.test.ts — sanctioned deprecate/revoke transitions for
 * learned skill cards (src/core/fleet/skill-lifecycle.ts).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SkillCard } from '../src/core/types.js';
import { attestSkillCard, skillCardContentHash } from '../src/core/fleet/skill-attestation.js';
import { transitionSkillCard, formatSkillLifecycleReport } from '../src/core/fleet/skill-lifecycle.js';
import { readSkillCardCorpus, recordSkillCard, sanitizeSkillCard } from '../src/core/fleet/skill-records.js';
import { listSkills } from '../src/core/fleet/skill-list.js';
import { verifyAttestedSkillCard } from '../src/core/fleet/skill-attestation.js';

let previousAshlrHome: string | undefined;
let home: string;

function card(overrides: Partial<SkillCard> = {}): SkillCard {
  return {
    schemaVersion: 1,
    skillId: 'skill.proposal.p-1',
    revision: 1,
    ts: '2026-07-10T12:00:00.000Z',
    name: 'Verified bug-fix workflow',
    summary: 'Evidence-bound bug-fix workflow verified with test commands at low risk.',
    status: 'verified',
    source: 'verified-proposal',
    tags: ['m243:skill'],
    taskKinds: ['bug-fix'],
    commandKinds: ['test'],
    verification: {
      passed: true,
      verifiedAt: '2026-07-10T11:59:00.000Z',
      commandKinds: ['test'],
      diffHash: 'a'.repeat(64),
      riskClass: 'low',
      evidenceCount: 2,
    },
    proposalId: 'p-1',
    runId: 'run-1',
    trajectoryId: 'trajectory-1',
    learningSource: 'verified-proposal',
    labelBasis: 'evidence-policy',
    learningEpoch: '2026-07-10',
    ...overrides,
  };
}

/** Sign and persist a card exactly the way the mint path's generic boundary does. */
function persist(unsigned: SkillCard): void {
  // Sanitize before signing: recordSkillCard stores the sanitized row, so the
  // attestation must bind the stored payload or read-back verification fails.
  const signed = attestSkillCard(sanitizeSkillCard(unsigned));
  if (!signed) throw new Error('fixture card failed to attest');
  recordSkillCard(signed);
}

function newest(skillId: string): SkillCard | undefined {
  const cards = readSkillCardCorpus().cards.filter((c) => c.skillId === skillId);
  return cards.sort((a, b) => b.revision - a.revision || b.ts.localeCompare(a.ts))[0];
}

beforeEach(() => {
  previousAshlrHome = process.env.ASHLR_HOME;
  home = mkdtempSync(join(tmpdir(), 'ashlr-skill-lifecycle-'));
  process.env.ASHLR_HOME = home;
});

afterEach(() => {
  vi.restoreAllMocks();
  if (previousAshlrHome === undefined) delete process.env.ASHLR_HOME;
  else process.env.ASHLR_HOME = previousAshlrHome;
  rmSync(home, { recursive: true, force: true });
});

describe('transitionSkillCard', () => {
  it('deprecates a verified card with an attested successor revision', () => {
    persist(card());
    const report = transitionSkillCard('skill.proposal.p-1', 'deprecated', { now: '2026-07-11T00:00:00.000Z' });
    expect(report.state).toBe('applied');
    expect(report.fromRevision).toBe(1);
    expect(report.fromStatus).toBe('verified');
    expect(report.toRevision).toBe(2);
    expect(report.attested).toBe(true);

    const live = newest('skill.proposal.p-1');
    expect(live?.status).toBe('deprecated');
    expect(live?.revision).toBe(2);
    expect(live?.proposalId).toBe('p-1');
    expect(live?.verification?.diffHash).toBe('a'.repeat(64));
    // The successor verifies under the same attestation contract retrieval applies.
    expect(verifyAttestedSkillCard(live!)).toBe(true);
    expect(live!.contentHash).toBe(skillCardContentHash(live!));
  });

  it('revokes with the stronger verdict and preserves learning provenance', () => {
    // An unattested candidate was never retrieval-visible; its successor is
    // appended unsigned and the report says so.
    recordSkillCard(card({ skillId: 'skill.nudge.abc', source: 'imported', status: 'candidate', proposalId: undefined, verification: { passed: false } }));
    const report = transitionSkillCard('skill.nudge.abc', 'revoked');
    expect(report.state).toBe('applied');
    expect(report.attested).toBe(false);
    const live = newest('skill.nudge.abc');
    expect(live?.status).toBe('revoked');
    expect(live?.source).toBe('imported');
    // list --status sees the terminal revision.
    const listed = listSkills({ status: 'revoked' });
    expect(listed.skills.map((s) => s.skillId)).toContain('skill.nudge.abc');
  });

  it('is idempotent: a card already at the target status reports unchanged', () => {
    persist(card());
    transitionSkillCard('skill.proposal.p-1', 'deprecated', { now: '2026-07-11T00:00:00.000Z' });
    const again = transitionSkillCard('skill.proposal.p-1', 'deprecated', { now: '2026-07-12T00:00:00.000Z' });
    expect(again.state).toBe('unchanged');
    expect(newest('skill.proposal.p-1')?.revision).toBe(2);
  });

  it('allows escalating deprecated to revoked', () => {
    persist(card());
    transitionSkillCard('skill.proposal.p-1', 'deprecated', { now: '2026-07-11T00:00:00.000Z' });
    const report = transitionSkillCard('skill.proposal.p-1', 'revoked', { now: '2026-07-12T00:00:00.000Z' });
    expect(report.state).toBe('applied');
    expect(report.fromStatus).toBe('deprecated');
    expect(newest('skill.proposal.p-1')?.status).toBe('revoked');
    expect(newest('skill.proposal.p-1')?.revision).toBe(3);
  });

  it('reports not-found for an unknown skill id and corpus-missing on an empty install', () => {
    expect(transitionSkillCard('skill.nope', 'deprecated').state).toBe('corpus-missing');
    persist(card());
    const missing = transitionSkillCard('skill.nope', 'deprecated');
    expect(missing.state).toBe('not-found');
    expect(missing.skillId).toBe('skill.nope');
  });

  it('refuses to write an unattestable successor beside a verified revision', async () => {
    persist(card());
    expect(verifyAttestedSkillCard(newest('skill.proposal.p-1')!)).toBe(true);
    // The successor cannot be signed when the generic attester is unavailable;
    // the live revision still verifies, so the transition must refuse rather
    // than append a withdrawal retrieval cannot see.
    vi.resetModules();
    vi.doMock('../src/core/fleet/skill-attestation.js', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../src/core/fleet/skill-attestation.js')>();
      return { ...actual, attestSkillCard: () => null };
    });
    const att = await import('../src/core/fleet/skill-attestation.js');
    expect(att.attestSkillCard(card())).toBeNull();
    const { transitionSkillCard: mocked } = await import('../src/core/fleet/skill-lifecycle.js');
    const report = mocked('skill.proposal.p-1', 'deprecated');
    expect(report.state).toBe('unattestable');
    expect(newest('skill.proposal.p-1')?.status).toBe('verified');
    expect(newest('skill.proposal.p-1')?.revision).toBe(1);
  });

  it('formats a readable report', () => {
    persist(card());
    const report = transitionSkillCard('skill.proposal.p-1', 'deprecated');
    const text = formatSkillLifecycleReport(report);
    expect(text).toContain('skill.proposal.p-1');
    expect(text).toContain('applied');
    expect(text).toContain('revision 2');
  });
});
