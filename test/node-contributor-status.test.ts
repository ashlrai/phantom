/**
 * `phm node contributor status` reports this machine's local-registry nodes —
 * the real LocalNodesStore read behind $ASHLR_HOME, with no fs mocks: a joined
 * node is named with its owners, lanes and session state; a never-joined
 * machine answers [] without creating the store; a pool config or a corrupt
 * store answers null (unknown stays unknown). `enrolled` stays false — a
 * local node is compute contributed, not a contributor-fleet session.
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
    const code = await cmdNodeContributor(['status', '--json'], deps);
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
      expect(await cmdNodeContributor(['status'], { cliBinaryDeps: { executable: () => false } })).toBe(0);
    } finally { vi.restoreAllMocks(); }
    expect(lines.join('\n')).toContain('unverified-caps=aider');
  });

  it('names the local-registry nodes in text mode', async () => {
    new DriveNodes(new LocalNodesStore(nodesDir()))
      .join('mini-8gb', { owners: ['mason'], caps: ['build'] });
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      expect(await cmdNodeContributor(['status'])).toBe(0);
    } finally { vi.restoreAllMocks(); }
    const body = lines.join('\n');
    expect(body).toContain('enrolled:false');
    expect(body).toContain('mini-8gb');
    expect(body).toContain('owner mason');
    expect(body).toContain('session');
    expect(body).toContain('live');
  });
});
