/**
 * Timing-safe equality for hex SHA-256 digests, shared by the private ledgers
 * that compare stored and recomputed attestations.
 */
import { timingSafeEqual } from 'node:crypto';

export const SHA256_RE = /^[a-f0-9]{64}$/;

export function equalDigest(left: string, right: string): boolean {
  if (!SHA256_RE.test(left) || !SHA256_RE.test(right)) return false;
  const a = Buffer.from(left, 'hex');
  const b = Buffer.from(right, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}
