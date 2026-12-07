import { describe, expect, it, vi } from 'vitest';
import { summarizeRebases, readRebaseStatus } from '../src/core/fleet/rebase-status.js';
import type { GitRunner } from '../src/core/verse/git-ops.js';
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../src/core/verse/git-ops.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/core/verse/git-ops.js')>();
  return {
    ...mod,
    defaultGitRunner: vi.fn(async () => ({
      code: 0,
      stdout: JSON.stringify([
        { number: 1, title: 'bridge: one', mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY', createdAt: '2026-11-07T11:00:00Z', headRefOid: 'abcdef0123456789' },
        { number: 2, title: 'bridge: two', mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY', createdAt: '2026-11-07T11:00:00Z', headRefOid: 'bbbbbbb0000000' },
      ]),
      stderr: '', timedOut: false, truncated: false, missing: false,
    })),
  };
});

const now = Date.parse('2026-11-07T12:00:00Z');
const pr = (number: number, extra = {}) => ({ number, title: 'bridge: work', mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY', createdAt: '2026-11-07T11:00:00Z', headRefOid: 'abcdef0123456789', ...extra });
describe('rebase status', () => {
  it('counts only conflicting bridge PRs and joins active jobs to the current head', () => {
    const report = summarizeRebases('ashlrai/phantom', [pr(1), pr(2), pr(3), pr(4, { headRefOid: '' }), pr(5, { title: 'other' }), pr(6, { mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' })], [
      { id: 'RQ-REBASE-phantom-1-abcdef0', status: 'READY' },
      { id: 'RQ-REBASE-phantom-1-abcdef0', status: 'RUNNING' },
      { id: 'RQ-REBASE-phantom-2-1234567', status: 'PARKED-HOLD.dev' },
      { id: 'RQ-REBASE-phantom-3-abcdef0', status: 'DONE' },
    ], now);
    expect(report).toEqual({ conflicting: 4, ageSeconds: { oldest: 3600, median: 3600, unknown: 0 }, coverage: { currentHead: 1, staleHeadOnly: 1, uncovered: 1, unknownHead: 1 } });
  });
  it('does not invent ages for invalid or future timestamps', () => {
    const report = summarizeRebases('a/b', [pr(1, { createdAt: 'bad' }), pr(2, { createdAt: '2027-01-01' })], [], now);
    expect(report.ageSeconds).toEqual({ oldest: null, median: null, unknown: 2 });
  });
  it('recognizes a live retry as current-head coverage', () => {
    expect(summarizeRebases('ashlrai/phantom', [pr(1234)], [
      { id: 'RQ-REBASE-phantom-1234-abcdef0', status: 'FAILED' },
      { id: 'RQ-REBASE-phantom-1234-abcdef0-retry1', status: 'RUNNING' },
    ], now).coverage).toEqual({ currentHead: 1, staleHeadOnly: 0, unknownHead: 0, uncovered: 0 });
  });
  it('degrades the queue source when a spec-less row has a malformed router-queue envelope', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rebase-status-'));
    try {
      await mkdir(join(root, 'queue'));
      await writeFile(join(root, 'queue', 'ready.tsv'), 'RQ-REBASE-PHANTOM-1-abcdef0\tphantom\tdevin\twork\t/p/r\n');
      await writeFile(join(root, 'queue', 'router-queue.md'), '- READY phantom RQ-REBASE-PHANTOM-1-abcdef0 (exclusive=maybe): malformed\n');
      expect((await readRebaseStatus([], root, new Date(now))).queueSource).toBe('degraded');
      await writeFile(join(root, 'queue', 'router-queue.md'), '- READY phantom RQ-REBASE-PHANTOM-1-abcdef0 (P2, preferred_lane=devin): ok\n');
      expect((await readRebaseStatus([], root, new Date(now))).queueSource).toBe('healthy');
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  it('reports missing queue instead of empty success', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rebase-status-'));
    try {
      await mkdir(join(root, 'queue'));
      await writeFile(join(root, 'queue', 'ready.tsv'), 'status\tid\tlane\nREADY\tjob\tdevin\n');
      expect((await readRebaseStatus([], root, new Date(now))).queueSource).toBe('healthy');
      await rm(join(root, 'queue', 'ready.tsv'));
      expect((await readRebaseStatus([], root, new Date(now))).queueSource).toBe('missing');
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  it('counts lane-open and envelope-resolved rebase rows as coverage', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rebase-status-'));
    try {
      await mkdir(join(root, 'queue'));
      await writeFile(join(root, 'queue', 'ready.tsv'),
        'RQ-REBASE-PHANTOM-777-abcdef0\tphantom\t\tfrontier\tprompts/r1.md\n' +
        'RQ-REBASE-PHANTOM-888-1234567\tphantom\tNOT-A-LANE\tfrontier\tprompts/r2.md\n');
      await writeFile(join(root, 'queue', 'router-queue.md'),
        '- READY RQ-REBASE-PHANTOM-888-1234567 (preferred_lane=devin): rebase phantom#888\n');
      const run: GitRunner = async () => ({ code: 0, stdout: JSON.stringify([
        pr(777), pr(888, { headRefOid: '1234567890abcdef' }),
      ]), stderr: '', timedOut: false, truncated: false, missing: false });
      const report = await readRebaseStatus(['ashlrai/phantom'], root, new Date(now), run);
      expect(report.queueSource).toBe('healthy');
      expect(report.repos[0]!.summary!.coverage).toEqual({ currentHead: 2, staleHeadOnly: 0, unknownHead: 0, uncovered: 0 });
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  it('marks the queue degraded when a spec-less row has a malformed envelope', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rebase-status-'));
    try {
      await mkdir(join(root, 'queue'));
      await writeFile(join(root, 'queue', 'ready.tsv'),
        'RQ-REBASE-PHANTOM-2-BBBBBBB\tphantom\tclaude\twork\tqueue/prompts/c.md\n');
      await writeFile(join(root, 'queue', 'router-queue.md'),
        '- READY RQ-REBASE-PHANTOM-2-BBBBBBB (P1, impact=not-a-number): c\n');
      const run: GitRunner = async () => ({ code: 0, stdout: JSON.stringify([
        pr(2, { headRefOid: 'bbbbbbb0000000' }),
      ]), stderr: '', timedOut: false, truncated: false, missing: false });
      const report = await readRebaseStatus(['ashlrai/phantom'], root, new Date(now), run);
      expect(report.queueSource).toBe('degraded');
      expect(report.repos[0]!.summary!.coverage).toBeNull();
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
