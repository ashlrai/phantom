import { expect, it } from 'vitest';
import { releaseReadState } from './release-read.js';

const NOW = Date.parse('2026-11-17T12:30:00Z');
const data = { release: { autorun: { log: 'LOG' }, latestPublishedTag: 'v1' } };
const base = { error: new Error('offline'), updatedAt: NOW - 120_000, nowMs: NOW };

it('keeps cached data and log on error', () => {
  const s = releaseReadState({ ...base, status: 'error', data });
  expect(s.release).toBe(data.release);
  expect(s.log).toBe('LOG');
  expect(s.failureNote).toMatch(/^Last refresh failed: offline · showing data from .+/);
});
it('error without data', () => {
  expect(releaseReadState({ ...base, status: 'error', data: undefined })).toEqual({ release: undefined, failureNote: null, log: 'Log unavailable: release status could not be fetched.' });
});
it('loading and idle', () => {
  for (const status of ['idle', 'loading']) expect(releaseReadState({ ...base, status, data: undefined }).log).toBe('Loading release log…');
});
it('missing log', () => {
  const s = releaseReadState({ ...base, status: 'success', data: { release: { autorun: {} } } });
  expect(s.log).toBe('Log unknown: no local log was recorded.');
  expect(s.failureNote).toBeNull();
  expect(releaseReadState({ ...base, status: 'success', data: {} }).log).toBe('Log unknown: no local log was recorded.');
});
it('non-finite or missing updatedAt', () => {
  for (const updatedAt of [undefined, NaN, Infinity]) expect(releaseReadState({ ...base, updatedAt, status: 'error', data }).failureNote).toBe('Last refresh failed: offline · showing older data');
});
it('caps long messages', () => {
  const note = releaseReadState({ ...base, error: new Error('x'.repeat(500)), status: 'error', data }).failureNote!;
  expect(note).toContain('x'.repeat(199) + '…');
  expect(note).not.toContain('x'.repeat(200));
});
it('survives a throwing message getter', () => {
  const error = { get message(): string { throw new Error('boom'); }, toString() { throw new Error('boom'); } };
  expect(releaseReadState({ ...base, error, status: 'error', data }).failureNote).toContain('Last refresh failed: unknown error');
});
