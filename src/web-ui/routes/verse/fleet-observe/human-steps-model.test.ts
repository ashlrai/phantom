import { expect, it } from 'vitest';
import type { ObserveSnapshot } from '../../../../core/observe/types.js';
import { humanStepRows } from './human-steps-model.js';

type Decision = ObserveSnapshot['humans']['decisions'][number];
const NOW = Date.parse('2026-01-10T12:00:00.000Z');
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

function decision(id: string, status: Decision['status'], at: string): Decision {
  return { id, status, at, kind: 'approval', title: 'Example request', actor: null };
}

it('counts pending decisions and puts them first, newest first within each group', () => {
  const result = humanStepRows([
    decision('fake-recorded', 'recorded', ago(18)),
    decision('fake-pending-older', 'pending', ago(24)),
    decision('fake-approved', 'approved', ago(1)),
    decision('fake-pending-newer', 'pending', ago(12)),
    decision('fake-rejected', 'rejected', ago(6)),
  ], NOW);

  expect(result.pending).toBe(2);
  expect(result.rows.map(({ id, pending }) => [id, pending])).toEqual([
    ['fake-pending-newer', true], ['fake-pending-older', true],
    ['fake-approved', false], ['fake-rejected', false], ['fake-recorded', false],
  ]);
  expect(result.rows[0]).toEqual({
    id: 'fake-pending-newer', label: 'approval Example request', status: 'pending', pending: true, when: '12m ago',
  });
});

it.each([
  [0, 'just now'],
  [59 / 60, 'just now'],
  [1, '1m ago'],
  [59, '59m ago'],
  [60, '1h ago'],
  [1439, '23h ago'],
  [1440, '1d ago'],
  [3150, '2d ago'],
])('formats a timestamp %s minutes ago as %s', (minutes, when) => {
  expect(humanStepRows([decision('fake-example', 'pending', ago(minutes))], NOW).rows[0]?.when).toBe(when);
});

it('preserves future timestamps and puts invalid timestamps last in input order within each group', () => {
  const future = ago(-5);
  const { rows } = humanStepRows([
    decision('fake-pending-invalid', 'pending', 'unknown date'),
    decision('fake-done-empty', 'recorded', ''),
    decision('fake-pending-empty', 'pending', ''),
    decision('fake-done-invalid', 'approved', 'invalid date'),
    decision('fake-pending-valid', 'pending', ago(5)),
    decision('fake-done-future', 'approved', future),
  ], NOW);

  expect(rows.map(({ id, when }) => [id, when])).toEqual([
    ['fake-pending-valid', '5m ago'],
    ['fake-pending-invalid', 'unknown date'],
    ['fake-pending-empty', 'time unknown'],
    ['fake-done-future', future],
    ['fake-done-empty', 'time unknown'],
    ['fake-done-invalid', 'invalid date'],
  ]);
});

it('returns no rows and zero pending for empty input', () => {
  expect(humanStepRows([], NOW)).toEqual({ rows: [], pending: 0 });
});
