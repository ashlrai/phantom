import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { cmdFleetTestRestock } from '../src/cli/fleet-test-restock.js';
import {
  extractTestTitles,
  parseTestSupplyCorpus,
  runTestSupplyRestock,
} from '../src/core/driver/test-restock.js';

const NOW = new Date('2026-12-09T12:00:00Z');
const ENQ = String(Math.floor(NOW.getTime() / 1000));

const corpus = `# Test supply corpus

- phantom | test/foo.test.ts | rejects a truncated header | review on PR #1: branch uncovered
- phantom | test/foo.test.ts | accepts a padded payload | review on PR #1: branch uncovered
- phantom | test/foo.test.ts | refuses an empty frame | review on PR #1: branch uncovered
- phantom | test/foo.test.ts | bounds an oversized frame | review on PR #1: branch uncovered
`;

function fixture(opts: { corpusText?: string; queue?: string; testFile?: string } = {}): {
  dir: string; candidatesPath: string; queuePath: string; repoRoot: string;
} {
  const dir = mkdtempSync(join(tmpdir(), 'test-restock-'));
  const candidatesPath = join(dir, 'TEST-SUPPLY.md');
  writeFileSync(candidatesPath, opts.corpusText ?? corpus);
  const repoRoot = join(dir, 'checkout');
  mkdirSync(join(repoRoot, 'test'), { recursive: true });
  writeFileSync(join(repoRoot, 'package.json'), JSON.stringify({ name: '@ashlr/phantom' }));
  writeFileSync(join(repoRoot, 'test', 'foo.test.ts'), opts.testFile ?? [
    "import { describe, it, expect } from 'vitest';",
    "describe('foo', () => {",
    "  it('already present case', () => { expect(1).toBe(1); });",
    "  it.each([1, 2])('collector case %i', (n) => { expect(n).toBeGreaterThan(0); });",
    "  it.skipIf(process.platform === 'win32')('skipped collector case', () => {});",
    '});',
    '',
  ].join('\n'));
  const queuePath = join(dir, 'router-queue.md');
  writeFileSync(queuePath, opts.queue ?? '# queue\n');
  return { dir, candidatesPath, queuePath, repoRoot };
}

async function run(args: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const so = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { out.push(a.join(' ')); });
  const se = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { err.push(a.join(' ')); });
  try {
    const code = await cmdFleetTestRestock(args, { now: () => NOW });
    return { code, out: out.join('\n'), err: err.join('\n') };
  } finally { so.mockRestore(); se.mockRestore(); }
}

describe('parseTestSupplyCorpus', () => {
  it('extracts repo|file|title triples and ignores evidence plus non-bullet lines', () => {
    const parsed = parseTestSupplyCorpus(corpus);
    expect(parsed.malformed).toBe(0);
    expect(parsed.candidates).toHaveLength(4);
    expect(parsed.candidates[0]).toMatchObject({
      repo: 'phantom', file: 'test/foo.test.ts', title: 'rejects a truncated header',
    });
  });

  it('normalizes repo to its last path segment and counts malformed bullets', () => {
    const parsed = parseTestSupplyCorpus([
      '- ashlrai/Phantom | test/a.test.ts | case one | evidence here',
      '- phantom | test/a.test.ts | only three fields',
      '- phantom | test/a.test.ts | | empty title | evidence',
      '- phantom | test/a.test.ts | no evidence field',
      'prose is ignored',
      '```',
      '- phantom | test/a.test.ts | fenced example | evidence',
      '```',
    ].join('\n'));
    expect(parsed.candidates).toHaveLength(1);
    expect(parsed.candidates[0]!.repo).toBe('phantom');
    expect(parsed.malformed).toBe(3);
  });
});

describe('extractTestTitles', () => {
  it('reads direct, each-collector, skipIf and repeat titles but not describe blocks', () => {
    const titles = extractTestTitles([
      "describe('suite', () => {",
      "  it('direct case', () => {});",
      "  test.skip('skipped case', () => {});",
      "  it.each([1, 2])('each case %i', () => {});",
      '  it.each`a|b`(\'tagged each %s\', () => {});',
      "  it.skipIf(process.platform === 'win32')('conditional case', () => {});",
      "  it.runIf(true)('runif case', () => {});",
      "  it.repeat(2)('repeat case', () => {});",
      "  fit('focused case', () => {});",
      "  xit('excluded case', () => {});",
      '});',
    ].join('\n'));
    for (const expected of [
      'direct case', 'skipped case', 'each case %i', 'tagged each %s',
      'conditional case', 'runif case', 'repeat case', 'focused case', 'excluded case',
    ]) expect(titles).toContain(expected);
    expect(titles).not.toContain('suite');
  });
});

describe('phm fleet test-restock', () => {
  it('prints usage and exits 2 without --candidates or on bad flags', async () => {
    expect((await run([])).code).toBe(2);
    expect((await run(['--candidates'])).code).toBe(2);
    expect((await run(['--bogus', 'x', '--candidates', 'a'])).code).toBe(2);
    expect((await run(['--help'])).code).toBe(0);
  });

  it('exits 1 for unreadable candidates or a missing queue', async () => {
    const { queuePath } = fixture();
    expect((await run(['--candidates', '/nonexistent/CORPUS.md', '--queue', queuePath, '--json'])).code).toBe(1);
    const { candidatesPath } = fixture();
    expect((await run(['--candidates', candidatesPath, '--queue', '/nonexistent/queue.md', '--json'])).code).toBe(1);
  });

  it('dry-run emits READY rows and writes nothing', async () => {
    const { candidatesPath, queuePath, repoRoot } = fixture();
    const { code, out } = await run(['--candidates', candidatesPath, '--repo-root', repoRoot, '--queue', queuePath, '--json']);
    expect(code).toBe(0);
    const report = JSON.parse(out);
    expect(report.ok).toBe(true);
    expect(report.applied).toBe(false);
    expect(report.candidates_declared).toBe(4);
    expect(report.malformed).toBe(0);
    expect(report.existing_repo).toBe('phantom');
    expect(report.existing_cases).toBe(3);
    expect(report.added).toHaveLength(1);
    expect(report.added[0]).toMatch(/^- READY RQ-TESTSUPPLY-[A-Z0-9]+ \(P1, pool=codex-personal, tier=work, repo=phantom, size<=200, src=leader\): Add tests to test\/foo\.test\.ts for: /);
    expect(report.added[0]).not.toContain('enq=');
    expect(readFileSync(queuePath, 'utf8')).toBe('# queue\n');
  });

  it('--apply appends enqueued READY rows once and stays idempotent', async () => {
    const { candidatesPath, queuePath, repoRoot } = fixture();
    const first = await run(['--candidates', candidatesPath, '--repo-root', repoRoot, '--queue', queuePath, '--apply', '--json']);
    expect(first.code).toBe(0);
    const applied = JSON.parse(first.out);
    expect(applied.applied).toBe(true);
    expect(applied.added).toHaveLength(1);
    expect(applied.added[0]).toContain(`enq=${ENQ}`);
    const queue = readFileSync(queuePath, 'utf8');
    expect(queue).toContain('RQ-TESTSUPPLY-');
    expect(queue).toContain(`enq=${ENQ}`);

    const second = await run(['--candidates', candidatesPath, '--repo-root', repoRoot, '--queue', queuePath, '--apply', '--json']);
    expect(second.code).toBe(0);
    expect(JSON.parse(second.out).added).toEqual([]);
    expect(readFileSync(queuePath, 'utf8')).toBe(queue);
  });

  it('suppresses cases the checkout already contains and waits for four novel ones', async () => {
    const withExisting = `# corpus\n` + [
      '- phantom | test/foo.test.ts | already present case | evidence',
      '- phantom | test/foo.test.ts | collector case %i | evidence',
      '- phantom | test/foo.test.ts | skipped collector case | evidence',
      '- phantom | test/foo.test.ts | brand new case one | evidence',
      '- phantom | test/foo.test.ts | brand new case two | evidence',
      '- phantom | test/foo.test.ts | brand new case three | evidence',
    ].join('\n') + '\n';
    const { candidatesPath, queuePath, repoRoot } = fixture({ corpusText: withExisting });
    const { code, out } = await run(['--candidates', candidatesPath, '--repo-root', repoRoot, '--queue', queuePath, '--json']);
    expect(code).toBe(0);
    const report = JSON.parse(out);
    // Three existing titles suppress; only three novel remain — below the
    // seam's four-case floor, so nothing mints.
    expect(report.existing_cases).toBe(3);
    expect(report.added).toEqual([]);
  });

  it('mints when four or more novel cases survive the existing-case scan', async () => {
    const withExisting = `# corpus\n` + [
      '- phantom | test/foo.test.ts | already present case | evidence',
      '- phantom | test/foo.test.ts | novel case one | evidence',
      '- phantom | test/foo.test.ts | novel case two | evidence',
      '- phantom | test/foo.test.ts | novel case three | evidence',
      '- phantom | test/foo.test.ts | novel case four | evidence',
    ].join('\n') + '\n';
    const { candidatesPath, queuePath, repoRoot } = fixture({ corpusText: withExisting });
    const { code, out } = await run(['--candidates', candidatesPath, '--repo-root', repoRoot, '--queue', queuePath, '--json']);
    expect(code).toBe(0);
    const report = JSON.parse(out);
    expect(report.added).toHaveLength(1);
    expect(report.added[0]).toContain('novel case four');
    expect(report.added[0]).not.toContain('already present case');
  });

  it('does not scan candidate files for other repos', async () => {
    const otherRepo = `# corpus\n` + [1, 2, 3, 4].map(i =>
      `- locus | test/foo.test.ts | other repo case ${i} | evidence`,
    ).join('\n') + '\n';
    const { candidatesPath, queuePath, repoRoot } = fixture({ corpusText: otherRepo });
    const { code, out } = await run(['--candidates', candidatesPath, '--repo-root', repoRoot, '--queue', queuePath, '--json']);
    expect(code).toBe(0);
    const report = JSON.parse(out);
    // repo=locus candidates never match the phantom checkout's scan, so all
    // four titles are novel and one batch mints for repo=locus.
    expect(report.existing_cases).toBe(0);
    expect(report.added).toHaveLength(1);
    expect(report.added[0]).toContain('repo=locus');
  });
});

describe('runTestSupplyRestock', () => {
  it('honors --repo override for the scanned label', async () => {
    const { candidatesPath, queuePath, repoRoot } = fixture();
    const result = await runTestSupplyRestock({
      candidatesPath, queuePath, repoRoot, repo: 'phantom', now: NOW,
    });
    expect(result.existingRepo).toBe('phantom');
    expect(result.existingCases).toBe(3);
    expect(result.added).toHaveLength(1);
  });

  it('skips the scan when no repo label resolves', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'test-restock-norepo-'));
    const candidatesPath = join(dir, 'CORPUS.md');
    writeFileSync(candidatesPath, corpus);
    // A checkout path whose basename cannot be a repo label and no
    // package.json: the scan has no honest repo to attribute cases to.
    const repoRoot = join(dir, 'Bad Name!');
    mkdirSync(repoRoot, { recursive: true });
    const queuePath = join(dir, 'queue.md');
    writeFileSync(queuePath, '# queue\n');
    const result = await runTestSupplyRestock({
      candidatesPath, queuePath, repoRoot, repo: '!!!', now: NOW,
    });
    expect(result.existingRepo).toBeNull();
    expect(result.existingCases).toBe(0);
    expect(result.added).toHaveLength(1);
  });
});
