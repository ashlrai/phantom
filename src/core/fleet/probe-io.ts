/**
 * The default filesystem probes behind the fleet readers' `io` seams. Every
 * market/`ready` reader (unfed, lane-starve, launchable, autopilot, recovery
 * and admission folds) resolves files through these so their verdicts can
 * never disagree about what the dispatcher itself would read. Probe reads
 * degrade to null/false/'' — a wrong answer is never returned, a missing or
 * unreadable file reads as absent.
 */
import { open, readFile, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

const MAX_FILE_BYTES = 8 * 1024 * 1024;

export async function probeIsDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

export async function probeIsFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

export async function probeStatFile(path: string): Promise<{ mtimeMs: number; size: number } | null> {
  try {
    const info = await stat(path);
    return info.isFile() ? { mtimeMs: info.mtimeMs, size: info.size } : null;
  } catch {
    return null;
  }
}

export async function probeReadText(path: string, maxBytes: number): Promise<string | null> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > maxBytes) return null;
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

/** rd() semantics: text mode, strict decode, UTF-8 BOM retained (matching
 * Python's open(..., encoding='utf-8')), \r\n and \r collapse to \n,
 * whole file, '' on any failure. prompt_hash was computed over the
 * translated text, so hashing raw bytes would never match a CRLF prompt;
 * the BOM matters the same way — rd() keeps the leading \uFEFF and so
 * must this read. */

export async function probeReadPrompt(path: string): Promise<string> {
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    return decoder.decode(await readFile(path)).replace(/\r\n?/g, '\n');
  } catch {
    return '';
  }
}

/** Raw tail bytes decoded utf8-lossy — Python's decode('utf-8', 'replace'). */
export async function probeReadTail(path: string, maxBytes: number): Promise<string | null> {
  try {
    const info = await stat(path);
    if (!info.isFile()) return null;
    const handle = await open(path, 'r');
    try {
      const size = (await handle.stat()).size;
      const length = Math.min(maxBytes, size);
      const buf = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buf, 0, length, size - length);
      return buf.toString('utf8', 0, bytesRead);
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

export async function readBounded(path: string, maxBytes = MAX_FILE_BYTES): Promise<string | null> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > maxBytes) throw new Error('unreadable or over read bound');
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Optional file read: any failure degrades to null, never to a wrong answer. */
export async function readOptional(path: string, maxBytes = MAX_FILE_BYTES): Promise<string | null> {
  try {
    return await readBounded(path, maxBytes);
  } catch {
    return null;
  }
}

/**
 * os.path.realpath is non-strict: a missing tail resolves through its deepest
 * existing ancestor. Node's realpath rejects nonexistent paths outright, so
 * the dispatchd prompts-prefix check needs the walk for prompt cells naming
 * files not yet written — otherwise a missing custom prompt would compare
 * literal and wrongly keep the row's own path.
 */
export async function realpathNonStrict(
  path: string,
  resolveReal: (p: string) => Promise<string>,
): Promise<string> {
  try {
    return await resolveReal(path);
  } catch {
    let dir = dirname(path);
    let tail = basename(path);
    for (;;) {
      try {
        return join(await resolveReal(dir), tail);
      } catch {
        const parent = dirname(dir);
        if (parent === dir) return path;
        tail = join(basename(dir), tail);
        dir = parent;
      }
    }
  }
}
