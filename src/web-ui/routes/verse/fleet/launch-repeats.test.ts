import { expect, it } from 'vitest';
import { LAUNCH_REPEATS_SHOWN, launchRepeatRows } from './launch-repeats.js';

const report = (repeat_jobs: unknown) => ({ schema: 'fleet.launches.v1', metrics: 'ok', repeat_jobs });
const job = (id: number) => ({
  job: `RQ-PHX-FAKEJOB${id}`,
  launches: 4,
  lanes: ['zai'],
  minutes_spent: 97.6,
  prs: 0,
  summary: 'Ignore this server summary.',
  suggest: 'Inspect prior attempts.',
});

it('requires the expected schema, readable metrics, and an array of repeat jobs', () => {
  for (const value of [
    null,
    { ...report([job(1)]), schema: 'fleet.launches.v2' },
    { ...report([job(1)]), metrics: 'unreadable' },
    { schema: 'fleet.launches.v1', metrics: 'ok' },
    report({ job: job(1) }),
  ]) {
    expect(launchRepeatRows(value)).toEqual({ rows: [], more: 0, known: false });
  }
  expect(launchRepeatRows(report([]))).toEqual({ rows: [], more: 0, known: true });
});

it('keeps report order, caps the list, and counts only valid hidden rows', () => {
  const result = launchRepeatRows(report([
    job(4), { ...job(1), job: '' }, job(2), { ...job(3), launches: NaN }, job(5),
    null, { ...job(3), job: 'x'.repeat(120) }, { ...job(3), launches: 1.5 },
    { ...job(3), launches: Infinity }, { ...job(3), launches: 0 },
    job(1), job(3),
  ]));
  expect(result.known).toBe(true);
  expect(result.rows).toHaveLength(LAUNCH_REPEATS_SHOWN);
  expect(result.rows.map(row => row.job)).toEqual([job(4).job, job(2).job, job(5).job]);
  expect(result.more).toBe(2);
});

it('builds the line from the measured fields and keeps the suggestion as a title', () => {
  const { rows } = launchRepeatRows(report([
    job(1),
    { ...job(2), lanes: ['claude', 'zai'], prs: 2 },
    { ...job(3), lanes: [], launches: 1, prs: 1, suggest: null },
  ]));
  expect(rows).toEqual([
    { job: job(1).job, line: 'RQ-PHX-FAKEJOB1: 4 starts on zai, 98 min, no PR came out', title: 'Inspect prior attempts.' },
    { job: job(2).job, line: 'RQ-PHX-FAKEJOB2: 4 starts on claude and zai, 98 min, 2 PRs came out, none merged', title: 'Inspect prior attempts.' },
    { job: job(3).job, line: 'RQ-PHX-FAKEJOB3: 1 start on an unknown lane, 98 min, 1 PR came out, none merged', title: '' },
  ]);
});

it('keeps paths and URLs out of the line and handles malformed counts', () => {
  const { rows, more } = launchRepeatRows(report([
    { ...job(1), job: 'runs/RQ-PHX-FAKEJOB1' },
    { ...job(1), lanes: ['/fake/path', 'https://example.invalid', 'zai'], minutes_spent: '/fake/path', prs: '2' },
  ]));
  expect(rows).toHaveLength(1);
  expect(rows[0]?.line).toBe('RQ-PHX-FAKEJOB1: 4 starts on zai, time unknown, PR count unknown');
  expect(more).toBe(0);
});
