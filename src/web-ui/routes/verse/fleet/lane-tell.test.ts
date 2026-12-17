import { expect, it } from 'vitest';
import { laneNeedsTell, laneTellPrefill } from './lane-tell.js';

const lane = { lane: 'fake-lane', running: 0, target: 0, queued: 3, held: false, heldReason: null, tokensLastHour: null, merged24h: null, mergeRate24h: null };

it('prefills a held lane with its reason', () => {
  const held = { ...lane, lane: 'fake-held', held: true, heldReason: 'usage_limit' };
  expect(laneNeedsTell(held)).toBe(true);
  expect(laneTellPrefill(held)).toBe('Re lane fake-held: held (usage_limit), 0 / 0 running, 3 queued. ');
});
it('says the reason is unknown for a null or empty reason', () => {
  for (const heldReason of [null, '', '  \n ']) {
    expect(laneTellPrefill({ ...lane, lane: 'fake-null', queued: 1, held: true, heldReason })).toBe('Re lane fake-null: held (reason unknown), 0 / 0 running, 1 queued. ');
  }
});
it('collapses whitespace and caps a long reason at 120 chars', () => {
  const text = laneTellPrefill({ ...lane, held: true, heldReason: `first\nsecond\t${'x'.repeat(250)}` });
  const reason = /held \((.*)\), 0/.exec(text)![1]!;
  expect(reason).toHaveLength(120);
  expect(reason.startsWith('first second xxx')).toBe(true);
  expect(text).not.toMatch(/[\n\t]/);
});
it('flags a saturated lane with no capacity', () => {
  const saturated = { ...lane, lane: 'fake-sat', queued: 6 };
  expect(laneNeedsTell(saturated)).toBe(true);
  expect(laneTellPrefill(saturated)).toBe('Re lane fake-sat: 6 queued but target 0, nothing can start. ');
});
it('does not flag idle or draining lanes', () => {
  expect(laneNeedsTell({ ...lane, target: 4, queued: 0 })).toBe(false);
  expect(laneNeedsTell({ ...lane, target: 4, running: 2, queued: 2 })).toBe(false);
  expect(laneNeedsTell({ ...lane, target: 0, queued: 0 })).toBe(false);
});
