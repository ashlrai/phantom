/**
 * Fleet custody trust roots: every Mac that signs grants is compiled in, and a
 * grant drafted on a Mac names that Mac's own helper key, not the first root.
 */
import { describe, expect, it } from 'vitest';
import { standingTrustRootKeys } from '../src/core/authority/standing-grant.js';
import { STANDING_GRANT_TRUST_ROOTS } from '../src/core/authority/trust-roots.js';
import { AuthorityDraftError, signingRootFor } from '../src/core/verse/authority-api.js';

const MAIN = 'se-p256-9c1330e3bd72cf3e';
const AIR = 'se-p256-aa91f3c8c652a029';
const MUSE = 'se-p256-ab2308f715ccb879';

function refusal(fn: () => unknown): AuthorityDraftError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(AuthorityDraftError);
    return error as AuthorityDraftError;
  }
  throw new Error('expected signingRootFor to refuse');
}

describe('compiled fleet trust roots', () => {
  it('trusts the main Mac, the Air and muse, each id derived from its own key', () => {
    expect(STANDING_GRANT_TRUST_ROOTS.map((root) => root.keyId)).toEqual([MAIN, AIR, MUSE]);
    expect(standingTrustRootKeys(STANDING_GRANT_TRUST_ROOTS).ok).toBe(true);
  });
});

describe('signingRootFor', () => {
  it('names the root that matches the local custody helper, whatever its position', () => {
    for (const keyId of [MAIN, AIR, MUSE]) expect(signingRootFor(STANDING_GRANT_TRUST_ROOTS, keyId)).toBe(keyId);
  });

  it('refuses a helper key that is not compiled in, even when only one root exists', () => {
    expect(refusal(() => signingRootFor(STANDING_GRANT_TRUST_ROOTS, 'se-p256-0000000000000000')).code).toBe('custody-key-unknown');
    const error = refusal(() => signingRootFor([{ keyId: MAIN }], AIR));
    expect(error.code).toBe('custody-key-unknown');
    expect(error.message).toContain(AIR);
  });

  it('previews against the first root when the helper key is unreadable (sign-grant still refuses a foreign key)', () => {
    expect(signingRootFor(STANDING_GRANT_TRUST_ROOTS, null)).toBe(MAIN);
  });

  it('reports an empty root set as no-trust-roots', () => {
    expect(refusal(() => signingRootFor([], MAIN)).code).toBe('no-trust-roots');
  });
});

