import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { configuredAshlrHome, processAshlrHome } from '../src/core/util/ashlr-home.js';
import { ashlrHome as llamaAshlrHome } from '../src/core/local-runtime/llama/paths.js';
import { loadConfigAt } from '../src/core/config.js';

describe('util/ashlr-home', () => {
  it('uses the process home for ~/.ashlr helpers', () => {
    const expected = join(homedir(), '.ashlr');
    expect(processAshlrHome()).toBe(expected);
    expect(llamaAshlrHome()).toBe(expected);
  });

  it('honors absolute ASHLR_HOME and rejects empty or relative overrides', () => {
    expect(configuredAshlrHome('/tmp/ashlr-home')).toBe('/tmp/ashlr-home');
    const fallback = processAshlrHome();
    expect(configuredAshlrHome('')).toBe(fallback);
    expect(configuredAshlrHome('relative/home')).toBe(fallback);
    expect(configuredAshlrHome(undefined)).toBe(fallback);
  });

  it('keeps config first-run loading on the same process-home root', () => {
    const cfg = loadConfigAt(processAshlrHome());
    expect(Array.isArray(cfg.roots)).toBe(true);
  });

  it('reads the ambient ASHLR_HOME when no explicit override is passed', () => {
    vi.stubEnv('ASHLR_HOME', '/tmp/from-env');
    expect(configuredAshlrHome()).toBe('/tmp/from-env');
    vi.unstubAllEnvs();
  });
});
