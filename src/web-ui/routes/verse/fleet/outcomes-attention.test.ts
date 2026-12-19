import { describe, expect, it } from 'vitest';
import { orderOutcomes, outcomeRank, outcomesCountLine } from './outcomes-attention.js';
import type { OutcomeStatus, OutcomeView } from './outcomes-types.js';

function row(id: string, status: OutcomeStatus): OutcomeView {
  return { id, revision: 1, scopeRevision: 1, status, tasks: [],
    scope: { desiredOutcome: id, targetRepos: ['/repo/example'], acceptance: ['Verified result'] } };
}

describe('outcome attention', () => {
  it.each<[OutcomeStatus, number]>([
    ['failed', 0], ['waiting-verification', 1], ['paused', 2], ['running', 3],
    ['queued', 4], ['waiting-plan', 5], ['plan-verified', 6],
  ])('ranks %s at %i', (status, rank) => {
    expect(outcomeRank(status)).toBe(rank);
  });

  it('ranks unknown statuses last', () => {
    expect(outcomeRank('unknown' as OutcomeStatus)).toBe(7);
  });

  it('orders by attention, preserving server order within each rank and leaving the input untouched', () => {
    const rows = Object.freeze([
      row('verified-first', 'plan-verified'), row('running-first', 'running'), row('failed-first', 'failed'),
      row('queued', 'queued'), row('failed-second', 'failed'), row('planning', 'waiting-plan'),
      row('paused', 'paused'), row('verified-second', 'plan-verified'), row('waiting', 'waiting-verification'),
      row('running-second', 'running'),
    ]);
    const original = [...rows];
    expect(orderOutcomes(rows)).toEqual([
      rows[2], rows[4], rows[8], rows[6], rows[1], rows[9], rows[3], rows[5], rows[0], rows[7],
    ]);
    expect(rows).toEqual(original);
    expect(orderOutcomes(rows)).not.toBe(rows);
  });

  it('counts attention statuses in rank order with the requested labels', () => {
    expect(outcomesCountLine([
      row('queued', 'queued'), row('paused', 'paused'), row('verified', 'plan-verified'), row('failed-first', 'failed'),
      row('waiting', 'waiting-verification'), row('running', 'running'), row('failed-second', 'failed'),
      row('planning', 'waiting-plan'),
    ])).toBe('2 failed · 1 waiting for verification · 1 paused · 1 running · 1 queued');
  });

  it('omits zero counts', () => {
    expect(outcomesCountLine([row('running', 'running'), row('failed', 'failed')])).toBe('1 failed · 1 running');
  });

  it('returns an empty line when there are no counted statuses', () => {
    expect(outcomesCountLine([])).toBe('');
    expect(outcomesCountLine([row('planning', 'waiting-plan'), row('verified', 'plan-verified')])).toBe('');
  });
});
