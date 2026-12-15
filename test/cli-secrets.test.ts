import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { cmdSecrets, SECRETS_USAGE } from '../src/cli/secrets.js';

// HOME is relocated by test/setup/home.ts. Nothing here reaches a backend: every case
// either changes grants only or is refused before a secret is looked up.
// The handler loads the config module on first use, which is slow on a busy host.
describe('phm secrets', { timeout: 60_000 }, () => {
  let out: string[];
  let err: string[];
  beforeEach(() => {
    out = []; err = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { out.push(args.join(' ')); });
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { err.push(args.join(' ')); });
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('prints usage for --help and exits 2 on a bare or unknown verb', async () => {
    expect(await cmdSecrets(['--help'])).toBe(0);
    expect(await cmdSecrets(['exec', '--help'])).toBe(0);
    expect(out).toEqual([SECRETS_USAGE, SECRETS_USAGE]);
    expect(await cmdSecrets([])).toBe(2);
    expect(await cmdSecrets(['reveal', 'OPENAI_API_KEY'])).toBe(2);
    expect(await cmdSecrets(['get', 'OPENAI_API_KEY'])).toBe(2);
    expect(await cmdSecrets(['import', 'OPENAI_API_KEY'])).toBe(2);
    expect(await cmdSecrets(['import', '--from', 'grok-vault', 'OPENAI_API_KEY'])).toBe(2);
    expect(await cmdSecrets(['exec', '--grant', 'lane:codex'])).toBe(2);
  });

  it('grants, lists by name and revokes', async () => {
    expect(await cmdSecrets(['list'])).toBe(0);
    expect(out.pop()).toMatch(/^No secrets yet/);
    expect(await cmdSecrets(['grant', 'CLI_FIXTURE_KEY', 'user:someone'])).toBe(2);
    expect(err.pop()).toBe('A grantee is lane:<id>, connector:<id> or reader:<pool>.<kind>.');
    expect(await cmdSecrets(['grant', 'CLI_FIXTURE_KEY', 'reader:fixture-pool.api'])).toBe(0);
    expect(out.pop()).toBe('reader:fixture-pool.api may now use CLI_FIXTURE_KEY.');
    const grants = join(homedir(), '.phantom', 'secrets', 'grants.json');
    expect(JSON.parse(readFileSync(grants, 'utf8'))).toEqual({ version: 1, grants: { CLI_FIXTURE_KEY: ['reader:fixture-pool.api'] } });
    expect(await cmdSecrets(['revoke', 'CLI_FIXTURE_KEY', 'reader:fixture-pool.api'])).toBe(0);
    expect(out.pop()).toBe('reader:fixture-pool.api can no longer use CLI_FIXTURE_KEY.');
    expect(await cmdSecrets(['revoke', 'CLI_FIXTURE_KEY', 'reader:fixture-pool.api'])).toBe(0);
    expect(out.pop()).toBe('reader:fixture-pool.api had no grant for CLI_FIXTURE_KEY.');
  });

  it('exec refuses with exit 2 and launches nothing when the grantee has no secrets', async () => {
    const marker = join(homedir(), 'exec-ran');
    const code = await cmdSecrets(['exec', '--grant', 'lane:nothing-granted', '--', process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, '1')`]);
    expect(code).toBe(2);
    expect(err.pop()).toBe('No secrets are granted to lane:nothing-granted. Grant one: phm secrets grant <NAME> lane:nothing-granted');
    expect(existsSync(marker)).toBe(false);
  });
});
