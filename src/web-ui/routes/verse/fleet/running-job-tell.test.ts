import { expect, it } from 'vitest';
import { runningJobTellPrefill } from './running-job-tell.js';

const base = { id: 'RQ-FAKE-ONE', lane: 'claude', repo: 'phantom', elapsed: 47 * 60 as number | 'unknown', lastLogWrite: '2026-01-02T03:04:05Z', lastLine: 'waiting on tests' };

it('writes the normal case with a trailing space', () => {
  const text = runningJobTellPrefill(base);
  expect(text).toBe('Re RQ-FAKE-ONE (claude, phantom): stuck, running 47m, last log write 2026-01-02T03:04:05Z. Last line: "waiting on tests". ');
  expect(text.endsWith(' ')).toBe(true);
});
it('says the running time is unknown', () => {
  expect(runningJobTellPrefill({ ...base, elapsed: 'unknown' })).toContain('stuck, running time unknown, last log');
});
it('leaves out the last line when empty or blank', () => {
  for (const lastLine of ['', '  \n\t ']) expect(runningJobTellPrefill({ ...base, lastLine })).toBe('Re RQ-FAKE-ONE (claude, phantom): stuck, running 47m, last log write 2026-01-02T03:04:05Z. ');
});
it('collapses newlines to single spaces', () => {
  expect(runningJobTellPrefill({ ...base, lastLine: 'a\nb\r\n\nc' })).toContain('Last line: "a b c".');
});
it('trims a 300-char last line to 120', () => {
  expect(runningJobTellPrefill({ ...base, lastLine: 'x'.repeat(300) })).toContain(`Last line: "${'x'.repeat(120)}". `);
});
