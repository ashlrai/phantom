import { describe, expect, it } from 'vitest';
import type { ShadowDecisionOutcome, ShadowDecisionV1 } from '../../../../core/verse/autonomy-ladder.js';
import { decisionNeedsTell, decisionTellPrefill } from './decision-tell.js';

const at = '2026-01-01T00:00:00.000Z';
const decision = (over: Partial<ShadowDecisionV1> = {}): ShadowDecisionV1 => ({
  proposalId: 'prop-secret-1', repo: 'acme/demo', headShort: 'abc1234', prNumber: 12, outcome: 'refused', withheldBecause: null,
  risk: null, files: null, linesAdded: null, linesDeleted: null,
  gates: [
    { gate: 'G0', verdict: 'pass', code: 'ok', reason: 'fine', at },
    { gate: 'G3', verdict: 'refuse', code: 'risk-over-cap', reason: 'risk over cap.', at },
    { gate: 'G4', verdict: 'owner-lane', code: 'x', reason: 'later gate', at },
  ],
  why: 'Refused at G3.', stageId: 'shadow', grantId: 'g', at, ...over,
});

describe('decisionNeedsTell', () => {
  it('is true only for refused and owner-lane', () => {
    const all: ShadowDecisionOutcome[] = ['would-merge', 'merged', 'refused', 'owner-lane', 'waiting', 'in-progress'];
    expect(all.filter((outcome) => decisionNeedsTell(decision({ outcome })))).toEqual(['refused', 'owner-lane']);
  });
});

describe('decisionTellPrefill', () => {
  it('names the repo, PR and the first non-pass gate', () => {
    expect(decisionTellPrefill(decision())).toBe('Re merge decision acme/demo #12 (refused): G3 refused: risk over cap. ');
  });
  it('words an owner-lane gate', () => {
    const d = decision({ outcome: 'owner-lane', gates: [{ gate: 'G2', verdict: 'owner-lane', code: 'c', reason: 'Owner path.', at }] });
    expect(decisionTellPrefill(d)).toBe('Re merge decision acme/demo #12 (owner-lane): G2 sent to the owner lane: Owner path. ');
  });
  it('falls back to why when every gate passed or none reported', () => {
    expect(decisionTellPrefill(decision({ gates: [], why: 'Held  for\nowner.' }))).toBe('Re merge decision acme/demo #12 (refused): Held for owner. ');
  });
  it('omits the PR number when null', () => {
    expect(decisionTellPrefill(decision({ prNumber: null }))).toBe('Re merge decision acme/demo (refused): G3 refused: risk over cap. ');
  });
  it('caps a long reason and repo', () => {
    const d = decision({ repo: `acme/${'r'.repeat(300)}`, gates: [{ gate: 'G3', verdict: 'refuse', code: 'c', reason: 'x'.repeat(500), at }] });
    const out = decisionTellPrefill(d);
    expect(out).toContain('r'.repeat(75));
    expect(out).not.toContain('r'.repeat(76));
    expect(out).not.toContain('x'.repeat(161));
    expect(out.endsWith(' ')).toBe(true);
  });
  it('leaks neither the proposal id nor the head sha', () => {
    const out = decisionTellPrefill(decision());
    expect(out).not.toContain('prop-secret-1');
    expect(out).not.toContain('abc1234');
  });
});
