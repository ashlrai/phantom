/** Contract of the work-market route_decision -> work_class fold (the one join every consumer shares). */
import { describe, expect, it } from 'vitest';
import { foldRouteDecisionWorkClasses, recordedWorkClass } from '../src/core/router/market-work-class.js';

const row = (o: Record<string, unknown>): string =>
  JSON.stringify({ schema: 'work-market.v1', event: 'route_decision', job: 'RQ-PHX-A1', ts: 100, work_class: 'bulk', ...o });
const fold = (rows: string[], through?: number) => Object.fromEntries(foldRouteDecisionWorkClasses(rows.join('\n'), through));

describe('recordedWorkClass', () => {
  it('accepts route-identifier-shaped classes and refuses everything else', () => {
    expect(recordedWorkClass('bulk')).toBe('bulk');
    expect(recordedWorkClass('Judgment.v2-x_y')).toBe('Judgment.v2-x_y');
    for (const bad of ['', 'unknown', 'UNKNOWN', ' bulk', 'a b', '-lead', 'x'.repeat(129), 7, null, undefined, {}]) {
      expect(recordedWorkClass(bad)).toBeNull();
    }
  });
});

describe('foldRouteDecisionWorkClasses', () => {
  it('keeps the newest decision per job', () => {
    expect(fold([row({ ts: 100, work_class: 'bulk' }), row({ ts: 200, work_class: 'judgment' }), row({ ts: 150, work_class: 'standard' })]))
      .toEqual({ 'RQ-PHX-A1': 'judgment' });
  });

  it('leaves a job unclassified when the winning row has no usable class', () => {
    expect(fold([row({ ts: 100, work_class: 'bulk' }), row({ ts: 200, work_class: 'unknown' })])).toEqual({});
    expect(fold([row({ ts: 200, work_class: undefined })])).toEqual({});
  });

  it('leaves a job unclassified when receipts at the winning timestamp disagree, and recovers on a newer one', () => {
    const tie = [row({ ts: 100, work_class: 'bulk' }), row({ ts: 100, work_class: 'judgment' })];
    expect(fold(tie)).toEqual({});
    expect(fold([...tie, row({ ts: 101, work_class: 'standard' })])).toEqual({ 'RQ-PHX-A1': 'standard' });
    expect(fold([row({ ts: 100 }), row({ ts: 100 })])).toEqual({ 'RQ-PHX-A1': 'bulk' });
  });

  it('only lets work-market.v1 route_decision rows with a bounded job and finite ts compete', () => {
    const junk = [
      row({ schema: 'other.v1' }), row({ event: 'launch' }), row({ job: '' }), row({ job: 'j'.repeat(201) }),
      row({ job: 7 }), row({ ts: '100' }), row({ ts: null }), 'not json "route_decision"', '[1,2] "route_decision"', '',
    ];
    expect(fold(junk)).toEqual({});
    expect(fold([...junk, row({ job: 'RQ-PHX-B2', ts: 5, work_class: 'standard' })])).toEqual({ 'RQ-PHX-B2': 'standard' });
  });

  it('ignores decisions after the cutoff so a replay sees the class known at that time', () => {
    const rows = [row({ ts: 100, work_class: 'bulk' }), row({ ts: 300, work_class: 'judgment' })];
    expect(fold(rows, 200)).toEqual({ 'RQ-PHX-A1': 'bulk' });
    expect(fold(rows, 50)).toEqual({});
    expect(fold(rows)).toEqual({ 'RQ-PHX-A1': 'judgment' });
  });

  it('folds several jobs independently', () => {
    expect(fold([row({ job: 'J1', work_class: 'bulk' }), row({ job: 'J2', work_class: 'judgment' })])).toEqual({ J1: 'bulk', J2: 'judgment' });
  });
});
