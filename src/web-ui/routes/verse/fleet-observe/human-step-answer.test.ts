import { expect, it } from 'vitest';
import { humanStepAnswerLabel, humanStepAnswerPrefill } from './human-step-answer.js';

it('names the step and leaves exactly one trailing space for the reply', () => {
  expect(humanStepAnswerPrefill({ id: 'fake-42', label: 'decision Pick a sample' }))
    .toBe('Re human step fake-42 (decision Pick a sample): ');
});

it('collapses whitespace and replaces em dashes in the ID and label', () => {
  expect(humanStepAnswerPrefill({ id: '\n fake—42\t  step ', label: ' decision\r\nPick — a\tsample ' }))
    .toBe('Re human step fake-42 step (decision Pick - a sample): ');
});

it('caps the label at 160 code points including the ellipsis', () => {
  const boundary = `${'x'.repeat(157)}👍🏽`;
  expect(humanStepAnswerPrefill({ id: 'fake-42', label: `${boundary}x` }))
    .toBe(`Re human step fake-42 (${boundary}x): `);
  expect(humanStepAnswerPrefill({ id: 'fake-42', label: `${boundary}xx` }))
    .toBe(`Re human step fake-42 (${boundary}…): `);
});

it('omits a blank ID', () => {
  expect(humanStepAnswerPrefill({ id: ' \t ', label: 'approval Sample' }))
    .toBe('Re human step (approval Sample): ');
});

it('uses untitled for a blank label', () => {
  expect(humanStepAnswerPrefill({ id: 'fake-42', label: '\n ' }))
    .toBe('Re human step fake-42 (untitled): ');
});

it('uses the normalized label as the accessible name', () => {
  expect(humanStepAnswerLabel({ id: 'fake-42', label: '\tdecision  Pick —\n a sample ' }))
    .toBe('Answer human step decision Pick - a sample');
  expect(humanStepAnswerLabel({ id: 'fake-42', label: ' ' }))
    .toBe('Answer human step untitled');
});
