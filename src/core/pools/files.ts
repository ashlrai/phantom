import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { acquireLocalStoreLock, ownsLocalStoreLock, releaseLocalStoreLock } from '../fleet/local-store-lock.js';
import { writePrivateFileAtomically } from '../util/private-file-write.js';

const MAX_FILE_BYTES = 256 * 1024;

export function poolsDirectory(home: string): string {
  return resolve(home, '.phantom', 'pools');
}

/** Open metadata files only, with a size cap and without following the final symlink. */
export function readPoolFile(path: string, maxBytes = MAX_FILE_BYTES): string | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes) throw new Error('Invalid pool metadata file.');
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (count === 0) break;
      offset += count;
    }
    if (offset !== stat.size || fstatSync(fd).mtimeMs !== stat.mtimeMs) throw new Error('Pool metadata changed during read.');
    return bytes.toString('utf8', 0, offset);
  } finally { closeSync(fd); }
}

export function assertPoolDirectory(directory: string, create = false): void {
  for (const path of [dirname(directory), directory]) {
    if (create) {
      try { mkdirSync(path, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
    try {
      const stat = lstatSync(path);
      if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid()) ||
          (process.platform !== 'win32' && (stat.mode & 0o022) !== 0)) throw new Error('Unsafe pools directory.');
    } catch (error) {
      if (!create && (error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
  }
}

export function withPoolsLock<T>(directory: string, run: () => T): T {
  assertPoolDirectory(directory, true);
  const lock = acquireLocalStoreLock(join(directory, 'connectors.lock'), 2_000);
  if (!lock) throw new Error('Pools directory is busy.');
  try {
    if (!ownsLocalStoreLock(lock)) throw new Error('Pools directory lock lost.');
    return run();
  } finally { releaseLocalStoreLock(lock); }
}

export function writePoolFile(path: string, data: unknown): void {
  const json = JSON.stringify(data, null, 2) + '\n';
  if (Buffer.byteLength(json) > MAX_FILE_BYTES) throw new Error('Pool metadata file is too large.');
  writePrivateFileAtomically(join(dirname(path), `pools.${randomUUID()}.tmp`), path, json,
    { anchorPath: dirname(path), label: 'Pool metadata' });
}
