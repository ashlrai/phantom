/** `phm nodes dispatch`: thin argv parsing over the tested dispatchNodeJob decision. Fake view, queue, adapter and runs dir; nothing real is touched. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cmdNodes } from '../src/cli/nodes.js';
import { buildNodesPlan } from '../src/core/fleet/nodes-plan.js';
import { readNodesView, type NodesViewDeps } from '../src/core/fleet/nodes-view.js';
import type { NodeDispatchAdapter, NodeProbe } from '../src/core/fleet/nodes-dispatch.js';
import type { QueueOrderV1 } from '../src/core/queue/order-types.js';

const now = Date.parse('2026-11-17T12:00:00Z');
const view: NodesViewDeps = {
  peers: { now: () => new Date(now), homeDir: () => '/fake', exec: () => JSON.stringify({ BackendState: 'Running', Self: { HostName: 'local-fake' }, Peer: { x: { HostName: 'remote-fake', OS: 'macOS', Online: true } } }) },
  readRegistry: () => ({ source: 'pool-witness', selfNode: 'local-fake', pool: { owner: 'acme', primary: 'primary-mac', backup: 'backup-mac' }, state: { version: 'drive.nodes.v1', sequence: 1, observedAt: now, leader: null, jobs: [], nodes: [{ nodeId: 'remote-fake', session: 1, heartbeatAt: now, expiresAt: now + 30000, caps: ['codex', 'pack:codex-file'], slots: 1 }] } }),
  localStats: () => { throw new Error('no sample'); }, hostName: () => 'local-fake', timeZone: 'UTC',
};
const queue: QueueOrderV1 = { schema: 'queue.order.v1', version: 1, generatedAt: '', count: 1, parked: 0, lanes: ['codex'], jobs: [{ position: 1, id: 'RQ-REVIEW-job-one', repo: 'fake', lane: 'codex', tier: 'work', ageSeconds: 1, family: null, supersededBy: null, market: null }] };
const plan = () => buildNodesPlan(readNodesView(view), queue);
const ok: NodeProbe = { reachable: true, cliInstalled: true, signedIn: true };

let runs: string;
beforeEach(() => { runs = mkdtempSync(join(tmpdir(), 'nodes-dispatch-cli-')); });
afterEach(() => { rmSync(runs, { recursive: true, force: true }); vi.restoreAllMocks(); });

function fake(probe: NodeProbe = ok) {
  return { probe: vi.fn(async () => probe), start: vi.fn(async () => ({ started: true, why: '' })) };
}
/** cmdNodes' 6th seam carries the dispatch deps; self defaults to the view's own name and a missing adapter is the plan-only one. */
function run(args: string[], adapter?: NodeDispatchAdapter) {
  const out = vi.spyOn(console, 'log').mockImplementation(() => {});
  const err = vi.spyOn(console, 'error').mockImplementation(() => {});
  return cmdNodes(args, view, undefined, undefined, {}, {
    adapter, runsDir: runs, readPlan: async () => plan(),
  }).then(code => ({ code, out: String(out.mock.calls[0]?.[0] ?? ''), err: String(err.mock.calls[0]?.[0] ?? '') }));
}

describe('phm nodes dispatch', () => {
  it('--json reports the dispatch schema and a dry-run verdict from the plan-only adapter', async () => {
    const { code, out } = await run(['dispatch', 'RQ-REVIEW-job-one', '--node', 'remote-fake', '--json']);
    expect(code).toBe(0);
    const result = JSON.parse(out);
    expect(result).toMatchObject({ schema: 'phantom.nodes-dispatch.v1', job: 'RQ-REVIEW-job-one', node: 'remote-fake', lane: 'codex', outcome: 'dry-run', accepted: false });
    expect(result.steps.length).toBeGreaterThan(0);
  });

  it('starts once when the adapter probe fully passes and --dry-run is absent', async () => {
    const adapter = fake(ok);
    const { code, out } = await run(['dispatch', 'RQ-REVIEW-job-one', '--node', 'remote-fake', '--json'], adapter);
    expect(code).toBe(0);
    expect(JSON.parse(out)).toMatchObject({ outcome: 'started', accepted: true });
    expect(adapter.probe).toHaveBeenCalledWith('remote-fake', 'codex');
    expect(adapter.start).toHaveBeenCalledOnce();
    expect(adapter.start).toHaveBeenCalledWith({ job: 'RQ-REVIEW-job-one', node: 'remote-fake', lane: 'codex', branch: 'codex-bridge/RQ-REVIEW-job-one' });
  });

  it('--dry-run never calls start even when the probe passes', async () => {
    const adapter = fake(ok);
    const { code, out } = await run(['dispatch', 'RQ-REVIEW-job-one', '--node', 'remote-fake', '--dry-run', '--json'], adapter);
    expect(code).toBe(0);
    expect(JSON.parse(out).outcome).toBe('dry-run');
    expect(adapter.start).not.toHaveBeenCalled();
  });

  it('refuses this computer, an unknown computer and an unassignable job with exit 1', async () => {
    const adapter = fake(ok);
    expect((await run(['dispatch', 'RQ-REVIEW-job-one', '--node', 'local-fake'], adapter)).code).toBe(1);
    expect((await run(['dispatch', 'RQ-REVIEW-job-one', '--node', 'nope'], adapter)).code).toBe(1);
    expect((await run(['dispatch', 'missing-job', '--node', 'remote-fake'], adapter)).code).toBe(1);
    expect(adapter.start).not.toHaveBeenCalled();
  });

  it('the kill switch file refuses before any plan read', async () => {
    mkdirSync(join(runs, 'queue'), { recursive: true });
    writeFileSync(join(runs, 'queue', 'nodes-dispatch.off'), '');
    const readPlan = vi.fn(async () => plan());
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    const code = await cmdNodes(['dispatch', 'RQ-REVIEW-job-one', '--node', 'remote-fake', '--json'], view, undefined, undefined, {},
      { adapter: fake(ok), runsDir: runs, readPlan });
    expect(code).toBe(1);
    expect(JSON.parse(String(out.mock.calls[0]![0])).outcome).toBe('refused');
    expect(readPlan).not.toHaveBeenCalled();
  });

  it('human output prints the outcome, the reason and the would-run steps', async () => {
    const { code, out } = await run(['dispatch', 'RQ-REVIEW-job-one', '--node', 'remote-fake']);
    expect(code).toBe(0);
    expect(out).toContain('RQ-REVIEW-job-one -> remote-fake (codex lane): dry-run.');
    expect(out).toContain('Would run:');
    expect(out).toContain('codex-bridge/RQ-REVIEW-job-one');
  });

  it('accepts --node=<name> and flags in any order', async () => {
    const { code, out } = await run(['dispatch', '--json', '--node=remote-fake', 'RQ-REVIEW-job-one'], fake());
    expect(code).toBe(0);
    expect(JSON.parse(out).node).toBe('remote-fake');
  });

  it('usage errors exit 2: missing job, missing --node, extra positional, unknown flag', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const adapter = fake(ok);
    expect((await run(['dispatch'], adapter)).code).toBe(2);
    expect((await run(['dispatch', 'RQ-REVIEW-job-one'], adapter)).code).toBe(2);
    expect((await run(['dispatch', '--node', 'remote-fake'], adapter)).code).toBe(2);
    expect((await run(['dispatch', 'RQ-REVIEW-job-one', 'extra', '--node', 'remote-fake'], adapter)).code).toBe(2);
    expect((await run(['dispatch', 'RQ-REVIEW-job-one', '--node', 'remote-fake', '--bogus'], adapter)).code).toBe(2);
    expect((await run(['dispatch', 'RQ-REVIEW-job-one', '--node'], adapter)).code).toBe(2);
    expect(adapter.probe).not.toHaveBeenCalled();
  });

  it('--help prints usage and exits 0 without touching the plan', async () => {
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    const readPlan = vi.fn(async () => plan());
    const code = await cmdNodes(['dispatch', '--help'], view, undefined, undefined, {},
      { adapter: fake(ok), runsDir: runs, readPlan });
    expect(code).toBe(0);
    expect(String(out.mock.calls[0]![0])).toContain('phm nodes dispatch <job-id> --node <name>');
    expect(readPlan).not.toHaveBeenCalled();
  });
});
