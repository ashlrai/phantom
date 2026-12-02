import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  NODE_STATE_CAPACITY_WARN_BYTES,
  NODE_STATE_STORE_MAX_BYTES,
  NODE_STATE_STARVED_MS,
  nodeStateBacklogItems,
} from '../src/core/improve/node-state-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';
import type { QueueJobV1 } from '../src/core/drive/nodes/queue-v1.js';
import type { NodeRecord, NodesState } from '../src/core/drive/nodes/state.js';

const NOW_MS = Date.parse('2026-12-01T12:00:00.000Z');
const NOW = new Date(NOW_MS);
const HOUR_MS = 60 * 60 * 1000;

let home: string;
let saved: Record<string, string | undefined>;
beforeEach(async () => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME };
  delete process.env.ASHLR_HOME;
  home = await mkdtemp(join(tmpdir(), 'improve-node-state-'));
  process.env.HOME = home;
});
afterEach(async () => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  await rm(home, { recursive: true, force: true });
});

const state = (over: Partial<NodesState> = {}): NodesState => ({
  version: 'drive.nodes.v1',
  sequence: 100,
  observedAt: NOW_MS,
  nodes: [],
  leader: null,
  jobs: [],
  ...over,
});

const pendingJob = (id: string, over: Partial<QueueJobV1> = {}): QueueJobV1 => ({
  id, state: 'pending', owner: 'scope-a', requires: ['gh'], enqueuedAt: NOW_MS - HOUR_MS, ...over,
});

const liveNode = (over: Partial<NodeRecord> = {}): NodeRecord => ({
  nodeId: 'node-1', session: 1, heartbeatAt: NOW_MS - 1_000, expiresAt: NOW_MS + 30_000,
  owners: ['scope-a'], caps: ['gh'], auth: 'ok', usage: 0, ...over,
});

async function writeState(dir: string, value: unknown): Promise<string> {
  await mkdir(dir, { recursive: true });
  const path = join(dir, 'nodes.json');
  await writeFile(path, typeof value === 'string' ? value : JSON.stringify(value) + '\n');
  return path;
}

const items = (path: string, repo = 'ashlrai/phantom') =>
  nodeStateBacklogItems({ repo, statePath: path, now: NOW });

describe('nodeStateBacklogItems — quiet states', () => {
  it('emits nothing when the registry file does not exist', async () => {
    const path = join(home, 'nodes', 'nodes.json');
    await mkdir(join(home, 'nodes'), { recursive: true });
    expect(await items(path)).toEqual([]);
  });

  it('emits nothing for a foreign repository', async () => {
    const path = await writeState(join(home, 'nodes'), state({
      jobs: [pendingJob('j1'), pendingJob('j2'), pendingJob('j3')],
    }));
    expect(await items(path, 'someone/else')).toEqual([]);
    expect(await items(path, 'Phantom')).toHaveLength(1); // bare fleet name still matches
  });

  it('emits nothing for a healthy empty registry', async () => {
    const path = await writeState(join(home, 'nodes'), state());
    expect(await items(path)).toEqual([]);
  });
});

describe('nodeStateBacklogItems — unroutable jobs', () => {
  it('emits one item at the recurring bar with the router fix verdicts quoted', async () => {
    const path = await writeState(join(home, 'nodes'), state({
      jobs: [pendingJob('job-a'), pendingJob('job-b'), pendingJob('job-c')],
    }));
    const got = await items(path);
    expect(got).toHaveLength(1);
    const item = got[0]!;
    expect(item.id).toMatch(/^nodestate-unroutable-[a-f0-9]{16}$/);
    expect(item.area).toBe('node-state');
    expect(item.priority).toBe(2);
    expect(item.repo).toBe('ashlrai/phantom');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.prompt).toContain('3 routable job(s) it cannot place');
    expect(item.prompt).toContain('job-a');
    expect(item.prompt).toContain('1h'); // oldest recorded wait
    // Re-emit derives the same id — dedup stays stable while the condition holds.
    expect((await items(path))[0]!.id).toBe(item.id);
  });

  it('stays quiet below the bar when waits are fresh', async () => {
    const fresh = NOW_MS - 60_000;
    const path = await writeState(join(home, 'nodes'), state({
      jobs: [pendingJob('j1', { enqueuedAt: fresh }), pendingJob('j2', { enqueuedAt: fresh })],
    }));
    expect(await items(path)).toEqual([]);
  });

  it('emits on a single job already past the starvation bar', async () => {
    const old = NOW_MS - NODE_STATE_STARVED_MS - HOUR_MS;
    const path = await writeState(join(home, 'nodes'), state({
      jobs: [pendingJob('stuck-1', { enqueuedAt: old })],
    }));
    const got = await items(path);
    expect(got).toHaveLength(1);
    expect(got[0]!.prompt).toContain('starvation bar');
    expect(got[0]!.prompt).toContain('1.0d');
  });

  it('does not count jobs a live node can route', async () => {
    const path = await writeState(join(home, 'nodes'), state({
      nodes: [liveNode()],
      jobs: [pendingJob('ok-1'), pendingJob('ok-2'), pendingJob('ok-3')],
    }));
    expect(await items(path)).toEqual([]);
  });

  it('counts expired-claim running jobs as routable evidence', async () => {
    const path = await writeState(join(home, 'nodes'), state({
      jobs: [1, 2, 3].map(i => pendingJob(`run-${i}`, {
        state: 'running', startedAt: NOW_MS - 2 * HOUR_MS,
        claim: { nodeId: 'node-9', session: 9, jobId: `run-${i}`, token: i, leaderToken: 1, expiresAt: NOW_MS - 1_000 },
      })),
    }));
    const got = await items(path);
    expect(got).toHaveLength(1);
    expect(got[0]!.prompt).toContain('running under a lapsed claim');
  });

  it('reports pre-enqueuedAt jobs as unknown age, never zero', async () => {
    const unstamped = [pendingJob('j1'), pendingJob('j2'), pendingJob('j3')]
      .map(j => { const { enqueuedAt: _drop, ...rest } = j; return rest; });
    const path = await writeState(join(home, 'nodes'), state({ jobs: unstamped }));
    const got = await items(path);
    expect(got).toHaveLength(1);
    expect(got[0]!.prompt).toContain('age unknown, never zero');
  });
});

describe('nodeStateBacklogItems — capacity pressure', () => {
  it('emits the warn item at the warn band with state counts', async () => {
    const pad = 'x'.repeat(NODE_STATE_CAPACITY_WARN_BYTES);
    const path = await writeState(join(home, 'nodes'), JSON.stringify({
      ...state({ jobs: [pendingJob('j1'), pendingJob('j2'), pendingJob('j3')] }), _pad: pad,
    }) + '\n');
    const got = await items(path);
    const cap = got.find(i => i.id.startsWith('nodestate-capacity-'));
    expect(cap).toBeDefined();
    expect(cap!.priority).toBe(2);
    expect(cap!.title).toContain('halfway to the store');
    expect(cap!.prompt).toContain('never removed');
    expect(cap!.prompt).toContain('3 job record(s)');
    // The unroutable condition still folds beside the capacity item.
    expect(got.some(i => i.id.startsWith('nodestate-unroutable-'))).toBe(true);
  });

  it('emits the exceeded item past the bound without parsing', async () => {
    const path = await writeState(join(home, 'nodes'), 'not-json-' + 'x'.repeat(NODE_STATE_STORE_MAX_BYTES));
    const got = await items(path);
    expect(got).toHaveLength(1);
    expect(got[0]!.id).toMatch(/^nodestate-capacity-[a-f0-9]{16}$/);
    expect(got[0]!.priority).toBe(1);
    expect(got[0]!.prompt).toContain('past');
    expect(got[0]!.prompt).toContain('unprovable');
  });
});

describe('nodeStateBacklogItems — corrupt state', () => {
  it('emits the corrupt item on invalid JSON', async () => {
    const path = await writeState(join(home, 'nodes'), '{"version":"drive.nodes.v1",');
    const got = await items(path);
    expect(got).toHaveLength(1);
    expect(got[0]!.id).toMatch(/^nodestate-corrupt-[a-f0-9]{16}$/);
    expect(got[0]!.priority).toBe(1);
    expect(got[0]!.prompt).toContain('cannot be served');
  });

  it('emits the corrupt item on JSON that fails parseState', async () => {
    const path = await writeState(join(home, 'nodes'), { version: 'other.v9', sequence: -1, observedAt: 'x', nodes: {}, jobs: 'no' });
    const got = await items(path);
    expect(got).toHaveLength(1);
    expect(got[0]!.id).toMatch(/^nodestate-corrupt-[a-f0-9]{16}$/);
    expect(got[0]!.prompt).toContain('drive.nodes.v1 validation');
  });

  it('emits the corrupt item when the path is not a plain file', async () => {
    const dir = join(home, 'nodes');
    await mkdir(dir, { recursive: true });
    await mkdir(join(dir, 'nodes.json'), { recursive: true });
    const got = await items(join(dir, 'nodes.json'));
    expect(got).toHaveLength(1);
    expect(got[0]!.id).toMatch(/^nodestate-corrupt-/);
  });

  it('still reports capacity pressure beside a corrupt file in the warn band', async () => {
    const path = await writeState(join(home, 'nodes'), '{"version":"drive.nodes.v1",' + 'x'.repeat(NODE_STATE_CAPACITY_WARN_BYTES));
    const got = await items(path);
    expect(got).toHaveLength(2);
    expect(got.some(i => i.id.startsWith('nodestate-corrupt-'))).toBe(true);
    const cap = got.find(i => i.id.startsWith('nodestate-capacity-'));
    expect(cap).toBeDefined();
    expect(cap!.priority).toBe(2);
    expect(cap!.prompt).toContain('could not be parsed');
  });
});

describe('nodeStateBacklogItems — bounds and integration', () => {
  it('honors the item limit', async () => {
    const pad = 'x'.repeat(NODE_STATE_CAPACITY_WARN_BYTES);
    const path = await writeState(join(home, 'nodes'), JSON.stringify({
      ...state({ jobs: [pendingJob('j1'), pendingJob('j2'), pendingJob('j3')] }), _pad: pad,
    }) + '\n');
    expect(await nodeStateBacklogItems({ repo: 'ashlrai/phantom', statePath: path, now: NOW, limit: 1 })).toHaveLength(1);
    expect(await nodeStateBacklogItems({ repo: 'another-owner/phantom', statePath: path, now: NOW })).toEqual([]);
  });

  it('resolves the default path under ashlrHome and folds through discoverBacklog', async () => {
    process.env.ASHLR_HOME = join(home, '.ashlr');
    const dir = join(home, '.ashlr', 'nodes');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'nodes.json'), JSON.stringify(state({
      jobs: [pendingJob('job-a'), pendingJob('job-b'), pendingJob('job-c')],
    })) + '\n');
    const got = await nodeStateBacklogItems({ repo: 'ashlrai/phantom', now: NOW });
    expect(got).toHaveLength(1);
    expect(got[0]!.id).toMatch(/^nodestate-unroutable-/);

    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const res = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    const mine = res.items.filter(i => i.id.startsWith('nodestate-'));
    expect(mine).toHaveLength(1);
    expect(res.items.every(i => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(mine)).toBe(1);
    expect(appendUserBacklogItems(mine)).toBe(0); // same stable id — dedup holds
    expect(readUserBacklogItems().filter(i => i.id.startsWith('nodestate-'))).toHaveLength(1);
  });
});
