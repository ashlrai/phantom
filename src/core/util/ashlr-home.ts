import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

/** `~/.ashlr` resolved from the current process home (`os.homedir()`). */
export function processAshlrHome(): string {
  return join(homedir(), '.ashlr');
}

/**
 * `$ASHLR_HOME` when it is a non-empty absolute path, else the process home
 * default (`~/.ashlr`). This matches the common state-home fallback many
 * modules historically inlined.
 */
export function configuredAshlrHome(configured = process.env['ASHLR_HOME']): string {
  return typeof configured === 'string' && configured.trim() !== '' && isAbsolute(configured)
    ? configured
    : processAshlrHome();
}
