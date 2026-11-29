import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { OWN_PAIR_INVITE_TEXT, isOwnPairInvite } from '../src/core/fleet/inbox-channel-line.js';

describe('isOwnPairInvite', () => {
  it('matches the exact invite', () => {
    expect(isOwnPairInvite(OWN_PAIR_INVITE_TEXT)).toBe(true);
  });
  it('tolerates surrounding and internal whitespace', () => {
    expect(isOwnPairInvite('  Phantom:  reply YES\n to get fleet   updates here.\n')).toBe(true);
  });
  it('normalizes to NFC', () => {
    expect(isOwnPairInvite(OWN_PAIR_INVITE_TEXT.normalize('NFD'))).toBe(true);
  });
  it('is case-sensitive on the prefix', () => {
    expect(isOwnPairInvite('phantom: reply YES to get fleet updates here.')).toBe(false);
  });
  it('requires the trailing period', () => {
    expect(isOwnPairInvite('Phantom: reply YES to get fleet updates here')).toBe(false);
  });
  it('rejects replies and supersets', () => {
    expect(isOwnPairInvite('YES')).toBe(false);
    expect(isOwnPairInvite(`${OWN_PAIR_INVITE_TEXT} Thanks`)).toBe(false);
    expect(isOwnPairInvite(`ok. ${OWN_PAIR_INVITE_TEXT}`)).toBe(false);
  });
  it('rejects empty input', () => {
    expect(isOwnPairInvite('')).toBe(false);
    expect(isOwnPairInvite('   ')).toBe(false);
  });
  it('keeps inbox-channel-line.ts import-free (tier-1 closure)', () => {
    const text = readFileSync(new URL('../src/core/fleet/inbox-channel-line.ts', import.meta.url), 'utf8');
    expect(text.split('\n').some((l) => /^\s*import\s/.test(l))).toBe(false);
  });
});
