import { describe, expect, it } from 'vitest';
import { MAX_RQ, MAX_TITLE, validEvidenceArgs, validRepo } from '../src/core/intent/schema.js';

describe('validRepo', () => {
  it('accepts owner/name pairs and nothing else', () => {
    expect(validRepo('ashlrai/phantom')).toBe(true);
    expect(validRepo('a_b.c-d/e.f_g-h')).toBe(true);
    for (const bad of ['', 'phantom', 'a/b/c', '/b', 'a/', 'a b/c', 'a/b\n', 'a/b?x', 'a:b/c', 'https://github.com/a/b']) {
      expect(validRepo(bad), JSON.stringify(bad)).toBe(false);
    }
  });
});

describe('validEvidenceArgs intent_link', () => {
  const link = { repo: 'ashlrai/phantom', number: 12, title: 'Ship it' };

  it('accepts the required fields and every optional field', () => {
    expect(validEvidenceArgs('intent_link', link)).toBe(true);
    expect(validEvidenceArgs('intent_link', {
      ...link, branch: 'feat/x', url: 'https://github.com/ashlrai/phantom/pull/12', at: '2026-12-21T10:00:00Z',
    })).toBe(true);
  });

  it('rejects non-objects, unknown keys and missing required fields', () => {
    for (const bad of [null, undefined, 'x', 7, [], [link]]) expect(validEvidenceArgs('intent_link', bad)).toBe(false);
    expect(validEvidenceArgs('intent_link', { ...link, extra: 1 })).toBe(false);
    expect(validEvidenceArgs('intent_link', { ...link, notes: 'x' })).toBe(false);
    for (const key of ['repo', 'number', 'title'] as const) {
      const partial: Record<string, unknown> = { ...link };
      delete partial[key];
      expect(validEvidenceArgs('intent_link', partial), key).toBe(false);
    }
  });

  it('requires a real owner/name repo and a positive safe-integer PR number', () => {
    expect(validEvidenceArgs('intent_link', { ...link, repo: 'phantom' })).toBe(false);
    for (const number of [0, -1, 1.5, '12', Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(validEvidenceArgs('intent_link', { ...link, number }), String(number)).toBe(false);
    }
    expect(validEvidenceArgs('intent_link', { ...link, number: Number.MAX_SAFE_INTEGER })).toBe(true);
  });

  it('bounds text and refuses blank strings', () => {
    expect(validEvidenceArgs('intent_link', { ...link, title: 'x'.repeat(MAX_TITLE) })).toBe(true);
    expect(validEvidenceArgs('intent_link', { ...link, title: 'x'.repeat(MAX_TITLE + 1) })).toBe(false);
    expect(validEvidenceArgs('intent_link', { ...link, title: '   ' })).toBe(false);
    expect(validEvidenceArgs('intent_link', { ...link, branch: '' })).toBe(false);
    expect(validEvidenceArgs('intent_link', { ...link, url: 'u'.repeat(2049) })).toBe(false);
  });

  it('accepts only ISO timestamps with a zone for `at`', () => {
    for (const at of ['2026-12-21T10:00:00Z', '2026-12-21T10:00:00.123+02:00', '2026-12-21T10:00:00-05:00']) {
      expect(validEvidenceArgs('intent_link', { ...link, at }), at).toBe(true);
    }
    for (const at of ['2026-12-21', '2026-12-21T10:00:00', 'yesterday', '2026-13-45T10:00:00Z', 5, '']) {
      expect(validEvidenceArgs('intent_link', { ...link, at }), String(at)).toBe(false);
    }
  });
});

describe('validEvidenceArgs intent_ship', () => {
  it('needs a release plus notes or RQ keys', () => {
    expect(validEvidenceArgs('intent_ship', { release: 'v1.2.3' })).toBe(false);
    expect(validEvidenceArgs('intent_ship', { release: 'v1.2.3', notes: 'fixes' })).toBe(true);
    expect(validEvidenceArgs('intent_ship', { release: 'v1.2.3', rq: ['RQ-INTENT-LEDGER-1'] })).toBe(true);
    expect(validEvidenceArgs('intent_ship', { notes: 'fixes' })).toBe(false);
    expect(validEvidenceArgs('intent_ship', { release: ' ', notes: 'fixes' })).toBe(false);
    expect(validEvidenceArgs('intent_ship', { release: 'v1', notes: '' })).toBe(false);
  });

  it('validates RQ key shape and count', () => {
    const release = 'v1.2.3';
    expect(validEvidenceArgs('intent_ship', { release, rq: ['rq-lower-1'] })).toBe(true);
    expect(validEvidenceArgs('intent_ship', { release, rq: [] })).toBe(false);
    expect(validEvidenceArgs('intent_ship', { release, rq: ['not-a-key'] })).toBe(false);
    expect(validEvidenceArgs('intent_ship', { release, rq: [7] })).toBe(false);
    expect(validEvidenceArgs('intent_ship', { release, rq: 'RQ-A-1' })).toBe(false);
    const many = Array.from({ length: MAX_RQ + 1 }, (_, i) => `RQ-A-${i}`);
    expect(validEvidenceArgs('intent_ship', { release, rq: many.slice(0, MAX_RQ) })).toBe(true);
    expect(validEvidenceArgs('intent_ship', { release, rq: many })).toBe(false);
  });

  it('rejects keys that belong to intent_link', () => {
    expect(validEvidenceArgs('intent_ship', { release: 'v1', notes: 'n', repo: 'a/b' })).toBe(false);
  });
});
