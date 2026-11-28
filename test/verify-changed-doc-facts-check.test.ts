import { describe, expect, it } from 'vitest';
import { selectChangedFiles } from '../scripts/verify-changed.mjs';

// test/doc-facts.test.ts holds the agent-facing docs to the real CLI:
// every `phm`/`ashlr` invocation, verb and `--flag` a listed doc or site
// page shows must exist in src/, the companion server list must match
// .mcp.json and documented npm scripts must exist in package.json. Merge
// Gate's docs-mode selection finds the suite through the doc paths it
// names literally, and the related graph selects it for
// src/cli/completions edits — but a flag whose last src/ spelling an
// unrelated edit removes staled a documented fact that no fast check
// named, surfacing only on the scheduled master run. These selections
// decide when the same suite runs inside verify-changed instead.
describe('selectChangedFiles doc-facts coverage', () => {
  it('selects the doc facts check for agent-facing doc pages', () => {
    for (const path of [
      'README.md',
      'AGENTS.md',
      'CONSTITUTION.md',
      'docs/QUEUE.md',
      'docs/llms-source.txt',
      'docs/contracts/CONTRACT-SELECTOR.md',
      'site/index.html',
      'site/use-cases/local-models.html',
      'site/README.md',
    ]) {
      expect(selectChangedFiles([path], [path]).docFactsCheck).toBe(true);
    }
  });

  it('selects the doc facts check for the manifests and suite it reads', () => {
    for (const path of ['.mcp.json', 'package.json', 'test/doc-facts.test.ts']) {
      expect(selectChangedFiles([path], [path]).docFactsCheck).toBe(true);
    }
  });

  it('selects the doc facts check for every src file the flag scan reads', () => {
    // sourceFlags() walks every .ts/.tsx/.mjs/.js under src/, so any of
    // them can hold the last spelling of a documented flag.
    for (const path of [
      'src/cli/completions.ts',
      'src/core/x.ts',
      'src/web-ui/app.tsx',
      'src/raycast/extension.js',
      'src/helper.mjs',
    ]) {
      expect(selectChangedFiles([path], [path]).docFactsCheck).toBe(true);
    }
  });

  it('selects the doc facts check when a doc-facts input is deleted', () => {
    // Removing a listed doc or the last spelling of a flag fails the
    // suite exactly as editing it does.
    expect(selectChangedFiles(['README.md'], []).docFactsCheck).toBe(true);
    expect(selectChangedFiles(['src/core/x.ts'], []).docFactsCheck).toBe(true);
    expect(selectChangedFiles(['.mcp.json'], []).docFactsCheck).toBe(true);
    expect(selectChangedFiles(['test/doc-facts.test.ts'], []).docFactsCheck).toBe(true);
  });

  it('skips the doc facts check for paths the suite never reads', () => {
    for (const path of [
      // Asset trees under the doc roots are not doc inputs.
      'docs/images/logo.png',
      'docs/plans/vision-next.json',
      'site/assets/app.css',
      'site/llms.txt',
      // Markdown outside the doc roots is not a listed doc.
      'queue/notes.md',
      'test/fixtures/page.md',
      'desktop/README.md',
      'contrib/router/SUPERVISOR.md',
      // package-lock cannot stale the documented npm script names.
      'package-lock.json',
      // src files outside the flag scan's extension set.
      'src/styles.css',
      'src/data.json',
      // The checker and unrelated tooling are not suite inputs.
      'scripts/verify-changed.mjs',
      'scripts/check-documentation.mjs',
    ]) {
      expect(selectChangedFiles([path], [path]).docFactsCheck).toBe(false);
    }
  });
});
