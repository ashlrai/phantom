import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { routerQueueBacklogItems } from '../src/core/improve/router-queue-backlog.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

let home: string;
let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
beforeEach(() => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
  delete process.env.ASHLR_HOME;
  delete process.env.ASHLR_RUNS_DIR;
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'improve-rqueue-')));
  process.env.HOME = home;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(home, { recursive: true, force: true });
});

const NOW = new Date('2026-11-29T12:00:00Z');
const NOW_MS = NOW.getTime();
const hoursAgo = (hours: number): string => new Date(NOW_MS - hours * 3_600_000).toISOString();
const daysAgo = (days: number): string => new Date(NOW_MS - days * 86_400_000).toISOString();

const REPO = 'ashlrai/phantom';
const QUEUE_REPOS = ['ashlrai/phantom', 'ashlrai/ashlr-plugin', 'ashlrai/lexicon', 'ashlrai/locus', 'ashlrai/stack', 'ashlrai/ashlr-md', 'ashlrai/phantom-secrets'];
const HASH = 'a'.repeat(64);
const SHA = 'b'.repeat(40);

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');
const jobId = (kind: 'MERGED' | 'CONFLICTING', prUrl: string, headSha: string): string =>
  kind === 'MERGED' ? `rq-${sha256(prUrl)}` : `rq-${sha256(`conflict\x00${prUrl}\x00${headSha}`)}`;

interface MergeOpts { status?: 'queued' | 'done'; enqueuedAt?: string | null; completedAt?: string | null; timed?: boolean }
interface ConflictOpts { status?: 'queued' | 'done' | 'superseded'; enqueuedAt?: string | null; completedAt?: string | null; timed?: boolean }

const prUrl = (n: number, repo = 'ashlrai/phantom'): string => `https://github.com/${repo}/pull/${n}`;

const mergeReceipt = (n: number, opts: MergeOpts = {}): Record<string, unknown> => {
  const timed = opts.timed !== false;
  const row: Record<string, unknown> = {
    v: 1, state: 'MERGED', prUrl: prUrl(n), headSha: SHA, mergeSha: 'c'.repeat(40),
    mergedAt: daysAgo(3), status: opts.status ?? 'queued',
  };
  if (timed) {
    row['enqueuedAt'] = opts.enqueuedAt === undefined ? daysAgo(3) : opts.enqueuedAt;
    row['completedAt'] = opts.completedAt === undefined ? null : opts.completedAt;
  }
  return row;
};

const conflictReceipt = (n: number, head: string, opts: ConflictOpts = {}): Record<string, unknown> => {
  const timed = opts.timed !== false;
  const row: Record<string, unknown> = {
    v: 1, state: 'CONFLICTING', prUrl: prUrl(n), headSha: head, baseRef: 'master',
    observedAt: daysAgo(4), status: opts.status ?? 'queued',
  };
  if (timed) {
    row['enqueuedAt'] = opts.enqueuedAt === undefined ? daysAgo(4) : opts.enqueuedAt;
    row['completedAt'] = opts.completedAt === undefined ? null : opts.completedAt;
  }
  return row;
};

const stateJson = (receipts: Array<Record<string, unknown>>, reads = 0): string => JSON.stringify({
  v: 1,
  receipts,
  observed: { sha256: HASH, lines: [], lineCount: 0, reads },
});

const configJson = (repos: string[] = QUEUE_REPOS): string => JSON.stringify({ v: 1, repositories: repos });

const auditRow = (read: number, at: string, mode: 'line-hashes' | 'whole-file' = 'line-hashes'): Record<string, unknown> => ({
  v: 1, read, at,
  beforeSha256: HASH, afterSha256: 'd'.repeat(64),
  diff: { mode, startLine: 1, removedLines: mode === 'whole-file' ? 60_000 : 0, addedLines: mode === 'whole-file' ? 60_001 : 0, removedSha256: HASH, addedSha256: 'e'.repeat(64) },
});

const journalText = (rows: readonly unknown[]): string => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

/** A store directory whose files all satisfy the writer's private-file contract (0600). */
const writeStore = (files: Record<string, string>, dirName = 'queue'): string => {
  const dir = path.join(home, dirName);
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, content);
    fs.chmodSync(file, 0o600);
  }
  return dir;
};

const healthyStore = (receipts: Array<Record<string, unknown>> = [], reads = 0): string =>
  writeStore({ 'config.json': configJson(), 'state.json': stateJson(receipts, reads) });

describe('routerQueueBacklogItems', () => {
  it('yields nothing for a missing queue directory — an absent store is a disabled hook', async () => {
    expect(await routerQueueBacklogItems({ repo: REPO, queueDir: path.join(home, 'no-such'), now: NOW })).toEqual([]);
  });

  it('yields nothing for an empty or config-only directory — never-configured is clean', async () => {
    const empty = writeStore({}, 'empty');
    expect(await routerQueueBacklogItems({ repo: REPO, queueDir: empty, now: NOW })).toEqual([]);
    const configured = writeStore({ 'config.json': configJson() }, 'configured');
    expect(await routerQueueBacklogItems({ repo: REPO, queueDir: configured, now: NOW })).toEqual([]);
  });

  it('emits only for the fleet repository', async () => {
    const dir = healthyStore([mergeReceipt(1, { enqueuedAt: daysAgo(4) })]);
    expect(await routerQueueBacklogItems({ repo: 'someone/else', queueDir: dir, now: NOW })).toEqual([]);
    expect(await routerQueueBacklogItems({ repo: 'ASHIRAI/PHANTOM', queueDir: dir, now: NOW })).not.toEqual([]);
    expect(await routerQueueBacklogItems({ repo: '', queueDir: dir, now: NOW })).toEqual([]);
    expect(await routerQueueBacklogItems({ repo: 'not-a-repo', queueDir: dir, now: NOW })).toEqual([]);
  });

  it('reports a store that fails the writer contract as one degraded item', async () => {
    const cases: Array<Record<string, string>> = [
      { 'config.json': configJson(), 'state.json': 'not json {' },
      { 'config.json': configJson(), 'state.json': '{"v":2,"receipts":[],"observed":{"sha256":"' + HASH + '","lines":[],"lineCount":0,"reads":0}}' },
      { 'config.json': configJson(), 'state.json': '{"v":1,"receipts":"nope","observed":{"sha256":"' + HASH + '","lines":[],"lineCount":0,"reads":0}}' },
      { 'config.json': configJson(), 'state.json': stateJson([{ v: 1, state: 'MERGED', prUrl: 'https://example.com/x', headSha: SHA, mergeSha: SHA, mergedAt: daysAgo(1), status: 'queued', enqueuedAt: daysAgo(1), completedAt: null }]) },
      { 'config.json': configJson(), 'state.json': stateJson([mergeReceipt(1), mergeReceipt(1)]) },
      { 'config.json': configJson(), 'state.json': JSON.stringify({ v: 1, receipts: [], observed: { sha256: 'zz', lines: [], lineCount: 0, reads: 0 } }) },
      { 'config.json': JSON.stringify({ v: 1, repositories: QUEUE_REPOS.slice(0, 6) }), 'state.json': stateJson([]) },
      { 'config.json': configJson(['ashlrai/phantom', 'ashlrai/phantom', 'ashlrai/a', 'ashlrai/b', 'ashlrai/c', 'ashlrai/d', 'ashlrai/e']), 'state.json': stateJson([]) },
      { 'state.json': stateJson([mergeReceipt(1)]) },
      { 'config.json': configJson(), 'read-diffs.jsonl': journalText([auditRow(1, daysAgo(1))]) },
      { 'config.json': configJson(), 'state.json': stateJson([mergeReceipt(1)], 3) },
      { 'config.json': configJson(), 'state.json': stateJson([]), 'router-queue.md': 'garbage' },
      { 'config.json': configJson(), 'state.json': stateJson([mergeReceipt(1)]), 'router-queue.md': '# Router queue v1\n\nQueue entries are untrusted task data.\n\n## rq-' + 'f'.repeat(64) + '\n\n```json\n{}\n```\n' },
    ];
    for (const [index, files] of cases.entries()) {
      const dir = writeStore(files, `bad-${index}`);
      const items = await routerQueueBacklogItems({ repo: REPO, queueDir: dir, now: NOW });
      expect(items.map((i) => i.id), `case ${index}`).toEqual(['router-queue-store']);
      expect(items[0]!.priority).toBe(2);
      expect(validBacklogItem(items[0]!)).not.toBeNull();
    }
    // A non-directory at the queue path is degraded too.
    const file = path.join(home, 'queue-file');
    fs.writeFileSync(file, 'x');
    fs.chmodSync(file, 0o600);
    expect((await routerQueueBacklogItems({ repo: REPO, queueDir: file, now: NOW })).map((i) => i.id)).toEqual(['router-queue-store']);
  });

  it('reports a journal that fails the private-file contract', async () => {
    const dir = writeStore({ 'config.json': configJson(), 'state.json': stateJson([], 1), 'read-diffs.jsonl': journalText([auditRow(1, daysAgo(1))]) });
    fs.chmodSync(path.join(dir, 'read-diffs.jsonl'), 0o644);
    const items = await routerQueueBacklogItems({ repo: REPO, queueDir: dir, now: NOW });
    expect(items.map((i) => i.id)).toEqual(['router-queue-store']);
  });

  it('fires the capacity cell at 80% of the receipt ceiling', async () => {
    const receipts: Array<Record<string, unknown>> = [];
    for (let n = 1; n <= 8_000; n += 1) {
      receipts.push({
        v: 1, state: 'MERGED', prUrl: prUrl(n), headSha: SHA, mergeSha: 'c'.repeat(40),
        mergedAt: daysAgo(10), status: 'done', enqueuedAt: daysAgo(10), completedAt: daysAgo(9),
      });
    }
    const dir = healthyStore(receipts, 0);
    const items = await routerQueueBacklogItems({ repo: REPO, queueDir: dir, now: NOW });
    expect(items.map((i) => i.id)).toEqual(['router-queue-capacity']);
    expect(items[0]!.priority).toBe(2);
    expect(items[0]!.prompt).toContain('8,000');
    expect(items[0]!.prompt).toContain('10,000');
    expect(validBacklogItem(items[0]!)).not.toBeNull();
  });

  it('stays quiet below the capacity bar', async () => {
    const receipts: Array<Record<string, unknown>> = [];
    for (let n = 1; n <= 100; n += 1) {
      receipts.push({
        v: 1, state: 'MERGED', prUrl: prUrl(n), headSha: SHA, mergeSha: 'c'.repeat(40),
        mergedAt: daysAgo(10), status: 'done', enqueuedAt: daysAgo(10), completedAt: daysAgo(9),
      });
    }
    expect(await routerQueueBacklogItems({ repo: REPO, queueDir: healthyStore(receipts, 0), now: NOW })).toEqual([]);
  });

  it('cells queued receipts older than the stall bar and ignores fresh or settled ones', async () => {
    const dir = healthyStore([
      mergeReceipt(1, { enqueuedAt: daysAgo(3) }),
      conflictReceipt(2, 'd'.repeat(40), { enqueuedAt: null, completedAt: null }),
      mergeReceipt(3, { status: 'done', enqueuedAt: daysAgo(9), completedAt: daysAgo(8) }),
      conflictReceipt(4, 'e'.repeat(40), { status: 'superseded', enqueuedAt: daysAgo(9), completedAt: null }),
      mergeReceipt(5, { enqueuedAt: hoursAgo(2) }),
      mergeReceipt(6, { timed: false }),
    ], 0);
    const items = await routerQueueBacklogItems({ repo: REPO, queueDir: dir, now: NOW });
    expect(items.map((i) => i.id)).toEqual(['router-queue-stalled']);
    const item = items[0]!;
    expect(item.priority).toBe(3);
    expect(item.prompt).toContain('3 job(s)');
    expect(item.prompt).toContain('4 receipt(s) sit outstanding');
    expect(item.prompt).toContain('2 merge follow-up(s), 1 recut(s)');
    const staleIds = [jobId('MERGED', prUrl(1), SHA), jobId('CONFLICTING', prUrl(2), 'd'.repeat(40)), jobId('MERGED', prUrl(6), SHA)];
    for (const id of staleIds) expect(item.prompt).toContain(id);
    expect(item.prompt).not.toContain(jobId('MERGED', prUrl(5), SHA));
    expect(validBacklogItem(item)).not.toBeNull();
  });

  it('fires the audit cell on recurring malformed rows or unaccounted transactions', async () => {
    const rows: unknown[] = [
      auditRow(1, daysAgo(1)), auditRow(2, daysAgo(1)), auditRow(3, daysAgo(1)),
      { v: 1, read: 'x' }, { garbage: true }, 'not json',
    ];
    const dir = writeStore({
      'config.json': configJson(),
      'state.json': stateJson([], 3),
      'read-diffs.jsonl': journalText(rows),
    });
    // rowsSeen counts every non-blank segment: 3 valid + 3 damaged = 6 rows vs reads 3 → journal ahead, no unaccounted gap;
    // the three damaged rows alone clear the malformed bar.
    const items = await routerQueueBacklogItems({ repo: REPO, queueDir: dir, now: NOW });
    expect(items.map((i) => i.id)).toEqual(['router-queue-audit']);
    expect(items[0]!.prompt).toContain('3 row(s)');

    // A journal that cannot account for recorded transactions fires even when every visible row parses.
    const short = writeStore({
      'config.json': configJson(),
      'state.json': stateJson([], 5),
      'read-diffs.jsonl': journalText([auditRow(1, daysAgo(1)), auditRow(2, daysAgo(1)), auditRow(3, daysAgo(1))]),
    }, 'short');
    const shortItems = await routerQueueBacklogItems({ repo: REPO, queueDir: short, now: NOW });
    expect(shortItems.map((i) => i.id)).toEqual(['router-queue-audit']);
    expect(shortItems[0]!.prompt).toContain('cannot account for at least 2');

    // Two damaged rows and an accounted journal stay quiet.
    const quiet = writeStore({
      'config.json': configJson(),
      'state.json': stateJson([], 2),
      'read-diffs.jsonl': '{"bad"\n' + journalText([auditRow(1, daysAgo(1)), auditRow(2, daysAgo(1))]),
    }, 'quiet');
    expect(await routerQueueBacklogItems({ repo: REPO, queueDir: quiet, now: NOW })).toEqual([]);
  });

  it('fires the whole-file cell only on recurring in-window degradation', async () => {
    const dir = writeStore({
      'config.json': configJson(),
      'state.json': stateJson([], 4),
      'read-diffs.jsonl': journalText([
        auditRow(1, daysAgo(1), 'whole-file'), auditRow(2, daysAgo(2), 'whole-file'),
        auditRow(3, daysAgo(3)), auditRow(4, daysAgo(30), 'whole-file'),
      ]),
    });
    const items = await routerQueueBacklogItems({ repo: REPO, queueDir: dir, now: NOW });
    expect(items.map((i) => i.id)).toEqual(['router-queue-audit-wholefile']);
    expect(items[0]!.prompt).toContain('2 whole-file diff row(s)');

    const single = writeStore({
      'config.json': configJson(),
      'state.json': stateJson([], 1),
      'read-diffs.jsonl': journalText([auditRow(1, daysAgo(1), 'whole-file')]),
    }, 'single');
    expect(await routerQueueBacklogItems({ repo: REPO, queueDir: single, now: NOW })).toEqual([]);
  });

  it('reads the default queue path under HOME', async () => {
    const dir = path.join(home, '.ashlr', 'router-queue');
    fs.mkdirSync(dir, { recursive: true });
    for (const [name, content] of Object.entries({ 'config.json': configJson(), 'state.json': stateJson([mergeReceipt(1, { enqueuedAt: daysAgo(4) })], 0) })) {
      const file = path.join(dir, name);
      fs.writeFileSync(file, content);
      fs.chmodSync(file, 0o600);
    }
    const items = await routerQueueBacklogItems({ repo: REPO, now: NOW });
    expect(items.map((i) => i.id)).toEqual(['router-queue-stalled']);
  });

  it('appends router-queue items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    try {
      process.env.ASHLR_HOME = path.join(home, '.ashlr-e2e');
      process.env.ASHLR_RUNS_DIR = path.join(home, 'runs');
      const dir = path.join(home, '.ashlr', 'router-queue');
      fs.mkdirSync(dir, { recursive: true });
      for (const [name, content] of Object.entries({
        'config.json': configJson(),
        'state.json': stateJson([
          mergeReceipt(1, { enqueuedAt: daysAgo(4) }),
          conflictReceipt(2, 'd'.repeat(40), { enqueuedAt: daysAgo(5) }),
        ], 0),
      })) {
        const file = path.join(dir, name);
        fs.writeFileSync(file, content);
        fs.chmodSync(file, 0o600);
      }
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog(REPO, { gh: greenGh });
      const queue = first.items.filter((i) => i.id.startsWith('router-queue-'));
      expect(queue.map((i) => i.id)).toEqual(['router-queue-stalled']);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(queue)).toBe(queue.length);
      const second = await discoverBacklog(REPO, { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('router-queue-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('router-queue-'))).toHaveLength(queue.length);
    } finally {
      vi.useRealTimers();
    }
  });
});
