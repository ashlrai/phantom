/**
 * `phm node join` names the work already waiting for it. A join into an owner
 * scope that already holds routable jobs used to stop at "keep the session
 * live" and leave a first-run node to discover `phm node plan` itself. The
 * reply now counts the jobs the router assigns to the just-joined node — the
 * same planRoutes read `phm node pull` makes, so the number is exactly what
 * successive pulls can hand out — as `routedJobs` under `--json` and a
 * plain-words line naming the pull command in text mode. The count is scoped
 * by the router's owner fence: a job in an owner the node did not join can
 * never route to it, and a job whose required caps the node does not
 * advertise routes nowhere near it, so neither inflates the number. An empty
 * scope or an unplannable route leaves the field absent — never a guessed 0.
 */
import { describe, expect, it, vi } from 'vitest';
import { DriveNodes, type NodesState, type NodesStore } from '../src/core/drive/nodes/index.js';
import { executeNodeFleet } from '../src/core/drive/nodes/commands.js';
import { emptyState } from '../src/core/drive/nodes/state.js';
import { cmdNodeFleet } from '../src/cli/node-fleet.js';

class MemoryStore implements NodesStore {
  state = emptyState();
  transaction<T>(fn: (state: NodesState) => T): T {
    const draft = structuredClone(this.state);
    const result = fn(draft);
    this.state = draft;
    return structuredClone(result);
  }
}

function capture() {
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
  vi.spyOn(console, 'error').mockImplementation((line: unknown) => { lines.push(String(line)); });
  return lines;
}

/** Seed jobs through the same DriveNodes verbs a real enqueue runs, sharing
 * the store the standalone join then reads. */
function seed(store: MemoryStore, jobs: [string, string, string?][]): DriveNodes {
  const nodes = new DriveNodes(store);
  for (const [job, owner, requires] of jobs) {
    executeNodeFleet('enqueue', ['--job', job, '--owner', owner,
      ...(requires === undefined ? [] : ['--requires', requires])], nodes);
  }
  return nodes;
}

describe('standalone join routedJobs', () => {
  it('counts the routable jobs the router assigns to the just-joined node', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      seed(store, [['j1', 'acme', 'build'], ['j2', 'acme']]);
      const code = await cmdNodeFleet('join',
        ['--node', 'laptop', '--owner', 'acme', '--caps', 'build', '--json'],
        { store, phmVersion: () => '9.9.9' });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out).toMatchObject({ command: 'join', nodeId: 'laptop', routedJobs: 2 });
      // The count is the router's assignment, not a queue-size guess: both
      // jobs route to laptop because it is the only live node in 'acme'.
      expect(store.state.jobs.filter(j => j.owner === 'acme')).toHaveLength(2);
    } finally { vi.restoreAllMocks(); }
  });

  it('prints the count and the pull command in text mode', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      seed(store, [['j1', 'acme', 'build'], ['j2', 'acme']]);
      const code = await cmdNodeFleet('join',
        ['--node', 'laptop', '--owner', 'acme', '--caps', 'build'],
        { store, phmVersion: () => '9.9.9' });
      expect(code).toBe(0);
      const text = lines.at(-1)!;
      expect(text).toContain('2 jobs route to this node');
      expect(text).toContain('phm node pull --node laptop --session');
    } finally { vi.restoreAllMocks(); }
  });

  it('says "1 job routes" for a single routed job', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      seed(store, [['j1', 'acme']]);
      expect(await cmdNodeFleet('join',
        ['--node', 'laptop', '--owner', 'acme', '--caps', 'build'],
        { store, phmVersion: () => '9.9.9' })).toBe(0);
      expect(lines.at(-1)!).toContain('1 job routes to this node');
    } finally { vi.restoreAllMocks(); }
  });

  it('leaves routedJobs absent on an empty scope and on work the node cannot take', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      // j1 requires 'deploy', a cap the join does not advertise: it routes to
      // nobody, so it must not count toward this node's routed work.
      seed(store, [['j1', 'acme', 'deploy']]);
      const code = await cmdNodeFleet('join',
        ['--node', 'laptop', '--owner', 'acme', '--caps', 'build', '--json'],
        { store, phmVersion: () => '9.9.9' });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out).not.toHaveProperty('routedJobs');
    } finally { vi.restoreAllMocks(); }
  });

  it('does not count jobs in an owner scope the node did not join', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      // j1 is in 'acme' (the joined scope) and routes to laptop; j2 is in
      // 'other', which laptop never joined, so the owner fence keeps it off
      // this node even though laptop advertises the cap it needs.
      seed(store, [['j1', 'acme', 'build'], ['j2', 'other', 'build']]);
      const code = await cmdNodeFleet('join',
        ['--node', 'laptop', '--owner', 'acme', '--caps', 'build', '--json'],
        { store, phmVersion: () => '9.9.9' });
      expect(code).toBe(0);
      expect(JSON.parse(lines.at(-1)!)).toMatchObject({ routedJobs: 1 });
    } finally { vi.restoreAllMocks(); }
  });

  it('keeps the bare join reply when nothing is queued in the scope', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join',
        ['--node', 'laptop', '--owner', 'acme', '--caps', 'build'],
        { store, phmVersion: () => '9.9.9' });
      expect(code).toBe(0);
      const text = lines.at(-1)!;
      expect(text).toContain('Joined laptop as session');
      expect(text).not.toContain('route to this node');
      expect(text).not.toContain('routes to this node');
      // The only pull an empty scope prints is tryJob's proof loop — a job
      // the node enqueues itself, never routed work; that contract lives in
      // node-join-try-job.test.ts.
    } finally { vi.restoreAllMocks(); }
  });
});
