import { describe, it, expect } from 'vitest';
import { slackBridgeReadNote } from './slack-bridge-read.js';

const NOW = 1_000_000_000;
const err = new Error('boom https://x.example/secret');

describe('slackBridgeReadNote', () => {
  it('warns when the read failed with no data', () => {
    expect(slackBridgeReadNote({ status: 'error', error: err, hasData: false }, NOW))
      .toEqual({ tone: 'warn', text: 'Slack bridge status unreadable · retrying' });
  });
  it('shows the age when a refresh failed after a success', () => {
    const n = slackBridgeReadNote({ status: 'error', error: err, hasData: true, updatedAt: NOW - 180_000 }, NOW);
    expect(n?.tone).toBe('warn');
    expect(n?.text).toMatch(/^Slack bridge reading from .*3.* ago · last refresh failed$/);
  });
  it('never leaks the error message', () => {
    for (const hasData of [false, true]) {
      const n = slackBridgeReadNote({ status: 'error', error: err, hasData, updatedAt: NOW - 5000 }, NOW);
      expect(n?.text).not.toContain('boom');
      expect(n?.text).not.toContain('https');
    }
  });
  it('flags a stale success at 121 s', () => {
    expect(slackBridgeReadNote({ status: 'success', hasData: true, updatedAt: NOW - 121_000 }, NOW)?.tone).toBe('muted');
  });
  it('is quiet for a fresh success at 119 s', () => {
    expect(slackBridgeReadNote({ status: 'success', hasData: true, updatedAt: NOW - 119_000 }, NOW)).toBeNull();
  });
  it.each([null, undefined, NaN])('ignores updatedAt %s', (updatedAt) => {
    expect(slackBridgeReadNote({ status: 'success', hasData: true, updatedAt }, NOW)).toBeNull();
  });
  it('treats a future updatedAt as fresh', () => {
    expect(slackBridgeReadNote({ status: 'success', hasData: true, updatedAt: NOW + 60_000 }, NOW)).toBeNull();
  });
  it('is null while loading', () => {
    expect(slackBridgeReadNote({ status: 'loading', hasData: false }, NOW)).toBeNull();
  });
});
