import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

/** `$ASHLR_RUNS_DIR` or `~/.ashlr-runs` — the fleet runs root. */
export function runsDir(): string {
  return process.env.ASHLR_RUNS_DIR ?? join(homedir(), '.ashlr-runs');
}

/** Same resolution with a caller-supplied home dir. */
export function defaultRunsDir(homeDir: string): string {
  const env = process.env['ASHLR_RUNS_DIR'];
  if (env !== undefined && env !== '' && isAbsolute(env)) return env;
  return join(homeDir, '.ashlr-runs');
}
