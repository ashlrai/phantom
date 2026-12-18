/**
 * Stat-level identity and privacy predicates for the private-state stores.
 * Two opens of the same directory entry share dev+ino (a swapped file or
 * directory between open and re-stat must read as a different node), and a
 * private file or directory is owned by this uid, is not a symlink, and
 * grants nothing to group or other. These were copied across the private
 * store, checkpoint and observer modules; one implementation keeps the
 * fail-closed verdict identical everywhere.
 */
import type { Stats } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import { ownedByCurrentUser } from './stable-file-read.js';

/** The dev+ino fields `Stats` and `BigIntStats` share; accepts either form (or a union). */
export interface StatIdentityFields {
  dev: number | bigint;
  ino: number | bigint;
}

/** True when both stats name the same filesystem node (dev+ino identity). */
export function sameNode(left: StatIdentityFields, right: StatIdentityFields): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

/** {@link sameNode} — kept under its second historical name for the bigint-stat call sites. */
export function sameIdentity(left: StatIdentityFields, right: StatIdentityFields): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

/** True for a directly-owned, non-symlink regular file no group/other mode bits reach. */
export function isPrivateFileStat(stat: Stats): boolean {
  return stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && ownedByCurrentUser(stat.uid) &&
    (process.platform === 'win32' || (stat.mode & 0o077) === 0);
}

/** True for a directly-owned, non-symlink directory no group/other mode bits reach. */
export function isPrivateDirectoryStat(stat: Stats): boolean {
  return stat.isDirectory() && !stat.isSymbolicLink() && ownedByCurrentUser(stat.uid) &&
    (process.platform === 'win32' || (stat.mode & 0o077) === 0);
}

/** True when `target` is `anchor` itself or nested under it. */
export function nestedWithin(anchor: string, target: string): boolean {
  const nested = relative(anchor, target);
  return nested === '' || (nested !== '..' && !nested.startsWith(`..${sep}`) && !isAbsolute(nested));
}
