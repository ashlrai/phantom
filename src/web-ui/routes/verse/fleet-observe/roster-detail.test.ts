import { expect, it } from 'vitest';
import type { SessionDetail } from '../../../../core/observe/types.js';
import { rosterDetailText, rosterTellPrefill } from './roster-detail.js';

const detail: SessionDetail = {
  schema: 'observe.human.v1', state: 'live', reason: 'Fake reason.', sessionId: 'sess-fake-a',
  provider: 'fake-provider', task: 'fake-task', status: 'running', transcript: '/fake/transcript-a.jsonl',
};

it('formats the roster detail in one line', () => {
  expect(rosterDetailText({ ...detail, reason: ' Fake\n  reason.\t' }))
    .toBe('sess-fake-a: live. Fake reason. Transcript: /fake/transcript-a.jsonl.');
});

it('describes missing reason and transcript in the detail', () => {
  expect(rosterDetailText({ ...detail, state: 'unknown', reason: null, transcript: null }))
    .toBe('sess-fake-a: unknown. No reason given. Transcript: unknown.');
});

it('normalizes the handoff text and keeps the transcript local', () => {
  const prefill = rosterTellPrefill({ ...detail, task: ' fake\n task ', reason: 'Waiting\t —\n for work.' });
  expect(prefill).toBe('Re session sess-fake-a (fake-provider, task fake task): live. Waiting - for work. ');
  expect(prefill).not.toContain(detail.transcript);
  expect(rosterTellPrefill({ ...detail, reason: `See ${detail.transcript}.` }))
    .toBe('Re session sess-fake-a (fake-provider, task fake-task): live. See [transcript]. ');
});

it('fills in missing provider, task and reason in the handoff', () => {
  expect(rosterTellPrefill({ ...detail, provider: null, task: null, reason: null }))
    .toBe('Re session sess-fake-a (unknown, task unknown): live. No reason given. ');
});

it('caps the handoff body at 200 code points including the ellipsis', () => {
  const prefill = rosterTellPrefill({ ...detail, reason: '😀'.repeat(500) });
  expect(prefill).toBe(`Re session sess-fake-a (fake-provider, task fake-task): live. ${'😀'.repeat(193)}… `);
});
