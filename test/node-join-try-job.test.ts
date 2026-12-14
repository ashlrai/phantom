/**
 * `phm node join` hands a first-run node the proof that it takes work.
 * `routedJobs` names real work already routed to the just-joined node, but
 * its absence — the common first run on an empty scope, or work the new caps
 * fence out — used to end the reply at "stay live", with the
 * enqueue→plan→pull loop living only in docs/add-a-computer.md. An agent
 * driving --json had to fetch the doc to discover it. The reply now carries
 * `tryJob` — `owner` plus the same loop with this join's scope and session
 * filled in — whenever routedJobs is absent, and text mode prints the three
 * commands. The two fields never appear together: real work already names
 * its pull. The enqueue keeps a <jobId> placeholder because job ids are
 * single-use and operator-chosen, and `owner` names the first joined scope —
 * every joined scope is equally valid for the bare job the loop enqueues.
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

describe('standalone join tryJob', () => {
  it('hands an empty-scope join the enqueue→plan→pull loop with its scope and session filled in', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join',
        ['--node', 'laptop', '--owner', 'acme', '--caps', 'build', '--json'],
        { store, phmVersion: () => '9.9.9' });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out).toMatchObject({ command: 'join', nodeId: 'laptop' });
      expect(out).not.toHaveProperty('routedJobs');
      expect(out.tryJob).toEqual({
        owner: 'acme',
        enqueue: 'phm node enqueue --job <jobId> --owner acme --json',
        plan: 'phm node plan --owner acme',
        pull: `phm node pull --node laptop --session ${out.session}`,
      });
    } finally { vi.restoreAllMocks(); }
  });

  it('prints the three commands in text mode', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join',
        ['--node', 'laptop', '--owner', 'acme', '--caps', 'build'],
        { store, phmVersion: () => '9.9.9' });
      expect(code).toBe(0);
      const text = lines.at(-1)!;
      expect(text).toContain('Prove the loop end to end');
      expect(text).toContain('phm node enqueue --job <jobId> --owner acme --json');
      expect(text).toContain('phm node plan --owner acme');
      expect(text).toContain('phm node pull --node laptop --session');
    } finally { vi.restoreAllMocks(); }
  });

  it('stays off while routedJobs counts real work — the pull line already names the next step', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      seed(store, [['j1', 'acme']]);
      const code = await cmdNodeFleet('join',
        ['--node', 'laptop', '--owner', 'acme', '--caps', 'build', '--json'],
        { store, phmVersion: () => '9.9.9' });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out.routedJobs).toBe(1);
      expect(out).not.toHaveProperty('tryJob');
    } finally { vi.restoreAllMocks(); }
  });

  it('still hands the loop over when scoped work is fenced — a bare job carries no fence', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      // j1 requires 'deploy', a cap the join does not advertise: it fences,
      // so routedJobs stays absent while fenced names it — and tryJob still
      // offers the unfenced bare job that proves the loop.
      seed(store, [['j1', 'acme', 'deploy']]);
      const code = await cmdNodeFleet('join',
        ['--node', 'laptop', '--owner', 'acme', '--caps', 'build', '--json'],
        { store, phmVersion: () => '9.9.9' });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out).not.toHaveProperty('routedJobs');
      expect(out.fenced).toMatchObject({ jobs: 1 });
      expect(out.tryJob.owner).toBe('acme');
    } finally { vi.restoreAllMocks(); }
  });

  it('names the first joined owner scope on a multi-owner join', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join',
        ['--node', 'laptop', '--owner', 'acme,other', '--caps', 'build', '--json'],
        { store, phmVersion: () => '9.9.9' });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out.owners).toEqual(['acme', 'other']);
      expect(out.tryJob.owner).toBe('acme');
      expect(out.tryJob.enqueue).toContain('--owner acme');
    } finally { vi.restoreAllMocks(); }
  });
});
