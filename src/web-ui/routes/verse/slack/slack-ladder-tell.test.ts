import { describe, expect, it } from 'vitest';
import type { WorkItemState } from '../../../../core/comms/work-item-state.js';
import type { LadderRow } from './slack-item-ladder.js';
import { slackRowNeedsTell, slackRowTellPrefill } from './slack-ladder-tell.js';

const NOW = Date.parse('2026-01-01T12:00:00.000Z');
const row = (o: Partial<LadderRow> = {}): LadderRow => ({
  threadLabel: '1700000000.000100', firstSeenIso: '2026-01-01T10:00:00.000Z', state: 'RECEIVED', owner: 'unknown',
  evidence: 'none', asOf: '2026-01-01T11:00:00.000Z', stale: false, ...o });

describe('slackRowNeedsTell', () => {
  it('is true only for BLOCKED and unowned RECEIVED', () => {
    const states = ['RECEIVED', 'RUNNING', 'BLOCKED', 'VERIFIED'] as WorkItemState[];
    const got = states.flatMap(state => [slackRowNeedsTell(row({ state })), slackRowNeedsTell(row({ state, owner: 'agent-a' }))]);
    expect(got).toEqual([true, false, false, false, true, true, false, false]);
  });
});

describe('slackRowTellPrefill', () => {
  it('describes a blocked row', () => {
    expect(slackRowTellPrefill(row({ state: 'BLOCKED', owner: 'agent-a', evidence: 'claim-1' }), NOW))
      .toBe('Re Slack thread 1700000000.000100: BLOCKED, owner agent-a, evidence claim-1, as of 1h ago. ');
  });
  it('describes an unowned row', () => {
    expect(slackRowTellPrefill(row(), NOW))
      .toBe('Re Slack thread 1700000000.000100: RECEIVED 2h ago with no owner or claim. Please assign an owner. ');
  });
  it('appends the stale suffix before the trailing space', () => {
    const p = slackRowTellPrefill(row({ state: 'BLOCKED', owner: 'agent-a', stale: true }), NOW);
    expect(p.endsWith('(stale read) ')).toBe(true);
    expect(slackRowTellPrefill(row({ stale: true }), NOW).endsWith('Please assign an owner. (stale read) ')).toBe(true);
  });
  it('collapses whitespace and cuts the label to 80 chars', () => {
    const p = slackRowTellPrefill(row({ threadLabel: `a \n b${'x'.repeat(200)}` }), NOW);
    expect(p).toContain(`Re Slack thread a b${'x'.repeat(77)}: `);
    expect(p).not.toContain('x'.repeat(78));
  });
  it('carries no field beyond the listed ones', () => {
    const p = slackRowTellPrefill(row({ state: 'BLOCKED', owner: 'agent-a', evidence: 'PR #9001', firstSeenIso: '2020-05-05T05:05:05.000Z' }), NOW);
    expect(p).not.toContain('2020');
    expect(p).not.toContain('2026');
  });
});
