import { expect, it } from 'vitest';
import { quotaEmptyText } from './quota-empty.js';

it('returns no message when gauges are present, even after an error', () => {
  expect(quotaEmptyText({ status: 'error', data: { available: true }, gaugeCount: 1 })).toBeNull();
});

it('reports a query error before any data arrives', () => {
  expect(quotaEmptyText({ status: 'error', data: undefined, gaugeCount: 0 }))
    .toBe('Provider usage could not be read. Showing no gauges rather than a guess.');
});

it('reports an unavailable read even when the query succeeds', () => {
  expect(quotaEmptyText({ status: 'success', data: { available: false }, gaugeCount: 0 }))
    .toBe('Provider usage could not be read. Showing no gauges rather than a guess.');
});

it('reports loading before the read completes', () => {
  expect(quotaEmptyText({ status: 'loading', data: undefined, gaugeCount: 0 })).toBe('Reading provider usage.');
});

it('reports empty after an available read with no gauges', () => {
  expect(quotaEmptyText({ status: 'success', data: { available: true }, gaugeCount: 0 })).toBe('No provider readings.');
});
