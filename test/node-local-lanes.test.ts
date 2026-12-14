/**
 * Per-node oMLX lane wiring (RQ-OMLX-DISTILL-1): local-lanes.json parsing,
 * caps merged into the node join advertisement, and the router only sending
 * omlx-work jobs to nodes whose measured pick reaches that tier.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { spawnSync } from 'node:child_process';
import { DriveNodes } from '../src/core/drive/nodes/index.js';
import { emptyState, parseState, type NodesState, type NodesStore } from '../src/core/drive/nodes/state.js';
import {
  initLocalLaneConfig, localLaneCaps, localLaneConfigPath, localLaneInitCommand, localLaneInitHint, localLaneNodeState, localLanePlan, OMLX_ENDPOINT_URL,
  probeLocalModelCaps, probeOmlxEndpoint, readLocalLaneConfig,
  type LocalLaneProbeDeps,
} from '../src/core/drive/nodes/local-model-caps.js';
import { probeNodeLanes } from '../src/core/drive/nodes/worker.js';
import { cmdNodeFleet } from '../src/cli/node-fleet.js';
import { cmdNode } from '../src/cli/node.js';

const GiB = 1024 ** 3;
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
let dir: string;
let configPath: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'phm-node-lanes-')); configPath = join(dir, 'local-lanes.json'); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const enable = { schemaVersion: 1, enabled: true };
const headroom = (freePercent = 60, swapGb = 0, pressureLevel: 1 | 2 | 4 = 1) => () => ({ freePercent, swapGb, pressureLevel });
/** A fetch stub that rejects the way undici does when nothing listens on the
 * port: TypeError('fetch failed') with the system error under .cause. */
const refusedFetch = () => vi.fn(async () => {
  throw Object.assign(new TypeError('fetch failed'),
    { cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8000'), { code: 'ECONNREFUSED' }) });
});
/** deps() stubs the oMLX endpoint probe refused by default so a join that
 * advertises lane caps never touches the real loopback port in a test; pass
 * `endpoint` in `over` for the up/unknown verdicts. The cli seam defaults to
 * no executable at any candidate path — the proven-down fix then names the
 * commissioning install, deterministically, never this host's real omlx. */
const deps = (over = {}) => ({ configPath, totalBytes: () => 16 * GiB, platform: 'darwin', arch: 'arm64',
  endpoint: { fetch: refusedFetch() }, cli: { executable: () => false }, ...over });
const providerBinaryProbe = (available: readonly ('codex' | 'claude')[] = []) => {
  const home = join(dir, 'provider-home');
  const binaries = {
    codex: join(home, '.local', 'bin', 'codex'),
    claude: join(home, '.local', 'bin', 'claude'),
  };
  return {
    binaries,
    deps: {
      home,
      execPath: join(dir, 'node', 'node'),
      executable: (path: string) => available.some(provider => binaries[provider] === path),
    },
  };
};

describe('local-lanes.json parsing', () => {
  it('absent file is a clean null, malformed files report a config error', () => {
    expect(readLocalLaneConfig(configPath)).toEqual({ config: null, error: null });
    writeFileSync(configPath, 'not json');
    expect(readLocalLaneConfig(configPath).error).toContain('not valid JSON');
    writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, enabled: 'yes' }));
    expect(readLocalLaneConfig(configPath).error).toContain('enabled');
    writeFileSync(configPath, JSON.stringify({ ...enable, bogus: 1 }));
    expect(readLocalLaneConfig(configPath).error).toContain('bogus');
    writeFileSync(configPath, JSON.stringify({ ...enable, model: 'not-a-catalog-id' }));
    expect(readLocalLaneConfig(configPath).error).toContain('catalog id');
    writeFileSync(configPath, JSON.stringify({ ...enable, maxSlots: 9 }));
    expect(readLocalLaneConfig(configPath).error).toContain('maxSlots');
  });

  it('parses an enabled config with a pinned model and slot cap', () => {
    writeFileSync(configPath, JSON.stringify({ ...enable, model: 'qwen3-8b-4bit', maxSlots: 3 }));
    expect(readLocalLaneConfig(configPath)).toEqual({ config: { enabled: true, model: 'qwen3-8b-4bit', maxSlots: 3 }, error: null });
  });
});

describe('lane plan and caps probe', () => {
  it('an enabled 16 GB node advertises omlx and omlx-work', () => {
    writeFileSync(configPath, JSON.stringify(enable));
    const probe = localLanePlan(deps({ headroom: headroom() }));
    expect(probe.configError).toBeNull();
    expect(probe.plan.model?.id).toBe('qwen2.5-coder-7b-instruct-4bit');
    expect(probeLocalModelCaps(deps({ headroom: headroom() }))).toEqual(['omlx', 'omlx-work']);
  });

  it('an 8 GB node advertises only omlx, and kernel memory pressure backs it off entirely', () => {
    writeFileSync(configPath, JSON.stringify(enable));
    expect(probeLocalModelCaps(deps({ totalBytes: () => 8 * GiB, headroom: headroom() }))).toEqual(['omlx']);
    expect(probeLocalModelCaps(deps({ totalBytes: () => 8 * GiB, headroom: headroom(60, 0, 4) }))).toEqual([]);
  });

  it('advertises nothing without config, off Apple Silicon macOS, or under memory pressure', () => {
    expect(probeLocalModelCaps(deps({ headroom: headroom() }))).toEqual([]);
    writeFileSync(configPath, JSON.stringify(enable));
    expect(probeLocalModelCaps(deps({ headroom: headroom(), platform: 'linux' }))).toEqual([]);
    // darwin on x64 is an Intel Mac — MLX cannot run there, so an enabled
    // config still advertises nothing rather than caps no server could serve.
    expect(probeLocalModelCaps(deps({ headroom: headroom(), arch: 'x64' }))).toEqual([]);
    expect(probeLocalModelCaps(deps({ headroom: headroom(60, 0, 4) }))).toEqual([]);
  });

  it('the disabled backoff names the local-lanes.json path the probe actually reads', () => {
    // A custom configPath (an $ASHLR_HOME scratch home in practice) must appear
    // verbatim — never the default ~/.ashlr spelling the file is not read from.
    const custom = join(dir, 'scratch-home', 'local-lanes.json');
    const p = localLanePlan(deps({ configPath: custom, headroom: headroom() })).plan;
    expect(p.backoff).toBe('disabled');
    expect(p.backoffReason).toContain(`Enable with ${custom} `);
    expect(p.backoffReason).not.toContain('~/.ashlr');
    // With no injected path the reason keeps the documented ~/.ashlr spelling:
    // the worker home contracts to ~, matching a default install's display.
    const d = localLanePlan({ totalBytes: () => 16 * GiB, platform: 'darwin', arch: 'arm64', headroom: headroom() }).plan;
    expect(d.backoff).toBe('disabled');
    expect(d.backoffReason).toContain('Enable with ~/.ashlr/local-lanes.json ');
  });
});

describe('probeNodeLanes merges provider sign-ins with local model caps', () => {
  it('muse advertises its pinned one-slot 8 GB lane without any provider login', () => {
    writeFileSync(configPath, JSON.stringify({ ...enable, model: 'qwen3-4b-instruct-2507-4bit', maxSlots: 1 }));
    const run = vi.fn((command: string) => command === 'codex'
      ? { status: null, error: Object.assign(new Error('missing'), { code: 'ENOENT' }) }
      : { status: 1 }) as unknown as typeof spawnSync;
    const local = deps({ totalBytes: () => 8 * GiB, headroom: headroom() });
    const providers = providerBinaryProbe();
    expect(localLanePlan(local).plan).toMatchObject({
      slots: 1, caps: ['omlx'], backoff: null,
      model: { id: 'qwen3-4b-instruct-2507-4bit', servedContext: 16384, tiers: [] },
    });
    expect(probeNodeLanes(run, local, providers.deps)).toEqual(['omlx']);
  });

  it.each([2, 4, null] as const)('muse withdraws its cap at pressure %s and recovers on a fresh probe', (pressureLevel) => {
    writeFileSync(configPath, JSON.stringify({ ...enable, model: 'qwen3-4b-instruct-2507-4bit', maxSlots: 1 }));
    const run = vi.fn(() => ({ status: 1 })) as unknown as typeof spawnSync;
    const sample = vi.fn().mockReturnValue(pressureLevel === null ? null
      : { freePercent: 60, swapGb: 0, pressureLevel });
    const local = deps({ totalBytes: () => 8 * GiB, headroom: sample });
    const providers = providerBinaryProbe();
    expect(probeNodeLanes(run, local, providers.deps)).toEqual([]);
    expect(localLanePlan(local).plan.backoff).toBe(pressureLevel === null ? 'telemetry-unavailable' : 'memory-pressure');
    sample.mockReturnValue({ freePercent: 26, swapGb: 5.8, pressureLevel: 1 });
    expect(probeNodeLanes(run, local, providers.deps)).toEqual(['omlx']);
  });

  it('a failed memory reader holds muse closed even with valid config', () => {
    writeFileSync(configPath, JSON.stringify({ ...enable, model: 'qwen3-4b-instruct-2507-4bit', maxSlots: 1 }));
    const run = vi.fn(() => ({ status: 1 })) as unknown as typeof spawnSync;
    const providers = providerBinaryProbe();
    expect(probeNodeLanes(run, deps({ totalBytes: () => 8 * GiB,
      headroom: () => { throw new Error('sysctl unavailable'); } }), providers.deps)).toEqual([]);
  });

  it('appends omlx caps after provider lanes', () => {
    writeFileSync(configPath, JSON.stringify(enable));
    const providers = providerBinaryProbe(['codex']);
    const run = vi.fn((binary: string) => ({ status: binary === providers.binaries.codex ? 0 : 1 })) as unknown as typeof spawnSync;
    const lanes = probeNodeLanes(run, deps({ headroom: headroom() }), providers.deps);
    expect(lanes).toEqual(['codex', 'omlx', 'omlx-work']);
    expect(run).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledWith(providers.binaries.codex, ['login', 'status'], expect.objectContaining({ shell: false }));
  });

  it('advertises only absolute provider binaries with successful status checks', () => {
    const providers = providerBinaryProbe(['codex', 'claude']);
    const run = vi.fn((binary: string) => ({ status: binary === providers.binaries.codex ? 0 : 1 })) as unknown as typeof spawnSync;
    const local = deps({ configPath: join(dir, 'missing', 'local-lanes.json') });
    expect(probeNodeLanes(run, local, providers.deps)).toEqual(['codex']);
    expect(run).toHaveBeenNthCalledWith(1, providers.binaries.codex, ['login', 'status'], expect.objectContaining({ shell: false }));
    expect(run).toHaveBeenNthCalledWith(2, providers.binaries.claude, ['auth', 'status', '--json'], expect.objectContaining({ shell: false }));
  });

  it('does not run a provider whose absolute binary is unavailable', () => {
    const providers = providerBinaryProbe(['codex']);
    const run = vi.fn(() => ({ status: 0 })) as unknown as typeof spawnSync;
    const local = deps({ configPath: join(dir, 'missing', 'local-lanes.json') });
    expect(probeNodeLanes(run, local, providers.deps)).toEqual(['codex']);
    expect(run).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledWith(providers.binaries.codex, ['login', 'status'], expect.objectContaining({ shell: false }));
  });

  it('a failed local probe never costs the provider lanes', () => {
    const providers = providerBinaryProbe(['codex', 'claude']);
    const run = vi.fn(() => ({ status: 0 })) as unknown as typeof spawnSync;
    expect(probeNodeLanes(run, deps({ configPath: join(dir, 'missing', 'x.json') }), providers.deps)).toEqual(['codex', 'claude']);
  });
});

describe('unified pool routing over omlx caps', () => {
  it('routes omlx-work jobs only to nodes whose pick reaches the tier', () => {
    const nodes = new DriveNodes(new MemoryStore());
    const small = nodes.join('mini-8gb', { owners: ['mason'], caps: ['omlx'] })!;
    const big = nodes.join('mini-16gb', { owners: ['mason'], caps: ['omlx', 'omlx-work'] })!;
    nodes.enqueue('draft-docs', { owner: 'mason', requires: ['omlx'] });
    nodes.enqueue('fix-branch', { owner: 'mason', requires: ['omlx-work'] });
    const routes = nodes.plan('mason');
    expect(routes.find(r => r.jobId === 'fix-branch')?.nodeId).toBe('mini-16gb');
    expect(routes.find(r => r.jobId === 'draft-docs')?.nodeId).toBe('mini-16gb'); // tie on load: nodeId order wins
    const view = nodes.view(['mason']);
    expect(view.nodes.find(n => n.nodeId === 'mini-16gb')?.lanes).toEqual(['omlx', 'omlx-work']);
    expect(view.nodes.find(n => n.nodeId === 'mini-8gb')?.lanes).toEqual(['omlx']);
    const pulled = nodes.pull(big);
    expect(pulled?.job.id).toBe('draft-docs');
    expect(nodes.pull(small)).toBeNull(); // nothing left that a plain-omlx node can take
  });
});

describe('standalone join advertises the planned local lane caps', () => {
  const joinOnce = async (nodeId: string, localLanes: LocalLaneProbeDeps, capsArg?: string,
    phmVersion: () => string | null = () => null, fleetDeps: Record<string, unknown> = {}) => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join',
        ['--node', nodeId, '--owner', 'mason', '--json', ...(capsArg === undefined ? [] : ['--caps', capsArg])],
        { store, phmVersion, localLanes, ...fleetDeps });
      return { code, store, out: JSON.parse(lines.at(-1)!) as Record<string, unknown> };
    } finally { vi.restoreAllMocks(); }
  };

  it('merges the probe caps into --caps so a local-model node is routable standalone', async () => {
    writeFileSync(configPath, JSON.stringify(enable));
    const { code, store, out } = await joinOnce('mini-16gb', deps({ headroom: headroom() }), 'build');
    expect(code).toBe(0);
    expect(store.state.nodes[0]!.caps).toEqual(['build', 'omlx', 'omlx-work']);
    expect(out['caps']).toEqual(['build', 'omlx', 'omlx-work']);
  });

  it('dedupes caps the operator already passed and keeps the version cap', async () => {
    writeFileSync(configPath, JSON.stringify(enable));
    const { store } = await joinOnce('mini-16gb', deps({ headroom: headroom() }), 'omlx,build', () => '9.9.9');
    expect(store.state.nodes[0]!.caps).toEqual(['build', 'omlx', 'omlx-work', 'phm-9.9.9']);
  });

  it('replaces a --caps local tier the plan does not produce and names it', async () => {
    writeFileSync(configPath, JSON.stringify(enable));
    // The plan tops out at omlx-work on this machine: an explicit omlx-frontier
    // would advertise a tier no `omlx serve` can fill, so the plan's own set
    // stands and the dropped spelling is reported, not silently kept.
    const { code, store, out } = await joinOnce('n-tier-mismatch', deps({ headroom: headroom() }), 'omlx-frontier,build', () => '9.9.9');
    expect(code).toBe(0);
    expect(store.state.nodes[0]!.caps).toEqual(['build', 'omlx', 'omlx-work', 'phm-9.9.9']);
    expect(out['caps']).toEqual(['build', 'omlx', 'omlx-work', 'phm-9.9.9']);
    expect(out['replacedLocalModelCaps']).toEqual(['omlx-frontier']);
  });

  it('does not report a requested local cap the plan does produce', async () => {
    writeFileSync(configPath, JSON.stringify(enable));
    // `omlx` is in the plan's set, so the requested spelling survives through
    // the union — the same `c !== reported` rule the version stamp applies.
    const { out } = await joinOnce('n-tier-match', deps({ headroom: headroom() }), 'omlx,build');
    expect(out['caps']).toEqual(['build', 'omlx', 'omlx-work']);
    expect(out['replacedLocalModelCaps']).toBeUndefined();
  });

  it('drops a requested local cap when the plan backs off and reports it', async () => {
    writeFileSync(configPath, JSON.stringify(enable));
    // Memory pressure holds the plan at zero local caps: a fresh join has no
    // prior advertisement to preserve, so the requested omlx cap is not carried
    // and the reply names the plan verdict that replaced it.
    const { store, out } = await joinOnce('n-plan-held', deps({ headroom: headroom(60, 0, 4) }), 'omlx,build');
    expect(store.state.nodes[0]!.caps).toEqual(['build']);
    expect(out['caps']).toEqual(['build']);
    expect(out['replacedLocalModelCaps']).toEqual(['omlx']);
    expect(out['localLanes']).toEqual({ state: 'held', reason: expect.stringContaining('memory') });
  });

  it('keeps a requested local cap verbatim when the lane probe cannot run', async () => {
    writeFileSync(configPath, JSON.stringify(enable));
    // A probe that cannot run is the same unknown the version cap treats as
    // pass-through: the requested caps stay as typed and nothing is reported.
    const { store, out } = await joinOnce('n-probe-null',
      deps({ totalBytes: () => { throw new Error('sysctl unavailable'); } }), 'omlx-frontier,build');
    expect(store.state.nodes[0]!.caps).toEqual(['build', 'omlx-frontier']);
    expect(out['caps']).toEqual(['build', 'omlx-frontier']);
    expect(out['replacedLocalModelCaps']).toBeUndefined();
    expect(out['localLanes']).toBeUndefined();
  });

  it('prints the plan-owns-local-caps line in text mode', async () => {
    writeFileSync(configPath, JSON.stringify(enable));
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join',
        ['--node', 'n-tier-text', '--owner', 'mason', '--caps', 'omlx-frontier,build'],
        { store, phmVersion: () => null, localLanes: deps({ headroom: headroom() }), providerLanes: () => [] });
      expect(code).toBe(0);
      const text = lines.join('\n');
      expect(text).toContain('Local-model caps come from this machine\'s lane plan, not --caps');
      expect(text).toContain('join advertised omlx, omlx-work');
      expect(text).toContain('did not carry --caps omlx-frontier');
      expect(text).toContain('phm node lanes');
    } finally { vi.restoreAllMocks(); }
  });

  it('advertises nothing extra when the lane is absent, disabled or backed off', async () => {
    let r = await joinOnce('n-absent', deps({ headroom: headroom() }), 'build');
    expect(r.store.state.nodes[0]!.caps).toEqual(['build']);
    writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, enabled: false }));
    r = await joinOnce('n-disabled', deps({ headroom: headroom() }), 'build');
    expect(r.store.state.nodes[0]!.caps).toEqual(['build']);
    writeFileSync(configPath, JSON.stringify(enable));
    r = await joinOnce('n-pressured', deps({ headroom: headroom(60, 0, 4) }), 'build');
    expect(r.store.state.nodes[0]!.caps).toEqual(['build']);
  });

  it('names a malformed local-lanes.json in the reply instead of silently skipping the lane', async () => {
    writeFileSync(configPath, 'not json');
    const { code, store, out } = await joinOnce('n-broken-config', deps({ headroom: headroom() }), 'build');
    expect(code).toBe(0);
    expect(store.state.nodes[0]!.caps).toEqual(['build']);
    expect(out['caps']).toEqual(['build']);
    expect(out['localLanes']).toEqual({
      state: 'invalid',
      error: 'local-lanes.json is not valid JSON',
      fix: 'Run: phm node lanes',
    });
  });

  it('prints the same diagnostic in text mode', async () => {
    writeFileSync(configPath, 'not json');
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join',
        ['--node', 'n-broken-text', '--owner', 'mason'],
        { store, phmVersion: () => null, localLanes: deps({ headroom: headroom() }), providerLanes: () => [] });
      expect(code).toBe(0);
      expect(lines.join('\n')).toContain('Local model lanes not advertised: local-lanes.json is not valid JSON. Run: phm node lanes');
    } finally { vi.restoreAllMocks(); }
  });

  it.each([
    { held: false, summary: 'Local model lanes advertised: omlx, omlx-work — qwen2.5-coder-7b-instruct-4bit, 2 slots.' },
    { held: true, summary: 'Local model lanes are enabled but not advertised: Host memory pressure critical (level 4)' },
  ])('shows the standalone local-lane text summary (held: $held)', async ({ held, summary }) => {
    writeFileSync(configPath, JSON.stringify(enable));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join',
        ['--node', 'n-local-lane-text', '--owner', 'mason', '--caps', 'build'],
        { store, phmVersion: () => null, localLanes: deps({ headroom: held ? headroom(60, 0, 4) : headroom() }),
          providerLanes: () => [] });
      expect(code).toBe(0);
      const text = log.mock.calls.flat().join('\n');
      expect(text).toContain(summary);
      expect(text).toContain(held ? 'phm node lanes' : 'No oMLX server answered');
    } finally { log.mockRestore(); }
  });

  it('adds no localLanes field when the config is absent, disabled or the probe fails', async () => {
    let r = await joinOnce('n-clean-absent', deps({ headroom: headroom() }), 'build');
    expect(r.out['localLanes']).toBeUndefined();
    writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, enabled: false }));
    r = await joinOnce('n-clean-disabled', deps({ headroom: headroom() }), 'build');
    expect(r.out['localLanes']).toBeUndefined();
    // A probe that throws (here: the headroom reader) advertises nothing and
    // reports no config error — same never-throw contract as before.
    r = await joinOnce('n-clean-throw', deps({ headroom: () => { throw new Error('sysctl unavailable'); } }), 'build');
    expect(r.out['localLanes']).toBeUndefined();
    expect(r.store.state.nodes[0]!.caps).toEqual(['build']);
  });

  it('names the advertised local lane — model, slots and endpoint verdict — in the join reply', async () => {
    writeFileSync(configPath, JSON.stringify(enable));
    const { code, out } = await joinOnce('n-advertised', deps({ headroom: headroom() }), 'build');
    expect(code).toBe(0);
    expect(out['caps']).toEqual(['build', 'omlx', 'omlx-work']);
    // The deps() endpoint stub refuses the way an absent oMLX server does:
    // advertised caps that cannot serve jobs yet read 'down', never 'up' —
    // and the deps() cli stub finds no `omlx` binary, so the reply carries
    // the install-aware cli verdict the proven-down fix reads.
    expect(out['localLanes']).toEqual({
      state: 'advertised',
      model: 'qwen2.5-coder-7b-instruct-4bit',
      slots: 2,
      caps: ['omlx', 'omlx-work'],
      endpoint: 'down',
      cli: 'missing',
    });
  });

  it('reports the endpoint verdict the probe proves — up and unknown included', async () => {
    writeFileSync(configPath, JSON.stringify(enable));
    const upFetch = vi.fn(async () => new Response(JSON.stringify({ data: [{ id: 'm' }] }), { status: 200 }));
    let r = await joinOnce('n-endpoint-up', deps({ headroom: headroom(), endpoint: { fetch: upFetch } }), 'build');
    expect((r.out['localLanes'] as { endpoint?: string }).endpoint).toBe('up');
    const unknownFetch = vi.fn(async () => new Response('nope', { status: 503 }));
    r = await joinOnce('n-endpoint-unknown', deps({ headroom: headroom(), endpoint: { fetch: unknownFetch } }), 'build');
    expect((r.out['localLanes'] as { endpoint?: string }).endpoint).toBe('unknown');
  });

  it('names the held reason when an enabled config backs off, on any join form', async () => {
    writeFileSync(configPath, JSON.stringify(enable));
    // Kernel memory pressure holds the lane: the node joins without omlx
    // caps and the reply says why instead of looking never-configured.
    let r = await joinOnce('n-held-explicit', deps({ headroom: headroom(60, 0, 4) }), 'build');
    expect(r.out['caps']).toEqual(['build']);
    expect(r.out['localLanes']).toEqual({ state: 'held', reason: expect.stringContaining('memory') });
    // oMLX cannot run off macOS at all — same held report on a bare join
    // (providerLanes stubbed empty so the sign-in probe stays hermetic).
    r = await joinOnce('n-held-linux', deps({ headroom: headroom(), platform: 'linux' }), undefined, () => null,
      { providerLanes: () => [] });
    expect(r.out['localLanes']).toEqual({ state: 'held', reason: 'oMLX lanes run on Apple Silicon macOS only' });
  });

  it('names the sign-in-free local-lane path on a bare join only when --init is the fix', async () => {
    // A bare join runs the sign-in lane probe; stub it empty so the reply is
    // the first-run dead end this hint exists for, hermetically.
    const run = async (nodeId: string, localLanesDeps: LocalLaneProbeDeps, extra: string[] = []) => {
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
      try {
        const store = new MemoryStore();
        const code = await cmdNodeFleet('join', ['--node', nodeId, '--owner', 'mason', '--json', ...extra],
          { store, phmVersion: () => null, localLanes: localLanesDeps, providerLanes: () => [] });
        return { code, out: JSON.parse(lines.at(-1)!) as Record<string, unknown> };
      } finally { vi.restoreAllMocks(); }
    };
    // Absent local-lanes.json on a supported machine: --init writes the
    // starter config, so the reply names it — the compute path neither the
    // sign-in probes nor --caps can reach.
    const absent = await run('n-init', deps({ headroom: headroom() }));
    expect(absent.code).toBe(0);
    expect(absent.out['autoCaps']).toEqual([]);
    expect(absent.out['localLaneInit']).toBe('phm node lanes --init');
    // An explicit --caps is the complete advertisement choice: no hint even
    // though --init would apply — the same bare-join-only rule autoCaps and
    // installedClis follow.
    const explicit = await run('n-explicit', deps({ headroom: headroom() }), ['--caps', 'build']);
    expect(explicit.code).toBe(0);
    expect(explicit.out['localLaneInit']).toBeUndefined();
    // A present-but-disabled config is never overwritten by --init, a
    // malformed one needs the hand edit its error names, and a non-Mac plan
    // cannot serve oMLX lanes at all — none of them get the hint.
    writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, enabled: false }));
    expect((await run('n-disabled', deps({ headroom: headroom() }))).out['localLaneInit']).toBeUndefined();
    writeFileSync(configPath, 'not json');
    expect((await run('n-malformed', deps({ headroom: headroom() }))).out['localLaneInit']).toBeUndefined();
    rmSync(configPath);
    expect((await run('n-linux', deps({ headroom: headroom(), platform: 'linux' }))).out['localLaneInit']).toBeUndefined();
  });

  it('prints the local-lane init pointer in text mode on a bare join', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join', ['--node', 'n-init-text', '--owner', 'mason'],
        { store, phmVersion: () => null, localLanes: deps({ headroom: headroom() }), providerLanes: () => [] });
      expect(code).toBe(0);
      const text = lines.join('\n');
      expect(text).toContain('local model lanes with no provider sign-in');
      expect(text).toContain('phm node lanes --init');
      expect(text).toContain('docs/OMLX-SMALL-MACS.md');
    } finally { vi.restoreAllMocks(); }
  });
});

describe('localLaneInitHint names --init only when the file is absent', () => {
  it('absent local-lanes.json gets the --init pointer; every other held case keeps the hand-edit reason', () => {
    // Absent: --init writes the starter file outright, so the held line names it.
    const absent = localLanePlan(deps({ configPath: join(dir, 'absent', 'local-lanes.json') }));
    expect(absent.config).toBeNull();
    expect(absent.configError).toBeNull();
    expect(absent.plan.backoff).toBe('disabled');
    expect(localLaneInitHint(absent)).toContain('phm node lanes --init');
    expect(localLaneInitCommand(absent)).toBe('phm node lanes --init');
    // Present but disabled: --init reports exists and never flips the choice,
    // so the reason's write-the-file instruction stays the only fix.
    writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, enabled: false }));
    const disabled = localLanePlan(deps());
    expect(disabled.config).toEqual({ enabled: false });
    expect(disabled.plan.backoff).toBe('disabled');
    expect(disabled.plan.backoffReason).toContain('Enable with');
    expect(localLaneInitHint(disabled)).toBe('');
    expect(localLaneInitCommand(disabled)).toBeNull();
    // Malformed: --init refuses to overwrite a file the user may be mid-edit on,
    // so the held reason names the parse error and the file to repair — never
    // the absent-file "Enable with" instruction that only fits a missing file.
    writeFileSync(configPath, 'not json');
    const invalid = localLanePlan(deps());
    expect(invalid.config).toBeNull();
    expect(invalid.configError).not.toBeNull();
    expect(invalid.plan.backoff).toBe('disabled');
    expect(invalid.plan.backoffReason).toContain('not valid JSON');
    expect(invalid.plan.backoffReason).toContain(configPath);
    expect(invalid.plan.backoffReason).not.toContain('Enable with');
    expect(localLaneInitHint(invalid)).toBe('');
    // Enabled and unheld: nothing to fix, no hint.
    writeFileSync(configPath, JSON.stringify(enable));
    const live = localLanePlan(deps({ headroom: headroom() }));
    expect(live.plan.backoff).toBeNull();
    expect(localLaneInitHint(live)).toBe('');
  });

  it('cmdNode lanes text appends the --init pointer exactly when --init could fix the hold', async () => {
    const prior = process.env['ASHLR_HOME'];
    process.env['ASHLR_HOME'] = join(dir, 'empty-home');
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    const capsLine = () => lines.filter(l => l.startsWith('caps:')).at(-1)!;
    try {
      expect(await cmdNode(['lanes'])).toBe(0);
      expect(capsLine()).toContain('held:');
      // Absent config on Apple Silicon → 'disabled' → --init writes
      // the starter file, so the held line names it. Off Apple Silicon macOS
      // (non-darwin, or darwin on x64 where MLX cannot run) the platform
      // backoff wins instead and --init could not help, so no pointer.
      expect(capsLine().includes('phm node lanes --init')).toBe(process.platform === 'darwin' && process.arch === 'arm64');
      // A present-but-disabled file keeps the hand-edit reason with no --init
      // on every platform (--init reports exists and never flips the choice).
      mkdirSync(join(dir, 'empty-home'), { recursive: true });
      writeFileSync(join(dir, 'empty-home', 'local-lanes.json'), JSON.stringify({ schemaVersion: 1, enabled: false }));
      lines.length = 0;
      expect(await cmdNode(['lanes'])).toBe(0);
      expect(capsLine()).toContain('held:');
      expect(capsLine()).not.toContain('--init');
    } finally {
      vi.restoreAllMocks();
      if (prior === undefined) delete process.env['ASHLR_HOME']; else process.env['ASHLR_HOME'] = prior;
    }
  });
});

describe('phm node lanes --init writes the starter local-lanes.json', () => {
  it('initLocalLaneConfig writes the minimal enable config and never clobbers', () => {
    const target = join(dir, 'nested', 'local-lanes.json');
    expect(initLocalLaneConfig({ configPath: target })).toEqual({ path: target, status: 'written', error: null });
    // The written file is exactly the documented starter: enable, planner picks
    // model and slots — and it parses clean through the same strict reader.
    expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual(enable);
    expect(readLocalLaneConfig(target)).toEqual({ config: { enabled: true }, error: null });
    // A second init reports exists and leaves the file byte-identical.
    const before = readFileSync(target, 'utf8');
    expect(initLocalLaneConfig({ configPath: target })).toEqual({ path: target, status: 'exists', error: null });
    expect(readFileSync(target, 'utf8')).toBe(before);
    // Even a malformed existing file is never overwritten — the user may be
    // mid-edit; the plan surfaces its parse error instead.
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, 'not json');
    expect(initLocalLaneConfig({ configPath: bad }).status).toBe('exists');
    expect(readFileSync(bad, 'utf8')).toBe('not json');
  });

  it('cmdNode lanes --init --json creates the config under ASHLR_HOME then plans it', async () => {
    const prior = process.env['ASHLR_HOME'];
    process.env['ASHLR_HOME'] = dir;
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      // The endpoint seam keeps the advertised-caps probe off the real
      // loopback: an enabled plan would otherwise fetch 127.0.0.1:8000.
      expect(await cmdNode(['lanes', '--init', '--json'], { localLanes: { endpoint: { fetch: refusedFetch() } } })).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out.command).toBe('lanes');
      expect(out.configPath).toBe(localLaneConfigPath(dir));
      expect(out.init).toEqual({ path: localLaneConfigPath(dir), status: 'written', error: null });
      expect(out.config).toEqual({ enabled: true });
      expect(existsSync(localLaneConfigPath(dir))).toBe(true);
      // The plan now reads the written config (enabled) rather than absent.
      expect(out.plan.enabled).toBe(true);
    } finally {
      vi.restoreAllMocks();
      if (prior === undefined) delete process.env['ASHLR_HOME']; else process.env['ASHLR_HOME'] = prior;
    }
  });

  it('cmdNode lanes --init text claims the planner pick only when the plan serves caps', async () => {
    // --init writes the enable file either way; the "planner picks model and
    // slots" claim is only true when the plan actually advertises caps. On a
    // platform oMLX cannot run on the very next caps line reads held, so the
    // init line must not contradict it. Each run gets its own config path —
    // --init never overwrites, so a shared path would read 'exists' the
    // second time.
    const run = async (laneDeps: LocalLaneProbeDeps) => {
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
      try {
        expect(await cmdNode(['lanes', '--init'], { localLanes: laneDeps })).toBe(0);
      } finally { vi.restoreAllMocks(); }
      return lines;
    };
    // Apple Silicon with headroom: the plan picks a model and slots, so the
    // init line keeps the pick wording.
    const pickedPath = join(dir, 'picked.json');
    const picked = await run(deps({ headroom: headroom(), configPath: pickedPath }));
    const pickedInit = picked.find(l => l.startsWith('init: wrote'));
    expect(pickedInit).toContain('the planner picks model and slots');
    // Linux: oMLX cannot run, the plan holds — the init line reports the
    // enable write and defers the outcome to the plan lines below it.
    const heldPath = join(dir, 'held.json');
    const held = await run(deps({ headroom: headroom(), platform: 'linux', arch: 'x64', configPath: heldPath }));
    const heldInit = held.find(l => l.startsWith('init: wrote'));
    expect(heldInit).toContain('local lanes enabled');
    expect(heldInit).not.toContain('the planner picks model and slots');
    expect(heldInit).toContain('the plan below reports what this machine serves');
    expect(held.join('\n')).toContain('held: oMLX lanes run on Apple Silicon macOS only');
    // The file was still written on the unsupported platform — init's job is
    // the enable file, and the plan honestly reports the hold.
    expect(readLocalLaneConfig(heldPath).config).toEqual({ enabled: true });
  });

  it('cmdNode lanes --init on an existing config reports exists and still exits 0', async () => {
    const prior = process.env['ASHLR_HOME'];
    process.env['ASHLR_HOME'] = dir;
    writeFileSync(localLaneConfigPath(dir), JSON.stringify({ schemaVersion: 1, enabled: false }));
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      expect(await cmdNode(['lanes', '--init', '--json'], { localLanes: { endpoint: { fetch: refusedFetch() } } })).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out.init.status).toBe('exists');
      // The user's enabled:false survives — init never flips their choice.
      expect(out.config).toEqual({ enabled: false });
      expect(JSON.parse(readFileSync(localLaneConfigPath(dir), 'utf8'))).toEqual({ schemaVersion: 1, enabled: false });
    } finally {
      vi.restoreAllMocks();
      if (prior === undefined) delete process.env['ASHLR_HOME']; else process.env['ASHLR_HOME'] = prior;
    }
  });

  it('cmdNode lanes rejects unknown flags and a repeated --init as usage', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await cmdNode(['lanes', '--bogus'])).toBe(2);
      expect(await cmdNode(['lanes', '--init', '--init', '--json'])).toBe(2);
      const usage = JSON.parse(lines.at(-1)!);
      expect(usage.error.code).toBe('usage');
      expect(usage.error.message).toContain('--init');
    } finally { vi.restoreAllMocks(); }
  });

  it('cmdNode lanes --json marks the read form readOnly and leaves --init unmarked', async () => {
    // The read-only invocation writes nothing — config, endpoint and cli
    // probes and node records are all reads — so its --json reply carries
    // the sibling verbs' `readOnly: true` marker on both envelopes; `--init`
    // mutates (it writes local-lanes.json) and stays unmarked, the same
    // boundary `light restock --apply` draws.
    const run = async (argv: string[]) => {
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
      vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        await cmdNode(argv, { localLanes: deps() });
        return JSON.parse(lines.at(-1)!);
      } finally { vi.restoreAllMocks(); }
    };
    // Read form: the plan report is a pure read.
    const read = await run(['lanes', '--json']);
    expect(read.command).toBe('lanes');
    expect(read.readOnly).toBe(true);
    // --init writes the starter config: a mutating invocation, unmarked.
    const init = await run(['lanes', '--init', '--json']);
    expect(init.command).toBe('lanes');
    expect(init.readOnly).toBeUndefined();
    // A read-intent usage error still reports the read marker; a write-intent
    // one (bad flag beside --init) does not.
    const badRead = await run(['lanes', '--bogus', '--json']);
    expect(badRead.error.code).toBe('usage');
    expect(badRead.readOnly).toBe(true);
    const badInit = await run(['lanes', '--init', '--bogus', '--json']);
    expect(badInit.error.code).toBe('usage');
    expect(badInit.readOnly).toBeUndefined();
  });

  it('cmdNode lanes --json carries localLaneInit only while the config is absent', async () => {
    // The absent-config plan is the one held state `--init` fixes outright,
    // and text mode already names the command through localLaneInitHint on the
    // caps line. The --json report carries the same remediation as the
    // `localLaneInit` field the join reply and contributor status report for
    // the identical state, so a scripted consumer reads the runnable pointer
    // off the report instead of parsing backoffReason prose. The field rides
    // only while the config is genuinely absent: --init's own reply plans the
    // file it just wrote (no longer absent), an enabled or disabled config
    // needs no init, and a malformed one needs the hand edit its parse error
    // names — localLaneInitCommand's boundary, never a guessed hint.
    const run = async (argv: string[], laneDeps = deps({ headroom: headroom() })) => {
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
      try {
        await cmdNode(argv, { localLanes: laneDeps });
        return JSON.parse(lines.at(-1)!);
      } finally { vi.restoreAllMocks(); }
    };
    // Absent local-lanes.json: the read names the --init that creates it.
    const absent = await run(['lanes', '--json']);
    expect(absent.config).toBeNull();
    expect(absent.plan.backoff).toBe('disabled');
    expect(absent.localLaneInit).toBe('phm node lanes --init');
    // --init writes the starter config then plans it: the config is no longer
    // absent, so the same report drops the field (and stays unmarked — a write).
    const inited = await run(['lanes', '--init', '--json']);
    expect(inited.init.status).toBe('written');
    expect(inited.localLaneInit).toBeUndefined();
    // A present config — enabled or disabled — never invites an overwrite.
    writeFileSync(configPath, JSON.stringify(enable));
    const enabled = await run(['lanes', '--json']);
    expect(enabled.localLaneInit).toBeUndefined();
    writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, enabled: false }));
    const disabled = await run(['lanes', '--json']);
    expect(disabled.localLaneInit).toBeUndefined();
    // A malformed config needs the hand edit its parse error names, not --init.
    writeFileSync(configPath, 'not json');
    const malformed = await run(['lanes', '--json']);
    expect(malformed.configError).not.toBeNull();
    expect(malformed.localLaneInit).toBeUndefined();
  });
});

describe('phm node lanes reports the oMLX endpoint verdict', () => {
  const modelsFetch = (body: unknown, ok = true) => vi.fn(async () => ({ ok, json: async () => body }));

  it('probeOmlxEndpoint: up only on an OpenAI models list; refused is down; the rest unknown', async () => {
    const up = modelsFetch({ object: 'list', data: [{ id: 'qwen3-4b-instruct-2507-4bit' }] });
    await expect(probeOmlxEndpoint({ fetch: up as unknown as typeof fetch })).resolves.toBe('up');
    expect(up).toHaveBeenCalledWith(OMLX_ENDPOINT_URL, expect.objectContaining({ method: 'GET' }));
    // A 200 that is not a models list is not an oMLX catalog answer.
    await expect(probeOmlxEndpoint({ fetch: modelsFetch({ nope: true }) as unknown as typeof fetch })).resolves.toBe('unknown');
    await expect(probeOmlxEndpoint({ fetch: modelsFetch({}, false) as unknown as typeof fetch })).resolves.toBe('unknown');
    await expect(probeOmlxEndpoint({ fetch: refusedFetch() as unknown as typeof fetch })).resolves.toBe('down');
    // A timeout or reset proves nothing either way — never a guessed verdict.
    const timedOut = vi.fn(async () => { throw new Error('The operation timed out'); });
    await expect(probeOmlxEndpoint({ fetch: timedOut as unknown as typeof fetch })).resolves.toBe('unknown');
    const reset = vi.fn(async () => { throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) }); });
    await expect(probeOmlxEndpoint({ fetch: reset as unknown as typeof fetch })).resolves.toBe('unknown');
  });

  it('cmdNode lanes --json carries endpoint only when the plan advertises caps', async () => {
    writeFileSync(configPath, JSON.stringify(enable));
    const fetchMock = refusedFetch();
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const laneDeps = deps({ headroom: headroom(), endpoint: { fetch: fetchMock as unknown as typeof fetch } });
      expect(await cmdNode(['lanes', '--json'], { localLanes: laneDeps })).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out.plan.caps).toContain('omlx');
      expect(out.endpoint).toBe('down');
      // The proven-down endpoint's cli verdict rides beside it — 'missing'
      // here because the deps() cli seam finds no `omlx` executable.
      expect(out.cli).toBe('missing');
      expect(fetchMock).toHaveBeenCalledWith(OMLX_ENDPOINT_URL, expect.anything());
    } finally { vi.restoreAllMocks(); }
  });

  it('cmdNode lanes text names a down endpoint and its fix next to the caps line', async () => {
    writeFileSync(configPath, JSON.stringify(enable));
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const laneDeps = deps({ headroom: headroom(), endpoint: { fetch: refusedFetch() as unknown as typeof fetch } });
      expect(await cmdNode(['lanes'], { localLanes: laneDeps })).toBe(0);
      const text = lines.join('\n');
      expect(text).toContain('caps: omlx');
      expect(text).toContain('endpoint: no oMLX server answered on 127.0.0.1:8000');
      // The deps() cli seam proves no `omlx` binary, so the fix names the
      // commissioning install before `omlx serve` — serve alone cannot run.
      expect(text).toContain('until the `omlx` CLI is installed and `omlx serve` runs');
    } finally { vi.restoreAllMocks(); }
  });

  it('cmdNode lanes keeps the bare `omlx serve` fix when the CLI probe proves it installed', async () => {
    writeFileSync(configPath, JSON.stringify(enable));
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      // executable hits every candidate and run answers --version 0: the
      // 'installed' verdict keeps the serve-only remedy the pre-cli wording
      // gave — install is not demanded of a machine that has the CLI.
      const cli = { executable: () => true, run: vi.fn(() => ({ status: 0 })) };
      const laneDeps = deps({ headroom: headroom(), endpoint: { fetch: refusedFetch() as unknown as typeof fetch }, cli });
      expect(await cmdNode(['lanes'], { localLanes: laneDeps })).toBe(0);
      const text = lines.join('\n');
      expect(text).toContain('cannot serve jobs until `omlx serve` runs');
      expect(text).not.toContain('CLI is installed');
    } finally { vi.restoreAllMocks(); }
  });

  it('cmdNode lanes reports endpoint up when the catalog answers', async () => {
    writeFileSync(configPath, JSON.stringify(enable));
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const laneDeps = deps({ headroom: headroom(), endpoint: { fetch: modelsFetch({ data: [] }) as unknown as typeof fetch } });
      expect(await cmdNode(['lanes', '--json'], { localLanes: laneDeps })).toBe(0);
      expect(JSON.parse(lines.at(-1)!).endpoint).toBe('up');
    } finally { vi.restoreAllMocks(); }
  });

  it('cmdNode lanes skips the endpoint probe entirely when the plan advertises nothing', async () => {
    // Absent config: the lane is held, so no caps and no endpoint field —
    // and the fetch stub proves no loopback call was even attempted.
    const fetchMock = vi.fn();
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const laneDeps = deps({ headroom: headroom(), endpoint: { fetch: fetchMock as unknown as typeof fetch } });
      expect(await cmdNode(['lanes', '--json'], { localLanes: laneDeps })).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out.plan.caps).toEqual([]);
      expect(out.endpoint).toBeUndefined();
      expect(fetchMock).not.toHaveBeenCalled();
    } finally { vi.restoreAllMocks(); }
  });
});

describe('localLaneNodeState compares advertised caps to the plan', () => {
  const plan = (caps: string[], backoff: 'disabled' | 'memory-pressure' | 'telemetry-unavailable' | null = null) =>
    ({ caps, backoff });

  it('localLaneCaps keeps only the local-model family, sorted', () => {
    expect(localLaneCaps(['build', 'omlx-work', 'gh', 'omlx', 'phm-1.2.3'])).toEqual(['omlx', 'omlx-work']);
    expect(localLaneCaps(undefined)).toEqual([]);
    expect(localLaneCaps(['codex', 'aider'])).toEqual([]);
  });

  it('matching sets are current; a missing or different planned set differs', () => {
    expect(localLaneNodeState(['omlx', 'omlx-work'], plan(['omlx-work', 'omlx']))).toBe('current');
    expect(localLaneNodeState([], plan(['omlx', 'omlx-work']))).toBe('differs');
    expect(localLaneNodeState(['omlx'], plan(['omlx', 'omlx-work']))).toBe('differs');
    expect(localLaneNodeState(['omlx', 'omlx-frontier'], plan(['omlx', 'omlx-work']))).toBe('differs');
    expect(localLaneNodeState([], plan([]))).toBe('none');
  });

  it('advertised caps with an empty plan are stale only for stable backoffs', () => {
    expect(localLaneNodeState(['omlx'], plan([], 'disabled'))).toBe('stale');
    expect(localLaneNodeState(['omlx'], plan([], null))).toBe('stale');
    // A passing hold keeps the record's caps by design — never a stale report.
    expect(localLaneNodeState(['omlx'], plan([], 'memory-pressure'))).toBe('transient');
    expect(localLaneNodeState(['omlx'], plan([], 'telemetry-unavailable'))).toBe('transient');
  });
});

describe('phm node lanes reports node coverage for the planned caps', () => {
  const joinNode = (store: MemoryStore, nodeId: string, caps: string[], owners = ['mason'], slots?: number) => {
    const session = new DriveNodes(store).join(nodeId, { owners, caps,
      ...(slots === undefined ? {} : { slots }) });
    expect(session).not.toBeNull();
    return session!;
  };
  const lanesJson = async (store: MemoryStore, laneDeps: LocalLaneProbeDeps) => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const code = await cmdNode(['lanes', '--json'], { localLanes: laneDeps, store });
      return { code, out: JSON.parse(lines.at(-1)!) as Record<string, unknown> };
    } finally { vi.restoreAllMocks(); }
  };

  it('names the leave+join refresh for a live node missing the planned caps', async () => {
    writeFileSync(configPath, JSON.stringify(enable));
    const store = new MemoryStore();
    const session = joinNode(store, 'mini-16gb', ['build'], ['mason'], 2);
    const laneDeps = deps({ headroom: headroom(), endpoint: { fetch: refusedFetch() } });
    const { code, out } = await lanesJson(store, laneDeps);
    expect(code).toBe(0);
    const nodes = out['nodes'] as Record<string, unknown>[];
    expect(nodes).toHaveLength(1);
    expect(nodes[0]).toMatchObject({
      nodeId: 'mini-16gb', session: session.session, state: 'differs',
      advertised: [], planned: ['omlx', 'omlx-work'], reason: null,
    });
    // The refresh keeps the non-local caps and slots, drops nothing else:
    // join re-derives the version cap and merges the plan's lane caps.
    expect(nodes[0]!['leave']).toBe(`phm node leave --node mini-16gb --session ${session.session}`);
    expect(nodes[0]!['join']).toBe('phm node join --node mini-16gb --owner mason --caps build --slots 2 --watch');
    expect(String(nodes[0]!['join'])).not.toContain('omlx');
  });

  it('stays silent when the live node already advertises the planned caps', async () => {
    writeFileSync(configPath, JSON.stringify(enable));
    const store = new MemoryStore();
    joinNode(store, 'mini-16gb', ['build', 'omlx', 'omlx-work']);
    const laneDeps = deps({ headroom: headroom(), endpoint: { fetch: refusedFetch() } });
    const { out } = await lanesJson(store, laneDeps);
    expect(out['nodes']).toBeUndefined();
  });

  it('reports a stale advertisement the stable plan no longer produces', async () => {
    // No local-lanes.json: the plan is disabled, so a node still advertising
    // omlx caps holds a lane nothing can serve — a re-join drops it.
    const store = new MemoryStore();
    joinNode(store, 'mini-16gb', ['build', 'omlx']);
    const laneDeps = deps({ headroom: headroom(), endpoint: { fetch: refusedFetch() } });
    const { out } = await lanesJson(store, laneDeps);
    const nodes = out['nodes'] as Record<string, unknown>[];
    expect(nodes).toHaveLength(1);
    expect(nodes[0]).toMatchObject({ nodeId: 'mini-16gb', state: 'stale',
      advertised: ['omlx'], planned: [] });
    expect(String(nodes[0]!['reason'])).toContain('local-lanes.json');
    expect(nodes[0]!['join']).toBe('phm node join --node mini-16gb --owner mason --caps build --watch');
  });

  it('does not report a passing memory-pressure hold or an expired node', async () => {
    // Pressure is transient: the record keeping its caps is the design, not
    // staleness — and an expired session re-derives caps at its next join.
    writeFileSync(configPath, JSON.stringify(enable));
    const store = new MemoryStore();
    joinNode(store, 'pressured', ['omlx']);
    joinNode(store, 'expired', ['build']);
    store.state.nodes.find(n => n.nodeId === 'expired')!.expiresAt = 1;
    const laneDeps = deps({ headroom: headroom(60, 0, 4), endpoint: { fetch: refusedFetch() } });
    const { out } = await lanesJson(store, laneDeps);
    expect(out['nodes']).toBeUndefined();
  });

  it('prints the refresh pair in text mode', async () => {
    writeFileSync(configPath, JSON.stringify(enable));
    const store = new MemoryStore();
    const session = joinNode(store, 'mini-16gb', ['build']);
    const laneDeps = deps({ headroom: headroom(), endpoint: { fetch: refusedFetch() } });
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      expect(await cmdNode(['lanes'], { localLanes: laneDeps, store })).toBe(0);
    } finally { vi.restoreAllMocks(); }
    const body = lines.join('\n');
    expect(body).toContain('node mini-16gb: advertises no local-model caps; the plan now produces omlx, omlx-work');
    expect(body).toContain(`phm node leave --node mini-16gb --session ${session.session}`);
    expect(body).toContain('phm node join --node mini-16gb --owner mason --caps build --watch');
  });

  it('creates no store on a never-joined machine and skips pool configs', async () => {
    const prior = process.env['ASHLR_HOME'];
    process.env['ASHLR_HOME'] = join(dir, 'fresh-home');
    const laneDeps = deps({ headroom: headroom(), endpoint: { fetch: refusedFetch() } });
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      // No deps.store and no nodes.json: the check must not create the store.
      expect(await cmdNode(['lanes', '--json'], { localLanes: laneDeps })).toBe(0);
      expect(JSON.parse(lines.at(-1)!)['nodes']).toBeUndefined();
      expect(existsSync(join(dir, 'fresh-home', 'nodes', 'nodes.json'))).toBe(false);
      // A pool config means the nodes live on the primary's witness.
      mkdirSync(join(dir, 'fresh-home', 'node-pool'), { recursive: true });
      writeFileSync(join(dir, 'fresh-home', 'node-pool', 'config.json'), '{}');
      lines.length = 0;
      const store = new MemoryStore();
      joinNode(store, 'mini-16gb', ['build']);
      writeFileSync(configPath, JSON.stringify(enable));
      expect(await cmdNode(['lanes', '--json'], { localLanes: laneDeps, store })).toBe(0);
      expect(JSON.parse(lines.at(-1)!)['nodes']).toBeUndefined();
    } finally {
      vi.restoreAllMocks();
      if (prior === undefined) delete process.env['ASHLR_HOME']; else process.env['ASHLR_HOME'] = prior;
    }
  });

  it('names the first join when the plan produces caps but no node record exists', async () => {
    // Caps are join-time state: an enabled plan on a record-less store
    // advertises nothing, so the report names the join that carries them.
    writeFileSync(configPath, JSON.stringify(enable));
    const store = new MemoryStore();
    const laneDeps = deps({ headroom: headroom(), endpoint: { fetch: refusedFetch() } });
    const { code, out } = await lanesJson(store, laneDeps);
    expect(code).toBe(0);
    expect(out['nodes']).toBeUndefined();
    expect(out['joins']).toEqual(['phm node join --owner <scope> --watch']);
  });

  it('names a profile-restoring rejoin per expired record when no node is live', async () => {
    writeFileSync(configPath, JSON.stringify(enable));
    const store = new MemoryStore();
    joinNode(store, 'old-mini', ['build', 'omlx'], ['mason'], 2);
    store.state.nodes.find(n => n.nodeId === 'old-mini')!.expiresAt = 1;
    const laneDeps = deps({ headroom: headroom(), endpoint: { fetch: refusedFetch() } });
    const { out } = await lanesJson(store, laneDeps);
    expect(out['nodes']).toBeUndefined();
    // The rejoin keeps the non-local caps and the slot bound and drops the
    // stale local cap — join re-derives the plan's lane caps itself. An
    // expired session takes no leave: join replaces the dead record.
    expect(out['joins']).toEqual(['phm node join --node old-mini --owner mason --caps build --slots 2 --watch']);
  });

  it('names a first join for a job-only scope no expired record covers', async () => {
    // A scope the store knows only through queued jobs has no node record to
    // re-join: beside each expired record's profile restore, the coverage
    // names the first join that would carry the plan's caps to it — the same
    // coverage the record-less store branch gives every known scope.
    writeFileSync(configPath, JSON.stringify(enable));
    const store = new MemoryStore();
    joinNode(store, 'old-mini', ['build'], ['mason'], 2);
    store.state.nodes.find(n => n.nodeId === 'old-mini')!.expiresAt = 1;
    new DriveNodes(store).enqueue('beta-job', { owner: 'beta', requires: ['build'] });
    const laneDeps = deps({ headroom: headroom(), endpoint: { fetch: refusedFetch() } });
    const { out } = await lanesJson(store, laneDeps);
    expect(out['nodes']).toBeUndefined();
    expect(out['joins']).toEqual([
      'phm node join --node old-mini --owner mason --caps build --slots 2 --watch',
      'phm node join --owner <scope> --watch — this store knows: beta, mason',
    ]);
  });

  it('stays silent on join coverage when the plan produces no caps', async () => {
    // No local-lanes.json: the lane is held, so there are no caps a join
    // could carry — the coverage field stays absent like `nodes`.
    const store = new MemoryStore();
    const laneDeps = deps({ headroom: headroom(), endpoint: { fetch: refusedFetch() } });
    const { out } = await lanesJson(store, laneDeps);
    expect(out['joins']).toBeUndefined();
    expect(out['nodes']).toBeUndefined();
  });

  it('names the first join on a never-joined machine without creating the store', async () => {
    writeFileSync(configPath, JSON.stringify(enable));
    const prior = process.env['ASHLR_HOME'];
    process.env['ASHLR_HOME'] = join(dir, 'fresh-home-2');
    const laneDeps = deps({ headroom: headroom(), endpoint: { fetch: refusedFetch() } });
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      expect(await cmdNode(['lanes', '--json'], { localLanes: laneDeps })).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out['joins']).toEqual(['phm node join --owner <scope> --watch']);
      expect(out['nodes']).toBeUndefined();
      // The coverage answer came without a store read: nodes.json stays absent.
      expect(existsSync(join(dir, 'fresh-home-2', 'nodes', 'nodes.json'))).toBe(false);
    } finally {
      vi.restoreAllMocks();
      if (prior === undefined) delete process.env['ASHLR_HOME']; else process.env['ASHLR_HOME'] = prior;
    }
  });

  it('prints the join that carries the planned caps when no node is live', async () => {
    writeFileSync(configPath, JSON.stringify(enable));
    const store = new MemoryStore();
    const laneDeps = deps({ headroom: headroom(), endpoint: { fetch: refusedFetch() } });
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      expect(await cmdNode(['lanes'], { localLanes: laneDeps, store })).toBe(0);
    } finally { vi.restoreAllMocks(); }
    const body = lines.join('\n');
    expect(body).toContain('no live node');
    expect(body).toContain('phm node join --owner <scope> --watch');
  });
});
