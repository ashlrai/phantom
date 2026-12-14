/**
 * `phm node plan` names the pull command for the work it routes, and the
 * `phm node enqueue` reply's `route` carries the same field — the first
 * enqueue is where a producer learns who takes the job, so it names the
 * claim too rather than sending them back to `plan`. status/list nodes and
 * contributor localNodes already carry `pull` per record, but neither
 * surface has a nodes array to read it from — so each routed assignment
 * carries the `phm node pull --node <id> --session <n>` claim command
 * itself, the same unscoped planRoutes read pull runs. The session comes
 * from the live record the assignment named, so the field is present
 * exactly when the command returns work rather than an empty answer; an
 * unrouted assignment (nodeId null) and a node whose live session cannot be
 * proven keep the bare route. Text mode renders the same field once per
 * node on plan — the command is node-scoped, not job-scoped — matching the
 * ` — pull:` clause status prints, and inline on the single enqueue route.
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

/** Seed jobs through the same DriveNodes verb a real enqueue runs, sharing
 * the store the join and plan then read. */
function seed(store: MemoryStore, jobs: [string, string, string?][]): DriveNodes {
  const nodes = new DriveNodes(store);
  for (const [job, owner, requires] of jobs) {
    executeNodeFleet('enqueue', ['--job', job, '--owner', owner,
      ...(requires === undefined ? [] : ['--requires', requires])], nodes);
  }
  return nodes;
}

/** Join laptop into 'acme' and return its session. Reads the join's own
 * --json line off the already-active capture — each test captures once and
 * reads `lines.at(-1)` for whichever reply it last ran. */
async function join(lines: string[], store: MemoryStore): Promise<number> {
  const code = await cmdNodeFleet('join',
    ['--node', 'laptop', '--owner', 'acme', '--caps', 'build', '--json'],
    { store, phmVersion: () => '9.9.9' });
  expect(code).toBe(0);
  return JSON.parse(lines.at(-1)!).session as number;
}

describe('phm node plan pull field', () => {
  it('carries the claim command on each routed route under --json', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      seed(store, [['j1', 'acme', 'build'], ['j2', 'acme', 'build']]);
      const session = await join(lines, store);
      const code = await cmdNodeFleet('plan', ['--owner', 'acme', '--json'], { store });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      const routed = out.routes.filter((r: { nodeId: string | null }) => r.nodeId !== null);
      expect(routed.length).toBeGreaterThan(0);
      for (const r of routed) {
        expect(r.pull).toBe(`phm node pull --node laptop --session ${session}`);
      }
    } finally { vi.restoreAllMocks(); }
  });

  it('leaves pull absent on an unrouted route', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      // j1 requires 'deploy', a cap laptop does not advertise: it routes to
      // nobody, so its route carries no pull command.
      seed(store, [['j1', 'acme', 'deploy'], ['j2', 'acme', 'build']]);
      await join(lines, store);
      const code = await cmdNodeFleet('plan', ['--owner', 'acme', '--json'], { store });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      const unrouted = out.routes.find((r: { jobId: string }) => r.jobId === 'j1');
      expect(unrouted.nodeId).toBeNull();
      expect(unrouted).not.toHaveProperty('pull');
    } finally { vi.restoreAllMocks(); }
  });

  it('prints the pull command once per node in text mode', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      seed(store, [['j1', 'acme', 'build'], ['j2', 'acme', 'build']]);
      const session = await join(lines, store);
      const code = await cmdNodeFleet('plan', ['--owner', 'acme'], { store });
      expect(code).toBe(0);
      const text = lines.at(-1)!;
      // Both jobs route to the one node; the node-scoped command prints on the
      // first route only, not repeated per job.
      const occurrences = text.split(`phm node pull --node laptop --session ${session}`).length - 1;
      expect(occurrences).toBe(1);
      expect(text).toContain(' — pull: phm node pull --node laptop --session');
    } finally { vi.restoreAllMocks(); }
  });
});

describe('phm node enqueue route pull field', () => {
  it('carries the claim command on a routed enqueue route under --json', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const session = await join(lines, store);
      const code = await cmdNodeFleet('enqueue',
        ['--job', 'j1', '--owner', 'acme', '--requires', 'build', '--json'], { store });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out.route.nodeId).toBe('laptop');
      expect(out.route.pull).toBe(`phm node pull --node laptop --session ${session}`);
    } finally { vi.restoreAllMocks(); }
  });

  it('leaves pull absent on an unrouted enqueue route', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      // j1 requires 'deploy', a cap laptop does not advertise: it routes to
      // nobody, so its route carries no pull command.
      await join(lines, store);
      const code = await cmdNodeFleet('enqueue',
        ['--job', 'j1', '--owner', 'acme', '--requires', 'deploy', '--json'], { store });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out.route.nodeId).toBeNull();
      expect(out.route).not.toHaveProperty('pull');
    } finally { vi.restoreAllMocks(); }
  });

  it('prints the pull command inline on a routed enqueue in text mode', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const session = await join(lines, store);
      const code = await cmdNodeFleet('enqueue',
        ['--job', 'j1', '--owner', 'acme', '--requires', 'build'], { store });
      expect(code).toBe(0);
      expect(lines.at(-1)).toBe(
        `Enqueued j1. Routes to laptop — pull: phm node pull --node laptop --session ${session}.`);
    } finally { vi.restoreAllMocks(); }
  });
});
