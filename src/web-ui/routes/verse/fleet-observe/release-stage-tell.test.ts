import { expect, it } from 'vitest';
import { releaseStageTellPrefill, stageNeedsTell } from './release-stage-tell.js';

it('flags blocked and failed stages and skips ok and unknown stages', () => {
  expect(stageNeedsTell({ state: 'blocked' })).toBe(true);
  expect(stageNeedsTell({ state: 'failed' })).toBe(true);
  expect(stageNeedsTell({ state: 'ok' })).toBe(false);
  expect(stageNeedsTell({ state: 'unknown' })).toBe(false);
});

it('builds one line with stage, detail, bottleneck, and a trailing space', () => {
  expect(releaseStageTellPrefill(
    { id: 'update_check', label: 'Update check', state: 'blocked', detail: 'Update check failed' },
    { reason: 'Feed unreachable' },
  )).toBe('Release pipeline: Update check is blocked. Update check failed. Bottleneck: Feed unreachable. ');
});

it('omits absent detail and bottleneck without printing undefined or null', () => {
  const bare = releaseStageTellPrefill({ id: 'sign', label: 'Sign', state: 'blocked' });
  expect(bare).toBe('Release pipeline: Sign is blocked. ');
  expect(bare).not.toMatch(/\b(?:undefined|null)\b/);

  const detailOnly = releaseStageTellPrefill(
    { id: 'sign', label: 'Sign', state: 'failed', detail: 'Notarization failed.' },
    null,
  );
  expect(detailOnly).toBe('Release pipeline: Sign is failed. Notarization failed. ');
  expect(detailOnly).not.toMatch(/\b(?:undefined|null)\b/);

  const bottleneckOnly = releaseStageTellPrefill(
    { id: 'sign', label: 'Sign', state: 'blocked', detail: null },
    { reason: 'Apple notary 503.' },
  );
  expect(bottleneckOnly).toBe('Release pipeline: Sign is blocked. Bottleneck: Apple notary 503. ');
  expect(bottleneckOnly).not.toMatch(/\b(?:undefined|null)\b/);
});

it('collapses whitespace, replaces em dashes, and falls back to stage id when label is blank', () => {
  expect(releaseStageTellPrefill(
    { id: 'release_gate', label: ' \t ', state: 'blocked', detail: 'CI\n failed — retry' },
    { reason: '  runner\tqueue —\n stalled  ' },
  )).toBe('Release pipeline: release_gate is blocked. CI failed - retry. Bottleneck: runner queue - stalled. ');
});

it('caps the prefill at 400 characters and preserves the trailing space', () => {
  const prefix = 'Release pipeline: Sign is blocked. ';
  const exact = releaseStageTellPrefill({ id: 'sign', label: 'Sign', state: 'blocked', detail: 'a'.repeat(400 - prefix.length - 2) });
  expect(exact.length).toBe(400);
  expect(exact.endsWith('. ')).toBe(true);

  const over = releaseStageTellPrefill(
    { id: 'sign', label: 'Sign', state: 'blocked', detail: 'a'.repeat(400) },
    { reason: 'b'.repeat(200) },
  );
  expect(over.length).toBeLessThanOrEqual(400);
  expect(over.endsWith('… ')).toBe(true);
  expect(over).not.toContain('\n');

  const emoji = releaseStageTellPrefill({ id: 'sign', label: 'Sign', state: 'blocked', detail: '😀'.repeat(250) });
  expect(emoji.length).toBeLessThanOrEqual(400);
  expect(emoji).toBe(`${prefix}${'😀'.repeat(181)}… `);
});
