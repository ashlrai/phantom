/**
 * Standing-grant trust roots — V3.10 Track B (unit B-U1). CODEOWNERS-protected.
 *
 * The ONLY keys whose signature can raise autonomous authority. Each is the
 * public half of a Secure Enclave P-256 key created by `ashlr-custody init`
 * on Mason's Mac: the private half cannot leave the Secure Enclave and every
 * signature needs Touch ID (or the login password).
 *
 * HOW A KEY GETS HERE: Mason runs `ashlr authority setup` (or
 * `ashlr-custody init`), which prints `{keyId, publicKeyPem}`, and commits it
 * to this file in HIS OWN pull request. That PR touches a Tier-1 protected
 * path, so the fleet can never author or merge it (gate G1 routes it to the
 * owner lane, CODEOWNERS requires Mason's review).
 *
 * NOTHING ELSE ADDS TRUST. No environment variable, config key, CLI flag or
 * file (not ~/.ashlr/activation/trust-roots.json, not ~/.ashlr/authority/*)
 * is ever read as a root — test/authority-no-file-trust-310b.test.ts pins
 * that statically and behaviourally.
 *
 * The August "mason-workstation" ed25519 key is BURNED: its private half sat
 * in a 0600 file every unconfined agent could read. It can never appear here:
 * roots are ES256 (P-256) only, the verifier rejects any other key type, and
 * its key id is on the refusal list below.
 */
import type { StandingGrantTrustRoot } from './types.js';

/**
 * One entry per Mac that holds a Secure Enclave custody key, in the order the
 * Macs joined. A grant names exactly one of them (the drafting Mac's own helper
 * key; see signingRootFor in verse/authority-api.ts) and is also bound to that
 * Mac by hostBinding, so trusting a second Mac's key never lets one Mac replay
 * another's grant.
 *
 *  - se-p256-9c1330e3bd72cf3e: Mason's main MacBook Pro.
 *  - se-p256-aa91f3c8c652a029: the MacBook Air (fleet node).
 *  - se-p256-ab2308f715ccb879: muse, the 8 GB MacBook Pro (fleet node).
 *
 * A new Mac adds its own entry the same way: `ashlr-custody pubkey` prints
 * {keyId, publicKeyPem}, and Mason commits it here in his own pull request.
 */
export const STANDING_GRANT_TRUST_ROOTS: readonly Readonly<StandingGrantTrustRoot>[] = Object.freeze([
  Object.freeze({
    keyId: 'se-p256-9c1330e3bd72cf3e',
    alg: 'ES256' as const,
    publicKeyPem: '-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEaR0NPKbqxZLsqsQfvfPd8YgfPJQz\nkDLeyeUL4pzlpEVYn6gNi/Tfd8YsFjxyhqhrViApx3Kc5qGYVPULyaE+7g==\n-----END PUBLIC KEY-----\n',
  }),
  Object.freeze({
    keyId: 'se-p256-aa91f3c8c652a029',
    alg: 'ES256' as const,
    publicKeyPem: '-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEoxQ5Cw+sFsRC9NtwH3BG0iFmpeoj\nioyWSXd3fZHkmIkOs571QTY1q3wQpuCKvoIeK/TlANjc9nhsy0IXS8JHHA==\n-----END PUBLIC KEY-----\n',
  }),
  Object.freeze({
    keyId: 'se-p256-ab2308f715ccb879',
    alg: 'ES256' as const,
    publicKeyPem: '-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEjh758y1E1gelFuPlUU7WwKey1bwh\n01IimAOTXeBa1JN2tMLN9T9sDaW4aK5sdRfINQvKcQ1BHZ/JboY5b0fdzg==\n-----END PUBLIC KEY-----\n',
  }),
]);

/**
 * Key ids that must never be trusted again, even if a root with the id were
 * pasted in. A root set containing one is invalid as a whole (fail closed),
 * so the mistake is loud instead of silently skipped.
 */
export const BURNED_KEY_IDS: readonly string[] = Object.freeze(['mason-workstation']);
