import { expect, it } from 'vitest';
import { incidentWhen } from './incident-when.js';

const now = Date.parse('2026-01-15T12:00:00.000Z');
const ago = (ms: number) => new Date(now - ms).toISOString();
const NULLS = { when: null, dateTime: null, title: null };

it('reports relative ages with the exact time as a title', () => {
  expect(incidentWhen({ at: ago(30_000) }, now).when).toBe('just now');
  expect(incidentWhen({ at: ago(12 * 60_000) }, now).when).toBe('12m ago');
  expect(incidentWhen({ at: ago(3 * 3_600_000) }, now).when).toBe('3h ago');
  expect(incidentWhen({ at: ago(2 * 86_400_000) }, now).when).toBe('2d ago');
  const at = ago(12 * 60_000);
  const w = incidentWhen({ at }, now);
  expect(w.dateTime).toBe(at);
  expect(w.title).toBe(`Failed ${at}`);
  expect(w.title).toMatch(/^Failed /);
});

it('is all null for an unparseable time', () => {
  expect(incidentWhen({ at: 'not a time' }, now)).toEqual(NULLS);
  expect(incidentWhen({ at: '' }, now)).toEqual(NULLS);
});

it('tolerates small clock skew but not a far-future time', () => {
  expect(incidentWhen({ at: ago(-5 * 60_000) }, now)).toEqual(NULLS);
  expect(incidentWhen({ at: ago(-30_000) }, now).when).toBe('just now');
});
