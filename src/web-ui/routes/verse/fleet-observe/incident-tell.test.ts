import { expect, it } from 'vitest';
import { incidentTellPrefill } from './incident-tell.js';

it('prefills a stuck job with its job and lane', () => {
  expect(incidentTellPrefill({ kind: 'stuck', job: 'RQ-X', lane: 'codex-personal', text: 'Running for three hours' }))
    .toBe('Re RQ-X (codex-personal) looks stuck: Running for three hours. ');
});

it('uses the lane when the stuck incident has no job', () => {
  expect(incidentTellPrefill({ kind: 'stuck', job: null, lane: 'codex-personal', text: 'No progress' }))
    .toBe('Lane codex-personal: No progress. ');
});

it('describes additional stuck sessions when there is no specific lane', () => {
  expect(incidentTellPrefill({ kind: 'stuck', job: null, lane: '', text: '+2 more stuck sessions' }))
    .toBe('Stuck sessions: +2 more stuck sessions. ');
});

it('collapses whitespace and removes em dashes from held incident text', () => {
  expect(incidentTellPrefill({ kind: 'held', text: '  codex-personal\t held —\n  quota.  ' }))
    .toBe('Held lane: codex-personal held - quota. ');
});

it('includes the CI run URL when present', () => {
  expect(incidentTellPrefill({ kind: 'ci', text: 'CI failed', url: 'https://github.com/example/repo/actions/runs/123' }))
    .toBe('CI incident: CI failed https://github.com/example/repo/actions/runs/123. ');
});

it('omits a null URL', () => {
  expect(incidentTellPrefill({ kind: 'ci', text: 'CI failed', url: null }))
    .toBe('CI incident: CI failed. ');
});

it('caps the incident text at 200 characters including the ellipsis and leaves a trailing space', () => {
  expect(incidentTellPrefill({ kind: 'held', text: 'x'.repeat(200) })).toBe(`Held lane: ${'x'.repeat(200)}. `);
  expect(incidentTellPrefill({ kind: 'held', text: 'x'.repeat(201) })).toBe(`Held lane: ${'x'.repeat(199)}… `);
});

it('returns a nonempty prefill when text is blank', () => {
  expect(incidentTellPrefill({ kind: 'held', text: ' \n\t ' })).toBe('Held lane: Details unavailable. ');
});
