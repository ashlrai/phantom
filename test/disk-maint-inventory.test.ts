/**
 * `phm disk-maint --inventory`: the read-only view of what the maintenance
 * plan would reclaim. Pins the public contract: it never deletes, every
 * reclaimable byte has an owner, and every worktree the plan keeps is listed
 * with the plan's own reason - never contradicted by a second rule set.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  artifactOwner, buildDiskInventory, formatDiskInventory, laneByJob, DISK_INVENTORY_SCHEMA,
} from '../src/core/disk-maint/inventory.js';
import { planDiskMaint, type MaintDeps, type MaintRoots } from '../src/core/disk-maint/plan.js';
import { resolveMaintRoots } from '../src/core/disk-maint/protect.js';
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
const jobsText = (rows: Record<string, unknown>[]) => rows.map(r => JSON.stringify(r)).join('\n') + '\n';

const deps = (extra: MaintDeps = {}): MaintDeps => ({
  now: NOW,
  roots,
  readJobs: async () => ({ state: 'healthy', text: '' }),
  readPins: async () => ({ paths: [], valid: true }),
  readWorktreeProcesses: async () => ({ argv: '', cwd: '' }),
  lookupWorktreePulls: async () => null,
  readWorktreeBridgeCommits: async () => new Map(),
  worktreeHasUnpushed: async () => false,
  kept: () => false,
  freeBytes: () => 200e9,
  measure: () => ({ bytes: 1000, complete: true }),
  ...extra,
});

/** Every file under home, so a test can prove nothing was removed or written. */
const snapshot = (): string[] => {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      out.push(p);
      if (e.isDirectory()) walk(p);
    }
  };
  walk(home);
  return out.sort();
};

describe('laneByJob', () => {
  it('maps each job to the lane its last lane-naming row gives, skipping junk lines', () => {
    const lanes = laneByJob([
      '{"job":"RQ-A","event":"launch","lane":"claude"}',
      'not json',
      '[1,2]',
      'null',
      '{"job":"RQ-A","event":"finish"}',
      '{"job":"RQ-A","event":"relaunch","lane":"devin"}',
      '{"job":"RQ-B","event":"launch"}',
    ].join('\r\n'));
    expect(Object.fromEntries(lanes)).toEqual({ 'RQ-A': 'devin' });
  });
});

describe('artifactOwner', () => {
  const lane = (job: string) => (job === 'RQ-LANED' ? 'zai' : null);
  it('attributes job, lane, project and fleet artifacts from the path alone', () => {
    const r = resolveMaintRoots({ home: '/h' });
    expect(artifactOwner(join(r.runsDir, 'RQ-LANED.log.rotate-2.gz'), 'run-logs', r, lane))
      .toEqual({ kind: 'job', id: 'RQ-LANED', lane: 'zai' });
    expect(artifactOwner(join(r.runsDir, 'RQ-OTHER.log'), 'run-logs', r, lane))
      .toEqual({ kind: 'job', id: 'RQ-OTHER', lane: null });
    expect(artifactOwner(join(r.wtDir, 'RQ-LANED'), 'worktrees-jobs', r, lane))
      .toEqual({ kind: 'job', id: 'RQ-LANED', lane: 'zai' });
    expect(artifactOwner(join(r.ashlrDir, 'native-profiles', 'claude', 'sessions', 'x.jsonl'), 'agent-sessions', r, lane))
      .toEqual({ kind: 'lane', id: 'claude', lane: 'claude' });
    expect(artifactOwner(join(r.runsDir, 'repos', 'abc', 'target'), 'bridge-targets', r, lane))
      .toEqual({ kind: 'project', id: 'abc', lane: null });
    expect(artifactOwner('/side/proj/.venv', 'venvs', r, lane)).toEqual({ kind: 'project', id: 'proj', lane: null });
    expect(artifactOwner(join(r.runsDir, 'rolling.log'), 'ashlr-logs', r, lane)).toEqual({ kind: 'fleet', id: null, lane: null });
  });

  it('falls back to fleet when the path does not name an owner', () => {
    const r = resolveMaintRoots({ home: '/h' });
    expect(artifactOwner('/elsewhere/x', 'agent-sessions', r, lane)).toEqual({ kind: 'fleet', id: null, lane: null });
    expect(artifactOwner(join(r.runsDir, 'not-a-sidecar'), 'run-logs', r, lane)).toEqual({ kind: 'fleet', id: null, lane: null });
  });
});

describe('buildDiskInventory', () => {
  it('reads only: reports apply false and leaves every file in place', async () => {
    file('.ashlr-runs/RQ-OLD.log', 4000, 60);
    dir('.ashlr-runs/wt/RQ-MERGED', 5);
    const ledger = jobsText([
      { job: 'RQ-MERGED', event: 'finish', ts: '2026-10-01T00:00:00Z', lane: 'zai' },
      { job: 'RQ-MERGED', event: 'outcome', state: 'MERGED', ts: '2026-10-01T00:05:00Z' },
    ]);
    const before = snapshot();
    const report = await buildDiskInventory(deps({ readJobs: async () => ({ state: 'healthy', text: ledger }) }));
    expect(snapshot()).toEqual(before);
    expect(report).toMatchObject({ schema: DISK_INVENTORY_SCHEMA, apply: false, jobsSource: 'healthy' });
    expect(report.generatedAt).toBe(new Date(NOW).toISOString());
    expect(report.items.length).toBeGreaterThan(0);
  });

  it('agrees with the plan: same items and bytes, rolled up by owner and lane', async () => {
    file('.ashlr-runs/RQ-OLD.log', 4000, 60);
    dir('.ashlr-runs/wt/RQ-MERGED', 5);
    const ledger = jobsText([
      { job: 'RQ-MERGED', event: 'finish', ts: '2026-10-01T00:00:00Z', lane: 'zai' },
      { job: 'RQ-MERGED', event: 'outcome', state: 'MERGED', ts: '2026-10-01T00:05:00Z' },
      { job: 'RQ-OLD', event: 'launch', lane: 'claude' },
    ]);
    const d = deps({ readJobs: async () => ({ state: 'healthy', text: ledger }) });
    const plan = await planDiskMaint(d);
    const report = await buildDiskInventory(d);
    const planPaths = plan.classes.filter(c => c.enabled).flatMap(c => c.candidates.map(x => x.path)).sort();
    expect(report.items.map(i => i.path).sort()).toEqual(planPaths);
    expect(report.totals.bytes).toBe(report.items.reduce((s, i) => s + i.bytes, 0));
    // Largest first.
    expect(report.items.map(i => i.bytes)).toEqual([...report.items.map(i => i.bytes)].sort((a, b) => b - a));
    const wt = report.items.find(i => i.path.endsWith('RQ-MERGED'))!;
    expect(wt.owner).toEqual({ kind: 'job', id: 'RQ-MERGED', lane: 'zai' });
    const log = report.items.find(i => i.path.endsWith('RQ-OLD.log'))!;
    expect(log.owner).toEqual({ kind: 'job', id: 'RQ-OLD', lane: 'claude' });
    // Owner and lane rollups account for every byte exactly once.
    expect(report.owners.reduce((s, o) => s + o.bytes, 0)).toBe(report.totals.bytes);
    expect(report.lanes.reduce((s, l) => s + l.bytes, 0) + report.totals.unattributedBytes).toBe(report.totals.bytes);
    expect(report.lanes.map(l => l.id).sort()).toEqual(['claude', 'zai']);
  });

  it('never lists a worktree as both reclaimable and excluded, and lists every kept one with the plan reason', async () => {
    const ts = '2026-10-01T00:05:00Z';
    const names = ['RQ-FAILED', 'RQ-UNKNOWN-CLEAN', 'RQ-MERGED-DIRTY', 'RQ-OPEN', 'RQ-FRESH'];
    for (const n of names) dir(`Projects/ashlrai/wt/${n}`, 10);
    const ledger = jobsText([
      // Failed long ago: the plan reaps it.
      { job: names[0], event: 'finish', ts, ended_ts: ts, exit_code: 1, empty: false },
      // Clean finish with no verdict and no unpushed work: the plan reaps it.
      { job: names[1], event: 'finish', ts, exit_code: 0, empty: false },
      { job: names[1], event: 'publish', ts, url: null },
      // Merged, but the checkout still holds unpushed commits: the plan keeps it.
      { job: names[2], event: 'finish', ts },
      { job: names[2], event: 'outcome', state: 'MERGED', ts },
      { job: names[3], event: 'outcome', state: 'OPEN', ts },
      { job: names[4], event: 'finish', ts: new Date(NOW - 60_000).toISOString() },
      { job: names[4], event: 'outcome', state: 'MERGED', ts: new Date(NOW - 60_000).toISOString() },
    ]);
    const d = deps({
      only: new Set(['worktrees-jobs']),
      readJobs: async () => ({ state: 'healthy', text: ledger }),
      worktreeHasUnpushed: async p => p.endsWith('RQ-MERGED-DIRTY'),
    });
    const plan = await planDiskMaint(d);
    const report = await buildDiskInventory(d);
    const cls = plan.classes.find(c => c.id === 'worktrees-jobs')!;
    const reclaimed = report.items.map(i => i.path.slice(i.path.lastIndexOf('/') + 1)).sort();
    expect(reclaimed).toEqual(cls.candidates.map(c => c.path.slice(c.path.lastIndexOf('/') + 1)).sort());
    expect(reclaimed).toEqual(['RQ-FAILED', 'RQ-UNKNOWN-CLEAN']);
    const excluded = report.excluded.worktrees;
    // Disjoint from the items, and together they cover every folder scanned.
    expect(excluded.map(e => e.name).filter(n => reclaimed.includes(n))).toEqual([]);
    expect([...reclaimed, ...excluded.map(e => e.name)].sort()).toEqual([...names].sort());
    // Each reason is the plan's own word, and the counts match the plan's.
    const byName = Object.fromEntries(excluded.map(e => [e.name, e.reason]));
    expect(byName).toEqual({ 'RQ-MERGED-DIRTY': 'unpushed-commits', 'RQ-OPEN': 'pr-open', 'RQ-FRESH': 'too-new' });
    const counts: Record<string, number> = {};
    for (const e of excluded) counts[e.reason] = (counts[e.reason] ?? 0) + 1;
    expect(counts).toEqual(cls.protectReasons);
    expect(excluded.every(e => e.root === 'jobs')).toBe(true);
  });

  it('keeps every worktree when the ledger cannot be read, and says so', async () => {
    dir('.ashlr-runs/wt/RQ-ANY', 10);
    const report = await buildDiskInventory(deps({ readJobs: async () => ({ state: 'degraded', text: '' }) }));
    expect(report.jobsSource).toBe('degraded');
    expect(formatDiskInventory(report).join('\n')).toContain('jobs ledger unreadable');
    expect(report.items.some(i => i.path.endsWith('RQ-ANY'))).toBe(false);
    expect(report.excluded.worktrees).toEqual([{ name: 'RQ-ANY', root: 'runs', reason: 'state-unknown' }]);
    expect(report.gaps.join(' ')).toMatch(/jobs ledger could not be read/);
  });

  it('lists gated classes holding bytes instead of hiding them', async () => {
    const side = join(home, 'side');
    const venv = dir('side/proj/.venv', 40);
    file('side/proj/.venv/pyvenv.cfg', 10, 40);
    stamp(venv, 40);
    const report = await buildDiskInventory(deps({ roots: { ...roots, sideProjectsDir: side } }));
    expect(report.items.some(i => i.class === 'venvs')).toBe(false);
    expect(report.excluded.gated).toEqual([{ id: 'venvs', bytes: expect.any(Number) }]);
    const allowed = await buildDiskInventory(deps({ roots: { ...roots, sideProjectsDir: side }, allow: new Set(['venvs']) }));
    expect(allowed.items.find(i => i.class === 'venvs')?.owner).toEqual({ kind: 'project', id: 'proj', lane: null });
    expect(allowed.excluded.gated).toEqual([]);
  });
});

describe('formatDiskInventory', () => {
  it('says it deletes nothing and names owners, lanes and kept worktrees in plain words', async () => {
    dir('Projects/ashlrai/wt/RQ-OPEN', 10);
    dir('.ashlr-runs/wt/RQ-MERGED', 5);
    const ledger = jobsText([
      { job: 'RQ-MERGED', event: 'finish', ts: '2026-10-01T00:00:00Z', lane: 'zai' },
      { job: 'RQ-MERGED', event: 'outcome', state: 'MERGED', ts: '2026-10-01T00:05:00Z' },
      { job: 'RQ-OPEN', event: 'outcome', state: 'OPEN', ts: '2026-10-01T00:00:00Z' },
    ]);
    const text = formatDiskInventory(await buildDiskInventory(deps({ readJobs: async () => ({ state: 'healthy', text: ledger }) }))).join('\n');
    expect(text).toMatch(/^disk inventory — reads only, deletes nothing/);
    expect(text).toMatch(/reclaimable: .* in 1 item/);
    expect(text).toContain('job RQ-MERGED (lane zai)');
    expect(text).toContain('by lane:');
    expect(text).toContain('RQ-OPEN (jobs root) — pull request still open, kept');
    expect(text).toMatch(/deletes nothing; phm disk-maint --apply/);
  });

  it('reports an empty scan plainly', async () => {
    const text = formatDiskInventory(await buildDiskInventory(deps())).join('\n');
    expect(text).toContain('reclaimable: nothing found');
    expect(text).toContain('worktrees: none excluded');
  });
});

describe('phm disk-maint --inventory', () => {
  const io = () => {
    const logs: string[] = [];
    const errors: string[] = [];
    return { logs, errors, out: { log: (s: string) => logs.push(s), error: (s: string) => errors.push(s) } };
  };

  it('refuses --apply and changes nothing', async () => {
    const p = file('.ashlr-runs/RQ-OLD.log', 4000, 60);
    const { out, errors } = io();
    expect(await cmdDiskMaint(['--inventory', '--apply'], { output: out, roots, now: NOW })).toBe(2);
    expect(errors.join('\n')).toMatch(/read-only; drop --apply/);
    expect(existsSync(p)).toBe(true);
  });

  it('prints parseable JSON with --json', async () => {
    file('.ashlr-runs/RQ-OLD.log', 4000, 60);
    const { out, logs } = io();
    const code = await cmdDiskMaint(['--inventory', '--json', '--only', 'run-logs'], {
      output: out, roots, now: NOW, readJobs: async () => ({ state: 'healthy', text: '' }),
      plan: { freeBytes: () => 200e9, measure: () => ({ bytes: 1000, complete: true }) },
    });
    expect(code).toBe(0);
    const report = JSON.parse(logs.join('\n'));
    expect(report).toMatchObject({ schema: DISK_INVENTORY_SCHEMA, apply: false });
    expect(report.items.every((i: { class: string }) => i.class === 'run-logs')).toBe(true);
  });
});
