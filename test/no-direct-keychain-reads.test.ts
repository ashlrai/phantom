import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

// Only the shared reader may run "security find-generic-password ... -w".
// Metadata-only probes (no -w) and the regex in the cross-review scanner are fine.
const ALLOWED = new Set([
  'src/core/secrets/keychain-read.ts',
  'src/core/devin/secret.ts', // stores via 'security -i'; its injected runner is test-only
  'src/core/verse/account-health.ts', // attributes only, no -w
  'src/core/fleet/cross-review.ts', // a detection pattern, not a call
]);

describe('keychain read guard', () => {
  it('no source file shells out to security find-generic-password except the shared reader', () => {
    // git grep (tracked plus untracked, not ignored) instead of reading the
    // ~80 MB src tree file by file in JS, which overran the default test
    // timeout on a loaded machine. Exit 1 means no match at all.
    const r = spawnSync('git', [
      'grep', '--untracked', '-l', '-E', 'find-(generic|internet)-password', '--',
      ...['ts', 'mjs', 'js', 'sh'].map(ext => `:(glob)src/**/*.${ext}`),
    ], { encoding: 'utf8' });
    expect(r.status === 0 || r.status === 1, r.stderr).toBe(true);
    const offenders = r.stdout.split('\n').filter(Boolean).filter(f => !ALLOWED.has(f));
    expect(offenders).toEqual([]);
  });
});
