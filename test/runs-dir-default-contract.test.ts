import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultRunsDir } from '../src/core/fleet/landed-closes-read.js';

/**
 * `defaultRunsDir` is the runs-root default behind most fleet readers and
 * CLI verbs. Its contract: an ASHLR_RUNS_DIR override wins, anything else is
 * `~/.ashlr-runs`, and the answer is never a cwd-relative empty path.
 */
describe('defaultRunsDir', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  const fallback = (): string => join(homedir(), '.ashlr-runs');

  it('falls back to ~/.ashlr-runs when no override is set', () => {
    vi.stubEnv('ASHLR_RUNS_DIR', undefined);
    expect(defaultRunsDir()).toBe(fallback());
    expect(isAbsolute(defaultRunsDir())).toBe(true);
  });

  it('returns the ASHLR_RUNS_DIR override as given', () => {
    const override = join(homedir(), 'elsewhere', 'runs');
    vi.stubEnv('ASHLR_RUNS_DIR', override);
    expect(defaultRunsDir()).toBe(override);
  });

  it('reads the environment on every call, not once at import', () => {
    const first = join(homedir(), 'runs-a');
    const second = join(homedir(), 'runs-b');
    vi.stubEnv('ASHLR_RUNS_DIR', first);
    expect(defaultRunsDir()).toBe(first);
    vi.stubEnv('ASHLR_RUNS_DIR', second);
    expect(defaultRunsDir()).toBe(second);
  });

  it.each(['', '   ', '\t'])('treats a blank override (%j) as unset', (blank) => {
    // `ASHLR_RUNS_DIR=` in a shell profile or service file must not turn every
    // fleet read into a path relative to the current directory.
    vi.stubEnv('ASHLR_RUNS_DIR', blank);
    expect(defaultRunsDir()).toBe(fallback());
  });
});
