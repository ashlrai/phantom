import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { cmdFleetTestSupply } from '../src/cli/fleet-test-supply.js';
import { defaultTestSupplyQueuePath } from '../src/core/driver/test-supply-run.js';
import type { TestSupplyCase } from '../src/core/driver/test-supply.js';

const cases = (count: number, file = 'test/example.test.ts', repo = 'phantom', prefix = 'Case'): TestSupplyCase[] =>
  Array.from({ length: count }, (_, index) => ({ repo, file, title: `${prefix} ${index + 1}` }));

function fixture(): { dir: string; candidatesPath: string; existingPath: string; activePath: string; queuePath: string } {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-test-supply-'));
  const candidatesPath = join(dir, 'candidates.json');
  const existingPath = join(dir, 'existing.json');
  const activePath = join(dir, 'active.json');
  const queuePath = join(dir, 'queue', 'router-queue.md');
  mkdirSync(join(dir, 'queue'), { recursive: true });
  writeFileSync(candidatesPath, JSON.stringify(cases(5)));
  writeFileSync(existingPath, JSON.stringify([]));
  writeFileSync(activePath, JSON.stringify([]));
  writeFileSync(queuePath, '# queue\n');
  return { dir, candidatesPath, existingPath, activePath, queuePath };
}

async function run(args: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const so = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { out.push(a.join(' ')); });
  const se = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { err.push(a.join(' ')); });
  try {
    const code = await cmdFleetTestSupply(args);
    return { code, out: out.join('\n'), err: err.join('\n') };
  } finally { so.mockRestore(); se.mockRestore(); }
}

describe('phm fleet test-supply', () => {
  it('prints usage and exits 2 without the required evidence files', async () => {
    expect((await run([])).code).toBe(2);
    expect((await run(['--help'])).code).toBe(0);
    expect((await run(['-h'])).code).toBe(0);
    const { candidatesPath, queuePath } = fixture();
    expect((await run(['--candidates', candidatesPath])).code).toBe(2);
    expect((await run(['--candidates', candidatesPath, '--existing', queuePath, '--bogus'])).code).toBe(2);
    expect((await run(['--candidates'])).code).toBe(2);
  });

  it('exits 1 for unreadable, invalid or non-array evidence', async () => {
    const { candidatesPath, existingPath, queuePath } = fixture();
    expect((await run(['--candidates', '/nonexistent/c.json', '--existing', existingPath, '--queue', queuePath, '--json'])).code).toBe(1);
    writeFileSync(candidatesPath, 'not json');
    expect((await run(['--candidates', candidatesPath, '--existing', existingPath, '--queue', queuePath, '--json'])).code).toBe(1);
    writeFileSync(candidatesPath, '{"repo":"phantom"}');
    expect((await run(['--candidates', candidatesPath, '--existing', existingPath, '--queue', queuePath, '--json'])).code).toBe(1);
    writeFileSync(candidatesPath, JSON.stringify([{ repo: 'phantom', file: 'test/x.test.ts' }]));
    const { code, out } = await run(['--candidates', candidatesPath, '--existing', existingPath, '--queue', queuePath, '--json']);
    expect(code).toBe(1);
    expect(JSON.parse(out).ok).toBe(false);
  });

  it('dry-runs the plan with diagnostics and writes nothing', async () => {
    const { candidatesPath, existingPath, activePath, queuePath } = fixture();
    writeFileSync(candidatesPath, JSON.stringify([
      ...cases(5),
      ...cases(4, 'test/busy.test.ts'),
      ...cases(4, 'test/known.test.ts'),
      { repo: 'phantom', file: '../escape.test.ts', title: 'Bad path' },
      ...cases(2, 'test/small.test.ts', 'phantom', 'Small'),
      { repo: 'phantom', file: 'test/example.test.ts', title: 'Case 1' },
      { repo: 'phantom', file: 'test/known.test.ts', title: 'Case 1' },
    ]));
    writeFileSync(existingPath, JSON.stringify(cases(4, 'test/known.test.ts')));
    writeFileSync(activePath, JSON.stringify([{ repo: 'phantom', file: 'test/busy.test.ts' }]));
    const before = readFileSync(queuePath, 'utf8');
    const { code, out } = await run([
      '--candidates', candidatesPath, '--existing', existingPath, '--active', activePath,
      '--queue', queuePath, '--json',
    ]);
    expect(code).toBe(0);
    const report = JSON.parse(out);
    expect(report.schema).toBe('fleet.test-supply.v1');
    expect(report.ok).toBe(true);
    expect(report.applied).toBe(false);
    expect(report.queued).toEqual([]);
    expect(report.counts).toEqual({ candidates: 18, existing: 4, activeFiles: 1 });
    expect(report.plan.batches).toHaveLength(1);
    expect(report.plan.batches[0].id).toMatch(/^RQ-TESTSUPPLY-[A-Z0-9]{16}$/);
    expect(report.plan.batches[0].line).toContain('- READY RQ-TESTSUPPLY-');
    expect(report.plan.batches[0].titles).toHaveLength(5);
    const reasons = report.plan.dropped.map((d: { reason: string }) => d.reason);
    expect(reasons).toContain('invalid-input');
    expect(reasons).toContain('file-busy');
    expect(reasons).toContain('already-known');
    expect(report.plan.withheld).toEqual([
      expect.objectContaining({ repo: 'phantom', file: 'test/small.test.ts', cases: 2, reason: 'below-minimum' }),
    ]);
    expect(readFileSync(queuePath, 'utf8')).toBe(before);
  });

  it('--apply persists the minted lines once under the queue lock and dedups on rerun', async () => {
    const { candidatesPath, existingPath, queuePath } = fixture();
    const first = await run([
      '--candidates', candidatesPath, '--existing', existingPath,
      '--queue', queuePath, '--apply', '--json',
    ]);
    expect(first.code).toBe(0);
    const applied = JSON.parse(first.out);
    expect(applied.applied).toBe(true);
    expect(applied.queued).toHaveLength(1);
    const queueText = readFileSync(queuePath, 'utf8');
    expect(queueText).toContain(`# queue\n- READY ${applied.queued[0]} (P1, pool=codex-personal, tier=work, repo=phantom`);
    expect(queueText).toContain('Add tests to test/example.test.ts for: Case 1 | Case 2 | Case 3 | Case 4 | Case 5.');
    expect(queueText).not.toContain('research-digest.lock');
    const second = await run([
      '--candidates', candidatesPath, '--existing', existingPath,
      '--queue', queuePath, '--apply', '--json',
    ]);
    expect(second.code).toBe(0);
    const rerun = JSON.parse(second.out);
    expect(rerun.queued).toEqual([]);
    expect(rerun.plan.batches).toEqual([]);
    // The minted READY row now marks the file busy, so every candidate drops.
    expect(rerun.plan.dropped).toHaveLength(5);
    expect(rerun.plan.dropped.every((d: { reason: string }) => d.reason === 'file-busy')).toBe(true);
    expect(readFileSync(queuePath, 'utf8')).toBe(queueText);
  });

  it('--apply refuses a held lock and leaves the queue untouched', async () => {
    const { candidatesPath, existingPath, queuePath } = fixture();
    writeFileSync(`${queuePath}.research-digest.lock`, '{}');
    const { code, out } = await run([
      '--candidates', candidatesPath, '--existing', existingPath,
      '--queue', queuePath, '--apply', '--json',
    ]);
    expect(code).toBe(1);
    expect(JSON.parse(out).ok).toBe(false);
    expect(readFileSync(queuePath, 'utf8')).toBe('# queue\n');
  });

  it('exits 1 when the queue is missing or unreadable', async () => {
    const { candidatesPath, existingPath, dir } = fixture();
    const missing = join(dir, 'no-queue.md');
    const { code } = await run(['--candidates', candidatesPath, '--existing', existingPath, '--queue', missing]);
    expect(code).toBe(1);
  });

  it('prints a readable dry-run plan without --json', async () => {
    const { candidatesPath, existingPath, queuePath } = fixture();
    const { code, out } = await run([
      '--candidates', candidatesPath, '--existing', existingPath, '--queue', queuePath,
    ]);
    expect(code).toBe(0);
    expect(out).toContain('dry-run');
    expect(out).toContain('RQ-TESTSUPPLY-');
    expect(out).toContain('Add tests to test/example.test.ts');
  });

  it('resolves the default queue under ASHLR_RUNS_DIR or ~/.ashlr-runs', () => {
    const saved = process.env.ASHLR_RUNS_DIR;
    try {
      process.env.ASHLR_RUNS_DIR = '/tmp/runs-x';
      expect(defaultTestSupplyQueuePath('/home/u')).toBe('/tmp/runs-x/queue/router-queue.md');
      delete process.env.ASHLR_RUNS_DIR;
      expect(defaultTestSupplyQueuePath('/home/u')).toBe('/home/u/.ashlr-runs/queue/router-queue.md');
      process.env.ASHLR_RUNS_DIR = 'relative/runs';
      expect(defaultTestSupplyQueuePath('/home/u')).toBe('/home/u/.ashlr-runs/queue/router-queue.md');
    } finally {
      if (saved === undefined) delete process.env.ASHLR_RUNS_DIR; else process.env.ASHLR_RUNS_DIR = saved;
    }
  });

  it('--emit-existing scans a checkout and writes the --existing snapshot', async () => {
    const { dir } = fixture();
    const root = join(dir, 'checkout');
    mkdirSync(join(root, 'test', 'deep'), { recursive: true });
    writeFileSync(join(root, 'test', 'one.test.ts'), [
      "import { it } from 'vitest';",
      "it('first case', () => {});",
      "it.each([[1]])('row %s', () => {});",
      '// it(\'commented\', () => {});',
    ].join('\n'));
    writeFileSync(join(root, 'test', 'deep', 'two.test.tsx'), "test(`static template`, () => {});");
    writeFileSync(join(root, 'test', 'notes.md'), "it('not code', () => {});");
    const out = join(dir, 'snap', 'existing.json');
    const { code, out: text } = await run(['--emit-existing', out, '--root', root, '--repo', 'phantom']);
    expect(code).toBe(0);
    expect(text).toContain('test-supply cases: 3 case(s)');
    expect(text).toContain(out);
    const written = JSON.parse(readFileSync(out, 'utf8')) as TestSupplyCase[];
    expect(written).toEqual([
      { repo: 'phantom', file: 'test/deep/two.test.tsx', title: 'static template' },
      { repo: 'phantom', file: 'test/one.test.ts', title: 'first case' },
      { repo: 'phantom', file: 'test/one.test.ts', title: 'row %s' },
    ]);

    // --json reports the same scan without the case rows.
    const { code: jsonCode, out: jsonOut } = await run(['--emit-existing', join(dir, 'snap2.json'), '--root', root, '--json']);
    expect(jsonCode).toBe(0);
    const report = JSON.parse(jsonOut);
    expect(report.ok).toBe(true);
    expect(report.schema).toBe('fleet.test-supply-cases.v1');
    expect(report.cases).toBe(3);
    expect(report.filesScanned).toBe(2);
  });

  it('--emit-existing refuses consume-side flags and missing roots honestly', async () => {
    const { candidatesPath, existingPath, queuePath, dir } = fixture();
    const out = join(dir, 'existing.json');
    expect((await run(['--emit-existing', out, '--candidates', candidatesPath])).code).toBe(2);
    expect((await run(['--emit-existing', out, '--existing', existingPath])).code).toBe(2);
    expect((await run(['--emit-existing', out, '--apply'])).code).toBe(2);
    expect((await run(['--emit-existing', out, '--queue', queuePath])).code).toBe(2);
    expect((await run(['--emit-existing'])).code).toBe(2);
    expect((await run(['--emit-existing', out, '--root', join(dir, 'missing')])).code).toBe(1);
    // Consume-side flags stay meaningless outside emit mode.
    expect((await run(['--candidates', candidatesPath, '--existing', existingPath, '--root', dir])).code).toBe(2);
    expect((await run(['--candidates', candidatesPath, '--existing', existingPath, '--repo', 'phantom'])).code).toBe(2);
  });
});
