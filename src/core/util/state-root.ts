import { homedir } from 'node:os';
import { join } from 'node:path';

/** `~/.ashlr` — the plain homedir-rooted state dir. For the $ASHLR_HOME-aware variant see `ashlr-home.ts`; for the throwing cloud contract see `cloud/store.ts`. */
export function stateRoot(): string {
  return join(homedir(), '.ashlr');
}
