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
    // The fast OS lanes: macos is a single job, windows is sharded in two.
    const fastOsJobs = ['fast-macos', 'fast-windows-1', 'fast-windows-2'];
    for (const event of ['pull_request', 'merge_group']) {
      expect(jobs['fast-gate'].if).toContain(`github.event_name == '${event}'`);
      for (const name of fastOsJobs) {
        expect(jobs[name].if).toContain(`github.event_name == '${event}'`);
      }
      for (const os of ['macos', 'windows']) {
        expect(jobs[`install-smoke-${os}`].if).toContain(`github.event_name == '${event}'`);
      }
    }
    for (const name of fastOsJobs) {
      expect(jobs[name].if).toContain("needs.classify.outputs.os_sensitive == 'true'");
    }
    expect(jobs['install-smoke-macos'].if).toContain("needs.classify.outputs.xplat_install == 'true'");
    expect(jobs['install-smoke-linux'].if).toContain("needs.classify.outputs.xplat_install == 'true'");
    expect(jobs['install-smoke-windows'].if).toContain("needs.classify.outputs.windows_install == 'true'");
    expect(jobs['install-smoke-windows'].if).not.toContain("needs.classify.outputs.xplat_install == 'true'");
    expect(content).toContain('for OS-sensitive changes and install smoke tests for cross-platform install');
    expect(content).not.toMatch(/Merge Gate`? (still |stays |remains )?(runs )?the full (CI )?check/);
    expect(content).not.toMatch(/full CI check remains the merge gate/);
    expect(content).not.toContain('ci:full-mac');
    expect(content).toContain('docs/CONTRIBUTE-WITH-AN-AGENT.md#6-what-ci-requires');
  });
});
