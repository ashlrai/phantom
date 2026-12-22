/**
 * envRunsDir — the one runs-directory resolver that replaced the inline
 * `process.env.ASHLR_RUNS_DIR ?? join(homedir(), '.ashlr-runs')` copies.
 * These cases pin the behaviour those copies had, including the part that
 * looks like a bug (an empty override is passed through), so a later tidy
 * cannot change it by accident for ~290 call sites at once.
 */
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { envRunsDir } from '../src/core/fleet/dispatch-events-path.js';
import { amplifyRunsDir } from '../src/core/amplify/index.js';
import { defaultRunsRoot } from '../src/core/fleet/worktrees.js';
import { defaultFleetBoardRunsDir } from '../src/core/fleet/leader-journal.js';
import { runwayStatusPath } from '../src/core/usage/runway-read.js';

afterEach(() => { vi.unstubAllEnvs(); });

describe('envRunsDir', () => {
  it('falls back to ~/.ashlr-runs when ASHLR_RUNS_DIR is unset', () => {
    vi.stubEnv('ASHLR_RUNS_DIR', undefined);
    expect(envRunsDir()).toBe(join(homedir(), '.ashlr-runs'));
  });

  it('returns the override verbatim, without trimming or resolving it', () => {
    const override = resolve(sep, 'tmp', 'fixture-runs');
    vi.stubEnv('ASHLR_RUNS_DIR', override);
    expect(envRunsDir()).toBe(override);
    vi.stubEnv('ASHLR_RUNS_DIR', ' relative/runs ');
    expect(envRunsDir()).toBe(' relative/runs ');
  });

  it('passes an empty override through (?? semantics, as the inline copies did)', () => {
    vi.stubEnv('ASHLR_RUNS_DIR', '');
    expect(envRunsDir()).toBe('');
  });

  it('reads the environment on every call, not once at import', () => {
    vi.stubEnv('ASHLR_RUNS_DIR', 'first');
    expect(envRunsDir()).toBe('first');
    vi.stubEnv('ASHLR_RUNS_DIR', 'second');
    expect(envRunsDir()).toBe('second');
  });

  it('is what the exported per-area defaults resolve to', () => {
    const override = resolve(sep, 'tmp', 'fixture-runs');
    vi.stubEnv('ASHLR_RUNS_DIR', override);
    expect(amplifyRunsDir()).toBe(override);
    expect(defaultRunsRoot()).toBe(override);
    expect(defaultFleetBoardRunsDir()).toBe(override);
    expect(runwayStatusPath().startsWith(override + sep)).toBe(true);
    vi.stubEnv('ASHLR_RUNS_DIR', undefined);
    const fallback = join(homedir(), '.ashlr-runs');
    expect(amplifyRunsDir()).toBe(fallback);
    expect(defaultRunsRoot()).toBe(fallback);
    expect(defaultFleetBoardRunsDir()).toBe(fallback);
  });
});
