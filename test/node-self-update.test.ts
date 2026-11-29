import { describe, expect, it, vi, afterEach } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compareVersions, planNodeSelfUpdate, versionCap, versionFromCaps } from '../src/core/drive/nodes/phm-version.js';
import { cmdNodeSelfUpdate } from '../src/cli/node-self-update.js';
import type { NodeView } from '../src/core/drive/nodes/index.js';

// planNodeSelfUpdate reads only nodeId/live/caps/slots, but the CLI dep hands
// back full NodeViews, so the fixture carries every required field.
const node = (nodeId: string, caps: string[], slots?: number): NodeView => ({
  nodeId, live: true, caps, owners: ['ashlr'], lanes: [], usage: null, auth: 'unknown',
  heartbeatAt: 0, expiresAt: 0, ...(slots === undefined ? {} : { slots }),
});

describe('node phm version reporting and drift plan', () => {
  it('round-trips a version through a valid capability and rejects junk', () => {
    expect(versionCap('3.30.34')).toBe('phm-3.30.34');
    expect(versionFromCaps(['codex', 'phm-3.30.34'])).toBe('3.30.34');
    for (const bad of [null, 'unknown', '3.30', '3.30.34+build', '../x']) expect(versionCap(bad)).toBeNull();
    expect(versionFromCaps(['codex', 'phm-latest', 'phm-'])).toBeNull();
  });
  it('compares numerically, not lexically', () => {
    expect(compareVersions('3.30.9', '3.30.34')).toBeLessThan(0);
    expect(compareVersions('3.31.0', '3.30.34')).toBeGreaterThan(0);
    expect(compareVersions('3.30.34', '3.30.34')).toBe(0);
  });
  it('flags behind and unreported nodes and keeps current/ahead out of the drift list', () => {
    const plan = planNodeSelfUpdate([
      node('muse', ['codex', 'phm-3.30.34'], 4), node('w2', ['codex', 'phm-3.30.20'], 1), node('w3', ['codex']), node('w4', ['phm-3.31.0']),
    ], '3.30.34');
    expect(plan.nodes.map(n => n.status)).toEqual(['current', 'behind', 'unreported', 'ahead']);
    expect(plan.drifted).toEqual(['w2', 'w3']);
    expect(plan).toMatchObject({ dryRun: true, executable: false });
  });
  it('reports drift unmeasured, never no-drift, for an empty pool', () => {
    const plan = planNodeSelfUpdate([], '3.30.34');
    expect(plan.nodes).toEqual([]);
    expect(plan.drifted).toEqual([]);
    const steps = plan.steps.join(' ');
    expect(steps).toContain('unmeasured');
    expect(steps).toContain('phm node join');
    expect(steps).not.toContain('matches the target');
  });
  it('reports no drift for a matching pool', () => {
    expect(planNodeSelfUpdate([node('a', ['phm-3.30.34'])], '3.30.34').steps).toEqual(['No drift: every reporting node matches the target.']);
  });
  it('reads reported versions unknown, never current, when no target can be judged', () => {
    const plan = planNodeSelfUpdate([
      node('w1', ['codex', 'phm-3.30.1'], 4), node('w2', ['codex']), node('w3', ['phm-3.30.34']),
    ], null);
    expect(plan.nodes.map(n => n.status)).toEqual(['unknown', 'unreported', 'unknown']);
    expect(plan.drifted).toEqual(['w2']);
    const steps = plan.steps.join(' ');
    expect(steps).toContain('--target');
    expect(steps).not.toContain('matches the target');
    expect(planNodeSelfUpdate([node('a', ['phm-3.30.34'])], null).steps.join(' ')).not.toContain('No drift');
  });
  it('treats a target compareVersions cannot order as unjudgeable, not equal', () => {
    for (const target of ['not-a-version', '3.30.34-RC1']) {
      const plan = planNodeSelfUpdate([node('w1', ['phm-3.30.34'])], target);
      expect(plan.nodes[0]!.status).toBe('unknown');
      expect(plan.steps.join(' ')).toContain('not a comparable release version');
    }
  });
});

describe('phm node self-update', () => {
  afterEach(() => vi.restoreAllMocks());
  const run = async (args: string[], nodes = [node('w2', ['phm-3.30.1'], 1)]) => {
    const out: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
    vi.spyOn(console, 'error').mockImplementation((s: string) => { out.push(s); });
    const nodesFn = vi.fn(async () => nodes);
    const code = await cmdNodeSelfUpdate(args, { nodes: nodesFn, localVersion: () => '3.30.34' });
    return { code, out: out.join('\n'), nodesFn };
  };
  it('prints a JSON plan against the local version by default', async () => {
    const { code, out, nodesFn } = await run(['--owner', 'ashlr', '--json']);
    expect(code).toBe(0);
    expect(nodesFn).toHaveBeenCalledWith('ashlr');
    expect(JSON.parse(out)).toMatchObject({ target: '3.30.34', drifted: ['w2'], executable: false });
  });
  it('refuses any flag that could apply an update, and bad values, before reading nodes', async () => {
    for (const args of [['--apply'], ['--owner'], ['--target', 'latest'], ['--owner', 'a b'], ['--owner=a', '--owner=b']]) {
      const { code, nodesFn } = await run(args);
      expect(code).toBe(2);
      expect(nodesFn).not.toHaveBeenCalled();
    }
  });
  it('reports unknown drift, not current, when the local version is undeterminable', async () => {
    const out: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
    const nodesFn = vi.fn(async () => [node('w1', ['phm-3.30.1'], 1), node('w2', ['codex'])]);
    const code = await cmdNodeSelfUpdate(['--owner', 'ashlr', '--json'], { nodes: nodesFn, localVersion: () => null });
    expect(code).toBe(0);
    const plan = JSON.parse(out.join('\n'));
    expect(plan.target).toBeNull();
    expect(plan.nodes.map((n: { status: string }) => n.status)).toEqual(['unknown', 'unreported']);
    expect(plan.drifted).toEqual(['w2']);
    expect(plan.steps.join(' ')).not.toContain('matches the target');
  });
  it('tells a first-run scope drift is unmeasured and names the join, in text and JSON', async () => {
    const { code, out } = await run(['--owner', 'ashlr'], []);
    expect(code).toBe(0);
    expect(out).toContain('unmeasured');
    expect(out).toContain('phm node join --owner <scope> --watch');
    expect(out).not.toContain('matches the target');
    const { code: jsonCode, out: jsonOut } = await run(['--owner', 'ashlr', '--json'], []);
    expect(jsonCode).toBe(0);
    const plan = JSON.parse(jsonOut);
    expect(plan.nodes).toEqual([]);
    expect(plan.drifted).toEqual([]);
    expect(plan.steps.join(' ')).toContain('unmeasured');
  });
  it('prints the advertised slot bound in text mode: a number, or unbounded — never the empty-list dash', async () => {
    const out: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
    vi.spyOn(console, 'error').mockImplementation((s: string) => { out.push(s); });
    const nodesFn = vi.fn(async () => [
      node('bounded', ['phm-3.30.34'], 4), node('open', ['phm-3.30.34']),
    ]);
    const code = await cmdNodeSelfUpdate(['--owner', 'ashlr'], { nodes: nodesFn, localVersion: () => '3.30.34' });
    expect(code).toBe(0);
    const lines = out.join('\n').split('\n');
    expect(lines.some(l => l.includes('node bounded live') && l.includes('slots=4'))).toBe(true);
    // An absent bound is legacy unbounded routing, the same word `phm node
    // status` prints — not '-' (which reads as an empty list / held node).
    expect(lines.some(l => l.includes('node open live') && l.includes('slots=unbounded'))).toBe(true);
    expect(lines.some(l => l.includes('slots=-'))).toBe(false);
  });
  it('returns a fixed error when the registry cannot be read', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await cmdNodeSelfUpdate(['--owner', 'ashlr'], { nodes: async () => { throw new Error('ssh secret detail'); }, localVersion: () => '1.0.0' })).toBe(1);
  });

  // The real defaultNodes path (no injected nodes dep): a standalone registry
  // that already knows owner scopes names them in the missing-flag error, the
  // same "this store knows" hint the scoped node verbs print.
  const withHome = async (fn: (home: string) => Promise<void>) => {
    const home = mkdtempSync(join(tmpdir(), 'phm-self-update-'));
    const prev = process.env['ASHLR_HOME'];
    process.env['ASHLR_HOME'] = home;
    try { await fn(home); } finally {
      if (prev === undefined) delete process.env['ASHLR_HOME']; else process.env['ASHLR_HOME'] = prev;
      rmSync(home, { recursive: true, force: true });
    }
  };
  const realNodesStore = async () => {
    const [{ DriveNodes, LocalNodesStore }, { ashlrHome }, { canonicalPath, privateDirectory }] = await Promise.all([
      import('../src/core/drive/nodes/index.js'), import('../src/core/cloud/store.js'), import('../src/core/universe/artifacts.js')]);
    return new DriveNodes({ transaction: fn =>
      new LocalNodesStore(privateDirectory(canonicalPath(join(ashlrHome(), 'nodes')))).transaction(fn) });
  };
  const capture = async (args: string[]) => {
    const out: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
    vi.spyOn(console, 'error').mockImplementation((s: string) => { out.push(s); });
    const code = await cmdNodeSelfUpdate(args, { localVersion: () => '3.30.34' });
    return { code, body: JSON.parse(out.join('\n')) as { error?: { code?: string; message?: string } } };
  };

  it('names the scopes a standalone registry knows when --owner is missing', async () => {
    await withHome(async () => {
      const drive = await realNodesStore();
      drive.join('node-a', { owners: ['acme', 'personal'], caps: ['codex'] });
      drive.join('node-b', { owners: ['acme'], caps: ['claude'] });
      const { code, body } = await capture(['--json']);
      expect(code).toBe(2);
      expect(body.error?.code).toBe('usage');
      expect(body.error?.message).toContain('this store knows: acme, personal');
    });
  });

  it('keeps the bare flag error and creates no store on a machine that never joined', async () => {
    await withHome(async home => {
      const { code, body } = await capture(['--json']);
      expect(code).toBe(2);
      expect(body.error?.message).toBe('--owner is required without a configured node pool');
      expect(body.error?.message).not.toContain('this store knows');
      // Scope discovery must not materialize the registry just to read it.
      expect(existsSync(join(home, 'nodes'))).toBe(false);
    });
  });
});
