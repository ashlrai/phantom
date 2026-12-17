import { expect, it } from 'vitest';
import { commsSender } from './comms-sender.js';

it('flags a mason sender and reads its priority', () => {
  expect(commsSender('mason -> fake-a [P1] stop that')).toEqual({ from: 'mason', mine: true, priority: 1 });
});
it('matches mason case-insensitively', () => {
  expect(commsSender('MASON -> fake-a [P2] hi').mine).toBe(true);
});
it('does not flag an agent sender', () => {
  expect(commsSender('fake-a -> mason [P2] hi')).toEqual({ from: 'fake-a', mine: false, priority: 2 });
});
it('reads P0 and P2 priorities', () => {
  expect(commsSender('fake-a -> fake-b [P0] down').priority).toBe(0);
  expect(commsSender('fake-a -> fake-b [P2] ok').priority).toBe(2);
});
it('returns null priority when absent', () => {
  expect(commsSender('fake-a -> fake-b hello')).toEqual({ from: 'fake-a', mine: false, priority: null });
});
it('ignores P0 that appears only in the body', () => {
  expect(commsSender('fake-a -> fake-b [P2] saw [P0] and P0 here').priority).toBe(2);
  expect(commsSender('fake-a -> fake-b see [P0] here').priority).toBeNull();
});
it('ignores mason that appears only in the body', () => {
  expect(commsSender('fake-a -> fake-b [P2] mason -> fake-b [P0] x').mine).toBe(false);
});
it('returns nulls for text without an arrow, empty and huge input', () => {
  const none = { from: null, mine: false, priority: null };
  expect(commsSender('just some text')).toEqual(none);
  expect(commsSender('')).toEqual(none);
  expect(commsSender('x'.repeat(1_000_000))).toEqual(none);
  expect(commsSender(undefined as unknown as string)).toEqual(none);
});
