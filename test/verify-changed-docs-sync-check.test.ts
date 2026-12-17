import { describe, expect, it } from 'vitest';
import { selectChangedFiles } from '../scripts/verify-changed.mjs';

// scripts/docs-sync.mjs --check --local is the drift verdict for the
// generated surfaces its LOCAL_SURFACES owns — markdown-freshness,
// site-freshness, codemap, config-reference, docs-llms and site-llms. verify-changed runs it
// when a diff can stale any of them, so these selections decide when a stale
// generated doc fails locally instead of only inside test/docs-sync.test.ts,
// which related-test selection reaches for a fraction of the surface inputs.
describe('selectChangedFiles docs-sync freshness coverage', () => {
  it('selects the docs sync check for manifest, root-doc and generator inputs', () => {
    for (const path of [
      'package.json',
      'CHANGELOG.md',
      'README.md',
      '.mcp.json',
      'schema/config.schema.json',
      'scripts/docs-sync.mjs',
      'scripts/site-freshness.mjs',
      'scripts/codemap.mjs',
      'scripts/generate-site-llms.mjs',
      'scripts/lib/docs-pages.mjs',
      'scripts/lib/config-reference.mjs',
      'scripts/freshness/sync.mjs',
      'scripts/freshness/check.mjs',
    ]) {
      expect(selectChangedFiles([path], [path]).docsSyncCheck).toBe(true);
    }
  });

  it('selects the docs sync check for docs, examples, site and src inputs', () => {
    for (const path of [
      'docs/NEW-PAGE.md',
      'docs/CODEMAP.md',
      'docs/CONFIG-REFERENCE.md',
      'docs/llms.txt',
      'docs/llms-source.txt',
      'docs/llms-full.txt',
      'docs/internal/audit.md',
      'examples/guides/tour.md',
      'site/index.html',
      'site/ecosystem.html',
      'site/llms.txt',
      'site/llms-full.txt',
      'site/docs/NEW-PAGE.md',
      'src/core/router/outcomes.ts',
      'src/cli/index.ts',
      'src/cli/completions.ts',
      'src/core/verse/model-windows.ts',
      'src/new-dir/file.ts',
      'src/core/new-dir/file.ts',
    ]) {
      expect(selectChangedFiles([path], [path]).docsSyncCheck).toBe(true);
    }
  });

  it('selects the docs sync check for deleted surface inputs', () => {
    // Deletions stale generated surfaces the same way edits do: a removed
    // site page drops out of llms-full.txt, a removed src directory drops
    // out of CODEMAP.md, a removed docs page drops out of llms.txt.
    for (const path of [
      'site/ecosystem.html',
      'src/core/old-dir/x.ts',
      'docs/gone.md',
      'examples/gone.md',
      'package.json',
      'schema/config.schema.json',
    ]) {
      expect(selectChangedFiles([path], []).docsSyncCheck).toBe(true);
    }
  });

  it('skips the docs sync check for unrelated paths', () => {
    for (const path of [
      'AGENTS.md',
      'CLAUDE.md',
      'CONTRIBUTING.md',
      'CONSTITUTION.md',
      'test/docs-sync.test.ts',
      'test/router-eval-dataset.test.ts',
      'contrib/mac/dispatchd.py',
      'contrib/router/supervisor.ts',
      '.github/workflows/ci.yml',
      'bin/ashlr',
      'fleet/manifest.json',
      'tools/custody/Package.swift',
      'queue/queue.md',
      'scripts/check-documentation.mjs',
      'scripts/generate-docs-llms.mjs',
      'scripts/canonical-launcher-digests.mjs',
      'capabilities/registry.v1.json',
    ]) {
      expect(selectChangedFiles([path], [path]).docsSyncCheck).toBe(false);
    }
  });
});
