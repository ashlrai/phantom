import { expect, it } from 'vitest';
import { launchRepeatTellPrefill } from './launch-repeat-tell.js';

const row = (line: string, title = '') => ({ job: 'RQ-PHX-FAKEJOB1', line, title });

it('builds the prefill from a normal row', () => {
  expect(launchRepeatTellPrefill(row('RQ-PHX-FAKEJOB1: 4 starts on zai, 98 min, no PR came out'))).toBe(
    'Re job RQ-PHX-FAKEJOB1: relaunched with no merge (4 starts on zai, 98 min, no PR came out). ');
});

it('says details unknown when nothing follows the job label', () => {
  expect(launchRepeatTellPrefill(row('RQ-PHX-FAKEJOB1: '))).toContain('(details unknown)');
  expect(launchRepeatTellPrefill(row(''))).toContain('(details unknown)');
});

it('collapses whitespace', () => {
  expect(launchRepeatTellPrefill(row('RQ-PHX-FAKEJOB1:  4   starts\n on  zai'))).toContain('(4 starts on zai)');
});

it('caps the details at 160 characters', () => {
  const out = launchRepeatTellPrefill(row(`RQ-PHX-FAKEJOB1: ${'x'.repeat(400)}`));
  expect(out).toBe(`Re job RQ-PHX-FAKEJOB1: relaunched with no merge (${'x'.repeat(160)}). `);
});

it('never includes the title', () => {
  const out = launchRepeatTellPrefill(row('RQ-PHX-FAKEJOB1: 4 starts', 'Look in /fake/secret/path.log'));
  expect(out).not.toContain('/fake/secret');
  expect(out).not.toContain('Look in');
});
