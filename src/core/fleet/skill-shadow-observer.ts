/**
 * Observe-only signed skill selection. Never changes executable inputs.
 *
 * A non-empty selection is recorded only when every selected skill is
 * backed by a current release proof (verifiedSkillReleaseProofs): the
 * same eligibility fold the selector applies, re-derived from the cards
 * the observer was given. While POST_MERGE_CREDIT_OPERATIONAL_RELEASE
 * keeps every card's creditReleased false the proof set is empty, so
 * every real selection still fails closed into the dormant result —
 * exactly the verdict the pipeline reports today. Once release opens,
 * selections verify only for cards whose signed labelBasis token
 * hasReleasedPostMergeCredit accepts; a substituted or forged selector
 * output records nothing.
 */

import type { RouteSnapshot, SkillCard, SkillUseEvent } from '../types.js';
import { POST_MERGE_CREDIT_RELEASE_LABEL } from './post-merge-credit-label.js';
import {
  MAX_SELECTED_SKILLS,
  SKILL_RETRIEVAL_POLICY_VERSION,
  selectShadowSkills,
  verifiedSkillReleaseProofs,
  type ShadowSkillSelection,
  type SkillReleaseProof,
  type SkillRetrievalQuery,
} from './skill-retrieval.js';
import { recordSkillUseEvent } from './skill-records.js';
import {
  buildShadowSkillUseEvent,
  type StrongSkillAttemptIdentity,
} from './skill-use-identity.js';

export interface ObserveShadowSkillsInput {
  cards: readonly SkillCard[];
  query: SkillRetrievalQuery;
  identity: StrongSkillAttemptIdentity;
  selectedAt: string;
  route: Pick<RouteSnapshot, 'backend' | 'tier' | 'model'>;
}

export interface ObserveShadowSkillsResult {
  selection: ShadowSkillSelection;
  events: SkillUseEvent[];
}

export interface ObserveShadowSkillsDeps {
  select?: typeof selectShadowSkills;
  buildEvent?: typeof buildShadowSkillUseEvent;
  record?: typeof recordSkillUseEvent;
  releaseProofs?: typeof verifiedSkillReleaseProofs;
}

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

function dormantSelection(): ShadowSkillSelection {
  return {
    mode: 'shadow',
    policyVersion: SKILL_RETRIEVAL_POLICY_VERSION,
    consideredCount: 0,
    eligibleCount: 0,
    selectedSkillIds: [],
    selected: [],
  };
}

/**
 * Structural contract of a verified-skills-v1 shadow selection: the fields
 * the recorded event consumes, plus the release claims the policy stamps.
 * Anything else — mismatched id lists, out-of-contract ranks or scores,
 * missing release claims — is not a selection this observer may record.
 */
function isShadowSelectionShape(selection: ShadowSkillSelection): boolean {
  if (
    selection.mode !== 'shadow' ||
    selection.policyVersion !== SKILL_RETRIEVAL_POLICY_VERSION ||
    !Array.isArray(selection.selected) ||
    !Array.isArray(selection.selectedSkillIds) ||
    selection.selected.length !== selection.selectedSkillIds.length ||
    selection.selected.length > MAX_SELECTED_SKILLS ||
    !Number.isSafeInteger(selection.consideredCount) ||
    selection.consideredCount < 0 ||
    !Number.isSafeInteger(selection.eligibleCount) ||
    selection.eligibleCount < selection.selected.length
  ) return false;
  return selection.selected.every((skill, index) => (
    selection.selectedSkillIds[index] === skill.skillId &&
    skill.status === 'verified' &&
    skill.source === 'verified-proposal' &&
    skill.labelBasis === POST_MERGE_CREDIT_RELEASE_LABEL &&
    skill.creditReleased === true &&
    Number.isSafeInteger(skill.revision) &&
    skill.revision >= 1 &&
    SHA256_HEX_RE.test(skill.contentHash) &&
    skill.rank === index + 1 &&
    Number.isFinite(skill.score) &&
    skill.score > 0
  ));
}

/**
 * The release verifier: every selected skill must be backed by a current
 * release proof on the exact (skillId, revision, contentHash) triple the
 * event will record. An empty selection is the dormant verdict and needs
 * no proof; a non-empty one with any unproven member records nothing.
 */
function shadowSelectionReleaseVerified(
  selection: ShadowSkillSelection,
  proofs: readonly SkillReleaseProof[],
): boolean {
  if (selection.selected.length === 0) return true;
  const byId = new Map(proofs.map((proof) => [proof.skillId, proof]));
  return selection.selected.every((skill) => {
    const proof = byId.get(skill.skillId);
    return proof !== undefined &&
      proof.revision === skill.revision &&
      proof.contentHash === skill.contentHash;
  });
}

export function observeShadowSkills(
  input: ObserveShadowSkillsInput,
  deps: ObserveShadowSkillsDeps = {},
): ObserveShadowSkillsResult {
  const select = deps.select ?? selectShadowSkills;
  const buildEvent = deps.buildEvent ?? buildShadowSkillUseEvent;
  const record = deps.record ?? recordSkillUseEvent;
  const releaseProofs = deps.releaseProofs ?? verifiedSkillReleaseProofs;
  try {
    const selection = select(input.cards, input.query);
    if (!isShadowSelectionShape(selection)) {
      throw new Error('skill release verifier unavailable');
    }
    if (
      selection.selected.length > 0 &&
      !shadowSelectionReleaseVerified(selection, releaseProofs(input.cards))
    ) {
      throw new Error('skill release verifier unavailable');
    }
    const events = selection.selected.flatMap((skill) => {
      const event = buildEvent({
        identity: input.identity,
        selectedAt: input.selectedAt,
        skill,
        route: input.route,
      });
      return event ? [event] : [];
    });
    if (events.length > 0) record(events);
    return { selection, events };
  } catch {
    return { selection: dormantSelection(), events: [] };
  }
}
