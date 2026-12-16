/**
 * `phm disk-maint --inventory`: the read-only answer to "what could be
 * reclaimed, who owns it, how old and how big". Pins the public contract on
 * real temp trees: ownership is proven from names plus the jobs ledger (never
 * guessed), every exclusion is named, bytes fold by owner and lane, and
 * nothing on disk changes.
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MaintDeps, MaintRoots } from '../src/core/disk-maint/plan.js';
import { resolveMaintRoots } from '../src/core/disk-maint/protect.js';
import {
  DISK_INVENTORY_MAX_ITEM_LINES, artifactOwner, buildDiskInventory, formatDiskInventory, laneByJob,
  type DiskInventoryV1, type InventoryItem,
} from '../src/core/disk-maint/inventory.js';
import { cmdDiskMaint } from '../src/cli/disk-maint.js';

const NOW = Date.parse('2026-11-01T12:00:00Z');
const DAY = 86_400_000;

let home: string;
let roots: MaintRoots;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'phm-disk-inventory-'));
  roots = resolveMaintRoots({ home });
  for (const d of [roots.ashlrDir, roots.runsDir, roots.wtDir]) mkdirSync(d, { recursive: true });
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const stamp = (p: string, ageDays: number): void => {
  const t = (NOW - ageDays * DAY) / 1000;
  utimesSync(p, t, t);
};
const file = (rel: string, bytes: number, ageDays: number): string => {
  const p = join(home, rel);
  mkdirSync(join(p, '..'), { recursive: true });
  writeFileSync(p, Buffer.alloc(bytes, 7));
  stamp(p, ageDays);
  return p;
};
const dir = (rel: string, ageDays: number): string => {
  const p = join(home, rel);
  mkdirSync(p, { recursive: true });
  stamp(p, ageDays);
  return p;
};

const jobsText = (rows: Record<string, unknown>[]): string => rows.map(r => JSON.stringify(r)).join('\n') + '\n';
const LEDGER = jobsText([
  { job: 'RQ-DONE-1', event: 'launch', lane: 'zai', ts: '2026-10-19T00:00:00Z' },
  { job: 'RQ-DONE-1', event: 'finish', ts: '2026-10-20T00:00:00Z' },
  { job: 'RQ-DONE-1', event: 'outcome', state: 'MERGED', ts: '2026-10-20T00:05:00Z' },
  { job: 'RQ-OLD-MERGED', event: 'finish', lane: 'codex', ts: '2026-10-01T00:00:00Z' },
  { job: 'RQ-OLD-MERGED', event: 'outcome', state: 'MERGED', ts: '2026-10-01T00:05:00Z' },
  { job: 'RQ-PINNED', event: 'finish', ts: '2026-10-01T00:00:00Z' },
  { job: 'RQ-PINNED', event: 'outcome', state: 'MERGED', ts: '2026-10-01T00:05:00Z' },
  { job: 'RQ-UNPUSHED', event: 'finish', ts: '2026-10-01T00:00:00Z' },
  { job: 'RQ-UNPUSHED', event: 'outcome', state: 'MERGED', ts: '2026-10-01T00:05:00Z' },
  { job: 'RQ-OPEN', event: 'outcome', state: 'OPEN', ts: '2026-10-01T00:00:00Z' },
  { job: 'RQ-FRESH', event: 'finish', ts: '2026-11-01T11:30:00Z' },
  { job: 'RQ-FRESH', event: 'outcome', state: 'MERGED', ts: '2026-11-01T11:31:00Z' },
  { job: 'RQ-EMPTY', event: 'finish', ts: '2026-10-01T00:00:00Z', empty: true },
]);

const deps = (extra: MaintDeps = {}): MaintDeps => ({
  now: NOW,
  roots,
  readJobs: async () => ({ state: 'healthy', text: LEDGER }),
  readPins: () => ({ paths: [], valid: true }),
  readWorktreeProcesses: async () => ({ argv: '', cwd: '' }),
  lookupWorktreePulls: async () => null,
  readWorktreeBridgeCommits: async () => new Map(),
  worktreeHasUnpushed: async () => false,
  kept: p => p.endsWith('RQ-PINNED'),
  freeBytes: () => 200e9,
  measure: () => ({ bytes: 1000, complete: true }),
  policy: { rotateBytes: 1000 },
  ...extra,
});

/** One of every owner kind, every exclusion reason and a gated class. */
function seedFleet(): void {
  file('.ashlr-runs/RQ-DONE-1.log', 2048, 10);                                      // job, lane zai
  file('.ashlr-runs/disk.log', 3000, 1);                                            // rolling log: fleet
  file('.ashlr-runs/disk.log.1', 512, 60);                                          // rotated rolling log: fleet
  file('.ashlr-runs/queue/dispatch-events.log', 3000, 1);                           // queue log: fleet
  file('.ashlr/native-profiles/codex-a/native-state/sessions/s.jsonl', 4096, 20);   // lane codex-a
  dir('.ashlr-runs/repos/abc123/target', 40);                                       // project abc123
  file('.ashlr/agent-logs/old.jsonl', 2048, 60);                                    // fleet
  dir('Projects/ashlrai/wt/RQ-OLD-MERGED', 5);                                      // reclaimable job worktree
  dir('Projects/ashlrai/wt/RQ-PINNED', 5);
  dir('Projects/ashlrai/wt/RQ-OPEN', 5);
  dir('Projects/ashlrai/wt/RQ-FRESH', 0);
  dir('Projects/ashlrai/wt/RQ-EMPTY', 5);
  dir('Projects/ashlrai/wt/RQ-NO-RECORD', 5);
  const venv = dir('Desktop/github/side-projects/proj-a/.venv', 30);
  writeFileSync(join(venv, 'pyvenv.cfg'), 'home = /usr/bin\n');
  stamp(venv, 30);
}

/** Every path under home with its size and mtime: the read-only witness. */
function snapshot(): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      const s = statSync(p);
      out.push(`${p}\t${s.size}\t${s.mtimeMs}`);
      if (e.isDirectory()) walk(p);
    }
  };
  walk(home);
  return out.sort();
}

const itemAt = (report: DiskInventoryV1, rel: string): InventoryItem | undefined =>
  report.items.find(i => i.path === join(home, rel));

describe('buildDiskInventory', () => {
  it('reports nothing reclaimable on an empty fleet, with apply false', async () => {
    const report = await buildDiskInventory(deps());
    expect(report).toMatchObject({
      schema: 'disk-inventory.v1', apply: false, jobsSource: 'healthy', items: [], owners: [], lanes: [],
      totals: { items: 0, bytes: 0, complete: true, oldestAgeDays: null, unattributedBytes: 0 },
      excluded: { worktrees: [], protectedPaths: [], gated: [] }, gaps: [],
    });
    expect(report.generatedAt).toBe(new Date(NOW).toISOString());
    expect(formatDiskInventory(report)).toEqual(expect.arrayContaining([
      'reclaimable: nothing found', '  worktrees: none excluded',
    ]));
  });

  it('attributes owners from names and the ledger, and never credits rolling logs to a job', async () => {
    seedFleet();
    const report = await buildDiskInventory(deps());
    expect(itemAt(report, '.ashlr-runs/RQ-DONE-1.log')?.owner).toEqual({ kind: 'job', id: 'RQ-DONE-1', lane: 'zai' });
    expect(itemAt(report, 'Projects/ashlrai/wt/RQ-OLD-MERGED')?.owner).toEqual({ kind: 'job', id: 'RQ-OLD-MERGED', lane: 'codex' });
    expect(itemAt(report, '.ashlr/native-profiles/codex-a/native-state/sessions/s.jsonl')?.owner).toEqual({ kind: 'lane', id: 'codex-a', lane: 'codex-a' });
    expect(itemAt(report, '.ashlr-runs/repos/abc123/target')?.owner).toEqual({ kind: 'project', id: 'abc123', lane: null });
    for (const rel of ['.ashlr-runs/disk.log', '.ashlr-runs/disk.log.1', '.ashlr-runs/queue/dispatch-events.log', '.ashlr/agent-logs/old.jsonl']) {
      expect(itemAt(report, rel)?.owner, rel).toEqual({ kind: 'fleet', id: null, lane: null });
    }
    expect(report.owners.map(o => o.owner)).not.toContain('job:disk');
    expect(report.owners.map(o => o.owner)).not.toContain('job:dispatch-events');
  });

  it('folds the same bytes by owner and by lane, largest first, with the unattributed rest', async () => {
    seedFleet();
    const report = await buildDiskInventory(deps());
    const sum = (items: InventoryItem[]): number => items.reduce((n, i) => n + i.bytes, 0);
    expect(report.totals.items).toBe(report.items.length);
    expect(report.totals.bytes).toBe(sum(report.items));
    expect(report.items.map(i => i.bytes)).toEqual([...report.items.map(i => i.bytes)].sort((a, b) => b - a));
    expect(report.owners.reduce((n, o) => n + o.bytes, 0)).toBe(report.totals.bytes);
    expect(report.owners.map(o => o.bytes)).toEqual([...report.owners.map(o => o.bytes)].sort((a, b) => b - a));
    expect(report.owners.find(o => o.owner === 'fleet')).toMatchObject({ kind: 'fleet', items: 4, bytes: 3000 + 512 + 3000 + 2048 });

    expect(report.lanes.map(l => [l.id, l.bytes, l.items])).toEqual([['codex-a', 4096, 1], ['zai', 2048, 1], ['codex', 1000, 1]]);
    const laneBytes = report.lanes.reduce((n, l) => n + l.bytes, 0);
    expect(report.totals.unattributedBytes).toBe(report.totals.bytes - laneBytes);
    expect(report.totals.oldestAgeDays).toBe(Math.max(...report.items.map(i => i.ageDays ?? 0)));
  });

  it('names every kept worktree with one plain reason and lists gated bytes', async () => {
    seedFleet();
    dir('Projects/ashlrai/wt/RQ-UNPUSHED', 5);
    const report = await buildDiskInventory(deps({ worktreeHasUnpushed: async path => path.endsWith('RQ-UNPUSHED') }));
    const reasons = Object.fromEntries(report.excluded.worktrees.map(w => [w.name, [w.root, w.reason]]));
    expect(reasons).toEqual({
      'RQ-PINNED': ['jobs', 'pinned'],
      'RQ-OPEN': ['jobs', 'still-open'],
      'RQ-FRESH': ['jobs', 'too-new'],
      'RQ-NO-RECORD': ['jobs', 'no-finish-record'],
      'RQ-UNPUSHED': ['jobs', 'held'],
    });
    for (const name of Object.keys(reasons)) expect(itemAt(report, `Projects/ashlrai/wt/${name}`), name).toBeUndefined();
    expect(formatDiskInventory(report).join('\n')).toContain('RQ-UNPUSHED (jobs root) — held by a cleanup safety check');
  });

  it('lists a worktree as an item or an exclusion, never both', async () => {
    seedFleet();
    const report = await buildDiskInventory(deps());
    // An empty finish is terminal-failed: the plan reaps it after the failed-age window, in either root.
    expect(itemAt(report, 'Projects/ashlrai/wt/RQ-EMPTY')).toMatchObject({ class: 'worktrees-jobs', owner: { kind: 'job', id: 'RQ-EMPTY' } });
    const itemPaths = new Set(report.items.map(i => i.path));
    for (const w of report.excluded.worktrees) {
      expect(itemPaths.has(join(w.root === 'jobs' ? roots.wtDir : join(roots.runsDir, 'wt'), w.name)), w.name).toBe(false);
    }
    expect(report.excluded.worktrees.map(w => w.name)).not.toContain('RQ-EMPTY');
    expect(report.excluded.gated).toEqual([{ id: 'venvs', bytes: expect.any(Number) }]);
    expect(report.excluded.gated[0]!.bytes).toBeGreaterThan(0);
    expect(report.items.some(i => i.class === 'venvs')).toBe(false);
  });

  it('keeps every worktree and drops job ownership when the ledger cannot be read', async () => {
    seedFleet();
    file('.ashlr-runs/RQ-DONE-1.log', 2048, 40); // old enough to be an unclaimed-log candidate
    const report = await buildDiskInventory(deps({ readJobs: async () => ({ state: 'degraded', text: '' }) }));
    expect(report.jobsSource).toBe('degraded');
    expect(report.gaps.some(g => /jobs ledger could not be read/.test(g))).toBe(true);
    expect(report.items.some(i => i.class === 'worktrees-jobs' || i.class === 'worktrees-runs')).toBe(false);
    expect(new Set(report.excluded.worktrees.map(w => w.reason))).toEqual(new Set(['state-unknown']));
    expect(report.excluded.worktrees.every(w => w.state === 'unknown' && w.ledgerState === null)).toBe(true);
    expect(itemAt(report, '.ashlr-runs/RQ-DONE-1.log')?.owner).toEqual({ kind: 'fleet', id: null, lane: null });
    expect(report.lanes.map(l => l.id)).toEqual(['codex-a']);
    expect(formatDiskInventory(report).join('\n')).toMatch(/jobs ledger unreadable/);
  });

  it('reads only: no file, folder or timestamp changes', async () => {
    seedFleet();
    const before = snapshot();
    await buildDiskInventory(deps());
    expect(snapshot()).toEqual(before);
  });
});

describe('pure helpers', () => {
  it('laneByJob maps every named job, the last lane-naming row winning', () => {
    const lanes = laneByJob(jobsText([
      { job: 'A', lane: 'zai' }, { job: 'A', event: 'finish' }, { job: 'A', pool: 'codex' },
      { job: 'B', event: 'outcome', state: 'OPEN' },
    ]) + 'not json\n[1,2]\n');
    expect(lanes).toEqual(new Map([['A', 'codex'], ['B', null]]));
  });

  it('artifactOwner credits a rotated sidecar log to its job only when the ledger names that job', () => {
    const jobs = new Map<string, string | null>([['RQ-1', 'zai']]);
    expect(artifactOwner(join(roots.runsDir, 'RQ-1.log.rotate-2.gz'), 'run-logs', roots, jobs)).toEqual({ kind: 'job', id: 'RQ-1', lane: 'zai' });
    expect(artifactOwner(join(roots.runsDir, 'outcomes.log'), 'run-logs', roots, jobs)).toEqual({ kind: 'fleet', id: null, lane: null });
    expect(artifactOwner(join(roots.runsDir, 'RQ-2.publish.prev-123'), 'job-artifacts', roots, jobs)).toEqual({ kind: 'job', id: 'RQ-2', lane: null });
    expect(artifactOwner(join(roots.ashlrDir, 'cache', 'x'), 'caches', roots, jobs)).toEqual({ kind: 'fleet', id: null, lane: null });
  });
});

describe('formatDiskInventory', () => {
  it('prints owners, lanes, items and exclusions in plain words', async () => {
    seedFleet();
    const text = formatDiskInventory(await buildDiskInventory(deps())).join('\n');
    expect(text).toMatch(/^disk inventory — reads only, deletes nothing/);
    expect(text).toContain('free now: 200 GB (DISKGUARD reuse line: 100 GB, unchanged)');
    expect(text).toMatch(/reclaimable: <0\.1 GB in 9 items, oldest \d+ days/);
    expect(text).toContain('job RQ-DONE-1 (lane zai)');
    expect(text).toContain('lane codex-a');
    expect(text).toContain('project abc123');
    expect(text).toMatch(/by lane:\n {2}codex-a: <0\.1 GB in 1 item\n/);
    expect(text).toContain('  no lane recorded:');
    expect(text).toContain('RQ-PINNED (jobs root) — pinned, kept');
    expect(text).toContain('RQ-OPEN (jobs root) — still open');
    expect(text).toMatch(/gated: venvs holds .* behind --allow venvs/);
    expect(text.trimEnd().split('\n').at(-1)).toMatch(/deletes nothing/);
  });

  it('bounds the item list and points at --json for the rest', async () => {
    const base = await buildDiskInventory(deps());
    const items: InventoryItem[] = Array.from({ length: DISK_INVENTORY_MAX_ITEM_LINES + 5 }, (_, i) => ({
      path: `/x/${i}`, class: 'caches', action: 'delete-dir', bytes: 1, ageDays: 1, mtimeMs: null,
      owner: { kind: 'fleet', id: null, lane: null }, reason: 'r',
    }));
    const lines = formatDiskInventory({ ...base, items, totals: { ...base.totals, items: items.length, bytes: items.length } });
    expect(lines.filter(l => l.startsWith('  /x/'))).toHaveLength(DISK_INVENTORY_MAX_ITEM_LINES);
    expect(lines).toContain('  …and 5 more (--json prints every item)');
  });
});

describe('phm disk-maint --inventory', () => {
  const run = async (argv: string[]) => {
    const logs: string[] = [];
    const errors: string[] = [];
    const { now, roots: r, ...plan } = deps();
    const code = await cmdDiskMaint(argv, { roots: r, now, plan, output: { log: s => logs.push(s), error: s => errors.push(s) } });
    return { code, logs, errors };
  };

  it('refuses --apply beside --inventory and changes nothing', async () => {
    seedFleet();
    const before = snapshot();
    const { code, errors } = await run(['--inventory', '--apply']);
    expect(code).toBe(2);
    expect(errors.join('\n')).toMatch(/--inventory is read-only; drop --apply/);
    expect(snapshot()).toEqual(before);
  });

  it('--json prints the full inventory, honoring --only, and deletes nothing', async () => {
    seedFleet();
    const before = snapshot();
    const { code, logs } = await run(['--inventory', '--json', '--only', 'run-logs']);
    expect(code).toBe(0);
    const report = JSON.parse(logs.join('')) as DiskInventoryV1;
    expect(report.schema).toBe('disk-inventory.v1');
    expect(report.apply).toBe(false);
    // The CLI builds its own policy from flags, so the default 50 MB rotate size applies: no rotation here.
    expect(report.items.map(i => i.path.slice(home.length + 1)).sort()).toEqual(['.ashlr-runs/RQ-DONE-1.log', '.ashlr-runs/disk.log.1']);
    expect(report.items.find(i => i.path.endsWith('disk.log.1'))?.owner.kind).toBe('fleet');
    expect(snapshot()).toEqual(before);
  });

  it('prints the human view by default', async () => {
    seedFleet();
    const { code, logs } = await run(['--inventory']);
    expect(code).toBe(0);
    expect(logs[0]).toBe('disk inventory — reads only, deletes nothing');
  });
});
