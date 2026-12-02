/**
 * `phm node contributor status` reports this machine's compute contribution:
 * the real LocalNodesStore read behind $ASHLR_HOME (no fs mocks) names a
 * joined node with its owners, lanes and session state, answers [] without
 * creating the store on a never-joined machine, and answers null (unknown
 * stays unknown) on a pool config or a corrupt store; `enrolled` stays false
 * — a local node is compute contributed, not a contributor-fleet session.
 * Status also reports `installedClis`, the community agent CLIs --caps could
 * advertise, through the installedClis/cliBinaryDeps seams, `ghAuth`,
 * this machine's gh sign-in verdict through the ghAuth seam, and
 * `providerSignIn`, the codex/claude sign-in verdicts through the
 * providerSignIn seam — the probes are injected everywhere they run so no
 * test spawns a real `gh auth status`, `codex login status` or
 * `claude auth status`. `localLanes` reports the sign-in-free local-model
 * lane verdict through the same probe deps `phm node lanes` takes, so the
 * real localLanePlan + localLaneStatusVerdict run over steered platform,
 * config and RAM — and only an advertised plan pays the stubbed endpoint
 * check.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cmdNodeContributor, type ContributorDeps } from '../src/cli/node-contributor.js';
import { DriveNodes, LocalNodesStore } from '../src/core/drive/nodes/index.js';
import { canonicalPath, privateDirectory } from '../src/core/universe/artifacts.js';

let dir: string;
let home: string;
let priorHome: string | undefined;

/** The exact directory readLocalNodes resolves for this scratch $ASHLR_HOME. */
const nodesDir = () => privateDirectory(canonicalPath(join(home, 'nodes')));

const statusJson = async (deps: ContributorDeps = {}) => {
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
  try {
    // ghAuth and providerSignIn default to fixed verdicts so no status call
    // spawns a real `gh auth status`, `codex login status` or
    // `claude auth status`; a test exercising a probe passes its own.
    const code = await cmdNodeContributor(['status', '--json'],
      { ghAuth: () => 'ok', providerSignIn: () => ({}), ...deps });
    return { code, out: JSON.parse(lines.at(-1)!) as Record<string, unknown> };
  } finally { vi.restoreAllMocks(); }
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'phm-contributor-status-'));
  home = join(dir, 'home');
  mkdirSync(home, { recursive: true });
  priorHome = process.env['ASHLR_HOME'];
  process.env['ASHLR_HOME'] = home;
});
afterEach(() => {
  if (priorHome === undefined) delete process.env['ASHLR_HOME']; else process.env['ASHLR_HOME'] = priorHome;
  rmSync(dir, { recursive: true, force: true });
});

describe('phm node contributor status reads the local registry', () => {
  it('answers localNodes:[] on a never-joined machine without creating the store', async () => {
    const { code, out } = await statusJson();
    expect(code).toBe(0);
    expect(out).toMatchObject({ verb: 'status', enrolled: false, broker: 'not-deployed', localNodes: [] });
    // The existsSync probe must not create nodes.json — every store
    // transaction writes the file back, so an unguarded read would leave a
    // registry on a machine that never joined.
    expect(existsSync(join(home, 'nodes', 'nodes.json'))).toBe(false);
  });

  it('names a joined node with owners, lanes minus the version cap, and session state', async () => {
    const session = new DriveNodes(new LocalNodesStore(nodesDir()))
      .join('mini-8gb', { owners: ['mason'], caps: ['build', 'gh', 'phm-3.30.42'] });
    expect(session).not.toBeNull();
    const { out } = await statusJson();
    // enrolled stays false: the local node is compute contributed through the
    // standalone registry, not a session with the public contributor broker.
    // A fresh join beats on the real clock, so the router's own freshness
    // rule reads it live and its empty scope holds no open jobs.
    expect(out).toMatchObject({ enrolled: false, localNodes: [{
      nodeId: 'mini-8gb', owners: ['mason'], lanes: ['build', 'gh'],
      session: session!.session, sessionLive: true, routingLive: true, openJobs: 0,
    }] });
  });

  it('reports the admission truth a beat recorded: held capacity, slots bound, auth and open jobs', async () => {
    const nodes = new DriveNodes(new LocalNodesStore(nodesDir()));
    const session = nodes.join('mini-8gb',
      { owners: ['mason'], caps: ['build', 'gh'], slots: 2, auth: 'ok' });
    expect(session).not.toBeNull();
    // A measured hold zeroes the advertised bound; a gh-fenced job stays out
    // of the open count while a plain in-scope job counts — the same verdicts
    // beat and pull report.
    nodes.heartbeat(session!, { capacity: {
      hostId: 'mini-8gb', sampledAtMs: Date.now(), ramBytes: 8 * 1024 ** 3, slots: 0, held: 'memory-pressure',
    } });
    nodes.enqueue('plain-job', { owner: 'mason' });
    nodes.enqueue('gh-job', { owner: 'mason', requires: ['gh'] });
    const { out } = await statusJson();
    expect(out['localNodes']).toEqual([{
      nodeId: 'mini-8gb', owners: ['mason'], lanes: ['build', 'gh'],
      session: session!.session, sessionLive: true, routingLive: true,
      openJobs: 2, slots: 0, auth: 'ok', held: 'memory-pressure',
    }]);
  });

  it('lists an expired node as sessionLive:false rather than hiding it', async () => {
    // A join stamped at clock 0 expires 30 s later; the status read runs on the
    // real clock, so the record is present but its session is dead.
    new DriveNodes(new LocalNodesStore(nodesDir()), { now: () => 0 })
      .join('old-box', { owners: ['mason'], caps: ['build'] });
    const { out } = await statusJson();
    expect(out['localNodes']).toEqual([
      { nodeId: 'old-box', owners: ['mason'], lanes: ['build'], session: expect.any(Number),
        sessionLive: false, routingLive: false, openJobs: 0 },
    ]);
  });

  it('answers localNodes:null when the store file is corrupt — unknown, never []', async () => {
    mkdirSync(nodesDir(), { recursive: true });
    writeFileSync(join(nodesDir(), 'nodes.json'), 'not a nodes state', { mode: 0o600 });
    const { out } = await statusJson();
    expect(out).toMatchObject({ enrolled: false, localNodes: null });
  });

  it('answers localNodes:null on a pool-configured Mac even with a joined node', async () => {
    new DriveNodes(new LocalNodesStore(nodesDir()))
      .join('mini-8gb', { owners: ['mason'], caps: ['build'] });
    // A pool Mac's nodes live on the primary's witness; this store is not
    // their authority, so reporting its rows would name the wrong machine.
    mkdirSync(join(home, 'node-pool'), { recursive: true });
    writeFileSync(join(home, 'node-pool', 'config.json'), '{}');
    const { out } = await statusJson();
    expect(out).toMatchObject({ localNodes: null });
  });

  it('names an advertised agent-CLI cap with no binary as unverifiedCaps', async () => {
    new DriveNodes(new LocalNodesStore(nodesDir()))
      .join('mini-8gb', { owners: ['mason'], caps: ['build', 'aider'] });
    // executable:false fails every allowlisted-path probe, so the advertised
    // aider lane has no binary behind it — the same verdict node status
    // prints as unverified-caps= and phm nodes as "unverified caps".
    const { out } = await statusJson({ cliBinaryDeps: { executable: () => false } });
    expect(out['localNodes']).toEqual([expect.objectContaining({
      nodeId: 'mini-8gb', lanes: ['aider', 'build'], unverifiedCaps: ['aider'],
    })]);
  });

  it('omits unverifiedCaps when every advertised agent-CLI cap resolves', async () => {
    new DriveNodes(new LocalNodesStore(nodesDir()))
      .join('mini-8gb', { owners: ['mason'], caps: ['build', 'aider'] });
    const { out } = await statusJson({ cliBinaryDeps: { executable: () => true } });
    const node = (out['localNodes'] as Record<string, unknown>[])[0]!;
    expect(node).not.toHaveProperty('unverifiedCaps');
  });

  it('leaves dep-injected localNodes rows untouched — the seam owns the answer', async () => {
    // deps.localNodes replaces the whole registry read, so the binary probe
    // never runs on its rows: a lane the real check would flag stays bare
    // rather than being annotated behind the seam's back.
    const { out } = await statusJson({
      localNodes: async () => [{
        nodeId: 'stub', owners: ['mason'], lanes: ['aider'], session: 1,
        sessionLive: true, routingLive: true, openJobs: 0,
      }],
      cliBinaryDeps: { executable: () => false },
    });
    const node = (out['localNodes'] as Record<string, unknown>[])[0]!;
    expect(node).not.toHaveProperty('unverifiedCaps');
  });

  it('prints the unverified-caps clause in text mode', async () => {
    new DriveNodes(new LocalNodesStore(nodesDir()))
      .join('mini-8gb', { owners: ['mason'], caps: ['build', 'aider'] });
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      expect(await cmdNodeContributor(['status'], { cliBinaryDeps: { executable: () => false }, ghAuth: () => 'ok', providerSignIn: () => ({}) })).toBe(0);
    } finally { vi.restoreAllMocks(); }
    expect(lines.join('\n')).toContain('unverified-caps=aider');
  });

  it('names the local-registry nodes in text mode', async () => {
    new DriveNodes(new LocalNodesStore(nodesDir()))
      .join('mini-8gb', { owners: ['mason'], caps: ['build'] });
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      expect(await cmdNodeContributor(['status'], { ghAuth: () => 'ok', providerSignIn: () => ({}) })).toBe(0);
    } finally { vi.restoreAllMocks(); }
    const body = lines.join('\n');
    expect(body).toContain('enrolled:false');
    expect(body).toContain('mini-8gb');
    expect(body).toContain('owner mason');
    expect(body).toContain('session');
    expect(body).toContain('live');
  });

  it('reports installedClis — the community CLIs --caps could advertise — on status', async () => {
    const { code, out } = await statusJson({ installedClis: () => ['cursor', 'devin'] });
    expect(code).toBe(0);
    // The dep seam owns the answer: the field is the injected list verbatim,
    // a read-only preview of what a mutating `phm node join` would name.
    expect(out).toMatchObject({ verb: 'status', installedClis: ['cursor', 'devin'] });
  });

  it('defaults installedClis to the installedAgentClis probe over cliBinaryDeps', async () => {
    // executable:false fails every allowlisted-path presence check, so the
    // community-CLI probe finds nothing — a positive "none installed", not
    // an unknown.
    const { out } = await statusJson({ cliBinaryDeps: { executable: () => false } });
    expect(out['installedClis']).toEqual([]);
  });

  it('prints the installed-CLI clause in text mode only when the list is non-empty', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      expect(await cmdNodeContributor(['status'], { installedClis: () => ['aider', 'cursor'], ghAuth: () => 'ok', providerSignIn: () => ({}) })).toBe(0);
    } finally { vi.restoreAllMocks(); }
    const body = lines.join('\n');
    expect(body).toContain('aider, cursor');
    expect(body).toContain('--caps');
    expect(body).toContain('not signed in');
  });

  it('stays silent on installed CLIs in text mode when none are installed', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      expect(await cmdNodeContributor(['status'], { installedClis: () => [], ghAuth: () => 'ok', providerSignIn: () => ({}) })).toBe(0);
    } finally { vi.restoreAllMocks(); }
    expect(lines.join('\n')).not.toContain('could advertise');
  });

  it('does not run the installed-CLI probe on join or leave', async () => {
    // installedClis is a status-only read: the public-session verbs never
    // touch this machine's CLI presence, so a throwing seam would surface if
    // either verb reached for it.
    const boom = () => { throw new Error('installedClis must not run on join/leave'); };
    vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await cmdNodeContributor(['join', '--json'], { installedClis: boom })).toBe(1);
      expect(await cmdNodeContributor(['leave', '--json'], { installedClis: boom })).toBe(0);
    } finally { vi.restoreAllMocks(); }
  });

  it('reports ghAuth — this machine\'s gh sign-in verdict — on status --json', async () => {
    // The dep seam owns the answer verbatim: the same ok/missing/unknown
    // vocabulary a join reports as ghAuth, so a script reads one field name
    // across both commands.
    for (const ghAuth of ['ok', 'missing', 'unknown'] as const) {
      const { code, out } = await statusJson({ ghAuth: () => ghAuth });
      expect(code).toBe(0);
      expect(out).toMatchObject({ verb: 'status', ghAuth });
    }
  });

  it('prints the gh clause per verdict in text mode', async () => {
    const run = async (ghAuth: 'ok' | 'missing' | 'unknown') => {
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
      try {
        expect(await cmdNodeContributor(['status'], { ghAuth: () => ghAuth, providerSignIn: () => ({}) })).toBe(0);
      } finally { vi.restoreAllMocks(); }
      return lines.join('\n');
    };
    expect(await run('ok')).toContain('gh) is signed in');
    const missing = await run('missing');
    expect(missing).toContain('not signed in');
    expect(missing).toContain('gh auth login');
    const unknown = await run('unknown');
    expect(unknown).toContain('could not be checked');
    expect(unknown).toContain('gh auth login');
  });

  it('does not run the gh sign-in probe on join or leave', async () => {
    // ghAuth is a status-only read: the public-session verbs never spawn
    // `gh auth status`, so a throwing seam would surface if either reached.
    const boom = () => { throw new Error('ghAuth must not run on join/leave'); };
    vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await cmdNodeContributor(['join', '--json'], { ghAuth: boom })).toBe(1);
      expect(await cmdNodeContributor(['leave', '--json'], { ghAuth: boom })).toBe(0);
    } finally { vi.restoreAllMocks(); }
  });

  it('reports providerSignIn — every probed provider\'s sign-in verdict — on status --json', async () => {
    // The dep seam owns the answer verbatim: the join reply's providerSignIn
    // vocabulary extended with 'ok' and 'absent', so a contributor previews
    // every codex/claude lane state before the mutating join names the same
    // verdicts for the providers that need a fix.
    const signIn = { codex: 'ok', claude: 'signed-out' } as const;
    const { code, out } = await statusJson({ providerSignIn: () => ({ ...signIn }) });
    expect(code).toBe(0);
    expect(out).toMatchObject({ verb: 'status', providerSignIn: signIn });
  });

  it('keeps unknown and absent provider verdicts distinct on status --json', async () => {
    // 'unknown' is a check that could not complete — never a sign-out verdict;
    // 'absent' means no allowlisted binary, so there is no lane to advertise.
    // Collapsing either into the other would misreport what the machine could
    // serve once its CLIs are fixed.
    const { out } = await statusJson({
      providerSignIn: () => ({ codex: 'unknown', claude: 'absent' }),
    });
    expect(out['providerSignIn']).toEqual({ codex: 'unknown', claude: 'absent' });
  });

  it('prints the provider clause per verdict in text mode', async () => {
    const run = async (providerSignIn: Record<string, 'ok' | 'signed-out' | 'unknown' | 'absent'>) => {
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
      try {
        expect(await cmdNodeContributor(['status'], { ghAuth: () => 'ok', providerSignIn: () => providerSignIn })).toBe(0);
      } finally { vi.restoreAllMocks(); }
      return lines.join('\n');
    };
    const ok = await run({ codex: 'ok', claude: 'absent' });
    expect(ok).toContain('codex is signed in');
    expect(ok).toContain('claude is not installed');
    const signedOut = await run({ codex: 'signed-out', claude: 'ok' });
    expect(signedOut).toContain('codex is installed but not signed in');
    expect(signedOut).toContain('codex login');
    expect(signedOut).toContain('claude is signed in');
    const unknown = await run({ codex: 'unknown', claude: 'signed-out' });
    expect(unknown).toContain('codex is installed but its sign-in check could not complete');
    expect(unknown).toContain('claude auth login');
  });

  it('does not run the provider sign-in probe on join or leave', async () => {
    // providerSignIn is a status-only read: the public-session verbs never
    // spawn `codex login status` or `claude auth status`, so a throwing seam
    // would surface if either reached.
    const boom = () => { throw new Error('providerSignIn must not run on join/leave'); };
    vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await cmdNodeContributor(['join', '--json'], { providerSignIn: boom })).toBe(1);
      expect(await cmdNodeContributor(['leave', '--json'], { providerSignIn: boom })).toBe(0);
    } finally { vi.restoreAllMocks(); }
  });

  it('reports localLanes — the sign-in-free lane verdict — on status --json', async () => {
    // The localLanes seam carries the same probe deps `phm node lanes` takes,
    // so the real localLanePlan + localLaneStatusVerdict run over a steered
    // platform, config and RAM — an enabled config on a roomy Mac with normal
    // headroom advertises omlx caps, and the stubbed endpoint answers 'up'.
    const configPath = join(dir, 'local-lanes.json');
    writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, enabled: true }));
    const { code, out } = await statusJson({ localLanes: {
      platform: 'darwin', totalBytes: () => 64 * 1024 ** 3, configPath,
      headroom: () => ({ freePercent: 80, swapGb: 0, pressureLevel: 1 }),
      endpoint: { fetch: async () => new Response(JSON.stringify({ data: [] }), { status: 200 }) },
    }});
    expect(code).toBe(0);
    const lanes = out['localLanes'] as Record<string, unknown>;
    expect(lanes['state']).toBe('advertised');
    expect(lanes['endpoint']).toBe('up');
    expect(lanes['caps']).toContain('omlx');
    expect(typeof lanes['model']).toBe('string');
    expect(lanes['slots']).toEqual(expect.any(Number));
  });

  it('reports endpoint down on advertised lanes when no oMLX server answers', async () => {
    // Plan-advertised caps are unbacked capacity until `omlx serve` listens —
    // the same honesty check join pays, so status never reads a configured
    // lane as a serving one.
    const configPath = join(dir, 'local-lanes.json');
    writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, enabled: true }));
    const { out } = await statusJson({ localLanes: {
      platform: 'darwin', totalBytes: () => 64 * 1024 ** 3, configPath,
      headroom: () => ({ freePercent: 80, swapGb: 0, pressureLevel: 1 }),
      endpoint: { fetch: async () => {
        throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8000'), { code: 'ECONNREFUSED' });
      } },
    }});
    expect((out['localLanes'] as Record<string, unknown>)['endpoint']).toBe('down');
  });

  it('reports localLanes held when an enabled config\'s plan backs off', async () => {
    const configPath = join(dir, 'local-lanes.json');
    writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, enabled: true }));
    const { out } = await statusJson({ localLanes: {
      platform: 'darwin', totalBytes: () => 64 * 1024 ** 3, configPath,
      headroom: () => ({ freePercent: 80, swapGb: 0, pressureLevel: 2 }),
    }});
    const lanes = out['localLanes'] as Record<string, unknown>;
    expect(lanes['state']).toBe('held');
    expect(String(lanes['reason'])).toContain('pressure');
  });

  it('reports localLanes available with the init command when no config exists on a supported machine', async () => {
    const { out } = await statusJson({ localLanes: {
      platform: 'darwin', totalBytes: () => 64 * 1024 ** 3,
      configPath: join(dir, 'absent-local-lanes.json'),
    }});
    expect(out['localLanes']).toEqual({ state: 'available', init: 'phm node lanes --init' });
  });

  it('reports localLanes disabled when a present config sets enabled:false', async () => {
    const configPath = join(dir, 'local-lanes.json');
    writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, enabled: false }));
    const { out } = await statusJson({ localLanes: {
      platform: 'darwin', totalBytes: () => 64 * 1024 ** 3, configPath,
    }});
    const lanes = out['localLanes'] as Record<string, unknown>;
    expect(lanes['state']).toBe('disabled');
    expect(String(lanes['reason'])).toContain('Enable with');
  });

  it('reports localLanes invalid when local-lanes.json does not parse', async () => {
    const configPath = join(dir, 'local-lanes.json');
    writeFileSync(configPath, 'not json');
    const { out } = await statusJson({ localLanes: { platform: 'darwin', configPath } });
    expect(out['localLanes']).toEqual({
      state: 'invalid', error: 'local-lanes.json is not valid JSON', fix: 'Run: phm node lanes',
    });
  });

  it('reports localLanes unsupported on a platform oMLX cannot run on', async () => {
    const { out } = await statusJson({ localLanes: {
      platform: 'linux', totalBytes: () => 64 * 1024 ** 3,
      configPath: join(dir, 'absent-local-lanes.json'),
    }});
    expect(out['localLanes']).toEqual({
      state: 'unsupported', reason: 'oMLX lanes run on Apple Silicon macOS only',
    });
  });

  it('reports localLanes unknown when the plan cannot verdict — never a guessed state', async () => {
    // Unreadable RAM on a supported machine with no config to consult: the
    // plan backs off telemetry-unavailable, which is not a lane state a
    // contributor could act on — unknown stays unknown.
    const { out } = await statusJson({ localLanes: {
      platform: 'darwin', totalBytes: () => 0,
      configPath: join(dir, 'absent-local-lanes.json'),
    }});
    expect(out['localLanes']).toEqual({ state: 'unknown', reason: 'Unknown physical RAM' });
  });

  it('reports localLanes:null when the lane probe itself cannot run', async () => {
    const { out } = await statusJson({ localLanes: {
      totalBytes: () => { throw new Error('no telemetry'); },
    }});
    expect(out['localLanes']).toBeNull();
  });

  it('reports a localLanes verdict from the real probe when no seam is given', async () => {
    // The default read probes this machine's $ASHLR_HOME local-lanes.json —
    // absent in the scratch home — so the verdict is 'available' on macOS
    // and 'unsupported' elsewhere; both are real states, never a guess.
    const { out } = await statusJson();
    const lanes = out['localLanes'] as { state?: string } | null;
    expect(lanes).not.toBeNull();
    expect(['advertised', 'held', 'available', 'disabled', 'invalid', 'unsupported', 'unknown'])
      .toContain(lanes!.state);
  });

  it('prints the local-model lane clause in text mode', async () => {
    const run = async (localLanes: ContributorDeps['localLanes']) => {
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
      try {
        expect(await cmdNodeContributor(['status'], { localLanes, ghAuth: () => 'ok', providerSignIn: () => ({}) })).toBe(0);
      } finally { vi.restoreAllMocks(); }
      return lines.join('\n');
    };
    const available = await run({
      platform: 'darwin', totalBytes: () => 64 * 1024 ** 3,
      configPath: join(dir, 'absent-local-lanes.json'),
    });
    expect(available).toContain('local model lanes');
    expect(available).toContain('no provider sign-in');
    expect(available).toContain('phm node lanes --init');
    const configPath = join(dir, 'local-lanes.json');
    writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, enabled: true }));
    const held = await run({
      platform: 'darwin', totalBytes: () => 64 * 1024 ** 3, configPath,
      headroom: () => ({ freePercent: 80, swapGb: 0, pressureLevel: 2 }),
    });
    expect(held).toContain('enabled but not advertised');
    expect(held).toContain('phm node lanes');
  });

  it('does not run the local-lane probe on join or leave', async () => {
    // localLanes is a status-only read: the public-session verbs never touch
    // this machine's lane plan, so a spy on the probe's first dep would
    // surface if either verb reached for it.
    const totalBytes = vi.fn(() => 64 * 1024 ** 3);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await cmdNodeContributor(['join', '--json'], { localLanes: { totalBytes } })).toBe(1);
      expect(await cmdNodeContributor(['leave', '--json'], { localLanes: { totalBytes } })).toBe(0);
      expect(totalBytes).not.toHaveBeenCalled();
    } finally { vi.restoreAllMocks(); }
  });
});
