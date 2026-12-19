import { describe, expect, it } from 'vitest';
import { journalReadState, keptRuns } from './journal-read-state.js';

const NOW = Date.parse('2026-01-01T12:10:00Z');
const base = { status: 'error', hasData: true, dataIsNull: false, error: new Error('HTTP 500'), updatedAt: Date.parse('2026-01-01T12:05:00Z'), nowMs: NOW };

describe('journalReadState', () => {
  it('keeps data on error and reports the age', () => {
    expect(journalReadState(base)).toEqual({ show: 'data', failureNote: 'Last refresh failed: HTTP 500 · showing data from 5m' });
  });
  it('shows only the error when there is no data', () => {
    expect(journalReadState({ ...base, hasData: false })).toEqual({ show: 'error-only', failureNote: 'HTTP 500' });
    expect(journalReadState({ ...base, hasData: false, error: 'plain' }).failureNote).toBe('plain');
  });
  it('falls back to "showing older data" without a usable updatedAt', () => {
    expect(journalReadState({ ...base, updatedAt: undefined }).failureNote).toMatch(/showing older data$/);
    expect(journalReadState({ ...base, updatedAt: Number.NaN }).failureNote).toMatch(/showing older data$/);
    expect(journalReadState({ ...base, updatedAt: 8.64e15 + 1 }).failureNote).toMatch(/showing older data$/);
  });
  it('caps long messages at 200 characters', () => {
    const note = journalReadState({ ...base, hasData: false, error: new Error('x'.repeat(500)) }).failureNote!;
    expect(note).toHaveLength(200);
    expect(note.endsWith('…')).toBe(true);
  });
  it('never throws on odd error values', () => {
    for (const error of [Symbol('s'), null, undefined, { a: 1 }, Object.create(null)]) {
      expect(() => journalReadState({ ...base, error })).not.toThrow();
      expect(() => journalReadState({ ...base, hasData: false, error })).not.toThrow();
    }
  });
  it('covers not-landed, healthy data and loading', () => {
    expect(journalReadState({ ...base, status: 'success', hasData: false, dataIsNull: true })).toEqual({ show: 'not-landed', failureNote: null });
    expect(journalReadState({ ...base, status: 'success' })).toEqual({ show: 'data', failureNote: null });
    expect(journalReadState({ ...base, status: 'loading', hasData: false })).toEqual({ show: 'loading', failureNote: null });
  });
});

describe('keptRuns', () => {
  it('keeps data even on error and returns null without it', () => {
    expect(keptRuns('error', [1])).toEqual([1]);
    expect(keptRuns('success', [1])).toEqual([1]);
    expect(keptRuns('error', undefined)).toBeNull();
  });
});
