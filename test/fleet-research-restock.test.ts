import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { cmdFleetResearchRestock } from '../src/cli/fleet-research-restock.js';

const NOW = new Date('2026-11-08T12:00:00Z');
const DAY = '20261108';

const topics = `# Research topics

- ALPHA | How does alpha retrieval work?
- BETA | What beta approach wins?
- GAMMA | Which gamma method is best?
- DELTA | How should delta be measured?
- EPSILON | What epsilon tradeoff matters?
`;

function fixture(queue = '# queue\n'): { dir: string; topicsPath: string; queuePath: string } {
  const dir = mkdtempSync(join(tmpdir(), 'research-restock-'));
  const topicsPath = join(dir, 'TOPICS.md');
  writeFileSync(topicsPath, topics);
  const queuePath = join(dir, 'router-queue.md');
  writeFileSync(queuePath, queue);
  return { dir, topicsPath, queuePath };
}

async function run(args: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const so = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { out.push(a.join(' ')); });
  const se = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { err.push(a.join(' ')); });
  try {
    const code = await cmdFleetResearchRestock(args, { now: () => NOW });
    return { code, out: out.join('\n'), err: err.join('\n') };
  } finally { so.mockRestore(); se.mockRestore(); }
}

describe('phm fleet research-restock', () => {
  it('prints usage and exits 2 without --topics or on bad flags', async () => {
    expect((await run([])).code).toBe(2);
    expect((await run(['--topics'])).code).toBe(2);
    expect((await run(['--bogus', 'x', '--topics', 'a'])).code).toBe(2);
    expect((await run(['--help'])).code).toBe(0);
  });

  it('rejects out-of-range daily targets', async () => {
    const { topicsPath } = fixture();
    for (const bad of ['1', '5', '2.5', 'x']) {
      expect((await run(['--topics', topicsPath, '--daily-target', bad])).code).toBe(2);
    }
  });

  it('exits 1 for unreadable topics or a missing queue', async () => {
    const { queuePath } = fixture();
    expect((await run(['--topics', '/nonexistent/TOPICS.md', '--queue', queuePath, '--json'])).code).toBe(1);
    const { topicsPath } = fixture();
    expect((await run(['--topics', topicsPath, '--queue', '/nonexistent/queue.md', '--json'])).code).toBe(1);
  });

  it('dry-run emits READY rows and writes nothing', async () => {
    const { topicsPath, queuePath } = fixture();
    const { code, out } = await run(['--topics', topicsPath, '--queue', queuePath, '--json']);
    expect(code).toBe(0);
    const report = JSON.parse(out);
    expect(report.ok).toBe(true);
    expect(report.applied).toBe(false);
    expect(report.added).toHaveLength(3);
    for (const line of report.added) {
      expect(line).toMatch(new RegExp(`^- READY RQ-RESEARCH-${DAY}-[A-Z]+ \\(P2, pool=codex-personal, tier=work, repo=phantom\\): Research `));
      expect(line).not.toContain('enq=');
    }
    expect(readFileSync(queuePath, 'utf8')).toBe('# queue\n');
  });

  it('--apply appends enqueued READY rows once per UTC day', async () => {
    const { topicsPath, queuePath } = fixture();
    const first = await run(['--topics', topicsPath, '--queue', queuePath, '--apply', '--json']);
    expect(first.code).toBe(0);
    const applied = JSON.parse(first.out);
    expect(applied.applied).toBe(true);
    expect(applied.added).toHaveLength(3);
    const queueText = readFileSync(queuePath, 'utf8');
    expect(queueText).toContain('- READY RQ-RESEARCH-');
    expect(queueText).toMatch(/enq=\d+\): Research /);
    const second = await run(['--topics', topicsPath, '--queue', queuePath, '--apply', '--json']);
    expect(JSON.parse(second.out).added).toEqual([]);
    expect(readFileSync(queuePath, 'utf8')).toBe(queueText);
  });

  it('tops up the daily quota against ids already in the queue', async () => {
    const seeded = `- READY RQ-RESEARCH-${DAY}-ALPHA (P2, pool=codex-personal, tier=work, repo=phantom, enq=1): earlier\n`;
    const { topicsPath, queuePath } = fixture(seeded);
    const { code, out } = await run(['--topics', topicsPath, '--queue', queuePath, '--apply', '--json']);
    expect(code).toBe(0);
    expect(JSON.parse(out).added).toHaveLength(2);
    const queueText = readFileSync(queuePath, 'utf8');
    expect(queueText.match(new RegExp(`RQ-RESEARCH-${DAY}-ALPHA`, 'g'))).toHaveLength(1);
    expect(queueText).toContain('enq=1): earlier');
  });

  it('repeatable --hold phrases exclude matching topics', async () => {
    const { topicsPath, queuePath } = fixture();
    const args = ['--topics', topicsPath, '--queue', queuePath, '--apply'];
    for (const id of ['ALPHA', 'BETA', 'GAMMA', 'DELTA', 'EPSILON']) args.push('--hold', id.toLowerCase());
    const { code, out } = await run([...args, '--json']);
    expect(code).toBe(0);
    expect(JSON.parse(out).added).toEqual([]);
    expect(readFileSync(queuePath, 'utf8')).toBe('# queue\n');
  });

  it('--daily-target changes the minted count', async () => {
    const { topicsPath, queuePath } = fixture();
    const { code, out } = await run(['--topics', topicsPath, '--queue', queuePath, '--daily-target', '2', '--json']);
    expect(code).toBe(0);
    expect(JSON.parse(out).added).toHaveLength(2);
  });
});
