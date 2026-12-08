import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import {
  collectCiDiffPaths,
  parseGitNameStatusZ,
  readCiPathsFile,
} from '../src/core/ci/diff-paths.js';
import { cmdCiRiskTier } from '../src/cli/ci-risk-tier.js';
import { cmdCiBaseline } from '../src/cli/ci-baseline.js';

describe('parseGitNameStatusZ', () => {
  it('keeps single-path statuses and both endpoints of renames and copies', () => {
    const out = parseGitNameStatusZ(
      'M\0src/a.ts\0A\0docs/new.md\0D\0old.txt\0R100\0src/old.ts\0docs/old.md\0C75\0src/base.ts\0src/copy.ts\0',
    );
    expect(out).toEqual([
      'docs/new.md',
      'docs/old.md',
      'old.txt',
      'src/a.ts',
      'src/base.ts',
      'src/copy.ts',
      'src/old.ts',
    ]);
  });

  it('sorts and deduplicates paths', () => {
    expect(parseGitNameStatusZ('M\0b.ts\0M\0a.ts\0M\0b.ts\0')).toEqual(['a.ts', 'b.ts']);
    expect(parseGitNameStatusZ('')).toEqual([]);
  });

  it.each([
    'M\0',
    'not-a-status\0path\0',
    'R100\0only-one\0',
    'M\0\0',
  ])('rejects malformed records: %j', (out) => {
    expect(() => parseGitNameStatusZ(out)).toThrow('unparseable');
  });
});

describe('collectCiDiffPaths', () => {
  it('asks git for a NUL-safe name-status diff of base...head', async () => {
    const seen: { args: string[]; cwd: string }[] = [];
    const paths = await collectCiDiffPaths({
      base: 'origin/master',
      head: 'HEAD',
      cwd: '/repo',
      run: async (args, cwd) => {
        seen.push({ args, cwd });
        return 'M\0docs/x.md\0';
      },
    });
    expect(seen).toEqual([{
      args: ['diff', '--name-status', '-z', '--find-renames', 'origin/master...HEAD'],
      cwd: '/repo',
    }]);
    expect(paths).toEqual(['docs/x.md']);
  });

  it('defaults head to HEAD and cwd to the process directory', async () => {
    let range = '';
    await collectCiDiffPaths({
      base: 'main',
      run: async (args) => {
        range = args[args.length - 1]!;
        return '';
      },
    });
    expect(range).toBe('main...HEAD');
  });
});

describe('readCiPathsFile', () => {
  const dir = () => mkdtempSync(join(tmpdir(), 'ci-paths-'));

  it('reads a JSON array of strings', async () => {
    const file = join(dir(), 'paths.json');
    writeFileSync(file, '["README.md", "src/a.ts"]');
    expect(await readCiPathsFile(file)).toEqual(['README.md', 'src/a.ts']);
  });

  it('reads one path per line, skipping blanks and comments', async () => {
    const file = join(dir(), 'paths.txt');
    writeFileSync(file, '# complete diff\nREADME.md\n\ndocs/x.md\n');
    expect(await readCiPathsFile(file)).toEqual(['README.md', 'docs/x.md']);
  });

  it('returns an empty list for an empty file and rejects bad shapes', async () => {
    const empty = join(dir(), 'empty.txt');
    writeFileSync(empty, '  \n');
    expect(await readCiPathsFile(empty)).toEqual([]);
    const bad = join(dir(), 'bad.json');
    writeFileSync(bad, '[1, 2]');
    await expect(readCiPathsFile(bad)).rejects.toThrow('array of strings');
    const broken = join(dir(), 'broken.json');
    writeFileSync(broken, '["a.ts",');
    await expect(readCiPathsFile(broken)).rejects.toThrow('not valid JSON');
  });
});

describe('phm ci risk-tier', () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const err = vi.spyOn(console, 'error').mockImplementation(() => {});

  it('prints usage for --help and rejects bad argv', async () => {
    log.mockClear();
    err.mockClear();
    expect(await cmdCiRiskTier(['--help'])).toBe(0);
    expect(String(log.mock.calls[0]![0])).toContain('phm ci risk-tier');
    expect(await cmdCiRiskTier(['--bogus'])).toBe(2);
    expect(await cmdCiRiskTier([])).toBe(2);
    expect(await cmdCiRiskTier(['README.md', '--base', 'main'])).toBe(2);
    expect(await cmdCiRiskTier(['--head', 'HEAD'])).toBe(2);
    expect(await cmdCiRiskTier(['--paths-file', 'x', '--cwd', '/tmp'])).toBe(2);
  });

  it('classifies positional paths in text and JSON forms', async () => {
    log.mockClear();
    expect(await cmdCiRiskTier(['README.md', 'docs/x.md'])).toBe(0);
    expect(String(log.mock.calls[0]![0])).toContain('tier: smoke');
    log.mockClear();
    expect(await cmdCiRiskTier(['src/a.ts', '--json'])).toBe(0);
    const decision = JSON.parse(String(log.mock.calls[0]![0]));
    expect(decision).toMatchObject({ schema: 'ci-risk-tier.v1', tier: 'full' });
  });

  it('reads paths from a file', async () => {
    log.mockClear();
    const file = join(mkdtempSync(join(tmpdir(), 'ci-paths-')), 'paths.txt');
    writeFileSync(file, 'docs/only.md\n');
    expect(await cmdCiRiskTier(['--paths-file', file, '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls[0]![0]))).toMatchObject({ tier: 'smoke' });
  });

  it('is reachable through the phm ci dispatcher', async () => {
    log.mockClear();
    expect(await cmdCiBaseline(['risk-tier', 'README.md', '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls[0]![0]))).toMatchObject({ tier: 'smoke' });
  });
});
