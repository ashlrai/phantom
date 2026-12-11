import { describe, expect, it, vi, afterEach } from 'vitest';
import { compareReleaseVersions, compareVersions, planNodeSelfUpdate, versionCap, versionFromCaps } from '../src/core/drive/nodes/phm-version.js';
import { cmdNodeSelfUpdate } from '../src/cli/node-self-update.js';
import type { NodeView } from '../src/core/drive/nodes/index.js';

// planNodeSelfUpdate reads only nodeId/live/caps/slots, but the CLI dep hands
// back full NodeViews, so the fixture carries every required field. `slots`
// is the effective bound measured beats can move; `slotsBound` is the durable
// join/rejoin --slots a profile-restoring hint may print.
const node = (nodeId: string, caps: string[], slots?: number, slotsBound?: number): NodeView => ({
  nodeId, live: true, caps, owners: ['ashlr'], lanes: [], usage: null, auth: 'unknown',
  heartbeatAt: 0, expiresAt: 0,
  ...(slots === undefined ? {} : { slots }),
  ...(slotsBound === undefined ? {} : { slotsBound }),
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
  it('gates compareVersions on the release pattern so unparseable never reads equal', () => {
    // compareVersions returns 0 for input it cannot order — fine for caps it
    // validated upstream, wrong for drift verdicts. compareReleaseVersions
    // answers null instead, the gate contributor status's phm verdict needs.
    expect(compareReleaseVersions('3.30.9', '3.30.34')).toBeLessThan(0);
    expect(compareReleaseVersions('3.30.34', '3.30.34')).toBe(0);
    expect(compareReleaseVersions('3.31.0', '3.30.34')).toBeGreaterThan(0);
    for (const bad of ['not-a-version', 'v3.30.34', '3.30.34-RC1', '']) {
      expect(compareReleaseVersions(bad, '3.30.34')).toBeNull();
      expect(compareReleaseVersions('3.30.34', bad)).toBeNull();
    }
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
  it('keeps pool witness ordering in the default drift steps', () => {
    const steps = planNodeSelfUpdate([node('w1', ['phm-3.30.20'])], '3.30.34').steps.join(' ');
    expect(steps).toContain('primary and backup');
    expect(steps).toContain('worker join');
  });
  it('names this host and node join, never pool hosts, in standalone drift steps', () => {
    const plan = planNodeSelfUpdate([node('n1', ['phm-3.30.20'])], '3.30.34', 'standalone');
    expect(plan.drifted).toEqual(['n1']);
    const steps = plan.steps.join(' ');
    expect(steps).toContain('this machine');
    expect(steps).toContain('phm node join');
    expect(steps).not.toContain('primary and backup');
    expect(steps).not.toContain('worker join');
    expect(steps).not.toContain('worker host');
  });
  it('says re-join, not worker join, for unreported nodes on a standalone registry', () => {
    const steps = planNodeSelfUpdate([node('n1', ['codex'])], null, 'standalone').steps.join(' ');
    expect(steps).toContain('re-join');
    expect(steps).not.toContain('worker join');
  });
  it('names each drifted node\'s profile-restoring rejoin and the live-session leave on standalone', () => {
    // A bare `phm node join` replaces the advertised profile, so the plan must
    // hand the operator the command that keeps owners, caps and slots — and a
    // live session refuses the join until it ends.
    const plan = planNodeSelfUpdate([
      { nodeId: 'n1', live: true, session: 7, caps: ['codex', 'phm-3.30.20'], slots: 4, owners: ['ashlr', 'ops'] },
      { nodeId: 'n2', live: false, caps: ['phm-3.30.20'], owners: ['ashlr'] },
    ], '3.30.34', 'standalone',
      { rejoin: n => `phm node join --node ${n.nodeId} --owner ${(n.owners ?? []).join(',')} --caps ${n.caps.filter(c => !c.startsWith('phm-')).join(',')} --slots ${n.slots ?? '-'}` });
    expect(plan.drifted).toEqual(['n1', 'n2']);
    expect(plan.steps).toContain('  node n1 (live — end it first: `phm node leave --node n1 --session 7`): phm node join --node n1 --owner ashlr,ops --caps codex --slots 4');
    expect(plan.steps).toContain('  node n2: phm node join --node n2 --owner ashlr --caps  --slots -');
    const text = plan.steps.join('\n');
    expect(text).toContain('replaces the advertised profile');
    expect(text).not.toContain('reuses its stored profile');
  });
  it('falls back to the owner-scope skeleton when no rejoin hint is injected', () => {
    const plan = planNodeSelfUpdate([node('n1', ['phm-3.30.20'])], '3.30.34', 'standalone');
    expect(plan.steps).toContain('  node n1 (live — end its session first): phm node join --node n1 --owner <scope>');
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
  it('marks every --json reply readOnly — the plan never updates a node', async () => {
    // self-update is plan-only, so its success plan and both error envelopes
    // carry the same `readOnly` marker the sibling node read verbs stamp; a
    // --json consumer tells this report from an actionable reply without a
    // verb table, and the command name alone suggests mutation.
    const capture = async (args: string[], deps: Parameters<typeof cmdNodeSelfUpdate>[1]) => {
      const out: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
      vi.spyOn(console, 'error').mockImplementation((s: string) => { out.push(s); });
      const code = await cmdNodeSelfUpdate(args, deps);
      return { code, body: JSON.parse(out.join('\n')) as Record<string, unknown> };
    };
    const base = { localVersion: () => '3.30.34' };
    const plan = await capture(['--owner', 'ashlr', '--json'],
      { ...base, nodes: async () => [node('w2', ['phm-3.30.1'], 1)] });
    expect(plan.code).toBe(0);
    expect(plan.body['readOnly']).toBe(true);
    // --apply is refused before any node read; a registry read failure is
    // operational. Neither mutates, so both error envelopes stay readOnly.
    const refused = await capture(['--apply', '--json'], base);
    expect(refused.code).toBe(2);
    expect(refused.body['readOnly']).toBe(true);
    const failed = await capture(['--owner', 'ashlr', '--json'],
      { ...base, nodes: async () => { throw new Error('down'); } });
    expect(failed.code).toBe(1);
    expect(failed.body['readOnly']).toBe(true);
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
  it('prints standalone rejoin steps when the dep declares a local registry', async () => {
    const out: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
    vi.spyOn(console, 'error').mockImplementation((s: string) => { out.push(s); });
    const nodesFn = vi.fn(async () => [node('n1', ['phm-3.30.1'], 1)]);
    const code = await cmdNodeSelfUpdate(['--owner', 'ashlr'], { nodes: nodesFn, localVersion: () => '3.30.34', topology: 'standalone' });
    expect(code).toBe(0);
    const text = out.join('\n');
    expect(text).toContain('phm node join');
    expect(text).not.toContain('primary and backup');
    expect(text).not.toContain('worker join');
  });
  it('prints each drifted node\'s profile-restoring rejoin command on standalone', async () => {
    const out: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
    vi.spyOn(console, 'error').mockImplementation((s: string) => { out.push(s); });
    const nodesFn = vi.fn(async () => [
      { ...node('n1', ['codex', 'phm-3.30.20'], 4, 4), session: 7 },
      node('n2', ['phm-3.30.20']),
      // slots:0 is the effective bound a measured hold zeroed; the durable
      // slotsBound is what the rejoin restores — never the pinned zero.
      node('n3', ['codex', 'phm-3.30.20'], 0, 4),
      // slots:6 is only what an accepted capacity sample measured on an
      // unbounded join: no slotsBound, so the rejoin omits --slots rather
      // than pin the sample as the operator's bound.
      node('n4', ['codex', 'phm-3.30.20'], 6),
    ]);
    const code = await cmdNodeSelfUpdate(['--owner', 'ashlr'], { nodes: nodesFn, localVersion: () => '3.30.34', topology: 'standalone' });
    expect(code).toBe(0);
    const text = out.join('\n');
    // joinHintCommand restores the advertised profile — owners, caps minus the
    // version stamp join re-derives, and the durable slot bound — with the
    // standalone --watch keep-alive; the live node's leave names its session.
    expect(text).toContain('phm node join --node n1 --owner ashlr --caps codex --slots 4 --watch');
    expect(text).toContain('phm node leave --node n1 --session 7');
    expect(text).toContain('phm node join --node n3 --owner ashlr --caps codex --slots 4 --watch');
    expect(text).toContain('phm node join --node n4 --owner ashlr --caps codex --watch');
    expect(text).not.toContain('phm node join --node n4 --owner ashlr --caps codex --slots 6 --watch');
    expect(text).not.toContain('phm node join --node n3 --owner ashlr --caps codex --slots 0 --watch');
    // n2 advertises only the version stamp: no work caps or slots to restore.
    expect(text).toContain('phm node join --node n2 --owner ashlr --watch');
    expect(text).not.toContain('reuses its stored profile');
  });
  it('restores every advertised owner scope in the standalone rejoin hint', async () => {
    // The real defaultNodes path: view() scopes NodeView.owners to the queried
    // scope, so without the snapshot recovery a node joined under two scopes
    // would get a re-join naming only the queried one — silently dropping the
    // other from the advertised profile the plan claims to keep.
    const [{ DriveNodes, LocalNodesStore }, { ashlrHome }, { canonicalPath, privateDirectory }, { join: joinPath }] = await Promise.all([
      import('../src/core/drive/nodes/index.js'), import('../src/core/cloud/store.js'),
      import('../src/core/universe/artifacts.js'), import('node:path')]);
    const drive = new DriveNodes({ transaction: fn => new LocalNodesStore(privateDirectory(canonicalPath(joinPath(ashlrHome(), 'nodes')))).transaction(fn) });
    const session = drive.join('n1', { owners: ['acme', 'ops'], caps: ['codex', 'phm-3.30.20'] });
    expect(session).not.toBeNull();
    try {
      const out: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
      vi.spyOn(console, 'error').mockImplementation((s: string) => { out.push(s); });
      // No deps.nodes: defaultNodes reads the relocated standalone store, so
      // the scoped view's owner filter is the production code path under test.
      const code = await cmdNodeSelfUpdate(['--owner', 'acme', '--target', '3.30.34'], { localVersion: () => '3.30.34' });
      expect(code).toBe(0);
      const text = out.join('\n');
      expect(text).toContain('phm node join --node n1 --owner acme,ops --caps codex --watch');
      expect(text).not.toContain('--owner acme ');
    } finally {
      if (session) drive.leave(session);
    }
  });
  it('returns a fixed error when the registry cannot be read', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await cmdNodeSelfUpdate(['--owner', 'ashlr'], { nodes: async () => { throw new Error('ssh secret detail'); }, localVersion: () => '1.0.0' })).toBe(1);
  });
  describe('missing --owner names the scopes the store knows', () => {
    // No deps.nodes, so defaultNodes runs: relocated HOME holds no pool, and
    // the injected ownerScopes keeps the standalone store read hermetic.
    const runMissing = async (args: string[], scopes: string[] | null) => {
      const out: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
      vi.spyOn(console, 'error').mockImplementation((s: string) => { out.push(s); });
      const code = await cmdNodeSelfUpdate(args, { ownerScopes: () => scopes, localVersion: () => '3.30.34' });
      return { code, out: out.join('\n') };
    };
    it('names the single known scope as the runnable command in JSON and text', async () => {
      const { code, out } = await runMissing(['--json'], ['acme']);
      expect(code).toBe(2);
      const err = JSON.parse(out).error;
      expect(err.code).toBe('usage');
      expect(err.fix).toContain('phm node self-update --owner acme');
      const text = await runMissing([], ['acme']);
      expect(text.code).toBe(2);
      expect(text.out).toContain('phm node self-update --owner acme');
    });
    it('lists every known scope when several exist', async () => {
      const { out } = await runMissing(['--json'], ['acme', 'other']);
      const fix = JSON.parse(out).error.fix;
      expect(fix).toContain('acme');
      expect(fix).toContain('other');
      expect(fix).not.toContain('self-update --owner acme');
    });
    it('names the join that creates the first scope on an empty store', async () => {
      const { out } = await runMissing(['--json'], []);
      // The standalone keep-alive is `join --watch`: a bare join's session
      // dies 30 s after its last beat, so the first-run hint names it.
      expect(JSON.parse(out).error.fix).toContain('phm node join --owner <scope> --watch');
    });
    it('keeps the generic fix when the store cannot be read', async () => {
      const { out } = await runMissing(['--json'], null);
      expect(JSON.parse(out).error.fix).toContain('Add --owner <scope>');
    });
  });
});
