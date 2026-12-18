import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

/**
 * `$ASHLR_HOME` when it is set to a non-empty absolute path, else `~/.ashlr`.
 * Unlike `cloud/store.ts`'s `ashlrHome` this never throws and never consults
 * the real-home fallback chain — the plain reader contract the vision/fleet
 * ledgers copied file by file.
 */
export function ashlrHome(): string {
  const configured = process.env['ASHLR_HOME'];
  return typeof configured === 'string' && configured.trim() !== '' && isAbsolute(configured)
    ? configured : join(homedir(), '.ashlr');
}
