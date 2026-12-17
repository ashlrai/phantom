import { expect, it } from 'vitest';
import { laneNeedsTell, laneTellPrefill } from './lane-tell.js';

const lane = { lane: 'codex-cmp', running: 0, target: 0, queued: 4, held: false, heldReason: null, tokensLastHour: null, merged24h: null, mergeRate24h: null };

it('prefills a held lane with its reason and counts', () => {
  const held = { ...lane, held: true, heldReason: 'usage_limit' };
  expect(laneNeedsTell(held)).toBe(true);
  expect(laneTellPrefill(held)).toBe('Lane codex-cmp is held (usage_limit) with 4 queued, 0 of 0 running. Please re-route or confirm the hold.');
});

it.each([null, '', '  \n '])('handles an absent reason (%j)', heldReason => {
  const held = { ...lane, queued: 0, held: true, heldReason };
  expect(laneNeedsTell(held)).toBe(true);
  expect(laneTellPrefill(held)).toBe('Lane codex-cmp is held (reason unknown) with 0 queued, 0 of 0 running. Please re-route or confirm the hold.');
});

it('collapses whitespace and caps a long reason at 120 characters', () => {
  const text = laneTellPrefill({ ...lane, held: true, heldReason: `first\nsecond\t${'x'.repeat(250)}` });
  expect(text).toContain(`(first second ${'x'.repeat(107)})`);
  expect(text).not.toMatch(/[\n\t]/);
});

it('scrubs private text from the reason before prefilling', () => {
  const text = laneTellPrefill({
    ...lane,
    held: true,
    heldReason: 'quota at /tmp/fixture for fixture@example.test with token=synthetic1234',
  });
  for (const privateText of ['/tmp/fixture', 'fixture@example.test', 'synthetic1234']) {
    expect(text).not.toContain(privateText);
  }
  expect(text).toContain('(quota at [redacted] for [redacted] with token=[REDACTED])');
});

it('flags a lane with queued work and zero target', () => {
  const saturated = { ...lane, lane: 'claude-api', queued: 3 };
  expect(laneNeedsTell(saturated)).toBe(true);
  expect(laneTellPrefill(saturated)).toBe('Lane claude-api has 3 queued and target 0, so nothing launches. Please raise its target or move the work.');
});

it('keeps the action off normal lanes and lanes with no queued work', () => {
  expect(laneNeedsTell({ ...lane, target: 4, queued: 0 })).toBe(false);
  expect(laneNeedsTell({ ...lane, target: 4, running: 2, queued: 2 })).toBe(false);
  expect(laneNeedsTell({ ...lane, target: 4, running: 4, queued: 8 })).toBe(false);
  expect(laneNeedsTell({ ...lane, target: 0, queued: 0 })).toBe(false);
});
