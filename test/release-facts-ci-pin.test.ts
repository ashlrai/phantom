/**
 * The current .github/workflows/ci.yml must be an exact-bytes pin in
 * src/core/release-public-facts.ts. Otherwise test/release-articles.test.ts
 * fails with ci_workflow_unpinned, but that suite is real-io and only runs in
 * the master full suite, so a PR that edits ci.yml used to land and turn
 * master red afterwards. This unit test reads two files and hashes one, so the
 * fast gate can run it on any diff that touches ci.yml or release-public-facts.ts.
 *
 * It does not weaken pinning: it only checks that the current bytes are listed.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..');

it('lists the sha256 of the current .github/workflows/ci.yml as a reviewed release-facts pin', () => {
  const workflow = readFileSync(join(ROOT, '.github', 'workflows', 'ci.yml'));
  const sha = createHash('sha256').update(workflow).digest('hex');
  const source = readFileSync(join(ROOT, 'src', 'core', 'release-public-facts.ts'), 'utf8');
  const pinned = new Set([...source.matchAll(/^\s*'([0-9a-f]{64})',\s*$/gm)].map((m) => m[1]));
  expect(pinned.size).toBeGreaterThan(5);
  expect(
    pinned.has(sha),
    `.github/workflows/ci.yml sha256 ${sha} is not pinned in src/core/release-public-facts.ts. ` +
      'Add it to the reviewed pin set in the same PR that changes ci.yml (see COMBINED_COMPLETE_CI_WORKFLOW_SCAN_SHA256 and the other pin sets).',
  ).toBe(true);
});
