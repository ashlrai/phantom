import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { cmdFleetResearchRestock } from '../src/cli/fleet-research-restock.js';
import { defaultResearchRestockQueuePath } from '../src/core/driver/research-restock-run.js';

const TOPICS = [
  '# Fixture',
  '- ALPHA | Compare retrieval evaluation methods',
  '- BETA | Measure source freshness',
  '- GAMMA | Compare local research indexes',
  '- DELTA | Improve research handoffs',
  '- EPSILON | Investigate frozen deployment work',
  '- UNSAFE | Change .github/workflows/build.yml',
].join('\n');

const day = (): string => new Date().toISOString().slice(0, 10).replaceAll('-', '');

function fixture(): { dir: string; topicsPath: string; queuePath: string } {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-research-restock-'));
  const topicsPath = join(dir, 'TOPICS.md');
  const queuePath = join(dir, 'queue', 'router-queue.md');
  mkdirSync(join(dir, 'queue'), { recursive: true });
  writeFileSync(topicsPath, `${TOPICS}\n`);
  writeFileSync(queuePath, '# queue\n');
  return { dir, topicsPath, queuePath };
}

async function run(args: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const so = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { out.push(a.join(' ')); });
  const se = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { err.push(a.join(' ')); });
  try {
    const code = await cmdFleetResearchRestock(args);
    return { code, out: out.join('\n'), err: err.join('\n') };
  } finally { so.mockRestore(); se.mockRestore(); }
}

describe('phm fleet research-restock', () => {
  it('prints usage and exits 2 without --topics or on bad usage', async () => {
    expect((await run([])).code).toBe(2);
    expect((await run(['--help'])).code).toBe(0);
    expect((await run(['-h'])).code).toBe(0);
    const { topicsPath, queuePath } = fixture();
    expect((await run(['--topics', topicsPath, '--bogus'])).code).toBe(2);
    expect((await run(['--topics'])).code).toBe(2);
    expect((await run(['--topics', topicsPath, '--topics', topicsPath])).code).toBe(2);
    expect((await run(['--topics', topicsPath, '--daily-target', '5'])).code).toBe(2);
    expect((await run(['--topics', topicsPath, '--daily-target', '2.5'])).code).toBe(2);
    expect((await run(['--topics', topicsPath, '--queue', queuePath, '--queue', queuePath])).code).toBe(2);
  });

  it('exits 1 for unreadable topics or a missing queue', async () => {
    const { topicsPath, queuePath, dir } = fixture();
    const missingTopics = join(dir, 'no-topics.md');
    expect((await run(['--topics', missingTopics, '--queue', queuePath, '--json'])).code).toBe(1);
    writeFileSync(topicsPath, 'not a topics file');
    // A topics file with no grammar bullets still plans — the seam adds nothing.
    const empty = await run(['--topics', topicsPath, '--queue', queuePath, '--json']);
    expect(empty.code).toBe(0);
    expect(JSON.parse(empty.out).added).toEqual([]);
    const missingQueue = join(dir, 'no-queue.md');
    expect((await run(['--topics', topicsPath, '--queue', missingQueue])).code).toBe(1);
  });

  it('dry-runs the minted lines with counts and writes nothing', async () => {
    const { topicsPath, queuePath } = fixture();
    const before = readFileSync(queuePath, 'utf8');
    const { code, out } = await run([
      '--topics', topicsPath, '--queue', queuePath, '--json',
    ]);
    expect(code).toBe(0);
    const report = JSON.parse(out);
    expect(report.schema).toBe('fleet.research-restock.v1');
    expect(report.ok).toBe(true);
    expect(report.applied).toBe(false);
    expect(report.day).toBe(day());
    expect(report.dailyTarget).toBe(3);
    // UNSAFE is a grammar-declared id the seam later drops for its .github question.
    expect(report.counts).toEqual({ topicIds: 6, existingToday: 0, holds: 0 });
    expect(report.added).toHaveLength(3);
    for (const line of report.added) {
      expect(line).toMatch(new RegExp(`^RQ-RESEARCH-${day()}-[A-Z-]+ \\(P2, pool=codex-personal, tier=work, repo=phantom\\): Research `));
      expect(line).not.toContain('.github');
    }
    expect(readFileSync(queuePath, 'utf8')).toBe(before);
  });

  it('honours --hold phrases and --daily-target in the plan', async () => {
    const { topicsPath, queuePath } = fixture();
    const { code, out } = await run([
      '--topics', topicsPath, '--queue', queuePath,
      '--hold', 'ALPHA', '--hold', 'frozen deployment',
      '--daily-target', '2', '--json',
    ]);
    expect(code).toBe(0);
    const report = JSON.parse(out);
    expect(report.dailyTarget).toBe(2);
    expect(report.counts.holds).toBe(2);
    expect(report.added).toHaveLength(2);
    const text = report.added.join('\n');
    expect(text).not.toContain('ALPHA');
    expect(text).not.toContain('frozen deployment');
  });

  it('counts today\'s existing ids against the quota', async () => {
    const { topicsPath, queuePath } = fixture();
    writeFileSync(queuePath, `# queue\nRQ-RESEARCH-${day()}-ALPHA (P2, pool=codex-personal, tier=work, repo=phantom): Research already queued.\n`);
    const { code, out } = await run(['--topics', topicsPath, '--queue', queuePath, '--json']);
    expect(code).toBe(0);
    const report = JSON.parse(out);
    expect(report.counts.existingToday).toBe(1);
    expect(report.added).toHaveLength(2);
  });

  it('--apply persists the minted lines once under the queue lock and dedups on rerun', async () => {
    const { topicsPath, queuePath } = fixture();
    const first = await run([
      '--topics', topicsPath, '--queue', queuePath, '--apply', '--json',
    ]);
    expect(first.code).toBe(0);
    const applied = JSON.parse(first.out);
    expect(applied.applied).toBe(true);
    expect(applied.added).toHaveLength(3);
    const queueText = readFileSync(queuePath, 'utf8');
    expect(queueText).toContain(`# queue\n${applied.added[0]}`);
    for (const line of applied.added) expect(queueText).toContain(line);
    expect(queueText).not.toContain('research-digest.lock');
    const second = await run([
      '--topics', topicsPath, '--queue', queuePath, '--apply', '--json',
    ]);
    expect(second.code).toBe(0);
    const rerun = JSON.parse(second.out);
    expect(rerun.added).toEqual([]);
    expect(rerun.counts.existingToday).toBe(3);
    expect(readFileSync(queuePath, 'utf8')).toBe(queueText);
  });

  it('--apply refuses a held lock and leaves the queue untouched', async () => {
    const { topicsPath, queuePath } = fixture();
    writeFileSync(`${queuePath}.research-digest.lock`, '{}');
    const { code, out } = await run([
      '--topics', topicsPath, '--queue', queuePath, '--apply', '--json',
    ]);
    expect(code).toBe(1);
    expect(JSON.parse(out).ok).toBe(false);
    expect(readFileSync(queuePath, 'utf8')).toBe('# queue\n');
  });

  it('prints a readable dry-run plan without --json', async () => {
    const { topicsPath, queuePath } = fixture();
    const { code, out } = await run(['--topics', topicsPath, '--queue', queuePath]);
    expect(code).toBe(0);
    expect(out).toContain('dry-run');
    expect(out).toContain(`RQ-RESEARCH-${day()}-`);
    expect(out).toContain('Research ');
  });

  it('resolves the default queue under ASHLR_RUNS_DIR or ~/.ashlr-runs', () => {
    const saved = process.env.ASHLR_RUNS_DIR;
    try {
      process.env.ASHLR_RUNS_DIR = '/tmp/runs-x';
      expect(defaultResearchRestockQueuePath('/home/u')).toBe('/tmp/runs-x/queue/router-queue.md');
      delete process.env.ASHLR_RUNS_DIR;
      expect(defaultResearchRestockQueuePath('/home/u')).toBe('/home/u/.ashlr-runs/queue/router-queue.md');
      process.env.ASHLR_RUNS_DIR = 'relative/runs';
      expect(defaultResearchRestockQueuePath('/home/u')).toBe('/home/u/.ashlr-runs/queue/router-queue.md');
    } finally {
      if (saved === undefined) delete process.env.ASHLR_RUNS_DIR; else process.env.ASHLR_RUNS_DIR = saved;
    }
  });
});
