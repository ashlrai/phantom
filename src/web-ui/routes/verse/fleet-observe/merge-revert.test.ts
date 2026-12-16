import { expect, it } from 'vitest';
import { markReverts, revertCountText, revertTarget } from './merge-revert.js';
import type { ObserveMerge } from './observe-model.js';

const m = (repo: string, number: number, title: string): ObserveMerge =>
  ({ id: `${repo}#${number}`, repo, number, title, mergedAt: null, url: null });

it('parses revert titles', () => {
  expect(revertTarget('revert: bridge: RQ-X (auto)')).toBe('bridge: RQ-X');
  expect(revertTarget('  REVERT: feat: a (#12) ')).toBe('feat: a');
  expect(revertTarget('Revert "feat: a (#12)"')).toBe('feat: a');
  expect(revertTarget('bridge: RQ-X')).toBeNull();
  expect(revertTarget('revert:')).toBeNull();
});

it('pairs an original with its revert in the same repo only', () => {
  const rows = [m('fake/a', 3, 'revert: bridge: RQ-X (auto)'), m('fake/a', 2, 'bridge: RQ-X (#2)'), m('fake/b', 4, 'bridge: RQ-X'), m('fake/a', 1, 'other')];
  const input = structuredClone(rows);
  expect(markReverts(rows).map((r) => r.revert)).toEqual(['revert', 'reverted', null, null]);
  expect(rows).toEqual(input);
});

it('counts reverted rows and orphan reverts', () => {
  expect(revertCountText(markReverts([m('fake/a', 1, 'plain')]))).toBeNull();
  expect(revertCountText(markReverts([m('fake/a', 2, 'revert: x'), m('fake/a', 1, 'x')]))).toBe('1 reverted');
  expect(revertCountText(markReverts([m('fake/a', 2, 'revert: x'), m('fake/a', 1, 'x'), m('fake/a', 4, 'revert: y')]))).toBe('2 reverted');
  expect(revertCountText(markReverts([m('fake/a', 4, 'revert: y')]))).toBe('1 reverted');
});
