import { expect, it } from 'vitest';
import { sourceChip } from './interject-ack-model.js';

it.each([
  ['Slack', 'Slack'],
  ['slack', 'Slack'],
  ['Operator via Slack', 'Slack'],
  ['imessage', 'iMessage'],
  ['iMessage', 'iMessage'],
  ['Operator via iMessage', 'iMessage'],
  ['i-message', 'iMessage'],
  ['messages', 'iMessage'],
  ['Phantom desktop composer', 'Chat'],
  ['  PHANTOM DESKTOP TASK  ', 'Desktop task'],
])('labels %j as %s', (source, label) => {
  expect(sourceChip(source)).toBe(label);
});

it('preserves the Telegram, desktop chat and CLI labels', () => {
  expect(['telegram', 'Phantom desktop chat', 'cli'].map(sourceChip))
    .toEqual(['Telegram', 'Chat', 'Terminal']);
});
