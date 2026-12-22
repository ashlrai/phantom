/**
 * `phm comms thread` and `phm fleet owner-history` share one slice-flag
 * grammar. These cases pin what a user can type and what they are told when
 * it is wrong, so the live read and the archive read cannot drift apart.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseOwnerThreadFilterArgs } from '../src/cli/comms-owner-thread.js';

const NOW = Date.parse('2026-12-21T12:00:00.000Z');

describe('parseOwnerThreadFilterArgs', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
  afterEach(() => { vi.useRealTimers(); });

  it('answers no filter at all when no slice flag is given', () => {
    expect(parseOwnerThreadFilterArgs([])).toEqual({});
    expect(parseOwnerThreadFilterArgs(['--json', '--limit', '5'])).toEqual({});
  });

  it('accepts every owner channel and names the choices for anything else', () => {
    for (const channel of ['desktop', 'telegram', 'email', 'imessage', 'slack']) {
      expect(parseOwnerThreadFilterArgs(['--channel', channel])).toEqual({ filter: { channel } });
    }
    const bad = parseOwnerThreadFilterArgs(['--channel', 'fax']);
    expect(bad.filter).toBeUndefined();
    expect(bad.error).toBe('--channel takes one of desktop, telegram, email, imessage, slack.');
    expect(parseOwnerThreadFilterArgs(['--channel']).error).toContain('--channel takes one of');
  });

  it('accepts only inbound or outbound for --direction', () => {
    expect(parseOwnerThreadFilterArgs(['--direction', 'inbound'])).toEqual({ filter: { direction: 'inbound' } });
    expect(parseOwnerThreadFilterArgs(['--direction', 'outbound'])).toEqual({ filter: { direction: 'outbound' } });
    expect(parseOwnerThreadFilterArgs(['--direction', 'sideways']).error).toBe('--direction takes inbound or outbound.');
    expect(parseOwnerThreadFilterArgs(['--direction']).error).toBe('--direction takes inbound or outbound.');
  });

  it('turns --since and --before-at into epoch milliseconds', () => {
    expect(parseOwnerThreadFilterArgs(['--since', '2h']).filter).toEqual({ since: NOW - 2 * 3_600_000 });
    expect(parseOwnerThreadFilterArgs(['--since', '15m']).filter).toEqual({ since: NOW - 15 * 60_000 });
    expect(parseOwnerThreadFilterArgs(['--since', '1d']).filter).toEqual({ since: NOW - 86_400_000 });
    expect(parseOwnerThreadFilterArgs(['--since', '1700000000000']).filter).toEqual({ since: 1_700_000_000_000 });
    expect(parseOwnerThreadFilterArgs(['--before-at', '2026-12-01T00:00:00Z']).filter)
      .toEqual({ beforeAt: Date.parse('2026-12-01T00:00:00Z') });
  });

  it('refuses a time it cannot read, naming the accepted spellings', () => {
    expect(parseOwnerThreadFilterArgs(['--since', 'yesterday']).error)
      .toBe('--since takes 15m, 2h, 1d, epoch ms or an ISO time.');
    expect(parseOwnerThreadFilterArgs(['--since', '0h']).error).toContain('--since takes');
    expect(parseOwnerThreadFilterArgs(['--since']).error).toContain('--since takes');
    expect(parseOwnerThreadFilterArgs(['--before-at', 'soon']).error)
      .toBe('--before-at takes 15m, 2h, 1d, epoch ms or an ISO time.');
    expect(parseOwnerThreadFilterArgs(['--before-at']).error).toContain('--before-at takes');
  });

  it('bounds --contains and refuses a missing, blank or flag-looking needle', () => {
    expect(parseOwnerThreadFilterArgs(['--contains', 'release is green']).filter).toEqual({ contains: 'release is green' });
    expect(parseOwnerThreadFilterArgs(['--contains', 'x'.repeat(512)]).filter?.contains).toHaveLength(512);
    for (const args of [['--contains'], ['--contains', '   '], ['--contains', '--json'], ['--contains', 'x'.repeat(513)]]) {
      const out = parseOwnerThreadFilterArgs(args);
      expect(out.filter).toBeUndefined();
      expect(out.error).toBe('--contains takes a non-empty search text of at most 512 characters.');
    }
  });

  it('accepts a message key for --reply-to and refuses anything outside the key grammar', () => {
    expect(parseOwnerThreadFilterArgs(['--reply-to', 'owner:abc-12345']).filter).toEqual({ replyTo: 'owner:abc-12345' });
    for (const args of [['--reply-to'], ['--reply-to', '--json'], ['--reply-to', 'short'], ['--reply-to', 'has space inside'],
      ['--reply-to', 'k'.repeat(81)]]) {
      expect(parseOwnerThreadFilterArgs(args).error).toBe('--reply-to takes an owner-thread message key.');
    }
    expect(parseOwnerThreadFilterArgs(['--reply-to', 'k'.repeat(80)]).filter?.replyTo).toHaveLength(80);
  });

  it('combines every slice flag and ignores flags it does not own', () => {
    const out = parseOwnerThreadFilterArgs(['--json', '--channel', 'slack', '--direction', 'inbound', '--since', '1h',
      '--before-at', '1700000000000', '--contains', 'ship', '--reply-to', 'owner:abc-12345', '--limit', '3']);
    expect(out).toEqual({ filter: {
      channel: 'slack', direction: 'inbound', since: NOW - 3_600_000, beforeAt: 1_700_000_000_000,
      contains: 'ship', replyTo: 'owner:abc-12345',
    } });
  });

  it('resolves a repeated flag to its first occurrence and reports the first bad flag in grammar order', () => {
    expect(parseOwnerThreadFilterArgs(['--channel', 'email', '--channel', 'slack']).filter).toEqual({ channel: 'email' });
    expect(parseOwnerThreadFilterArgs(['--direction', 'bogus', '--channel', 'bogus']).error).toContain('--channel takes');
  });
});
