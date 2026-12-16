import { describe, expect, it } from 'vitest';
import { updateNeedsTell, updateTellPrefill } from './update-tell.js';

const base = { phase: null, version: null, reason: null, appVersion: '3.31.4', lastApply: null };

describe('updateNeedsTell', () => {
  it('is true for failed and held phases', () => {
    expect(updateNeedsTell({ phase: 'failed', lastApply: null })).toBe(true);
    expect(updateNeedsTell({ phase: 'adoption-held', lastApply: null })).toBe(true);
  });
  it('is true for refused and failed last applies', () => {
    expect(updateNeedsTell({ phase: 'current', lastApply: { outcome: 'refused' } })).toBe(true);
    expect(updateNeedsTell({ phase: null, lastApply: { outcome: 'failed' } })).toBe(true);
  });
  it('is false otherwise', () => {
    expect(updateNeedsTell({ phase: 'current', lastApply: null })).toBe(false);
    expect(updateNeedsTell({ phase: 'idle', lastApply: { outcome: 'updated' } })).toBe(false);
    expect(updateNeedsTell({ phase: null, lastApply: null })).toBe(false);
  });
});

describe('updateTellPrefill', () => {
  it('builds the failed line', () => {
    expect(updateTellPrefill({ ...base, phase: 'failed', version: '3.31.5', reason: 'signature check failed' }))
      .toBe('Phantom self-update failed: signature check failed. Running 3.31.4, target 3.31.5. ');
  });
  it('builds the held line', () => {
    expect(updateTellPrefill({ ...base, phase: 'adoption-held', reason: 'fleet not idle' }))
      .toBe('Phantom self-update held: fleet not idle. Running 3.31.4. ');
  });
  it('builds the last-apply line', () => {
    expect(updateTellPrefill({ ...base, phase: 'current', lastApply: { outcome: 'refused', reason: 'local changes block the update' } }))
      .toBe('Phantom self-update refused (last apply): local changes block the update. Running 3.31.4. ');
  });
  it('omits a missing reason and version', () => {
    expect(updateTellPrefill({ ...base, phase: 'failed' })).toBe('Phantom self-update failed. Running 3.31.4. ');
  });
  it('redacts home paths, dashes and whitespace', () => {
    const out = updateTellPrefill({ ...base, phase: 'failed', reason: 'cannot write /Users/fake-user/app/x —\n denied; also /home/other/y' });
    expect(out).toBe('Phantom self-update failed: cannot write ~/app/x - denied; also ~/y. Running 3.31.4. ');
    expect(out).not.toMatch(/fake-user|other/);
  });
  it('caps at 400 chars with an ellipsis', () => {
    const out = updateTellPrefill({ ...base, phase: 'failed', reason: 'x'.repeat(1000) });
    expect(out.length).toBeLessThanOrEqual(400);
    expect(out.endsWith('… ')).toBe(true);
  });
});
