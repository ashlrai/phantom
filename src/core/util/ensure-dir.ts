import { mkdirSync } from 'node:fs';

/**
 * Best-effort `mkdir -p` that never throws: callers degrade through the
 * subsequent write's own error handling, so every failure mode (EACCES,
 * ENOTDIR, read-only fs) is swallowed here.
 */
export function tryEnsureDir(dir: string): void {
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    // best-effort
  }
}
