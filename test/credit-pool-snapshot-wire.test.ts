import { describe, expect, it } from 'vitest';
import { normalizeCreditIdentitySnapshots, normalizeInvalidatedAccountIds } from '../src/core/resources/credit-pool-snapshot.js';

const hex = (c: string) => c.repeat(64);
const witness = (over: Record<string, unknown> = {}) => ({
  provider: 'codex', accountId: 'acct-1', accountDigest: hex('a'), profileDigest: hex('b'), generation: 1,
  observedAt: '2026-12-18T10:00:00.000Z', expiresAt: '2026-12-18T10:00:30.000Z', source: 'native-account-checked', ...over,
});
const snap = (w = witness(), localEpoch: unknown = null) => ({ witness: w, localEpoch });

describe('normalizeCreditIdentitySnapshots', () => {
  it('accepts a dense list and returns structural copies', () => {
    const input = [snap(), snap(witness({ accountId: 'acct-2' }), { profileDigest: hex('c'), epochDigest: hex('d') })];
    const out = normalizeCreditIdentitySnapshots(input);
    expect(out).toEqual(input);
    expect(out[0]).not.toBe(input[0]);
  });

  it.each([
    ['non-array', {}],
    ['sparse array', Object.assign(new Array(2), { 1: snap() })],
    ['duplicate account', [snap(), snap()]],
    ['extra snapshot key', [{ ...snap(), extra: 1 }]],
    ['unknown provider', [snap(witness({ provider: 'gemini' }))]],
    ['bad account id', [snap(witness({ accountId: '../etc' }))]],
    ['short digest', [snap(witness({ accountDigest: 'abc' }))]],
    ['zero generation', [snap(witness({ generation: 0 }))]],
    ['non-canonical time', [snap(witness({ observedAt: '2026-12-18T10:00:00Z' }))]],
    ['expiry before observation', [snap(witness({ expiresAt: '2026-12-18T09:00:00.000Z' }))]],
    ['lease over 60s', [snap(witness({ expiresAt: '2026-12-18T10:02:00.000Z' }))]],
    ['wrong source', [snap(witness({ source: 'guess' }))]],
    ['extra witness key', [snap(witness({ token: 'x' }))]],
    ['epoch missing epochDigest', [snap(witness(), { profileDigest: hex('c') })]],
    ['epoch with unknown key', [snap(witness(), { profileDigest: hex('c'), epochDigest: hex('d'), z: hex('e') })]],
  ])('rejects %s with one generic message', (_name, input) => {
    expect(() => normalizeCreditIdentitySnapshots(input)).toThrow('Invalid credit identity snapshot');
  });

  it('rejects getters so a caller cannot run code during validation', () => {
    const w = witness();
    Object.defineProperty(w, 'accountId', { get: () => 'acct-1', enumerable: true });
    expect(() => normalizeCreditIdentitySnapshots([snap(w)])).toThrow('Invalid credit identity snapshot');
  });

  it('accepts an expired witness: the original shape is what is validated', () => {
    expect(() => normalizeCreditIdentitySnapshots([snap(witness({ observedAt: '2020-01-01T00:00:00.000Z', expiresAt: '2020-01-01T00:00:10.000Z' }))])).not.toThrow();
  });
});

describe('normalizeInvalidatedAccountIds', () => {
  it('returns the ids in order', () => {
    expect(normalizeInvalidatedAccountIds(['a1', 'b_2'])).toEqual(['a1', 'b_2']);
    expect(normalizeInvalidatedAccountIds([])).toEqual([]);
  });

  it.each([
    ['non-array', 'a1'],
    ['sparse', Object.assign(new Array(2), { 1: 'a1' })],
    ['duplicate', ['a1', 'a1']],
    ['uppercase', ['A1']],
    ['leading dash', ['-a']],
    ['non-string', [1]],
    ['too long', ['a'.repeat(65)]],
  ])('rejects %s', (_name, input) => {
    expect(() => normalizeInvalidatedAccountIds(input)).toThrow('Invalid credit identity tombstones');
  });
});
