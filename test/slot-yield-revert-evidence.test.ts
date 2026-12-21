import { describe, expect, it } from 'vitest';
import { hasRevertEvidence } from '../src/core/fleet/slot-yield.js';

describe('hasRevertEvidence: positive revert evidence on one ledger row', () => {
  it('counts the reverted flag, a parseable stamp, or a revert event/state name', () => {
    expect(hasRevertEvidence({ reverted: true })).toBe(true);
    expect(hasRevertEvidence({ revertedAt: '2026-12-01T00:00:00Z' })).toBe(true);
    expect(hasRevertEvidence({ reverted_at: '2026-12-01T00:00:00Z' })).toBe(true);
    for (const key of ['event', 'type', 'kind', 'phase', 'state', 'outcome', 'status', 'result', 'conclusion']) {
      expect(hasRevertEvidence({ [key]: 'revert' }), key).toBe(true);
    }
  });

  it('reads the name case-insensitively and ignores padding', () => {
    expect(hasRevertEvidence({ outcome: ' REVERTED ' })).toBe(true);
    expect(hasRevertEvidence({ event: 'Revert' })).toBe(true);
  });

  it('does not treat absence, denial or lookalikes as evidence', () => {
    expect(hasRevertEvidence({})).toBe(false);
    expect(hasRevertEvidence({ reverted: false })).toBe(false);
    expect(hasRevertEvidence({ reverted: 'true' })).toBe(false);
    expect(hasRevertEvidence({ revertedAt: 'not a date' })).toBe(false);
    expect(hasRevertEvidence({ revertedAt: 1_700_000_000 })).toBe(false);
    expect(hasRevertEvidence({ outcome: 'merged' })).toBe(false);
    expect(hasRevertEvidence({ outcome: 'reverting' })).toBe(false);
    expect(hasRevertEvidence({ note: 'revert' })).toBe(false);
  });
});
