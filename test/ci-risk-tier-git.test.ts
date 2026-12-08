import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { cmdCiRiskTier } from '../src/cli/ci-risk-tier.js';

const git = (cwd: string, args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8' });

describe('phm ci risk-tier over a real git diff', () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});

  it('classifies committed ranges and keeps both rename endpoints', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'ci-risk-repo-'));
    git(repo, ['init', '-q']);
    git(repo, ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init', '--allow-empty']);
    mkdirSync(join(repo, 'docs'));
    mkdirSync(join(repo, 'src'));
    writeFileSync(join(repo, 'docs', 'guide.md'), '# guide\n');
    writeFileSync(join(repo, 'src', 'a.ts'), 'export const a = 1;\n');
    git(repo, ['add', '-A']);
    git(repo, ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'base']);
    const base = git(repo, ['rev-parse', 'HEAD']).trim();

    // Docs-only commit: the diff is exactly docs/extra.md -> smoke.
    writeFileSync(join(repo, 'docs', 'extra.md'), 'more\n');
    git(repo, ['add', '-A']);
    git(repo, ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'docs']);
    log.mockClear();
    expect(await cmdCiRiskTier(['--base', base, '--cwd', repo, '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls[0]![0]))).toMatchObject({ tier: 'smoke' });

    // A rename src/a.ts -> docs/a.md must stay full: the SOURCE endpoint is
    // code even though the destination reads as documentation.
    git(repo, ['mv', 'src/a.ts', 'docs/a.md']);
    git(repo, ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'rename']);
    log.mockClear();
    expect(await cmdCiRiskTier(['--base', 'HEAD~1', '--cwd', repo, '--json'])).toBe(0);
    const renamed = JSON.parse(String(log.mock.calls[0]![0]));
    expect(renamed.tier).toBe('full');
    expect(renamed.reasons.map((r: { path: string }) => r.path).sort())
      .toEqual(['docs/a.md', 'src/a.ts']);
  });
});
