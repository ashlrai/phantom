/**
 * Never-throwing filesystem probes shared by scanners, project discovery,
 * indexers and report readers. Every module used to grow its own
 * stat/lstat/readdir/readFile wrapper with small divergences; one
 * implementation keeps the degrade-to-empty contract identical everywhere:
 * a missing or unreadable path reads as absent, never as a wrong answer.
 *
 * Two error contracts exist side by side on purpose:
 * - the plain probes swallow every failure (the try/catch default),
 * - the `*Strict` forms return false/null only for ENOENT and rethrow real
 *   I/O errors, for fail-closed callers that must not confuse EACCES with
 *   a missing path.
 */
import { lstatSync, readdirSync, readFileSync, readlinkSync, statSync, type Dirent, type Stats } from 'node:fs';
import { open, stat } from 'node:fs/promises';

/** True when `path` resolves to a directory (symlinks followed). Never throws. */
export function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Async form of {@link isDirectory}. Never rejects. */
export async function isDirectoryAsync(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/** True when `path` resolves to a regular file (symlinks followed). Never throws. */
export function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** True when `path` resolves (symlinks followed: a dangling link is absent). Never throws. */
export function pathExists(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
}

/** Async form of {@link pathExists}. Never rejects. */
export async function pathExistsAsync(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** True when `path` has a directory entry (no follow: a dangling symlink counts). Never throws. */
export function pathEntryExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Fail-closed form of {@link pathEntryExists}: only ENOENT means absent;
 * real I/O errors propagate so a permissions failure can never read as
 * "nothing there".
 */
export function pathExistsStrict(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** lstat of `path`, or null on any error. */
export function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

/** Fail-closed {@link lstatOrNull}: null only for ENOENT; real I/O errors propagate. */
export function lstatStrictOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** stat of `path` (symlinks followed), or null on any error. */
export function statOrNull(path: string): Stats | null {
  try {
    return statSync(path);
  } catch {
    return null;
  }
}

/** Dirent list of `dir`, or [] on any error. */
export function readdirDirents(dir: string): Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/** Entry names of `dir`, or [] on any error. */
export function readdirNames(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** Link target of `path`, or null on any error. */
export function readlinkOrNull(path: string): string | null {
  try {
    return readlinkSync(path);
  } catch {
    return null;
  }
}

/** UTF-8 text of `path`, or null on any error. */
export function readTextSyncOrNull(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Bounded UTF-8 read of a regular file: null when absent, not a file, over
 * `maxBytes` or unreadable. The size cap is checked on the opened descriptor
 * so the verdict cannot drift from the bytes actually read.
 */
export async function readBoundedTextFile(path: string, maxBytes: number): Promise<string | null> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(path, 'r');
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxBytes) return null;
    const buffer = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    return buffer.subarray(0, offset).toString('utf8');
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}
