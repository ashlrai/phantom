/**
 * Selection-propensity assembly for the trajectory learning-eligibility
 * census.
 *
 * buildLearningEligibilityProjectionV1's `selectionPropensityTrajectoryIds`
 * input asks for exact trajectory identities with a recorded selection
 * probability. The policy-assignment receipt store is that evidence: every
 * receipt readPolicyAssignmentReceipts() returns has already passed HMAC
 * digest + attestation verification AND the schema's probability invariants
 * (reportedProbabilityDenominator >= 1; the reportedSelectedActionId resolves
 * to an eligible action whose probabilityNumerator is a safe integer in
 * [1, denominator]). Its dispatchTrajectoryId — always `run:<attempt>` — is
 * therefore a trajectory identity whose dispatch recorded a real selection
 * probability, in (0, 1].
 *
 * The read deliberately omits requireComplete: each returned receipt is
 * individually authenticated, so a degraded store still proves the
 * trajectories it did return, while trajectories whose receipts could not be
 * read stay honestly 'selection-propensity-unavailable' in the census rather
 * than being credited on a partial guess. An absent or unreadable store
 * yields an empty set — unknown stays unknown.
 *
 * The returned identities are in-memory join keys only; the eligibility
 * projection digests them before anything reaches the status surface.
 */

import {
  readPolicyAssignmentReceipts,
  type PolicyAssignmentReceiptV1,
} from './policy-assignment-receipts.js';

export function selectionPropensityTrajectoryIds(
  receipts: readonly Pick<PolicyAssignmentReceiptV1, 'dispatchTrajectoryId'>[],
): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const receipt of receipts) ids.add(receipt.dispatchTrajectoryId);
  return ids;
}

export function readSelectionPropensityTrajectoryIds(
  options: { maxFiles?: number; maxBytes?: number } = {},
): ReadonlySet<string> {
  try {
    return selectionPropensityTrajectoryIds(readPolicyAssignmentReceipts(options).receipts);
  } catch {
    return new Set<string>();
  }
}
