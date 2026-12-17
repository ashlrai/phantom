import type { ShadowDecisionV1 } from '../../../../core/verse/autonomy-ladder.js';

const clean = (text: string, max: number) => text.replace(/\s+/g, ' ').trim().slice(0, max).trim();

/** A merge decision is worth raising with the leaders only when the gates blocked it. */
export function decisionNeedsTell(d: ShadowDecisionV1): boolean {
  return d.outcome === 'refused' || d.outcome === 'owner-lane';
}

/** Prefill for the Tell-the-fleet dialog from a blocked merge decision. Only the repo, PR number, outcome and the blocking gate's reason; never the proposal id, head sha, paths or URLs. */
export function decisionTellPrefill(d: ShadowDecisionV1): string {
  const blocking = d.gates.find((g) => g.verdict !== 'pass');
  const reason = blocking ? `${blocking.gate} ${blocking.verdict === 'owner-lane' ? 'sent to the owner lane' : blocking.verdict === 'refuse' ? 'refused' : blocking.verdict}: ${blocking.reason}` : d.why;
  const pr = d.prNumber !== null ? ` #${d.prNumber}` : '';
  return `Re merge decision ${clean(d.repo, 80)}${pr} (${d.outcome}): ${clean(reason, 160)} `;
}
