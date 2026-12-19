import { expect, it } from 'vitest';
import { mergeMarkLabel, mergeRevertMarks } from './merge-revert-marks.js';

it('marks revert prefix titles with the matching original and labels both sides', () => {
  const marks = mergeRevertMarks([
    { repo: 'ashlrai/phantom', number: 14654, title: 'bridge: RQ-PHX-OUTCOMESATTENTIONC1522' },
    { repo: 'ashlrai/phantom', number: 14655, title: 'revert: bridge: RQ-PHX-OUTCOMESATTENTIONC1522 (auto)' },
  ]);

  expect(marks.get('ashlrai/phantom#14654')).toEqual({ kind: 'reverted', other: 14655 });
  expect(marks.get('ashlrai/phantom#14655')).toEqual({ kind: 'revert', other: 14654 });
  expect(mergeMarkLabel(marks.get('ashlrai/phantom#14654')!)).toBe('Reverted by #14655');
  expect(mergeMarkLabel(marks.get('ashlrai/phantom#14655')!)).toBe('Revert of #14654');
});

it('marks GitHub default Revert titles', () => {
  const marks = mergeRevertMarks([
    { repo: 'ashlrai/phantom', number: 42, title: 'Stabilize worker poll loop' },
    { repo: 'ashlrai/phantom', number: 43, title: 'Revert "Stabilize worker poll loop"' },
  ]);

  expect(marks.get('ashlrai/phantom#42')).toEqual({ kind: 'reverted', other: 43 });
  expect(marks.get('ashlrai/phantom#43')).toEqual({ kind: 'revert', other: 42 });
});

it('does not match identical titles across repositories', () => {
  const marks = mergeRevertMarks([
    { repo: 'ashlrai/phantom', number: 10, title: 'Shared title' },
    { repo: 'acme/other', number: 11, title: 'revert: Shared title' },
  ]);

  expect(marks.get('ashlrai/phantom#10')).toBeUndefined();
  expect(marks.get('acme/other#11')).toEqual({ kind: 'revert', other: null });
  expect(mergeMarkLabel(marks.get('acme/other#11')!)).toBe('Revert');
});

it('keeps a revert mark when the original is not present', () => {
  const marks = mergeRevertMarks([
    { repo: 'ashlrai/phantom', number: 200, title: 'revert: Missing original (auto)' },
  ]);

  expect(marks.get('ashlrai/phantom#200')).toEqual({ kind: 'revert', other: null });
});

it('matches duplicate titles to the highest lower-numbered original', () => {
  const marks = mergeRevertMarks([
    { repo: 'ashlrai/phantom', number: 7, title: 'Duplicate title' },
    { repo: 'ashlrai/phantom', number: 9, title: 'Duplicate title' },
    { repo: 'ashlrai/phantom', number: 12, title: 'revert: Duplicate title' },
  ]);

  expect(marks.get('ashlrai/phantom#7')).toBeUndefined();
  expect(marks.get('ashlrai/phantom#9')).toEqual({ kind: 'reverted', other: 12 });
  expect(marks.get('ashlrai/phantom#12')).toEqual({ kind: 'revert', other: 9 });
});

it('skips malformed items without throwing', () => {
  expect(() => mergeRevertMarks([
    { repo: 'ashlrai/phantom', number: 300, title: 'Safe original' },
    { repo: 'ashlrai/phantom', number: Number.MAX_SAFE_INTEGER + 1, title: 'revert: Safe original' },
    { repo: 'ashlrai/phantom', number: 301, title: 123 as never },
    { repo: 'ashlrai/phantom', number: NaN, title: 'revert: Safe original' } as never,
  ])).not.toThrow();

  const marks = mergeRevertMarks([
    { repo: 'ashlrai/phantom', number: 300, title: 'Safe original' },
    { repo: 'ashlrai/phantom', number: Number.MAX_SAFE_INTEGER + 1, title: 'revert: Safe original' },
    { repo: 'ashlrai/phantom', number: 301, title: 123 as never },
    { repo: 'ashlrai/phantom', number: NaN, title: 'revert: Safe original' } as never,
  ]);

  expect(marks.size).toBe(0);
});
