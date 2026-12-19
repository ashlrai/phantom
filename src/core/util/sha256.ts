/**
 * src/core/util/sha256.ts — the one plain SHA-256 hex digest helper.
 *
 * Strings hash as UTF-8 (Node's `Hash.update` default), so a string and its
 * UTF-8 bytes produce the same digest. Domain-separated or `sha256:`-prefixed
 * digests are a different contract and stay with their own modules (for
 * example `src/core/fabric/external-contract-codec.ts`).
 */
import { createHash } from 'node:crypto';

/** Lowercase 64-char hex SHA-256 of `value` (strings as UTF-8). */
export function sha256Hex(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

/** True for a lowercase 64-char hex string — the shape {@link sha256Hex} returns. */
export function isSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && SHA256_HEX_RE.test(value);
}
