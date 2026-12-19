import { describe, expect, it } from 'vitest';
import type { ComputerCard } from '../fleet-host/computers-model.js';
import { machinesReadState } from './machines-read.js';

const card = { name: 'mac-a', isSelf: true, stateCode: 'online', state: 'online', freeSlots: 2 } as unknown as ComputerCard;
const data = { computers: [card], reasons: [] };
const NOW = 1_000_000;

describe('machinesReadState', () => {
  it('keeps cached rows and notes the age when a refresh fails (seconds)', () => {
    const r = machinesReadState({ status: 'error', data, updatedAt: NOW - 30_000 }, NOW);
    expect(r.computers).toEqual([card]);
    expect(r.note).toBe('Last refresh failed, showing data from 30 s ago.');
  });
  it('reports minutes from 60 s up', () => {
    const r = machinesReadState({ status: 'error', data, updatedAt: NOW - 300_000 }, NOW);
    expect(r.note).toBe('Last refresh failed, showing data from 5 min ago.');
  });
  it('leaves the age out without a timestamp', () => {
    const r = machinesReadState({ status: 'error', data, updatedAt: null }, NOW);
    expect(r.note).toBe('Last refresh failed, showing the last reading.');
  });
  it('gives [] and no note when the first read fails', () => {
    expect(machinesReadState({ status: 'error' }, NOW)).toEqual({ computers: [], note: null });
    expect(machinesReadState({ status: 'error', data: null }, NOW)).toEqual({ computers: [], note: null });
  });
  it('passes rows through on success and loading', () => {
    expect(machinesReadState({ status: 'success', data }, NOW)).toEqual({ computers: [card], note: null });
    expect(machinesReadState({ status: 'loading' }, NOW)).toEqual({ computers: undefined, note: null });
  });
});
