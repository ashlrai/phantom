/**
 * Behavior tests for `ashlr orient` (src/cli/orient.ts) — the session-start
 * command for agents and humans.
 *
 * Pins the documented M31 CLI-first agent contract:
 *   - `--json` emits one OrientResult JSON document on stdout, no ANSI, exit 0
 *   - sections are best-effort; a missing store yields empty sections
 *   - exit codes: 0 success, 2 bad usage
 *   - under --json, help and usage errors never put ANSI text on stdout
 */

import { describe, expect, it, vi } from 'vitest';
import type { OrientResult } from '../src/core/types.js';

const buildOrientation = vi.hoisted(() => vi.fn());
vi.mock('../src/core/orient.js', () => ({ buildOrientation }));

import { cmdOrient } from '../src/cli/orient.js';

const ESC = '\u001b';

function fixture(repo: string | null = null): OrientResult {
  return {
    generatedAt: '2026-12-16T00:00:00.000Z',
    repo,
    genomeHits: [
      { title: 'Prefer small diffs', text: 'keep diffs reviewable', score: 0.9, project: null },
    ],
    health: { score: 82, grade: 'B', worstDimensions: ['tests'] },
    backlogItems: [
      { id: 'b1', source: 'bugs', title: 'Fix flaky timer test', score: 7 },
    ],
    pendingProposals: 2,
    attention: { dirtyRepos: 3, staleRepos: 1 },
  };
}

async function run(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const so = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    out.push(String(chunk));
    return true;
  });
  const se = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
    err.push(String(chunk));
    return true;
  });
  const lo = vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => out.push(parts.join(' ') + '\n'));
  const le = vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => err.push(parts.join(' ') + '\n'));
  try {
    return { code: await cmdOrient(args), stdout: out.join(''), stderr: err.join('') };
  } finally {
    so.mockRestore();
    se.mockRestore();
    lo.mockRestore();
    le.mockRestore();
  }
}

describe('ashlr orient --json', () => {
  it('emits one OrientResult document on stdout, no ANSI, exit 0', async () => {
    buildOrientation.mockResolvedValueOnce(fixture());
    const r = await run(['--json']);
    expect(r.code).toBe(0);
    expect(r.stderr).toBe('');
    expect(r.stdout).not.toContain(ESC);
    const result = JSON.parse(r.stdout) as OrientResult;
    expect(result).toEqual(fixture());
    expect(result).toMatchObject({
      generatedAt: expect.any(String),
      repo: null,
      genomeHits: expect.any(Array),
      backlogItems: expect.any(Array),
      pendingProposals: expect.any(Number),
    });
  });

  it('passes --repo through to the orientation builder', async () => {
    buildOrientation.mockResolvedValueOnce(fixture('/repos/demo'));
    const r = await run(['--repo', '/repos/demo', '--json']);
    expect(r.code).toBe(0);
    expect(buildOrientation).toHaveBeenCalledWith(expect.anything(), '/repos/demo');
    expect((JSON.parse(r.stdout) as OrientResult).repo).toBe('/repos/demo');
  });
});

describe('ashlr orient human output', () => {
  it('prints every orientation section', async () => {
    buildOrientation.mockResolvedValueOnce(fixture());
    const r = await run([]);
    expect(r.code).toBe(0);
    for (const section of ['ashlr orient', 'Memory', 'Health', 'Backlog', 'Attention', 'Inbox']) {
      expect(r.stdout).toContain(section);
    }
    expect(r.stdout).toContain('Prefer small diffs');
    expect(r.stdout).toContain('Fix flaky timer test');
    expect(r.stdout).toContain('pending proposal');
  });

  it('names the repo when scoped', async () => {
    buildOrientation.mockResolvedValueOnce(fixture('/repos/demo'));
    const r = await run(['--repo', '/repos/demo']);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('/repos/demo');
  });
});

describe('ashlr orient usage surface', () => {
  for (const arg of ['--help', '-h', 'help'] as const) {
    it(`prints help and exits 0 for ${JSON.stringify(arg)}`, async () => {
      const r = await run([arg]);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain('ashlr orient');
      expect(r.stdout).toContain('--repo');
      expect(buildOrientation).not.toHaveBeenCalled();
    });
  }

  it('under --json, help is a JSON document (never ANSI on the contract channel)', async () => {
    const r = await run(['--json', '--help']);
    expect(r.code).toBe(0);
    expect(r.stdout).not.toContain(ESC);
    expect(() => JSON.parse(r.stdout)).not.toThrow();
    expect(JSON.parse(r.stdout)).toMatchObject({ usage: expect.stringContaining('orient') });
  });

  it('rejects an unknown argument with exit 2 and the flag named on stderr', async () => {
    const r = await run(['--bogus']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('unknown argument: --bogus');
    expect(buildOrientation).not.toHaveBeenCalled();
  });

  it('rejects --repo without a value with exit 2', async () => {
    const r = await run(['--repo']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('--repo requires a path');
    const r2 = await run(['--repo', '--json']);
    expect(r2.code).toBe(2);
  });

  it('under --json, a usage error stays machine-readable (no ANSI on stdout)', async () => {
    const r = await run(['--json', '--bogus']);
    expect(r.code).toBe(2);
    expect(r.stdout).not.toContain(ESC);
    expect(() => JSON.parse(r.stdout)).not.toThrow();
    const doc = JSON.parse(r.stdout) as { schemaVersion: number; error: { code: string; message: string } };
    expect(doc.schemaVersion).toBe(1);
    expect(doc.error.code).toBe('invalid-usage');
    expect(doc.error.message).toContain('--bogus');
  });
});
