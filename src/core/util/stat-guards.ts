/**
 * `fs.Stats` guards shared by the private ledgers and stores: same-inode
 * identity and the owner-only directory/file shapes a private store requires
 * before trusting a path. Windows carries no mode bits, so the mode check
 * holds only off win32.
 */
import type { Stats } from 'node:fs';

import { ownedByCurrentUser } from './stable-file-read.js';

export function sameNode(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

export function privateDirectory(stat: Stats): boolean {
  return stat.isDirectory() && !stat.isSymbolicLink() && ownedByCurrentUser(stat.uid) &&
    (process.platform === 'win32' || (stat.mode & 0o077) === 0);
}

export function privateFile(stat: Stats): boolean {
  return stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && ownedByCurrentUser(stat.uid) &&
    (process.platform === 'win32' || (stat.mode & 0o077) === 0);
}
