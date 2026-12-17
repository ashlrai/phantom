import { describe, expect, it } from 'vitest';
import type { CosTaskListRow } from './cos-task-list-client.js';
import { cosTaskHeading, cosTaskRank, cosTaskTellPrefill, orderCosTasks } from './cos-task-attention.js';

let n = 0;
const mk = (over: Partial<CosTaskListRow> = {}): CosTaskListRow => ({
  id: `cos-${'0'.repeat(31)}${++n % 10}`, jobStatus: 'DONE', channel: 'telegram', needsYou: false, delivery: null, hasDraft: false, request: 'Do it', ...over,
});

describe('cosTaskRank', () => {
  it.each([
    [{ needsYou: true, jobStatus: 'BLOCKED' }, 0],
    [{ jobStatus: 'BLOCKED' }, 1], [{ delivery: 'uncertain' }, 1], [{ delivery: 'declined' }, 1],
    [{ jobStatus: 'CLAIMED' }, 2], [{ jobStatus: 'RUNNING' }, 2], [{ jobStatus: 'READY' }, 2], [{ jobStatus: 'QUEUED' }, 2],
    [{ delivery: 'sending' }, 2],
    [{ jobStatus: 'DONE' }, 3], [{ jobStatus: 'DONE', delivery: 'sent' }, 3], [{ jobStatus: 'WEIRD' }, 3],
  ] as [Partial<CosTaskListRow>, number][])('%j -> %i', (over, rank) => { expect(cosTaskRank(mk(over))).toBe(rank); });
});

describe('orderCosTasks', () => {
  it('sorts by rank, keeps server order within a rank, and does not mutate', () => {
    const rows = [mk({ request: 'done1' }), mk({ request: 'run1', jobStatus: 'RUNNING' }), mk({ request: 'blk1', jobStatus: 'BLOCKED' }),
      mk({ request: 'need1', needsYou: true }), mk({ request: 'blk2', delivery: 'uncertain' }), mk({ request: 'run2', jobStatus: 'QUEUED' })];
    const copy = [...rows];
    expect(orderCosTasks(rows).map(r => r.request)).toEqual(['need1', 'blk1', 'blk2', 'run1', 'run2', 'done1']);
    expect(rows).toEqual(copy);
  });
});

describe('cosTaskHeading', () => {
  it('is plain Tasks when nothing needs attention', () => { expect(cosTaskHeading([mk(), mk({ jobStatus: 'RUNNING' })])).toBe('Tasks'); });
  it('lists nonzero parts without double counting', () => {
    const rows = [mk({ needsYou: true }), mk({ needsYou: true, jobStatus: 'BLOCKED' }), mk({ jobStatus: 'BLOCKED', delivery: 'uncertain' }), mk({ delivery: 'declined' })];
    expect(cosTaskHeading(rows)).toBe('Tasks · 2 need you · 1 blocked · 1 delivery uncertain');
  });
  it('omits zero parts', () => { expect(cosTaskHeading([mk({ jobStatus: 'BLOCKED' })])).toBe('Tasks · 1 blocked'); });
});

describe('cosTaskTellPrefill', () => {
  it('names id, channel, state and request', () => {
    const row = mk({ id: `cos-${'0'.repeat(31)}1`, jobStatus: 'BLOCKED', request: 'Reply  to\n Telegram ' });
    expect(cosTaskTellPrefill(row)).toBe(`Re task cos-${'0'.repeat(31)}1 (Telegram): Blocked. Request: "Reply to Telegram". `);
  });
  it('truncates to 100 chars', () => {
    expect(cosTaskTellPrefill(mk({ request: 'x'.repeat(140) }))).toContain(`"${'x'.repeat(100)}". `);
  });
  it('omits the request when empty', () => {
    expect(cosTaskTellPrefill(mk({ request: '  ', delivery: 'uncertain' }))).toMatch(/: Delivery uncertain\. $/);
  });
});
