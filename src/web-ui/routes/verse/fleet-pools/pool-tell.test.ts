import { expect, it } from 'vitest';
import type { PoolRow } from '../../../../core/fleet/pools-view.js';
import { poolNeedsTell, poolTellPrefill } from './pool-tell.js';

const base: PoolRow = {
  id: 'pool-a', kind: 'subscription', state: 'measured', usedPct: 60, resetAt: '2026-11-20T12:00:00Z', hoursLeft: 40,
  elapsedPct: 76.2, burnPctPerHour: 1, burnBasis: 'reported', burn: { samples: 1, window_h: 0, method: 'reported' },
  burnTargetPctPerHour: 1, projectedUnusedPct: 0, projectedEmptyAt: null, wasteAlert: false, verdict: 'on pace', wasteRisk: 'low',
  creditsRemaining: null, held: false, running: 1, target: 2, source: null, scopes: [], asOf: '2026-11-18T20:00:00Z', reason: null, summary: '',
};

it('flags a pool running dry early and reports its projected empty time', () => {
  const row: PoolRow = { ...base, verdict: 'slow down', burnPctPerHour: 2, projectedEmptyAt: '2026-11-19T16:00:00Z' };
  const empty = new Date(row.projectedEmptyAt!).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).replace(/\s+/g, ' ');
  expect(poolNeedsTell(row)).toBe(true);
  expect(poolTellPrefill(row)).toBe(`Re pool pool-a: runs dry early (60% used, empty ${empty}, burn 2%/h vs 1%/h needed). `);
  expect(poolTellPrefill({ ...row, projectedEmptyAt: null })).toBe('Re pool pool-a: runs dry early (60% used, empty before reset, burn 2%/h vs 1%/h needed). ');
});

it('flags waste alerts and includes a held lane and its time to reset', () => {
  const row: PoolRow = { ...base, verdict: 'add work', wasteAlert: true, projectedUnusedPct: 40, held: true, burnPctPerHour: 0, wasteRisk: 'medium' };
  expect(poolNeedsTell(row)).toBe(true);
  expect(poolTellPrefill(row)).toBe('Re pool pool-a: 40% will go unused at reset in 1 d 16 h, burn 0%/h vs 1%/h needed; lane is held. ');
  expect(poolNeedsTell({ ...row, projectedUnusedPct: null })).toBe(false);
  expect(poolNeedsTell({ ...row, wasteAlert: false })).toBe(false);
});

it('does not flag on-pace or unknown pools', () => {
  expect(poolNeedsTell(base)).toBe(false);
  expect(poolNeedsTell({ ...base, state: 'unknown', verdict: 'unknown', wasteRisk: 'unknown', usedPct: null, projectedUnusedPct: null })).toBe(false);
});

it('keeps missing readings unknown and caps the id on one line with a trailing space', () => {
  const row: PoolRow = { ...base, id: `pool-a\n\t${'x'.repeat(100)}`, verdict: 'slow down', usedPct: null, burnPctPerHour: null, burnTargetPctPerHour: null };
  const prefill = poolTellPrefill(row);
  expect(prefill).toBe(`Re pool pool-a ${'x'.repeat(73)}: runs dry early (unknown used, empty before reset, burn unknown vs unknown needed). `);
  expect(prefill).not.toMatch(/[\n\t]/);
  expect(prefill.endsWith(' ')).toBe(true);
});
