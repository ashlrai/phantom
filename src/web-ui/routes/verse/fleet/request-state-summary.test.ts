import { describe, expect, it } from 'vitest';
import { summarizeRequestStates } from './request-state-summary.js';
import { unknownWorkChip, workStateChip, type WorkState, type WorkStateChip, type WorkTraceItem } from './work-trace-model.js';

const item = (state: WorkState, claimReceipt: string | null = null): WorkTraceItem =>
  ({ id: 'msg-fake-1', state, asOf: '2026-11-17T11:00:00.000Z', source: 's', missing: [], owner: null, claimReceipt, inbox: 'found', claims: 'available' });
const chip = (state: WorkState): WorkStateChip => workStateChip(item(state, state === 'ASSIGNED' ? 'claim-fake' : null));
const unknown = () => unknownWorkChip('fake reason');

describe('summarizeRequestStates', () => {
  it('returns null for an empty list', () => expect(summarizeRequestStates([])).toBeNull());
  it('orders needs-attention first and omits zero counts', () => {
    const s = summarizeRequestStates([chip('RECEIVED'), unknown(), chip('RECEIVED'), chip('BLOCKED'), chip('RECEIVED')]);
    expect(s).toEqual({ text: 'Your requests: 1 blocked · 3 received · 1 state unknown', tone: 'danger', total: 5 });
  });
  it('uses the full fixed order', () => {
    const all = [chip('VERIFIED'), unknown(), chip('RECEIVED'), chip('ASSIGNED'), chip('RUNNING'), chip('BLOCKED')];
    expect(summarizeRequestStates(all)?.text).toBe('Your requests: 1 blocked · 1 running · 1 assigned · 1 received · 1 verified · 1 state unknown');
  });
  it('tones: blocked beats unknown, unknown warns, all verified succeeds, otherwise neutral', () => {
    expect(summarizeRequestStates([chip('BLOCKED'), unknown()])?.tone).toBe('danger');
    expect(summarizeRequestStates([chip('VERIFIED'), unknown()])?.tone).toBe('warning');
    expect(summarizeRequestStates([chip('VERIFIED'), chip('VERIFIED')])?.tone).toBe('success');
    expect(summarizeRequestStates([chip('RECEIVED'), chip('RUNNING')])?.tone).toBe('neutral');
    expect(summarizeRequestStates([chip('VERIFIED'), chip('RECEIVED')])?.tone).toBe('neutral');
  });
  it('counts an unrecognised label as state unknown', () => {
    const s = summarizeRequestStates([{ label: 'WEIRD', tone: 'neutral', title: '' }]);
    expect(s).toEqual({ text: 'Your requests: 1 state unknown', tone: 'warning', total: 1 });
  });
  it('counts ASSIGNED without a claim receipt as state unknown, not assigned', () => {
    const s = summarizeRequestStates([workStateChip(item('ASSIGNED', null))]);
    expect(s?.text).toBe('Your requests: 1 state unknown');
    expect(s?.text).not.toContain('assigned');
  });
});
