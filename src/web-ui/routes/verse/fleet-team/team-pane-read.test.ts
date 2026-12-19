import { describe, expect, it } from 'vitest';
import { teamPaneReadState } from './team-pane-read.js';

const NOW = Date.parse('2026-12-19T12:00:00.000Z');
const base = { status: 'success', hasData: true, error: undefined, updatedAt: NOW - 60_000, nowMs: NOW };

describe('teamPaneReadState', () => {
  it('shows data with no note when the read is healthy', () => {
    expect(teamPaneReadState(base)).toEqual({ show: 'data', failureNote: null });
  });
  it('keeps data and notes the age when a refresh failed', () => {
    const state = teamPaneReadState({ ...base, status: 'error', error: new Error('503') });
    expect(state.show).toBe('data');
    expect(state.failureNote).toContain('Last refresh failed: 503');
    expect(state.failureNote).toContain('showing data from');
  });
  it.each([null, undefined, Number.NaN])('says older data when updatedAt is %s', updatedAt => {
    const state = teamPaneReadState({ ...base, status: 'error', error: new Error('x'), updatedAt });
    expect(state.failureNote).toBe('Last refresh failed: x · showing older data');
  });
  it('shows only the error when there is no data', () => {
    expect(teamPaneReadState({ ...base, status: 'error', hasData: false, error: new Error('boom') })).toEqual({ show: 'error-only', failureNote: 'boom' });
  });
  it('is loading without data or error', () => {
    expect(teamPaneReadState({ ...base, status: 'loading', hasData: false })).toEqual({ show: 'loading', failureNote: null });
  });
  it('truncates long messages with an ellipsis', () => {
    const note = teamPaneReadState({ ...base, status: 'error', hasData: false, error: new Error('a'.repeat(500)) }).failureNote!;
    expect(note).toHaveLength(200);
    expect(note.endsWith('…')).toBe(true);
  });
  it('falls back when reading the message throws', () => {
    const error = { get message(): string { throw new Error('nope'); }, toString() { throw new Error('nope'); } };
    expect(teamPaneReadState({ ...base, status: 'error', hasData: false, error }).failureNote).toBe('unknown error');
  });
});
