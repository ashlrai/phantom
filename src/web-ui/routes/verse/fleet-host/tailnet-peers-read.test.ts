import { describe, expect, it } from 'vitest';
import { tailnetPeersReadState } from './tailnet-peers-read.js';
import type { TailnetPeersView } from './tailnet-peers-model.js';

const view = { asOf: '2026-11-14T11:57:00Z', self: 'fake-self-0', peers: [], reasons: [], dropped: 0 } as unknown as TailnetPeersView;
const NOW = 1_000_000_000;

describe('tailnetPeersReadState', () => {
  it('passes a successful read through without a note', () => {
    expect(tailnetPeersReadState({ status: 'success', data: view, updatedAt: NOW }, NOW)).toEqual({ view, note: null });
    expect(tailnetPeersReadState({ status: 'loading' }, NOW)).toEqual({ view: null, note: null });
  });
  it('never returns a note for a non-error status', () => {
    for (const status of ['loading', 'success', 'idle', 'stale']) {
      expect(tailnetPeersReadState({ status, data: view, updatedAt: NOW - 90_000 }, NOW).note).toBeNull();
    }
  });
  it('keeps "unavailable" on a failed first read', () => {
    expect(tailnetPeersReadState({ status: 'error' }, NOW)).toEqual({ view: null, note: null });
    expect(tailnetPeersReadState({ status: 'error', data: null, updatedAt: NOW }, NOW)).toEqual({ view: null, note: null });
  });
  it('keeps cached peers with seconds wording', () => {
    expect(tailnetPeersReadState({ status: 'error', data: view, updatedAt: NOW - 45_000 }, NOW))
      .toEqual({ view, note: 'Last refresh failed, showing data from 45 s ago.' });
  });
  it('switches to minutes at 60 s', () => {
    expect(tailnetPeersReadState({ status: 'error', data: view, updatedAt: NOW - 60_000 }, NOW).note)
      .toBe('Last refresh failed, showing data from 1 min ago.');
    expect(tailnetPeersReadState({ status: 'error', data: view, updatedAt: NOW - 185_000 }, NOW).note)
      .toBe('Last refresh failed, showing data from 3 min ago.');
  });
  it('falls back when updatedAt is missing or not finite', () => {
    const note = 'Last refresh failed, showing the last reading.';
    expect(tailnetPeersReadState({ status: 'error', data: view }, NOW).note).toBe(note);
    expect(tailnetPeersReadState({ status: 'error', data: view, updatedAt: null }, NOW).note).toBe(note);
    expect(tailnetPeersReadState({ status: 'error', data: view, updatedAt: Number.NaN }, NOW).note).toBe(note);
  });
  it('clamps a future updatedAt to 0 s', () => {
    expect(tailnetPeersReadState({ status: 'error', data: view, updatedAt: NOW + 5_000 }, NOW).note)
      .toBe('Last refresh failed, showing data from 0 s ago.');
  });
});
