import { expect, it } from 'vitest';
import { commsReplyLabel, commsReplyPrefill } from './comms-reply.js';

it.each([
  ['dev-a -> mason [P0] lane down', 'Re dev-a: "lane down"\n\n'],
  ['sol-b -> mason checking in', 'Re sol-b: "checking in"\n\n'],
  ['dev-a -> mason [P0]', 'Re dev-a:\n\n'],
  ['dev-a -> mason [P0] lane\n\tdown', 'Re dev-a: "lane down"\n\n'],
  ['dev-a -> mason [P0] ' + 'x'.repeat(300), `Re dev-a: "${'x'.repeat(120)}..."\n\n`],
  ['dev-a -> mason [P0] ' + ' '.repeat(4096) + 'out of bounds', 'Re dev-a:\n\n'],
  ['mason -> dev-a [P2] noted', null],
  ['unstructured note', null],
  [7 as unknown as string, null],
])('formats a reply or returns null (case %#)', (text, expected) => {
  expect(commsReplyPrefill(text)).toBe(expected);
});

it('labels a reply with the parsed sender or a generic fallback', () => {
  expect(commsReplyLabel('dev-a -> mason [P0] lane down')).toBe('Reply to dev-a');
  expect(commsReplyLabel('unstructured note')).toBe('Reply');
});
