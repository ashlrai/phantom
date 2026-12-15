import { expect, it } from 'vitest';
import { matchesPosted } from './inbox-post-model.js';

const entry = { at: '2026-12-15 12:00', source: 'Phantom desktop task', priority: 'P0', text: 'Count the test widgets.' };

it('matches a desktop task with the posted text', () => {
  expect(matchesPosted(entry, entry.text)).toBe(true);
});

it('rejects a Slack entry with the posted text', () => {
  expect(matchesPosted({ ...entry, source: 'slack' }, entry.text)).toBe(false);
});
