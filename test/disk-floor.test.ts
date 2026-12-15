/**
 * Node disk floor: per-node floors, tier order, build/cache/model reclaim,
 * the archive tier, plan + audit files, and the Air's protected personal
 * paths. Every test runs on a temp HOME with injected probes and runner.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findArchiveVolume } from '../src/core/disk-maint/archive.js';
import { formatFloor, planFloor, resolveNodeFloor, runFloor, selectTiers, type FloorDeps, type NodeFloor } from '../src/core/disk-maint/floor.js';
import { ALL_CLASSES, type DiskMaintPlan, type MaintClassId } from '../src/core/disk-maint/plan.js';
import { protectedReason, resolveMaintRoots, type MaintRoots } from '../src/core/disk-maint/protect.js';
import { diskMaintSchedule } from '../src/core/disk-maint/schedule.js';
import { cmdDiskMaint } from '../src/cli/disk-maint.js';

const NOW = Date.parse('2026-12-15T12:00:00Z');
const DAY = 86_400_000;

let home: string;
let roots: MaintRoots;
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'phm-disk-floor-')));
  roots = resolveMaintRoots({ home });
  for (const d of [roots.ashlrDir, roots.runsDir, roots.wtDir]) mkdirSync(d, { recursive: true });
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const stamp = (p: string, ageDays: number) => { const t = (NOW - ageDays * DAY) / 1000; utimesSync(p, t, t); };
const file = (rel: string, bytes = 64, ageDays = 0): string => {
  const p = join(home, rel);
  mkdirSync(join(p, '..'), { recursive: true });
  writeFileSync(p, Buffer.alloc(bytes, 7));
  stamp(p, ageDays);
  return p;
};
const dir = (rel: string, ageDays = 0): string => {
  const p = join(home, rel);
  mkdirSync(p, { recursive: true });
  stamp(p, ageDays);
  return p;
};
const config = (c: object) => writeFileSync(join(roots.ashlrDir, 'disk-floor.json'), JSON.stringify(c));

const ledger = [{ job: 'RQ-DONE-1', event: 'outcome', state: 'MERGED', ts: '2026-10-20T00:00:00Z' }].map(r => JSON.stringify(r)).join('\n') + '\n';

/** Free space is `low` until the idle worktree's node_modules is gone, then `high`. */
const deps = (over: Partial<FloorDeps> & { calls?: string[][] } = {}): FloorDeps => {
  const calls = over.calls ?? [];
  return {
    now: NOW, roots,
    floor: { node: 'air' },
    readJobs: async () => ({ state: 'healthy', text: ledger }),
    readWorktreeProcesses: async () => ({ argv: '', cwd: `n${roots.wtDir}/RQ-LIVE-1/x\n` }),
    lookupWorktreePulls: async () => null,
    readWorktreeBridgeCommits: async () => new Map(),
    worktreeHasUnpushed: async () => false,
    isTracked: async (_wt, rel) => rel === 'build',
    kept: () => false,
    measure: () => ({ bytes: 1e9, complete: true }),
    freeBytes: () => 20e9,
    runner: async (file, args) => { calls.push([file, ...args]); return ''; },
    volumesDir: join(home, 'Volumes'),
    ...over,
  };
};

describe('resolveNodeFloor', () => {
  it('defaults the three Macs by hostname and keeps models only on main', () => {
    const at = (hostname: string) => resolveNodeFloor(roots, { hostname, env: {} });
    expect(at('macbook-pro')).toMatchObject({ node: 'main', floorGb: 150, hostsModels: true });
    expect(at("Georgebryantcronk's Air")).toMatchObject({ node: 'air', floorGb: 30, hostsModels: false });
    expect(at('muse.local')).toMatchObject({ node: 'muse', floorGb: 40, hostsModels: false });
    expect(at('random-box')).toMatchObject({ node: 'unknown', floorGb: 20, hostsModels: true });
  });

  it('lets flags beat the config file and the file beat hostname, and ignores bad values with a warning', () => {
    config({ node: 'muse', floorGb: 55, hostsModels: true, archiveLabel: 'Mason Backup' });
    expect(resolveNodeFloor(roots, { hostname: 'macbook-pro', env: {} })).toMatchObject({ node: 'muse', floorGb: 55, hostsModels: true, archiveLabel: 'Mason Backup' });
    expect(resolveNodeFloor(roots, { node: 'air', floorGb: 12, env: {} })).toMatchObject({ node: 'air', floorGb: 12 });
    config({ floorGb: -3, hostsModels: 'yes', archiveLabel: '../x' });
    const r = resolveNodeFloor(roots, { node: 'air', env: {} });
    expect(r).toMatchObject({ floorGb: 30, hostsModels: false, archiveLabel: null });
    expect(r.warnings).toHaveLength(3);
    writeFileSync(join(roots.ashlrDir, 'disk-floor.json'), '{nope');
    expect(resolveNodeFloor(roots, { node: 'air', env: {} }).warnings).toEqual(['disk-floor.json unreadable; ignored']);
  });
});

describe('selectTiers', () => {
  const plan = (bytes: Partial<Record<MaintClassId, number>>): DiskMaintPlan => ({
    classes: ALL_CLASSES.map(id => ({ id, enabled: true, gated: false, complete: true, bytes: bytes[id] ?? 0, candidates: bytes[id] ? [{} as never] : [] })),
  }) as unknown as DiskMaintPlan;
  const floor: NodeFloor = { node: 'air', floorGb: 30, hostsModels: false, archiveLabel: null, warnings: [] };
  const run = (p: DiskMaintPlan, free: number | null) => Object.fromEntries(selectTiers(p, floor, free).tiers.map(t => [t.id, t.run]));

  it('above the floor only the standing log hygiene runs', () => {
    expect(run(plan({ 'run-logs': 1e9, 'pkg-caches': 5e9 }), 80)).toEqual({ worktrees: false, 'build-outputs': false, 'package-caches': false, logs: true, models: false });
  });

  it('below the floor runs tiers in order and stops once the target is projected', () => {
    const p = plan({ 'worktrees-jobs': 6e9, 'build-outputs': 10e9, 'pkg-caches': 9e9, 'run-logs': 1e9, models: 9e9 });
    expect(run(p, 20)).toEqual({ worktrees: true, 'build-outputs': true, 'package-caches': false, logs: true, models: false });
    expect(run(p, 5)).toEqual({ worktrees: true, 'build-outputs': true, 'package-caches': true, logs: true, models: true });
  });

  it('does nothing risky when free space is unknown', () => {
    expect(run(plan({ 'worktrees-jobs': 6e9, 'run-logs': 1e9 }), null)).toEqual({ worktrees: false, 'build-outputs': false, 'package-caches': false, logs: true, models: false });
  });
});

describe('floor cycle on a fake HOME', () => {
  const build = () => {
    file('Projects/ashlrai/wt/RQ-IDLE-1/node_modules/pkg/index.js', 100, 3);
    file('Projects/ashlrai/wt/RQ-IDLE-1/dist/a.js', 100, 3);
    file('Projects/ashlrai/wt/RQ-IDLE-1/build/tracked.js', 100, 3);
    file('Projects/ashlrai/wt/RQ-IDLE-1/.git/dist/x', 10, 3);
    file('Projects/ashlrai/wt/RQ-IDLE-1/src/app.ts', 10, 3);
    file('Projects/ashlrai/wt/RQ-LIVE-1/node_modules/pkg/index.js', 100, 3);
    file('Projects/ashlrai/wt/RQ-FRESH-1/dist/a.js', 100, 0);
    for (const d of ['node_modules', 'dist', 'build']) stamp(join(roots.wtDir, 'RQ-IDLE-1', d), 3);
    stamp(join(roots.wtDir, 'RQ-LIVE-1/node_modules'), 3);
  };

  it('plans build outputs only in idle worktrees, never tracked, .git or fresh ones', async () => {
    build();
    const { maint } = await planFloor(deps());
    const paths = maint.classes.find(c => c.id === 'build-outputs')!.candidates.map(c => c.path.replace(`${roots.wtDir}/`, '')).sort();
    expect(paths).toEqual(['RQ-IDLE-1/dist', 'RQ-IDLE-1/node_modules']);
  });

  it('a dry run changes nothing but writes the plan and one audit line', async () => {
    build();
    const calls: string[][] = [];
    const run = await runFloor(deps({ calls }));
    expect(run.plan).toMatchObject({ node: 'air', floorGb: 30, targetGb: 35, below: true });
    expect(existsSync(join(roots.wtDir, 'RQ-IDLE-1/node_modules'))).toBe(true);
    expect(calls).toEqual([]);
    const saved = JSON.parse(readFileSync(run.planFile!, 'utf8'));
    expect(saved).toMatchObject({ schema: 'disk-floor.v1', apply: false });
    const lines = readFileSync(join(roots.ashlrDir, 'disk-floor/audit.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ kind: 'plan', node: 'air', below: true });
    expect(formatFloor(run).join('\n')).toContain('dry run');
  });

  it('applies tiers in order and stops once free space is back above the target', async () => {
    build();
    file('.ashlr-runs/RQ-DONE-1.log', 2048, 10);
    dir('.npm/_cacache');
    file('.npm/_cacache/blob', 10);
    file('.lmstudio/models/pub/model/m.gguf', 10, 90);
    const calls: string[][] = [];
    const freeBytes = () => (existsSync(join(roots.wtDir, 'RQ-IDLE-1/node_modules')) ? 20e9 : 40e9);
    const run = await runFloor(deps({ calls, apply: true, freeBytes }));
    expect(existsSync(join(roots.wtDir, 'RQ-IDLE-1/node_modules'))).toBe(false);
    expect(existsSync(join(roots.wtDir, 'RQ-IDLE-1/dist'))).toBe(false);
    expect(existsSync(join(roots.wtDir, 'RQ-IDLE-1/build/tracked.js'))).toBe(true);
    expect(existsSync(join(roots.wtDir, 'RQ-IDLE-1/src/app.ts'))).toBe(true);
    expect(existsSync(join(roots.wtDir, 'RQ-LIVE-1/node_modules/pkg/index.js'))).toBe(true);
    expect(run.applied.map(a => a.tier)).toEqual(['build-outputs', 'logs']);
    expect(existsSync(join(roots.runsDir, 'RQ-DONE-1.log.gz'))).toBe(true);
    expect(calls).toEqual([]);                                   // cache and model tiers never ran
    expect(existsSync(join(home, '.lmstudio/models/pub/model/m.gguf'))).toBe(true);
    const audit = readFileSync(join(roots.ashlrDir, 'disk-floor/audit.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    expect(audit.filter(a => a.kind === 'action' && a.status === 'done').map(a => a.tier)).toContain('build-outputs');
    expect(audit.at(-1)).toMatchObject({ kind: 'done', failures: 0 });
  });

  it('keeps going to package caches and idle models while still below the floor, through the tools', async () => {
    dir('.npm/_cacache');
    dir('.cargo/registry/cache');
    file('.cargo/registry/cache/x.crate', 10);
    file('.lmstudio/models/pub/model/m.gguf', 10, 90);
    file('.lmstudio/models/pub/fresh/m.gguf', 10, 1);
    file('.ollama/models/manifests/registry.ollama.ai/library/llama3/8b', 10, 90);
    writeFileSync(join(home, '.ollama/models/manifests/registry.ollama.ai/library/llama3/8b'), JSON.stringify({ config: { size: 5 }, layers: [{ size: 7e9 }] }));
    stamp(join(home, '.ollama/models/manifests/registry.ollama.ai/library/llama3/8b'), 90);
    const calls: string[][] = [];
    const run = await runFloor(deps({ calls, apply: true }));
    expect(run.applied.map(a => a.tier)).toEqual(['package-caches', 'models']);
    expect(calls).toEqual([['npm', 'cache', 'clean', '--force'], ['ollama', 'rm', 'llama3:8b']]);
    expect(existsSync(join(home, '.cargo/registry/cache'))).toBe(false);
    expect(existsSync(join(home, '.lmstudio/models/pub/model'))).toBe(false);
    expect(existsSync(join(home, '.lmstudio/models/pub/fresh/m.gguf'))).toBe(true);
    expect(run.failures).toBe(0);
  });

  it('never plans models on a node that hosts them, even far below the floor', async () => {
    file('.lmstudio/models/pub/model/m.gguf', 10, 90);
    const { maint, plan } = await planFloor(deps({ floor: { node: 'main' } }));
    const models = maint.classes.find(c => c.id === 'models')!;
    expect(models).toMatchObject({ enabled: false, candidates: [] });
    expect(plan.tiers.find(t => t.id === 'models')).toMatchObject({ run: false, why: 'node hosts models' });
    await runFloor(deps({ floor: { node: 'main' }, apply: true }));
    expect(existsSync(join(home, '.lmstudio/models/pub/model/m.gguf'))).toBe(true);
  });

  it('reports worktrees held for unpushed commits instead of removing them', async () => {
    dir('Projects/ashlrai/wt/RQ-DONE-1', 3);
    const run = await runFloor(deps({ worktreeHasUnpushed: async () => true }));
    expect(run.plan.heldUnpushed).toBe(1);
    expect(formatFloor(run).join('\n')).toContain('unpushed commits, push them first');
  });

  it('skips a cycle while another holds the lock', async () => {
    mkdirSync(join(roots.ashlrDir, 'disk-floor'), { recursive: true });
    writeFileSync(join(roots.ashlrDir, 'disk-floor/lock'), '');
    const run = await runFloor(deps({ apply: true }));
    expect(run.skipped).toMatch(/running/);
    expect(run.applied).toEqual([]);
  });

  it('keeps only the newest plan files', async () => {
    for (let i = 0; i < 24; i++) await runFloor(deps({ now: NOW + i * 1000 }));
    expect(readdirSync(join(roots.ashlrDir, 'disk-floor')).filter(n => n.startsWith('plan-'))).toHaveLength(20);
  });
});

describe('Air protected personal paths', () => {
  const personal = [
    'Documents/taxes.pdf', 'Desktop/photo-scan.jpg', 'Desktop/dhs/notes.txt', 'Pictures/grandpa.heic', 'Music/song.mp3', 'Movies/home.mov',
    'Downloads/old.dmg', 'Library/Mobile Documents/com~apple~CloudDocs/letter.pages', 'Library/Messages/chat.db',
  ];

  it('refuses every one by path', () => {
    for (const rel of personal) file(rel, 32, 400);
    for (const rel of personal) expect(protectedReason(join(home, rel), roots), rel).not.toBeNull();
    expect(protectedReason(join(home, 'Desktop/github/side-projects/x/.venv'), roots)).toBeNull();
  });

  it('survives a full below-floor apply with everything else cleaned', async () => {
    for (const rel of personal) file(rel, 32, 400);
    file('.codex/auth.json', 8, 400);
    file('.codex-2/sessions/a.jsonl', 8, 400);
    file('Projects/ashlrai/wt/RQ-IDLE-1/node_modules/p/i.js', 8, 5);
    stamp(join(roots.wtDir, 'RQ-IDLE-1/node_modules'), 5);
    file('.lmstudio/models/pub/model/m.gguf', 8, 90);
    dir('.npm/_cacache');
    file('.npm/_cacache/b', 8);
    const run = await runFloor(deps({ apply: true }));
    expect(run.freedBytes).toBeGreaterThan(0);
    for (const rel of [...personal, '.codex/auth.json', '.codex-2/sessions/a.jsonl']) expect(existsSync(join(home, rel)), rel).toBe(true);
    expect(existsSync(join(roots.wtDir, 'RQ-IDLE-1/node_modules'))).toBe(false);
  });
});

describe('archive tier', () => {
  it('finds the labelled volume only', () => {
    mkdirSync(join(home, 'Volumes/Macintosh HD'), { recursive: true });
    mkdirSync(join(home, 'Volumes/Mason Backup'), { recursive: true });
    expect(findArchiveVolume('mason backup', join(home, 'Volumes'))).toBe(join(home, 'Volumes/Mason Backup'));
    expect(findArchiveVolume(null, join(home, 'Volumes'))).toBe(join(home, 'Volumes/Mason Backup'));
    expect(findArchiveVolume('Other', join(home, 'Volumes'))).toBeNull();
    expect(findArchiveVolume('../etc', join(home, 'Volumes'))).toBeNull();
  });

  it('moves cold logs and models to the drive with an index instead of deleting them', async () => {
    config({ node: 'air', archiveLabel: 'Mason Backup' });
    mkdirSync(join(home, 'Volumes/Mason Backup'), { recursive: true });
    file('.ashlr-runs/RQ-DONE-1.log', 2048, 10);
    file('.lmstudio/models/pub/model/m.gguf', 4096, 90);
    const run = await runFloor(deps({ floor: {}, apply: true }));
    expect(run.plan.archiveVolume).toBe(join(home, 'Volumes/Mason Backup'));
    expect(existsSync(join(roots.runsDir, 'RQ-DONE-1.log'))).toBe(false);
    expect(existsSync(join(roots.runsDir, 'RQ-DONE-1.log.gz'))).toBe(false);
    expect(existsSync(join(home, '.lmstudio/models/pub/model'))).toBe(false);
    const base = join(home, 'Volumes/Mason Backup/PhantomArchive/air');
    const index = readFileSync(join(base, 'index.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    expect(index.map(i => i.class).sort()).toEqual(['models', 'run-logs']);
    for (const entry of index) expect(existsSync(entry.to), entry.to).toBe(true);
    expect(index.find(i => i.class === 'run-logs')).toMatchObject({ from: join(roots.runsDir, 'RQ-DONE-1.log'), bytes: 2048 });
  });

  it('keeps the original when the drive is full', async () => {
    config({ node: 'air', archiveLabel: 'Mason Backup' });
    mkdirSync(join(home, 'Volumes/Mason Backup'), { recursive: true });
    const log = file('.ashlr-runs/RQ-DONE-1.log', 2048, 10);
    const { createArchiveSink } = await import('../src/core/disk-maint/archive.js');
    const sink = createArchiveSink({ volume: join(home, 'Volumes/Mason Backup'), node: 'air' });
    await expect(sink.put(log, { cls: 'run-logs', bytes: 1e15 })).rejects.toThrow(/full/);
    expect(existsSync(log)).toBe(true);
  });
});

describe('phm disk-maint floor', () => {
  const run = async (args: string[], extra: Partial<FloorDeps> = {}) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await cmdDiskMaint(args, { output: { log: m => out.push(m), error: m => err.push(m) }, plan: deps(extra) as never, ...(deps(extra) as object) });
    return { code, out: out.join('\n'), err: err.join('\n') };
  };

  it('prints a dry-run plan by default and json on request', async () => {
    const text = await run(['floor', '--node', 'muse', '--floor-gb', '25']);
    expect(text.code).toBe(0);
    expect(text.out).toMatch(/disk floor - muse: 20 GB free, floor 25 GB/);
    expect(text.out).toContain('dry run');
    const json = JSON.parse((await run(['floor', '--json'])).out);
    expect(json).toMatchObject({ schema: 'disk-floor.v1', node: 'air', apply: false, below: true });
  });

  it('rejects bad flags without running a cycle', async () => {
    for (const args of [['floor', '--bogus'], ['floor', '--floor-gb', '0'], ['floor', '--node', '../x'], ['floor', 'extra']]) {
      const r = await run(args);
      expect(r.code, args.join(' ')).toBe(2);
    }
    expect(existsSync(join(roots.ashlrDir, 'disk-floor'))).toBe(false);
  });

  it('installs a 30 minute floor schedule that applies only when asked', () => {
    const [mac] = diskMaintSchedule({ phmPath: '/bin/phm', apply: false, floor: true, platform: 'darwin', home: '/Users/m' });
    expect(mac!.path).toContain('ai.ashlr.phm.disk-maint-floor.plist');
    expect(mac!.contents).toContain('<string>floor</string>');
    expect(mac!.contents).toContain('<integer>1800</integer>');
    expect(mac!.contents).not.toContain('--apply');
    const [applying] = diskMaintSchedule({ phmPath: '/bin/phm', apply: true, floor: true, platform: 'darwin', home: '/Users/m' });
    expect(applying!.contents).toContain('--apply');
  });
});
