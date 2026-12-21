/**
 * Where the fleet's ledgers live and the two bounded ways to read one. Imports
 * node builtins only: the readers behind most `phm fleet` and `phm jobs` verbs
 * load this file, so nothing heavier may be imported here.
 */
import { constants, createReadStream } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';

export type YieldLineReader = (path: string, onLine: (line: string) => void) => Promise<boolean>;
/** A failed read invalidates the entire measurement, including any lines already delivered. */
export const readLedgerLines: YieldLineReader = async (path, onLine) => {
  try {
    if (!(await lstat(path)).isFile()) return false;
    const lines = createInterface({ input: createReadStream(path, { encoding: 'utf8' }), crlfDelay: Infinity });
    for await (const line of lines) onLine(line);
    return true;
  } catch { return false; }
};

/** The runs directory: an absolute ASHLR_RUNS_DIR, else ~/.ashlr-runs. */
export function runsRoot(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.ASHLR_RUNS_DIR;
  return override && isAbsolute(override) ? override : join(homedir(), '.ashlr-runs');
}

/** A bounded tail read: the retained text and whether older bytes were cut at the cap. */
export interface TailRead { text: string; truncated: boolean }

/** Bounded tail read of a regular file (no symlink follow). Drops a leading partial line. Null when unreadable. */
export async function readTail(path: string, maxBytes: number): Promise<TailRead | null> {
  try {
    const info = await lstat(path);
    if (!info.isFile()) return null;
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const size = (await handle.stat()).size;
      const start = Math.max(0, size - maxBytes);
      // Inspect the preceding byte so a cutoff on a line boundary keeps that line.
      const offset = Math.max(0, start - 1);
      const buf = Buffer.alloc(size - offset);
      const { bytesRead } = await handle.read(buf, 0, buf.length, offset);
      if (bytesRead !== buf.length) return null;
      if (start === 0) return { text: buf.toString('utf8'), truncated: false };
      const newline = buf.indexOf(0x0a);
      const text = newline === -1 ? '' : buf.toString('utf8', newline + 1);
      return { text, truncated: true };
    } finally { await handle.close(); }
  } catch { return null; }
}
