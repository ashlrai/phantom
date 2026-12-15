import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

// Only the shared reader may run "security find-generic-password ... -w".
// Metadata-only probes (no -w) and the regex in the cross-review scanner are fine.
const ALLOWED = new Set([
  'src/core/secrets/keychain-read.ts',
  'src/core/devin/secret.ts', // stores via 'security -i'; its injected runner is test-only
  'src/core/verse/account-health.ts', // attributes only, no -w
  'src/core/pools/secrets.ts', // attributes-only probe; values are read through the shared reader
  'src/core/fleet/cross-review.ts', // a detection pattern, not a call
]);

function walk(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else if (/\.(ts|mjs|js|sh)$/.test(name)) out.push(path);
  }
}

describe('keychain read guard', () => {
  it('no source file shells out to security find-generic-password except the shared reader', () => {
    const files: string[] = [];
    walk('src', files);
    const offenders = files
      .map(f => relative('.', f))
      .filter(f => !ALLOWED.has(f))
      .filter(f => /find-(generic|internet)-password/.test(readFileSync(f, 'utf8')));
    expect(offenders).toEqual([]);
  });
});
