/**
 * cloud-skill-guidance.test.ts — verified learned-skill guidance on cloud
 * task prompts.
 *
 * cloudSkillGuidanceBlock is the cloud lane's consumption of the same
 * selectVerifiedSkills eligibility fold the fleet dispatch path injects.
 * The retrieval gate is deliberately fail-closed today (no card can prove
 * post-merge credit release while POST_MERGE_CREDIT_OPERATIONAL_RELEASE
 * stays closed), so the honest dormant state — an empty block, byte-identical
 * prompt, zero events — is asserted end-to-end, while unit tests pin the gate,
 * the renderer wiring and the recorded event identity for when eligibility
 * opens.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AshlrConfig, SkillCard } from '../src/core/types.js';
import { attestSkillCard } from '../src/core/fleet/skill-attestation.js';
import { hasReleasedPostMergeCredit } from '../src/core/fleet/post-merge-credit.js';
import { readSkillUseEvents } from '../src/core/fleet/skill-records.js';
import { cloudSkillGuidanceBlock } from '../src/core/cloud/skill-guidance.js';
import { buildCloudPrompt } from '../src/core/cloud/delivery-contract.js';
import type { CloudTaskV1 } from '../src/core/cloud/types.js';

vi.mock('../src/core/fleet/post-merge-credit.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/fleet/post-merge-credit.js')>();
  return { ...actual, hasReleasedPostMergeCredit: vi.fn(actual.hasReleasedPostMergeCredit) };
});

const releasedCheck = vi.mocked(hasReleasedPostMergeCredit);

let previousHome: string | undefined;
let previousAshlrHome: string | undefined;
let home: string;

beforeEach(() => {
  previousHome = process.env.HOME;
  previousAshlrHome = process.env.ASHLR_HOME;
  home = mkdtempSync(join(tmpdir(), 'ashlr-cloud-skill-guidance-'));
  process.env.HOME = home;
  process.env.ASHLR_HOME = home;
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousAshlrHome === undefined) delete process.env.ASHLR_HOME;
  else process.env.ASHLR_HOME = previousAshlrHome;
  rmSync(home, { recursive: true, force: true });
});

const TASK = {
  id: 'ct_20260710T1200_abc123',
  title: 'Verify TypeScript changes',
  prompt: 'Run the focused typecheck and tests before the broader suite.',
} as Pick<CloudTaskV1, 'id' | 'title' | 'prompt'>;

function config(foundry?: Record<string, unknown>): () => AshlrConfig {
  return () => ({ ...(foundry ? { foundry } : {}) }) as AshlrConfig;
}

/** A fully-formed verified card — eligible only once the release verifier answers true. */
function verifiedCard(): SkillCard {
  releasedCheck.mockReturnValue(false);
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
    labelBasis: 'post-merge-credit-release-v1',
  };
  const signed = attestSkillCard(unsigned);
  releasedCheck.mockReturnValue(true);
  return signed ?? unsigned;
}

describe('cloudSkillGuidanceBlock', () => {
  it('returns an empty block and records nothing while the credit-release gate is closed', () => {
    // The real verifier answers false for every labelBasis today, so even a
    // well-formed verified card is ineligible — the honest dormant state.
    const card = verifiedCard();
    releasedCheck.mockReturnValue(false);
    const block = cloudSkillGuidanceBlock(TASK, {
      config: config({ skillLibrary: true }),
      cards: () => [card],
      now: () => '2026-07-10T12:05:00.000Z',
    });
    expect(block).toBe('');
    expect(readSkillUseEvents()).toEqual([]);
  });

  it('honors the foundry.skillLibrary hold even with an eligible card', () => {
    const card = verifiedCard(); // leaves the verifier answering true
    const block = cloudSkillGuidanceBlock(TASK, {
      config: config({ skillLibrary: false }),
      cards: () => [card],
      now: () => '2026-07-10T12:05:00.000Z',
    });
    expect(block).toBe('');
    expect(readSkillUseEvents()).toEqual([]);
  });

  it('renders the verified selection and records an injected event per skill', () => {
    const card = verifiedCard(); // leaves the verifier answering true
    const block = cloudSkillGuidanceBlock(TASK, {
      config: config({ skillLibrary: true }),
      cards: () => [card],
      now: () => '2026-07-10T12:05:00.000Z',
    });
    expect(block).toContain('Verify TypeScript changes');
    expect(block).toContain('Run focused typecheck');
    const events = readSkillUseEvents();
    expect(events).toHaveLength(1);
    expect(events[0]!.trajectoryId).toBe(`cloud-task:${TASK.id}`);
    expect(events[0]!.mode).toBe('active');
    expect(events[0]!.stage).toBe('injected');
    expect(events[0]!.skillId).toBe('skill.verify-typescript');
  });

  it('returns an empty block for an empty or unreadable corpus', () => {
    expect(cloudSkillGuidanceBlock(TASK, {
      config: config({}),
      cards: () => [],
    })).toBe('');
    expect(cloudSkillGuidanceBlock(TASK, {
      config: config({}),
      cards: () => { throw new Error('corpus unreadable'); },
    })).toBe('');
    expect(readSkillUseEvents()).toEqual([]);
  });

  it('never throws when the config read fails', () => {
    expect(cloudSkillGuidanceBlock(TASK, {
      config: () => { throw new Error('config unreadable'); },
      cards: () => [],
    })).toBe('');
  });
});

describe('buildCloudPrompt skill guidance', () => {
  const cloudTask = {
    id: 'ct_20260710T1200_abc123',
    title: 'Verify TypeScript changes',
    prompt: 'Run the focused typecheck.',
    branch: 'ashlr-cloud/ct_20260710T1200_abc123',
    baseBranch: 'master',
  } as unknown as CloudTaskV1;

  it('places the skills block with the task guidance, before companions and the contract', () => {
    const prompt = buildCloudPrompt(cloudTask, 'LESSONS', 'PLAYBOOK', 'COMPANIONS', 'SKILLS');
    const skillsAt = prompt.indexOf('SKILLS');
    const companionsAt = prompt.indexOf('COMPANIONS');
    const contractAt = prompt.indexOf('DELIVERY CONTRACT');
    expect(skillsAt).toBeGreaterThan(-1);
    expect(skillsAt).toBeLessThan(companionsAt);
    expect(companionsAt).toBeLessThan(contractAt);
  });

  it('leaves the prompt byte-identical when no skills block is supplied', () => {
    expect(buildCloudPrompt(cloudTask, 'LESSONS', 'PLAYBOOK', 'COMPANIONS'))
      .toBe(buildCloudPrompt(cloudTask, 'LESSONS', 'PLAYBOOK', 'COMPANIONS', ''));
  });
});
