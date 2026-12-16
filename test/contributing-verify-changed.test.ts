import { readFileSync } from 'node:fs';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const contributingPath = resolve(process.cwd(), 'CONTRIBUTING.md');
const scriptPath = resolve(process.cwd(), 'scripts/verify-changed.mjs');

describe('contributing verify-changed row', () => {
  it('CONTRIBUTING.md references node scripts/verify-changed.mjs', () => {
    const content = readFileSync(contributingPath, 'utf-8');
    expect(content).toContain('node scripts/verify-changed.mjs');
  });

  it('scripts/verify-changed.mjs exists', () => {
    expect(existsSync(scriptPath)).toBe(true);
  });

  it('gives a fresh checkout a local source smoke before the fork workflow', () => {
    const content = readFileSync(contributingPath, 'utf8');
    const sourceStep = content.split('2. **Install.**')[1]?.split('3. **')[0];
    expect(sourceStep).toContain('\n   npm ci\n   npm run dev -- --help\n');
    expect(content).toContain('npm run test:ci -- test/contributing-verify-changed.test.ts');
  });

  it('table row sits inside the Everyday commands section', () => {
    const content = readFileSync(contributingPath, 'utf-8');
    const sectionStart = content.indexOf('## Everyday commands');
    expect(sectionStart).toBeGreaterThanOrEqual(0);
    // Find the next "## " heading (section boundary)
    const nextSection = content.indexOf('## ', sectionStart + '## Everyday commands'.length);
    const sectionEnd = nextSection >= 0 ? nextSection : content.length;
    const section = content.slice(sectionStart, sectionEnd);
    expect(section).toContain('node scripts/verify-changed.mjs');
  });

  it('describes hosted CI the way ci.yml runs it', () => {
    const content = readFileSync(contributingPath, 'utf-8');
    const workflow = readFileSync(resolve(process.cwd(), '.github/workflows/ci.yml'), 'utf-8');
    const { jobs } = parse(workflow) as { jobs: Record<string, { if: string; 'runs-on': string }> };
    expect(jobs['fast-gate']['runs-on']).toBe('ubuntu-latest');
    // macOS and Windows legs stay off pull_request and merge_group except release-please PRs,
    // so they can never hold the merge queue.
    for (const event of ['pull_request', 'merge_group']) {
      expect(jobs['fast-gate'].if).toContain("github.event_name == '" + event + "'");
    }
    for (const name of ['fast-macos', 'fast-windows-1', 'fast-windows-2', 'install-smoke-macos', 'install-smoke-windows']) {
      expect(jobs[name].if, name).not.toContain("github.event_name == 'merge_group'");
    }
    for (const name of ['fast-macos', 'fast-windows-1', 'fast-windows-2', 'install-smoke-windows']) {
      expect(jobs[name].if, name).toContain("needs.classify.outputs.release_pr == 'true'");
    }
    expect(jobs['install-smoke-macos'].if).not.toContain("github.event_name == 'pull_request'");
    expect(jobs['install-smoke-linux'].if).toContain("needs.classify.outputs.xplat_install == 'true'");
    expect(content).toContain('for OS-sensitive changes and install smoke tests for cross-platform install');
    expect(content).not.toMatch(/Merge Gate`? (still |stays |remains )?(runs )?the full (CI )?check/);
    expect(content).not.toMatch(/full CI check remains the merge gate/);
    expect(content).not.toContain('ci:full-mac');
    expect(content).toContain('docs/CONTRIBUTE-WITH-AN-AGENT.md#6-what-ci-requires');
  });

  it('keeps contributor guides free of duplicated verify-changed prose or table rows', () => {
    const content = readFileSync(contributingPath, 'utf-8');
    const matches = content.match(/^Use `node scripts\/verify-changed\.mjs` after editing/gm) ?? [];
    expect(matches).toHaveLength(1);

    const agentGuide = readFileSync(resolve(process.cwd(), 'docs/CONTRIBUTE-WITH-AN-AGENT.md'), 'utf-8');
    const typeCheckRows = agentGuide.match(/^\| Type check \|/gm) ?? [];
    expect(typeCheckRows).toHaveLength(1);
  });

  it('references only real npm scripts in CONTRIBUTING.md and PULL_REQUEST_TEMPLATE.md', () => {
    const pkg = JSON.parse(readFileSync(resolve(process.cwd(), 'package.json'), 'utf-8')) as {
      scripts: Record<string, string>;
    };
    for (const rel of ['CONTRIBUTING.md', '.github/PULL_REQUEST_TEMPLATE.md']) {
      const text = readFileSync(resolve(process.cwd(), rel), 'utf-8');
      const names = [...new Set([...text.matchAll(/npm run (?:--silent )?([a-zA-Z0-9:_-]+)/g)].map(m => m[1]!))];
      expect(names.length, rel).toBeGreaterThan(0);
      const missing = names.filter(name => !pkg.scripts[name]);
      expect(missing, `${rel} mentions undefined npm script(s)`).toEqual([]);
    }
  });
});
