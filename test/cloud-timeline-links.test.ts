import { describe, expect, it } from 'vitest';
import { httpsLink, isoOrNull } from '../src/core/cloud/timeline.js';

describe('httpsLink: only an https link to exactly the named host', () => {
  it('returns the normalised href with its label', () => {
    expect(httpsLink('https://github.com/ashlrai/phantom/pull/1', 'github.com', 'PR #1')).toEqual({
      href: 'https://github.com/ashlrai/phantom/pull/1',
      label: 'PR #1',
    });
    expect(httpsLink('https://claude.ai/code/session_x', 'claude.ai', 'Open session')?.href).toBe('https://claude.ai/code/session_x');
    expect(httpsLink('https://app.devin.ai/sessions/abc', 'app.devin.ai', 'Open')?.label).toBe('Open');
  });

  it('refuses other schemes, hosts, subdomains and lookalikes', () => {
    const refuse = (href: string | null | undefined, host: 'github.com' | 'claude.ai' = 'github.com') =>
      expect(httpsLink(href, host, 'x'), String(href)).toBeUndefined();
    refuse('http://github.com/a/b');
    refuse('javascript:alert(1)');
    refuse('https://evil.example/github.com');
    refuse('https://github.com.evil.example/a');
    refuse('https://gist.github.com/a');
    refuse('https://user@evil.example/', 'github.com');
    refuse('https://github.com/a', 'claude.ai');
    refuse('not a url');
    refuse('');
    refuse(null);
    refuse(undefined);
  });

  it('refuses an over-long href', () => {
    expect(httpsLink(`https://github.com/${'a'.repeat(2_048)}`, 'github.com', 'x')).toBeUndefined();
  });
});

describe('isoOrNull: timestamps normalise to UTC ISO or nothing', () => {
  it('normalises parseable stamps', () => {
    expect(isoOrNull('2026-12-01T10:00:00+02:00')).toBe('2026-12-01T08:00:00.000Z');
    expect(isoOrNull('2026-12-01T00:00:00Z')).toBe('2026-12-01T00:00:00.000Z');
  });

  it('returns null for missing or unparseable input', () => {
    expect(isoOrNull(null)).toBeNull();
    expect(isoOrNull(undefined)).toBeNull();
    expect(isoOrNull('')).toBeNull();
    expect(isoOrNull('yesterday-ish')).toBeNull();
    expect(isoOrNull(12 as unknown as string)).toBeNull();
  });
});
