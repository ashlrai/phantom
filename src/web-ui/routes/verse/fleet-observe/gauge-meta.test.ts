import { expect, it } from 'vitest';
import { formatReset } from '../fleet-usage/usage-pane-model.js';
import { gaugeMetaText } from './gauge-meta.js';

const nowMs = Date.parse('2026-01-01T00:00:00Z');
const later = '2026-01-01T03:00:00Z';

it('shows the plain reset text while the window is under its limit', () => {
  for (const resetsAt of [later, null, 'not-a-date']) {
    expect(gaugeMetaText({ limitReached: false, resetsAt }, nowMs)).toBe(formatReset(resetsAt, nowMs));
  }
});

it('says when an exhausted window comes back', () => {
  const text = gaugeMetaText({ limitReached: true, resetsAt: later }, nowMs);
  expect(text).toContain('limit reached');
  expect(text).toContain(formatReset(later, nowMs));
  expect(text).toBe('limit reached · resets in 3 h');
});

it('admits an unknown reset time instead of inventing one', () => {
  for (const resetsAt of [null, '', 'not-a-date']) {
    expect(gaugeMetaText({ limitReached: true, resetsAt }, nowMs)).toBe('limit reached · reset time unknown');
  }
});
