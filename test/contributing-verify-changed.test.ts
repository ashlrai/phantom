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
    expect(content).toContain('HOME="$(mktemp -d)" npm run test:ci -- test/contributing-verify-changed.test.ts');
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
    const hosted = content.split('### What Merge Gate requires')[1]?.split('### Updating a pull request')[0];
    expect(hosted).toContain('Runs on Ubuntu');
    expect(hosted).toContain('Cross-platform installer changes also run Linux install smoke tests.');
    expect(hosted).toMatch(/Release\s+pull requests run additional macOS and Windows checks/);
    expect(hosted).toMatch(/Full suites run on\s+scheduled `master` jobs\./);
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

  it('documents the current Ubuntu and Windows matrix outer job limits from ci.yml', () => {
    const content = readFileSync(contributingPath, 'utf-8');
    const workflow = readFileSync(resolve(process.cwd(), '.github/workflows/ci.yml'), 'utf-8');
    const { jobs } = parse(workflow) as { jobs: { ci: { 'timeout-minutes': string } } };
    expect(jobs.ci['timeout-minutes']).toBe(
      "${{ matrix.label == 'ubuntu, authority 1/3' && 60 || matrix.os == 'ubuntu-latest' && 40 || 25 }}",
    );
    expect(content).toContain('The Ubuntu authority 1/3 producer has a 60-minute outer job limit');
    expect(content).toContain('Ubuntu authority 2/3 and 3/3 use a 40-minute outer job limit');
    expect(content).toMatch(/Windows\s+portability roles retain their 25-minute limits/);
    expect(content).not.toContain('Other matrix roles retain their 25-minute limits.');
  });

  it('wires npm run setup and the Dev Container to scripts/dev-setup.sh with the declared Node floor', () => {
    const pkg = JSON.parse(readFileSync(resolve(process.cwd(), 'package.json'), 'utf-8')) as {
      engines?: { node?: string };
      scripts: Record<string, string>;
    };
    const devcontainer = JSON.parse(
      readFileSync(resolve(process.cwd(), '.devcontainer/devcontainer.json'), 'utf-8'),
    ) as { postCreateCommand?: string };
    const setupScriptPath = resolve(process.cwd(), 'scripts/dev-setup.sh');
    expect(existsSync(setupScriptPath)).toBe(true);
    expect(pkg.engines?.node).toBe('>=22.15.0');
    expect(pkg.scripts.setup).toBe('bash scripts/dev-setup.sh');
    expect(devcontainer.postCreateCommand).toBe('bash scripts/dev-setup.sh');

    const script = readFileSync(setupScriptPath, 'utf-8');
    expect(script).toContain('maj === 22 && min >= 15');
    expect(script).toContain('npm ci');
    expect(script).toContain('npm run build');
    expect(script).toContain('node bin/ashlr --version');
    expect(script).toContain('node bin/ashlr --help');
  });

  it('references only existing scripts and focused test files in CONTRIBUTING.md and PULL_REQUEST_TEMPLATE.md', () => {
    for (const rel of ['CONTRIBUTING.md', '.github/PULL_REQUEST_TEMPLATE.md']) {
      const text = readFileSync(resolve(process.cwd(), rel), 'utf-8');
      const scripts = [...new Set([...text.matchAll(/node\s+(scripts\/[A-Za-z0-9._/-]+\.mjs)\b/g)].map(m => m[1]!))];
      expect(scripts.length, rel).toBeGreaterThan(0);
      const missingScripts = scripts.filter(path => !existsSync(resolve(process.cwd(), path)));
      expect(missingScripts, `${rel} mentions missing script(s)`).toEqual([]);
    }

    const contributing = readFileSync(contributingPath, 'utf-8');
    const focusedStart = contributing.indexOf('### Focused iteration');
    const focusedEnd = contributing.indexOf('### Definition of green', focusedStart);
    expect(focusedStart).toBeGreaterThan(0);
    expect(focusedEnd).toBeGreaterThan(focusedStart);
    const focused = contributing.slice(focusedStart, focusedEnd);
    const testPaths = [...new Set([
      ...focused.matchAll(/\b((?:test|src\/web-ui)\/[A-Za-z0-9._/-]+\.test\.tsx?)\b/g),
    ].map(m => m[1]!))];
    expect(testPaths.length).toBeGreaterThanOrEqual(5);
    const missingTests = testPaths.filter(path => !existsSync(resolve(process.cwd(), path)));
    expect(missingTests, 'CONTRIBUTING.md focused iteration names missing test file(s)').toEqual([]);
  });

  it('keeps contributor docs aligned with Fast gate real-io lint, web sibling pinning, Mac isolated shards, and Windows dev install', () => {
    const contributing = readFileSync(contributingPath, 'utf-8');
    const agentGuide = readFileSync(resolve(process.cwd(), 'docs/CONTRIBUTE-WITH-AN-AGENT.md'), 'utf-8');
    const claude = readFileSync(resolve(process.cwd(), 'CLAUDE.md'), 'utf-8');
    const fastSelect = readFileSync(resolve(process.cwd(), '.github/scripts/ci-fast-select.mjs'), 'utf-8');
    const ci = parse(readFileSync(resolve(process.cwd(), '.github/workflows/ci.yml'), 'utf-8')) as {
      jobs: Record<string, { strategy?: { matrix?: { shard?: number[] } } }>;
    };

    expect(fastSelect).toContain('checkRealIoLane');
    expect(fastSelect).toContain('withWebSiblings');
    expect(contributing).toContain('`npm run lint:realio-lane`');
    expect(agentGuide).toContain('`npm run lint:realio-lane`');
    expect(agentGuide).toMatch(/sibling web test\s+in the same `src\/web-ui\/` directory/);

    expect(ci.jobs['mac-isolated-shards']?.strategy?.matrix?.include?.map((row: { shard: number }) => row.shard)).toEqual([1, 2, 3]);
    expect(contributing).toMatch(/two duration-balanced macOS shards plus a Linux POSIX shard, combined into `mac-isolated`/);

    expect(existsSync(resolve(process.cwd(), 'install.sh'))).toBe(true);
    expect(existsSync(resolve(process.cwd(), 'install.ps1'))).toBe(true);
    expect(contributing).toContain('powershell -ExecutionPolicy Bypass -File .\\install.ps1');

    const typeCheckRow = agentGuide.split('\n').find(line => line.startsWith('| Type check |'));
    expect(typeCheckRow).toContain('desktop/tsconfig.json');
    expect(contributing).toContain('| `npm run typecheck` | Strict backend, web and desktop type checks via `tsgo`');
    expect(claude).toContain('npm run typecheck         # optional full backend + web + desktop tsgo check for humans');
  });
});
