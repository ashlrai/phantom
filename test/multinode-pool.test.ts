import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalNodesStore } from '../src/core/drive/nodes/local-store.js';
import { describe, expect, it, vi } from 'vitest';
import { emptyState, NODE_HEARTBEAT_MS, parseState, type NodesState, type NodesStore } from '../src/core/drive/nodes/state.js';
import { executePool, initializePool, PRIMARY_TIMEOUT_MS, type PoolRole } from '../src/core/drive/nodes/pool.js';
import { callPool, configurePool, serveNodeRpc, type NodeRpcRequest, type PoolConfig } from '../src/core/drive/nodes/pool-host.js';
import { callNodeSsh, sshApprovalStep, validSshHost } from '../src/core/drive/nodes/ssh.js';
import { probeNodeLanes, probeProviderBinaries } from '../src/core/drive/nodes/worker.js';
import { providerBinaryCandidates, providerSessionEnv, resolveProviderBinary } from '../src/core/drive/nodes/provider-binary.js';
import type { spawnSync } from 'node:child_process';

class MemoryStore implements NodesStore {
  state = emptyState();
  transaction<T>(fn: (state: NodesState) => T): T {
    const draft = structuredClone(this.state);
    const result = fn(draft);
    parseState(draft);
    this.state = draft;
    return structuredClone(result);
  }
}
function fixture() {
  const store = new MemoryStore();
  let now = 1000;
  initializePool(store, 'main-mac', 'backup-mac', now);
  return { store, advance: (ms: number) => { now += ms; },
    beat: (origin: PoolRole) => executePool(store, { origin, action: 'heartbeat' }, 'mason', now),
    run: (origin: PoolRole, verb: string, args: string[] = []) => executePool(store, { origin, action: 'execute', verb, args }, 'mason', now) };
}
const worker: PoolConfig = { role: 'worker', node: 'worker', owner: 'mason', primary: 'main-mac', backup: 'backup-mac' };

describe('multi-Mac durable fencing witness', () => {
  it.each([0, 1])('keeps the newest capacity sample with %i slots when an older beat arrives late', (slots) => {
    const f = fixture();
    const session = f.run('primary', 'join', ['--node', 'worker', '--caps', 'codex']).result['session'];
    const workerArgs = ['--node', 'worker', '--session', String(session)];
    const sample = (sampledAtMs: number, slots: number) => JSON.stringify({
      hostId: 'mac', sampledAtMs, ramBytes: 8 * 1024 ** 3, slots, held: slots === 0 ? 'memory-pressure' : null,
    });
    f.advance(1000);
    f.run('primary', 'beat', [...workerArgs, '--capacity', sample(2000, slots)]);
    f.advance(1000);
    f.run('primary', 'beat', [...workerArgs, '--capacity', sample(1000, 1 - slots)]);
    f.run('primary', 'enqueue', ['--job', 'j', '--requires', 'codex']);

    expect(f.store.state.nodes[0]).toMatchObject({
      heartbeatAt: 3000, slots, capacity: { sampledAtMs: 2000, slots },
    });
    expect(f.run('primary', 'pull', workerArgs).result['claim'] != null).toBe(slots > 0);
  });

  it('holds backup admission until exactly fifteen minutes without a primary heartbeat', () => {
    const f = fixture();
    f.advance(PRIMARY_TIMEOUT_MS - 1);
    expect(f.run('backup', 'join', ['--node', 'secondary']).demoted).toBe(true);
    expect(f.store.state.nodes).toHaveLength(0);
    f.advance(1);
    const promoted = f.run('backup', 'join', ['--node', 'secondary']);
    expect(promoted).toMatchObject({ active: 'backup', demoted: false, epoch: 2 });
    expect(f.store.state.nodes).toHaveLength(1);
  });
  it('renews the primary heartbeat without changing its epoch', () => {
    const f = fixture();
    f.advance(PRIMARY_TIMEOUT_MS - 1);
    expect(f.beat('primary')).toMatchObject({ active: 'primary', epoch: 1 });
    f.advance(PRIMARY_TIMEOUT_MS - 1);
    expect(f.beat('backup')).toMatchObject({ active: 'primary', demoted: true });
  });
  it('serializes racing primary return and backup promotion to one runner', () => {
    for (const order of [['primary', 'backup'], ['backup', 'primary']] as const) {
      const f = fixture();
      f.advance(PRIMARY_TIMEOUT_MS);
      const [a, b] = order.map(role => f.beat(role));
      expect(a!.active).toBe('backup');
      expect(b!.active).toBe('backup');
      expect(f.run('primary', 'enqueue', ['--job', 'late']).demoted).toBe(true);
      expect(f.run('backup', 'enqueue', ['--job', 'new']).result).toMatchObject({ enqueued: true });
      expect(f.store.state.jobs.map(j => j.id)).toEqual(['new']);
    }
  });
  it('fences pre-promotion claims and refuses primary resurrection on return', () => {
    const f = fixture();
    const s = f.run('primary', 'join', ['--node', 'worker', '--caps', 'codex']).result['session'];
    const capacity = JSON.stringify({ hostId: 'mac', sampledAtMs: 1000, ramBytes: 8 * 1024 ** 3, slots: 1, held: null });
    f.run('primary', 'beat', ['--node', 'worker', '--session', String(s), '--capacity', capacity]);
    f.run('primary', 'enqueue', ['--job', 'j', '--requires', 'codex']);
    const old = f.run('primary', 'pull', ['--node', 'worker', '--session', String(s)]).result['claim'] as
      { token: number; leaderToken: number };
    f.store.state.nodes[0]!.expiresAt = 2 * PRIMARY_TIMEOUT_MS;
    f.store.state.jobs[0]!.claim!.expiresAt = 2 * PRIMARY_TIMEOUT_MS;
    f.store.state.leader!.expiresAt = 2 * PRIMARY_TIMEOUT_MS;
    f.advance(PRIMARY_TIMEOUT_MS);
    f.beat('backup');
    const staleLive = ['--node', 'worker', '--session', String(s), '--job', 'j', '--token', String(old.token), '--leader-token', String(old.leaderToken)];
    expect(() => f.run('backup', 'renew', staleLive)).toThrow(/lease is gone/);
    // Expire the synthetic long session before the new worker rejoins.
    f.store.state.nodes[0]!.expiresAt = 0;
    f.store.state.jobs[0]!.claim!.expiresAt = 0;
    const next = f.run('backup', 'join', ['--node', 'worker', '--caps', 'codex']).result['session'];
    f.run('backup', 'beat', ['--node', 'worker', '--session', String(next), '--capacity',
      JSON.stringify({ ...JSON.parse(capacity), sampledAtMs: 1000 + PRIMARY_TIMEOUT_MS })]);
    const fresh = f.run('backup', 'pull', ['--node', 'worker', '--session', String(next)]).result['claim'] as typeof old;
    expect(fresh.token).toBeGreaterThan(old.token);
    const stale = ['--node', 'worker', '--session', String(s), '--job', 'j', '--token', String(old.token), '--leader-token', String(old.leaderToken)];
    // The rejoin replaced session s, so the stale complete is refused as a dead
    // session — session-expired, whose fix names the live session — not lease-lost.
    expect(() => f.run('backup', 'complete', stale)).toThrow(/no live session/);
    expect(f.beat('primary')).toMatchObject({ active: 'backup', demoted: true });
    expect(f.store.state.jobs[0]!.state).toBe('running');
  });
  it('never admits at both origins while requests alternate across a partition', () => {
    const f = fixture();
    for (let i = 0; i < 40; i++) {
      f.advance(30_000);
      const p = f.run('primary', 'enqueue', ['--job', `p${i}`]);
      const b = f.run('backup', 'enqueue', ['--job', `b${i}`]);
      expect(Number(!p.demoted) + Number(!b.demoted)).toBe(1);
    }
  });
  it('reports fresh shared host holds on empty pulls and omits expired holds', () => {
    const f = fixture();
    function joinWorker(node: string) {
      const { session } = f.run('primary', 'join', ['--node', node, '--caps', 'codex']).result;
      return ['--node', node, '--session', String(session)];
    }
    const worker = joinWorker('worker');
    const sibling = joinWorker('sibling');
    const sample = { hostId: 'mac', sampledAtMs: 1000, ramBytes: 8 * 1024 ** 3 };
    f.run('primary', 'beat', [...worker, '--capacity', JSON.stringify({ ...sample, slots: 1, held: null })]);
    f.run('primary', 'beat', [...sibling, '--capacity', JSON.stringify({ ...sample, slots: 0, held: 'memory-pressure' })]);
    f.run('primary', 'enqueue', ['--job', 'waiting', '--requires', 'codex']);

    expect(f.run('primary', 'pull', worker).result).toEqual({ pulled: false, slots: 1, held: 'memory-pressure', open: 1 });
    f.advance(2 * NODE_HEARTBEAT_MS + 1);
    f.run('primary', 'beat', sibling);
    expect(f.run('primary', 'pull', sibling).result).toEqual({ pulled: false, slots: 0, open: 1 });
  });
  it('rejects clock regression, malformed state and witness reinitialization', () => {
    const f = fixture();
    f.advance(-1);
    expect(() => f.beat('primary')).toThrow(/clock/);
    expect(() => initializePool(f.store, 'main-mac', 'backup-mac', 1000)).toThrow(/fresh/);
    expect(() => parseState({ ...f.store.state, pool: { ...f.store.state.pool, epoch: 0 } })).toThrow();
  });
  it('keeps a newer capacity hold when a delayed heartbeat arrives', () => {
    const f = fixture();
    const { session } = f.run('primary', 'join', ['--node', 'worker', '--caps', 'codex']).result;
    const worker = ['--node', 'worker', '--session', String(session)];
    const sample = { hostId: 'mac', sampledAtMs: 1000, ramBytes: 8 * 1024 ** 3, slots: 1, held: null };
    f.run('primary', 'enqueue', ['--job', 'waiting', '--requires', 'codex']);
    f.advance(1000);
    f.run('primary', 'beat', [...worker, '--capacity', JSON.stringify({ ...sample,
      sampledAtMs: 2000, slots: 0, held: 'memory-pressure' })]);
    f.advance(1000);
    f.run('primary', 'beat', [...worker, '--capacity', JSON.stringify(sample)]);

    expect(f.run('primary', 'status').result['nodes']).toEqual([expect.objectContaining({ heartbeatAt: 3000 })]);
    expect(f.run('primary', 'pull', worker).result).toMatchObject({ pulled: false, slots: 0, held: 'memory-pressure' });

    f.run('primary', 'beat', [...worker, '--capacity', JSON.stringify({ ...sample, sampledAtMs: 4000 })]);
    expect(f.run('primary', 'pull', worker).result).toMatchObject({ pulled: false });
    f.run('primary', 'beat', [...worker, '--capacity', JSON.stringify({ ...sample, sampledAtMs: 3000 })]);
    expect(f.run('primary', 'pull', worker).result).toMatchObject({ pulled: true });
  });
  it('keeps jobs in the configured owner scope and exposes lanes, load and heartbeat', () => {
    const f = fixture();
    const joined = f.run('primary', 'join', ['--node', 'worker', '--caps', 'codex']).result;
    expect(() => f.run('primary', 'enqueue', ['--job', 'foreign', '--owner=other'])).toThrow(/owner/);
    // A node that never reported load reads null, never a fabricated 0.
    expect(f.run('primary', 'status').result['nodes']).toEqual([expect.objectContaining({ lanes: ['codex'], usage: null, heartbeatAt: 1000 })]);
    f.run('primary', 'beat', ['--node', 'worker', '--session', String(joined['session']), '--usage', '250']);
    expect(f.run('primary', 'status').result['nodes']).toEqual([expect.objectContaining({ usage: 250 })]);
    expect(f.run('primary', 'list').result).toEqual(f.run('primary', 'status').result);
  });
  it('serves result as a demoted-safe read pinned to the pool owner', () => {
    const f = fixture();
    const joined = f.run('primary', 'join', ['--node', 'worker']).result;
    f.run('primary', 'enqueue', ['--job', 'j1']);
    // --owner is injected: a pool caller can never name another scope.
    expect(f.run('primary', 'result', ['--job', 'j1']).result).toMatchObject({ jobId: 'j1', state: 'pending' });
    expect(() => f.run('primary', 'result', ['--job', 'j1', '--owner', 'other'])).toThrow(/owner/);
    // Pool admission needs a fresh capacity sample before the node can pull.
    f.run('primary', 'beat', ['--node', 'worker', '--session', String(joined['session']), '--capacity', JSON.stringify({
      hostId: 'mac', sampledAtMs: 1000, ramBytes: 8 * 1024 ** 3, slots: 1, held: null })]);
    const pulled = f.run('primary', 'pull', ['--node', 'worker', '--session', String(joined['session'])]).result;
    const claim = pulled['claim'] as { jobId: string; token: number; leaderToken: number };
    f.run('primary', 'complete', ['--job', claim.jobId, '--node', 'worker', '--session', String(joined['session']),
      '--token', String(claim.token), '--leader-token', String(claim.leaderToken), '--result', 'pool-done']);
    expect(f.run('primary', 'result', ['--job', 'j1']).result)
      .toMatchObject({ jobId: 'j1', state: 'completed', result: 'pool-done', completedBy: 'worker' });
    // Promotion demotes the primary but the read still answers from the witness.
    f.advance(PRIMARY_TIMEOUT_MS);
    f.beat('backup');
    const demoted = f.run('primary', 'result', ['--job', 'j1']);
    expect(demoted.demoted).toBe(true);
    expect(demoted.result).toMatchObject({ jobId: 'j1', state: 'completed', result: 'pool-done' });
  });
});

describe('SSH routing and device-local provider lanes', () => {
  it('fails over to the backup endpoint when primary is unavailable', () => {
    const ssh = vi.fn((host: string) => {
      if (host === 'main-mac') throw new Error('partition');
      return { schemaVersion: 1, active: 'backup', epoch: 2, demoted: false, result: { nodes: [] } };
    });
    expect(callPool(worker, 'list', [], ssh)).toMatchObject({ active: 'backup' });
    expect(ssh.mock.calls.map(c => c[0])).toEqual(['main-mac', 'backup-mac']);
  });
  it('never permits the primary to bypass an unavailable witness', () => {
    const ssh = vi.fn(() => { throw new Error('witness offline'); });
    expect(() => callPool({ ...worker, role: 'primary' }, 'pull', [], ssh)).toThrow(/admission is closed/);
    expect(ssh.mock.calls).toHaveLength(1);
  });
  it('fails closed when both SSH routes are unavailable', () => {
    expect(() => callPool(worker, 'pull', [], () => { throw new Error('offline'); })).toThrow();
  });
  it('uses a fixed SSH command, stdin payload and no forwarded agent or ambient credentials', () => {
    const run = vi.fn(() => ({ status: 0, stdout: '{"ok":true}' })) as unknown as typeof spawnSync;
    expect(callNodeSsh('main-mac', { job: 'synthetic' }, run)).toEqual({ ok: true });
    const [command, args, options] = vi.mocked(run).mock.calls[0]!;
    expect(command).toBe('ssh');
    expect(args).toContain('ForwardAgent=no');
    expect(args).toContain('StrictHostKeyChecking=yes');
    expect(args).toContain('phm node rpc --json');
    expect(options).toMatchObject({ input: '{"job":"synthetic"}' });
    expect(Object.keys((options as { env: object }).env).sort()).toEqual(['HOME', 'PATH']);
  });
  it('rejects shell injection and never relays SSH diagnostics', () => {
    for (const host of ['-oProxyCommand=x', 'mac;id', 'user@host', '$(id)', 'host\ncmd']) {
      expect(validSshHost(host)).toBe(false);
      expect(() => callNodeSsh(host, {})).toThrow();
    }
    const run = (() => ({ status: 1, stderr: 'synthetic-private-diagnostic' })) as unknown as typeof spawnSync;
    expect(() => callNodeSsh('main-mac', {}, run)).toThrow('Node SSH unavailable');
    expect(sshApprovalStep('main-mac')).toContain('StrictHostKeyChecking=ask main-mac true');
  });
  it('advertises only provider CLIs signed in on this device without reading their output', () => {
    const run = vi.fn((command: string) => ({ status: command === '/opt/homebrew/bin/codex' ? 0 : 1 })) as unknown as typeof spawnSync;
    expect(probeNodeLanes(run, {}, { home: '/Users/air', executable: () => true })).toEqual(['codex']);
    for (const call of vi.mocked(run).mock.calls) expect(call[2]).toMatchObject({ stdio: 'ignore', timeout: 5000, shell: false });
  });
  it('probes provider sign-in with the session env claude needs and never secrets', () => {
    const run = vi.fn(() => ({ status: 0 })) as unknown as typeof spawnSync;
    const saved: Record<string, string | undefined> = {};
    for (const key of ['USER', 'LOGNAME', 'GH_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CONFIG_DIR', 'HOME'])
      saved[key] = process.env[key];
    process.env['USER'] = 'probe-user';
    process.env['LOGNAME'] = 'probe-user';
    process.env['GH_TOKEN'] = 'FAKE_SECRET_VALUE';
    process.env['ANTHROPIC_API_KEY'] = 'FAKE_SECRET_VALUE';
    process.env['CLAUDE_CONFIG_DIR'] = '/fake/claude-config';
    try {
      probeProviderBinaries(run, { home: '/Users/air', execPath: '/x/bin/node', executable: () => true });
      const env = vi.mocked(run).mock.calls[0]![2]!.env as NodeJS.ProcessEnv;
      expect(env['USER']).toBe('probe-user');
      expect(env['LOGNAME']).toBe('probe-user');
      expect(env['HOME']).toBe(homedir());
      expect(env['CLAUDE_CONFIG_DIR']).toBe('/fake/claude-config');
      expect(env['GH_TOKEN']).toBeUndefined();
      expect(env['ANTHROPIC_API_KEY']).toBeUndefined();
      expect(env['GIT_TERMINAL_PROMPT']).toBe('0');
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  });
  it('fills USER and LOGNAME from the OS account when the environment lacks them', () => {
    const savedUser = process.env['USER'];
    const savedLogname = process.env['LOGNAME'];
    delete process.env['USER'];
    delete process.env['LOGNAME'];
    try {
      const env = providerSessionEnv();
      expect(typeof env['USER']).toBe('string');
      expect(env['USER']).not.toBe('');
      expect(env['LOGNAME']).toBe(env['USER']);
    } finally {
      if (savedUser === undefined) delete process.env['USER']; else process.env['USER'] = savedUser;
      if (savedLogname === undefined) delete process.env['LOGNAME']; else process.env['LOGNAME'] = savedLogname;
    }
  });
  it('omits codex when no allowlisted absolute binary exists, even if a PATH lookup would sign in', () => {
    const run = vi.fn(() => ({ status: 0 })) as unknown as typeof spawnSync;
    expect(probeNodeLanes(run, {}, { home: '/Users/air', execPath: '/nonexistent/node', executable: () => false })).toEqual([]);
    expect(run).not.toHaveBeenCalled();
  });
  it('probes and receipts the exact resolved binary in allowlist order, never a bare command', () => {
    const run = vi.fn(() => ({ status: 0 })) as unknown as typeof spawnSync;
    const executable = (path: string) => path === '/usr/local/bin/codex' || path === '/Users/air/.local/bin/claude';
    expect(probeProviderBinaries(run, { home: '/Users/air', execPath: '/x/bin/node', executable }))
      .toEqual({ codex: '/usr/local/bin/codex', claude: '/Users/air/.local/bin/claude' });
    expect(vi.mocked(run).mock.calls.map(c => c[0])).toEqual(['/usr/local/bin/codex', '/Users/air/.local/bin/claude']);
    expect(vi.mocked(run).mock.calls[0]![1]).toEqual(['login', 'status']);
    expect(providerBinaryCandidates('codex', { home: '/Users/air', execPath: '/Users/air/.nvm/v24/bin/node' })).toEqual([
      '/opt/homebrew/bin/codex', '/usr/local/bin/codex', '/Users/air/.local/bin/codex', '/Users/air/.npm-global/bin/codex',
      '/Users/air/.nvm/v24/bin/codex',
      '/Users/air/.volta/bin/codex', '/Users/air/.bun/bin/codex',
      '/Users/air/.local/share/mise/shims/codex', '/Users/air/.asdf/shims/codex',
      '/Users/air/Library/pnpm/codex', '/Users/air/Library/pnpm/bin/codex',
      '/Users/air/.local/share/pnpm/codex', '/Users/air/.local/share/pnpm/bin/codex',
      '/Users/air/.opencode/bin/codex', '/Users/air/bin/codex',
      '/Users/air/.cargo/bin/codex', '/Users/air/go/bin/codex',
      '/Users/air/.proto/shims/codex', '/Users/air/.deno/bin/codex',
      '/usr/bin/codex', '/bin/codex', '/snap/bin/codex',
      '/home/linuxbrew/.linuxbrew/bin/codex', '/run/current-system/sw/bin/codex',
      '/nix/var/nix/profiles/default/bin/codex', '/var/lib/flatpak/exports/bin/codex',
      '/Users/air/.nix-profile/bin/codex',
      '/Users/air/.local/state/nix/profiles/profile/bin/codex',
      '/Users/air/.guix-profile/bin/codex', '/Users/air/snap/bin/codex',
      '/Users/air/.local/share/flatpak/exports/bin/codex']);
    expect(resolveProviderBinary('codex', { home: '/Users/air', executable: path => path === '/Users/air/.npm-global/bin/codex' }))
      .toBe('/Users/air/.npm-global/bin/codex');
  });
  it('resolves provider CLIs installed only in Linux or version-manager locations', () => {
    const run = vi.fn(() => ({ status: 0 })) as unknown as typeof spawnSync;
    const linuxOnly = { home: '/home/dev', execPath: '/usr/bin/node', executable: (path: string) => path === '/usr/bin/codex' };
    expect(resolveProviderBinary('codex', linuxOnly)).toBe('/usr/bin/codex');
    expect(probeProviderBinaries(run, linuxOnly)).toEqual({ codex: '/usr/bin/codex' });
    const miseShim = { home: '/home/dev', execPath: '/usr/bin/node', executable: (path: string) => path === '/home/dev/.local/share/mise/shims/claude' };
    expect(resolveProviderBinary('claude', miseShim)).toBe('/home/dev/.local/share/mise/shims/claude');
  });
  it('keeps every pre-existing install location ahead of the appended Linux locations', () => {
    const executable = (path: string) => ['/usr/bin/codex', '/opt/homebrew/bin/codex'].includes(path);
    expect(resolveProviderBinary('codex', { home: '/home/dev', execPath: '/usr/bin/node', executable }))
      .toBe('/opt/homebrew/bin/codex');
    const snapOnly = { home: 'relative-home', execPath: '/x/bin/node', executable: (path: string) => path === '/snap/bin/codex' };
    expect(resolveProviderBinary('codex', snapOnly)).toBe('/snap/bin/codex');
  });
});


describe('durable SSH pool round trip', () => {
  it('mirrors primary transitions, survives witness restart and demotes a returned primary', () => {
    const directory = mkdtempSync(join(realpathSync(tmpdir()), 'multinode-roundtrip-'));
    const primaryRoot = join(directory, 'primary'), backupRoot = join(directory, 'backup');
    mkdirSync(primaryRoot, { mode: 0o700 }); mkdirSync(backupRoot, { mode: 0o700 });
    const previous = process.env['ASHLR_HOME'];
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const primary: PoolConfig = { ...worker, role: 'primary' };
    const backup: PoolConfig = { ...worker, role: 'backup' };
    const at = <T>(root: string, action: () => T): T => {
      const before = process.env['ASHLR_HOME'];
      process.env['ASHLR_HOME'] = root;
      try { return action(); } finally {
        if (before === undefined) delete process.env['ASHLR_HOME']; else process.env['ASHLR_HOME'] = before;
      }
    };
    try {
      at(backupRoot, () => configurePool(backup));
      at(primaryRoot, () => configurePool(primary));
      const ssh = (_host: string, request: unknown) => at(backupRoot, () => serveNodeRpc(backup, request as NodeRpcRequest));
      const run = (verb: string, args: string[]) => at(primaryRoot, () => callPool(primary, verb, args, ssh));
      const session = run('join', ['--node', 'worker', '--caps', 'codex']).result['session'];
      run('beat', ['--node', 'worker', '--session', String(session), '--capacity', JSON.stringify({
        hostId: 'mac', sampledAtMs: now, ramBytes: 8 * 1024 ** 3, slots: 1, held: null })]);
      run('enqueue', ['--job', 'disk-job', '--requires', 'codex']);
      expect(run('pull', ['--node', 'worker', '--session', String(session)]).result['pulled']).toBe(true);
      const mirror = JSON.parse(readFileSync(join(primaryRoot, 'node-pool', 'primary-mirror.json'), 'utf8')) as NodesState;
      expect(mirror.jobs[0]?.state).toBe('running');
      now += PRIMARY_TIMEOUT_MS;
      at(backupRoot, () => serveNodeRpc(backup, { kind: 'client', request: { action: 'heartbeat', origin: 'backup' } }));
      // Reopening the durable witness cannot restore primary authority.
      const reopened = new LocalNodesStore(join(backupRoot, 'node-pool'));
      expect(reopened.transaction(state => state.pool?.active)).toBe('backup');
      expect(run('enqueue', ['--job', 'stale-primary'])).toMatchObject({ active: 'backup', demoted: true });
      expect(reopened.transaction(state => state.jobs.map(j => j.id))).toEqual(['disk-job']);
    } finally {
      clock.mockRestore();
      if (previous === undefined) delete process.env['ASHLR_HOME']; else process.env['ASHLR_HOME'] = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
