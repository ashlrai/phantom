/**
 * `phm node join --watch [--every <seconds>]` is the standalone one-command
 * first run: it performs the ordinary join, prints the session answer, then
 * holds the new session with the same beat watch `phm node beat --watch`
 * runs — fresh capacity and host stats each pass, --probe-auth when gh was
 * advertised. The watch flags are stripped before the join parser sees them,
 * so the fleet flag table is unchanged. On a pool-configured Mac the flag is
 * refused: a pool join releases its probe session and workers hold their own
 * sessions per batch, so there is nothing for the watch to keep alive.
 */
import { describe, expect, it, vi, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DriveNodes, type NodesState, type NodesStore } from '../src/core/drive/nodes/index.js';
import { emptyState, isHostStats, isNodeCapacity, type HostStats } from '../src/core/drive/nodes/state.js';
import type { NodeCapacity } from '../src/core/drive/nodes/capacity.js';
import type { LocalLaneProbeDeps } from '../src/core/drive/nodes/local-model-caps.js';
import { cmdNodeFleet, rejoinStandaloneSession } from '../src/cli/node-fleet.js';
import type { NodeBeatWatchDeps } from '../src/cli/node-beat-watch.js';

class MemoryStore implements NodesStore {
  state = emptyState();
  transaction<T>(fn: (state: NodesState) => T): T {
    const draft = structuredClone(this.state);
    const result = fn(draft);
    this.state = draft;
    return structuredClone(result);
  }
}

const GIB = 1024 ** 3;
const ready: NodeCapacity = { ramBytes: 16 * GIB, slots: 11, held: null };
const stats: HostStats = { sampledAtMs: 1, uptimeSeconds: 1, load: [1, 1, 1], ramTotal: 1, ramUsed: 1, diskFree: 1, cores: [] };

function capture() {
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line: string) => { lines.push(String(line)); });
  vi.spyOn(console, 'error').mockImplementation((line: string) => { lines.push(String(line)); });
  return lines;
}
const lastJson = (lines: string[]) => JSON.parse(lines.at(-1)!);
afterEach(() => vi.restoreAllMocks());

/** A run that records each beat's args and stops the watch after `beats` passes. */
function recorder(beats: number, ac: AbortController, codes: number[] = []) {
  const seen: string[][] = [];
  let calls = 0;
  return {
    seen,
    run: async (args: string[]) => {
      seen.push([...args]);
      calls += 1;
      if (calls >= beats) ac.abort();
      return codes.shift() ?? 0;
    },
  };
}

const watchDeps = (ac: AbortController, extra: Partial<NodeBeatWatchDeps> = {}): NodeBeatWatchDeps => ({
  signal: ac.signal,
  sleep: async () => undefined,
  measure: () => ready,
  hostStats: () => stats,
  now: () => 1_700_000_000_000,
  host: () => 'join-watch-node',
  ...extra,
});

const joinArgs = (caps = 'build', extra: string[] = []) => ['--node', 'laptop', '--owner', 'acme', '--caps', caps, ...extra];

describe('phm node join --watch', () => {
  it('joins, prints the session answer, then repeats beat on it until the stop signal', async () => {
    const store = new MemoryStore();
    const ac = new AbortController();
    const { seen, run } = recorder(3, ac);
    const lines = capture();
    const code = await cmdNodeFleet('join', [...joinArgs('build', ['--watch', '--json'])],
      { store, now: () => 1_000, phmVersion: () => null, watch: watchDeps(ac, { run }) });
    expect(code).toBe(0);
    // The join envelope prints once, before any beat.
    const joined = JSON.parse(lines[0]!);
    expect(joined).toMatchObject({ schemaVersion: 1, command: 'join', nodeId: 'laptop', owners: ['acme'], caps: ['build'], registry: 'local' });
    const session = String(joined.session);
    expect(seen).toHaveLength(3);
    for (const args of seen) {
      // The watch flags never reach the beat; join-only flags never leak either.
      for (const leaked of ['--watch', '--every', '--owner', 'acme', '--caps', 'build']) expect(args).not.toContain(leaked);
      expect(args).toEqual(expect.arrayContaining(['--node', 'laptop', '--session', session, '--json']));
      expect(args).not.toContain('--probe-auth');
      // Fresh samples each pass, like `beat --watch`.
      const at = args.indexOf('--capacity');
      expect(at).toBeGreaterThanOrEqual(0);
      expect(isNodeCapacity(JSON.parse(args[at + 1]!))).toBe(true);
      const hs = args.indexOf('--host-stats');
      expect(hs).toBeGreaterThanOrEqual(0);
      expect(isHostStats(JSON.parse(args[hs + 1]!))).toBe(true);
    }
    expect(lastJson(lines)).toEqual({ schemaVersion: 1, command: 'beat', watch: { stopped: 'signal', everySeconds: 10 } });
  });

  it('beats the session for real when no run override is injected', async () => {
    const store = new MemoryStore();
    const ac = new AbortController();
    let sleeps = 0;
    const lines = capture();
    const code = await cmdNodeFleet('join', [...joinArgs('build', ['--watch', '--json'])],
      { store, now: () => 1_000, phmVersion: () => null,
        watch: { ...watchDeps(ac), sleep: async () => { sleeps += 1; if (sleeps >= 2) ac.abort(); } } });
    expect(code).toBe(0);
    const envelopes = lines.map(line => JSON.parse(line) as Record<string, unknown>);
    expect(envelopes[0]).toMatchObject({ command: 'join', nodeId: 'laptop' });
    // Beat passes carry nodeId/leader; the stop envelope is the one with `watch`.
    expect(envelopes.filter(e => e['command'] === 'beat' && !('watch' in e))).toHaveLength(2);
    expect(envelopes.at(-1)).toMatchObject({ command: 'beat', watch: { stopped: 'signal' } });
    // The beats went through the fleet dispatch against the injected store:
    // the joined session is live there.
    const node = store.state.nodes.find(n => n.nodeId === 'laptop')!;
    expect(node.expiresAt).toBeGreaterThan(store.state.observedAt);
  });

  it('forwards --probe-auth to the beats when gh was advertised, like the join next hint', async () => {
    const ac = new AbortController();
    const { seen, run } = recorder(1, ac);
    capture();
    await cmdNodeFleet('join', [...joinArgs('build,gh', ['--watch', '--json'])],
      { store: new MemoryStore(), now: () => 1_000, phmVersion: () => null, probeAuth: () => 'ok', watch: watchDeps(ac, { run }) });
    expect(seen[0]).toContain('--probe-auth');
  });

  it('honors --every and --every=N inside the shared watch bounds', async () => {
    for (const flag of [['--every', '2.5'], ['--every=4']]) {
      const ac = new AbortController();
      const { run } = recorder(1, ac);
      const sleeps: number[] = [];
      capture();
      await cmdNodeFleet('join', [...joinArgs('build', ['--watch', ...flag, '--json'])],
        { store: new MemoryStore(), now: () => 1_000, phmVersion: () => null,
          watch: watchDeps(ac, { run, sleep: async (ms: number) => { sleeps.push(ms); } }) });
      expect(sleeps).toEqual([flag[0] === '--every' ? 2500 : 4000]);
    }
  });

  it('refuses a bad --every as join usage before the store is touched', async () => {
    for (const args of [['--every'], ['--every', 'abc'], ['--every', '0'], ['--every', '0.5'], ['--every', '26'], ['--every', '5', '--every', '6']]) {
      const store = new MemoryStore();
      const ac = new AbortController();
      const run = vi.fn(async () => 0);
      const lines = capture();
      expect(await cmdNodeFleet('join', [...joinArgs('build', ['--watch', ...args, '--json'])],
        { store, watch: watchDeps(ac, { run }) })).toBe(2);
      expect(run).not.toHaveBeenCalled();
      expect(store.state.nodes).toEqual([]);
      expect(lastJson(lines)).toMatchObject({ schemaVersion: 1, command: 'join',
        error: { code: 'usage', fix: 'Run: phm node join --help' } });
    }
  });

  it('names the missing --watch when a stray --every reaches join without it', async () => {
    const store = new MemoryStore();
    const lines = capture();
    for (const every of [['--every', '5'], ['--every=5']]) {
      expect(await cmdNodeFleet('join', [...joinArgs('build', [...every, '--json'])], { store })).toBe(2);
      expect(lastJson(lines)).toMatchObject({ command: 'join',
        error: { code: 'usage', message: expect.stringContaining('--watch') } });
    }
    expect(store.state.nodes).toEqual([]);
  });

  it('refuses --watch=<value> as a valued switch, never an unknown flag', async () => {
    for (const spelling of ['--watch=false', '--watch=0', '--watch=']) {
      const store = new MemoryStore();
      const ac = new AbortController();
      const run = vi.fn(async () => 0);
      const lines = capture();
      expect(await cmdNodeFleet('join', [...joinArgs('build', [spelling, '--json'])],
        { store, watch: watchDeps(ac, { run }) })).toBe(2);
      expect(run).not.toHaveBeenCalled();
      expect(store.state.nodes).toEqual([]);
      expect(lastJson(lines)).toMatchObject({ schemaVersion: 1, command: 'join',
        error: { code: 'usage', message: expect.stringContaining('takes no value'),
          fix: 'Run: phm node join --help' } });
    }
  });

  it('refuses a repeated --watch like every other doubled flag', async () => {
    for (const extra of [['--watch'], ['--watch', '--watch', '--watch']]) {
      const store = new MemoryStore();
      const ac = new AbortController();
      const run = vi.fn(async () => 0);
      const lines = capture();
      expect(await cmdNodeFleet('join', [...joinArgs('build', ['--watch', ...extra, '--json'])],
        { store, watch: watchDeps(ac, { run }) })).toBe(2);
      expect(run).not.toHaveBeenCalled();
      expect(store.state.nodes).toEqual([]);
      expect(lastJson(lines)).toMatchObject({ schemaVersion: 1, command: 'join',
        error: { code: 'usage', message: '--watch was given more than once.',
          fix: 'Run: phm node join --help' } });
    }
  });

  it('a failed join never starts the watch', async () => {
    const store = new MemoryStore();
    const ac = new AbortController();
    const run = vi.fn(async () => 0);
    const lines = capture();
    // No --owner: the join itself is refused, so no session exists to hold.
    expect(await cmdNodeFleet('join', ['--node', 'laptop', '--watch', '--json'],
      { store, watch: watchDeps(ac, { run }), providerLanes: () => [] })).toBe(2);
    expect(run).not.toHaveBeenCalled();
    expect(store.state.nodes).toEqual([]);
    expect(lastJson(lines)).toMatchObject({ command: 'join', error: { code: 'missing-flag' } });
  });

  it('propagates the first failing beat exit code and stops', async () => {
    const ac = new AbortController();
    const { seen, run } = recorder(10, ac, [0, 1]);
    capture();
    expect(await cmdNodeFleet('join', [...joinArgs('build', ['--watch', '--json'])],
      { store: new MemoryStore(), now: () => 1_000, phmVersion: () => null, watch: watchDeps(ac, { run }) })).toBe(1);
    expect(seen).toHaveLength(2);
  });

  it('refuses --watch on a pool-configured Mac instead of silently dropping it', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'join-watch-pool-')));
    vi.stubEnv('ASHLR_HOME', home);
    try {
      mkdirSync(join(home, 'node-pool'), { recursive: true });
      writeFileSync(join(home, 'node-pool', 'config.json'), '{}');
      const lines = capture();
      expect(await cmdNodeFleet('join', [...joinArgs('build', ['--watch', '--json'])], {})).toBe(2);
      expect(lastJson(lines)).toMatchObject({ schemaVersion: 1, command: 'join',
        error: { code: 'usage', message: expect.stringContaining('node pool'),
          fix: expect.stringContaining('phm node worker') } });
    } finally { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); }
  });

  it('prints the join sentence then the beat stop line in text mode', async () => {
    const ac = new AbortController();
    const { run } = recorder(1, ac);
    const lines = capture();
    expect(await cmdNodeFleet('join', joinArgs('build', ['--watch']),
      { store: new MemoryStore(), now: () => 1_000, phmVersion: () => null, watch: watchDeps(ac, { run }) })).toBe(0);
    expect(lines[0]).toMatch(/^Joined laptop as session \d+ for owner acme \(caps: build\)\./);
    expect(lines.at(-1)).toBe('Heartbeat stopped; the node session expires on its own within 30 seconds.');
  });

  it('the join answer says the watch is already keeping the session live', async () => {
    const ac = new AbortController();
    const { run } = recorder(1, ac);
    const lines = capture();
    expect(await cmdNodeFleet('join', joinArgs('build', ['--watch', '--every', '2']),
      { store: new MemoryStore(), now: () => 1_000, phmVersion: () => null, watch: watchDeps(ac, { run }) })).toBe(0);
    // The keep-alive line names the running watch and its interval instead of
    // reading as a second step; the beat command stays as the standalone form.
    expect(lines[0]).toContain('already beating every 2 s to keep the session live');
    expect(lines[0]).toContain('phm node beat --node laptop --session ');
    expect(lines[0]).not.toContain('Keep it live:');
  });

  it('the --json join answer names the running watch so next is not a second step', async () => {
    const ac = new AbortController();
    const { run } = recorder(1, ac);
    const lines = capture();
    await cmdNodeFleet('join', [...joinArgs('build', ['--watch', '--every', '2', '--json'])],
      { store: new MemoryStore(), now: () => 1_000, phmVersion: () => null, watch: watchDeps(ac, { run }) });
    const joined = JSON.parse(lines[0]!);
    // `next` stays the standalone/restart form; the watch field — not a
    // removed next — is what tells a scripted run the keep-alive already
    // runs, in the same watch.everySeconds vocabulary beat's stop line uses.
    expect(joined['watch']).toEqual({ everySeconds: 2 });
    expect(String(joined['next'])).toContain('phm node beat --node laptop --session ');
  });

  it('a bare --json join carries no watch field', async () => {
    const lines = capture();
    expect(await cmdNodeFleet('join', [...joinArgs('build', ['--json'])],
      { store: new MemoryStore(), now: () => 1_000, phmVersion: () => null })).toBe(0);
    const joined = JSON.parse(lines[0]!);
    expect(joined).toMatchObject({ command: 'join' });
    expect('watch' in joined).toBe(false);
  });

  it('a bare join keeps the "Keep it live" next-step wording', async () => {
    const lines = capture();
    expect(await cmdNodeFleet('join', joinArgs('build'),
      { store: new MemoryStore(), now: () => 1_000, phmVersion: () => null })).toBe(0);
    expect(lines[0]).toContain('Keep it live:');
    expect(lines[0]).toContain('phm node beat --node laptop --session ');
  });

  it('rejoins its own lapsed session and keeps beating — a slept laptop no longer kills the watch', async () => {
    const store = new MemoryStore();
    const ac = new AbortController();
    // The store clock jumps 40 s per sleep — longer than the 30 s session
    // TTL — exactly like a suspended laptop: no beat lands, the session dies.
    let now = 1_000;
    let sleeps = 0;
    const lines = capture();
    const code = await cmdNodeFleet('join', [...joinArgs('build', ['--watch', '--json'])],
      { store, now: () => now, phmVersion: () => '9.9.9',
        watch: watchDeps(ac, {
          sleep: async () => { now += 40_000; sleeps += 1; if (sleeps >= 3) ac.abort(); },
        }) });
    expect(code).toBe(0);
    const envelopes = lines.map(l => JSON.parse(l) as {
      command?: string; error?: { code?: string };
      watch?: { rejoined?: string; session?: number; stopped?: string };
    });
    const expired = envelopes.filter(e => e.error?.code === 'session-expired');
    const rejoins = envelopes.filter(e => e.watch?.rejoined === 'laptop');
    // Every dead session was recovered once; the store holds the newest one.
    expect(expired.length).toBeGreaterThanOrEqual(1);
    expect(rejoins).toHaveLength(expired.length);
    const node = store.state.nodes.find(n => n.nodeId === 'laptop')!;
    expect(node.session).toBe(rejoins.at(-1)!.watch!.session);
    // The rejoin refreshed the advertised profile like a manual join would.
    expect(node.caps).toEqual(expect.arrayContaining(['build', 'phm-9.9.9']));
    expect(envelopes.at(-1)).toMatchObject({ command: 'beat', watch: { stopped: 'signal' } });
  });

  it('the session-expired rejoin keeps the reported gh auth verdict', async () => {
    const store = new MemoryStore();
    let now = 1_000;
    const drive = new DriveNodes(store, { now: () => now });
    // Join stamped the probed gh verdict on the record, like a bare join's
    // --caps path does; a beat --watch without --probe-auth never refreshes it.
    drive.join('laptop', { owners: ['acme'], caps: ['build', 'gh'], auth: 'ok' });
    now += 40_000; // past the 30 s session TTL — the laptop slept
    const session = await rejoinStandaloneSession('laptop',
      { store, now: () => now, phmVersion: () => null });
    expect(session).not.toBeNull();
    // rejoin replaces the whole record; the last reported verdict must ride it
    // or gh jobs stay fenced 'auth' until some beat happens to probe again.
    expect(store.state.nodes.find(n => n.nodeId === 'laptop')!.auth).toBe('ok');
  });

  it('stops for good when the node left mid-watch — recovery never resurrects it', async () => {
    const store = new MemoryStore();
    const ac = new AbortController();
    let now = 1_000;
    let sleeps = 0;
    const lines = capture();
    const code = await cmdNodeFleet('join', [...joinArgs('build', ['--watch', '--json'])],
      { store, now: () => now, phmVersion: () => null,
        watch: watchDeps(ac, {
          // Mid-watch the operator leaves: drop the record, then let the
          // session lapse so the next beat fails and recovery is consulted.
          sleep: async () => {
            now += 40_000; sleeps += 1;
            if (sleeps === 1) store.state.nodes = [];
            else ac.abort();
          },
        }) });
    expect(code).toBe(1);
    const envelopes = lines.map(l => JSON.parse(l) as {
      command?: string; error?: { code?: string }; watch?: { rejoined?: string };
    });
    expect(envelopes.some(e => e.watch?.rejoined)).toBe(false);
    expect(envelopes.at(-1)).toMatchObject({ command: 'beat', error: { code: 'session-expired' } });
    expect(store.state.nodes).toEqual([]);
  });

  it('the session-expired rejoin refreshes local-model caps like a manual join', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'join-watch-lanes-'));
    try {
      const configPath = join(dir, 'local-lanes.json');
      writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, enabled: true }));
      const GiB = 1024 ** 3;
      const store = new MemoryStore();
      // Both records carry the 16 GB plan's local caps as join-time state —
      // the advertisement a rejoin must refresh, not restore verbatim.
      const setup = new DriveNodes(store, { now: () => 1_000 });
      setup.join('shrank', { owners: ['acme'], caps: ['build', 'omlx', 'omlx-work'] });
      setup.join('disabled', { owners: ['acme'], caps: ['build', 'omlx', 'omlx-work'] });
      const deps = { store, now: () => 41_000, phmVersion: () => '9.9.9',
        localLanes: { configPath, totalBytes: () => 8 * GiB, platform: 'darwin', arch: 'arm64',
          headroom: () => ({ freePercent: 60, swapGb: 0, pressureLevel: 1 as const }) } satisfies LocalLaneProbeDeps };
      const capsOf = (id: string) => store.state.nodes.find(n => n.nodeId === id)!.caps ?? [];
      // 'differs': the plan now fits only omlx on 8 GB — the stale omlx-work
      // tier must not ride the rejoin forward into jobs it cannot serve.
      expect(await rejoinStandaloneSession('shrank', deps)).not.toBeNull();
      expect(new Set(capsOf('shrank'))).toEqual(new Set(['build', 'omlx', 'phm-9.9.9']));
      // 'stale': a disabled config produces no local caps at all — every
      // omlx-* advertisement drops, the same refresh `phm node lanes` names.
      writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, enabled: false }));
      expect(await rejoinStandaloneSession('disabled', deps)).not.toBeNull();
      expect(new Set(capsOf('disabled'))).toEqual(new Set(['build', 'phm-9.9.9']));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('the session-expired rejoin keeps local caps through a transient hold or a failed probe', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'join-watch-lanes-keep-'));
    try {
      const configPath = join(dir, 'local-lanes.json');
      writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, enabled: true }));
      const GiB = 1024 ** 3;
      const store = new MemoryStore();
      const setup = new DriveNodes(store, { now: () => 1_000 });
      setup.join('pressured', { owners: ['acme'], caps: ['build', 'omlx', 'omlx-work'] });
      setup.join('unreadable', { owners: ['acme'], caps: ['build', 'omlx', 'omlx-work'] });
      const localLanes: LocalLaneProbeDeps = { configPath, totalBytes: () => 16 * GiB,
        platform: 'darwin', arch: 'arm64',
        headroom: () => ({ freePercent: 60, swapGb: 0, pressureLevel: 4 }) };
      const deps = { store, now: () => 41_000, phmVersion: () => '9.9.9', localLanes };
      const capsOf = (id: string) => store.state.nodes.find(n => n.nodeId === id)!.caps ?? [];
      const kept = new Set(['build', 'omlx', 'omlx-work', 'phm-9.9.9']);
      // Memory pressure is the transient hold localLaneNodeState keeps caps
      // through: the plan cannot disprove the advertised set, so it rides
      // forward like a live record's does instead of stranding the lane.
      expect(await rejoinStandaloneSession('pressured', deps)).not.toBeNull();
      expect(new Set(capsOf('pressured'))).toEqual(kept);
      // A probe that cannot run is the same unknown — never a strip reason.
      localLanes.headroom = () => { throw new Error('sysctl unavailable'); };
      expect(await rejoinStandaloneSession('unreadable', deps)).not.toBeNull();
      expect(new Set(capsOf('unreadable'))).toEqual(kept);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
