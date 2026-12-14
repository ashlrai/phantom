/**
 * Account home for safety paths (KILL, pause, owner approvals, send policy).
 *
 * `os.homedir()` and `$HOME` follow a relocated environment. A child process
 * can point those at a decoy and make a real `~/.ashlr/KILL` look absent.
 * `os.userInfo().homedir` is the passwd entry, which that child cannot move.
 *
 * Vitest fixtures still relocate `HOME` so enrollment and KILL stay inside a
 * throwaway directory. `useProcessHomeForTest` selects that resolver for the
 * worker. It is ignored unless `VITEST=true`, and a fresh process starts on
 * the account home, so inheriting the variable does not retarget KILL.
 */
import { homedir, userInfo } from 'node:os';
import { isAbsolute, resolve } from 'node:path';

const TEST_SOURCE = Symbol.for('ashlr.real-home.test-source');

type RealHomeSource = 'account' | 'process';

type RealHomeGlobal = typeof globalThis & { [TEST_SOURCE]?: RealHomeSource };

function absoluteHome(home: unknown): string | null {
  if (typeof home !== 'string' || home.length === 0 || !isAbsolute(home)) return null;
  return resolve(home);
}

function accountHome(): string | null {
  try {
    return absoluteHome(userInfo().homedir);
  } catch {
    return null;
  }
}

function processHome(): string | null {
  try {
    return absoluteHome(homedir());
  } catch {
    return null;
  }
}

function testSource(): RealHomeSource {
  if (process.env.VITEST !== 'true') return 'account';
  return (globalThis as RealHomeGlobal)[TEST_SOURCE] === 'process' ? 'process' : 'account';
}

function assertTestOnly(): void {
  if (process.env.VITEST !== 'true') {
    throw new Error('Real home test controls are unavailable.');
  }
}

/** Passwd home. `$HOME` cannot redirect this unless a Vitest fixture opted into process home. */
export function realHome(): string | null {
  const source = testSource();
  switch (source) {
    case 'account':
      return accountHome();
    case 'process':
      return processHome();
    default: {
      const unexpected: never = source;
      return unexpected;
    }
  }
}

/** State root home: a relocated absolute `$HOME` wins — tests and containers
 * rely on it — else the passwd account home. `$HOME` unset, empty or
 * relative makes `os.homedir()` echo it verbatim, and joining a state
 * directory onto that would resolve the root against the caller's cwd,
 * scattering per-directory state. Unlike `realHome()` this always honours a
 * relocated `$HOME`; it is the resolver for state, never for safety gates.
 * Null when neither names an absolute directory — callers must refuse
 * rather than invent a location. */
export function stateHome(): string | null {
  return processHome() ?? accountHome();
}

/** Vitest only. Safety paths follow `os.homedir()` so a relocated HOME stays isolated. */
export function useProcessHomeForTest(): void {
  assertTestOnly();
  (globalThis as RealHomeGlobal)[TEST_SOURCE] = 'process';
}

/** Vitest only. Safety paths use the passwd home and ignore a relocated HOME. */
export function useAccountHomeForTest(): void {
  assertTestOnly();
  (globalThis as RealHomeGlobal)[TEST_SOURCE] = 'account';
}
