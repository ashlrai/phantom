import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';

/** Parsed JSON at `path`, or null when the file is unreadable or malformed. */
export async function readJsonOrNull<T = unknown>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T;
  } catch {
    return null;
  }
}

/** Synchronous form of {@link readJsonOrNull}. */
export function readJsonSyncOrNull<T = unknown>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    return null;
  }
}
