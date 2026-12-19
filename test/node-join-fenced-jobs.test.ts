/**
 * `phm node join` names the scoped work its advertisement cannot take.
 * `routedJobs` counts only the jobs the router assigns to the just-joined
 * node, so a join into a scope already holding routable jobs the new caps do
 * not cover used to read exactly like an empty queue — the first command a
 * new node runs gave no signal that work was waiting on a lane it lacked.
 * The reply now carries `fenced` under `--json` — the same
 * `{ jobs, caps, auth, declined, capsNeeded }` complement an empty `pull`,
 * a `beat` and `phm node status` already report — and text mode prints the
 * fence kinds, the caps a `--caps` re-join could advertise and the
 * leave-then-rejoin command that adds them. The count is scoped by the same
 * owner fence and routability rule pull applies: a job in an owner the node
 * did not join, or one already claimed, never counts; an empty scope or an
 * all-routable queue leaves the field absent — never a guessed 0.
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

describe('standalone join fenced', () => {
  it('reports the scoped jobs the new caps cannot take, with the caps a rejoin could add', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      // j1 requires 'deploy', a cap the join does not advertise: routable but
      // fenced, so routedJobs stays absent while fenced names it.
      seed(store, [['j1', 'acme', 'deploy']]);
      const code = await cmdNodeFleet('join',
        ['--node', 'laptop', '--owner', 'acme', '--caps', 'build', '--json'],
        { store, phmVersion: () => '9.9.9' });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out).toMatchObject({ command: 'join', nodeId: 'laptop' });
      expect(out).not.toHaveProperty('routedJobs');
      expect(out.fenced).toEqual({ jobs: 1, caps: 1, auth: 0, declined: 0, capsNeeded: ['deploy'] });
    } finally { vi.restoreAllMocks(); }
  });

  it('prints the fence, the needed caps and the leave-then-rejoin in text mode', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      seed(store, [['j1', 'acme', 'deploy']]);
      const code = await cmdNodeFleet('join',
        ['--node', 'laptop', '--owner', 'acme', '--caps', 'build'],
        { store, phmVersion: () => '9.9.9' });
      expect(code).toBe(0);
      const text = lines.at(-1)!;
      expect(text).toContain('1 scoped job cannot run here');
      expect(text).toContain('deploy');
      expect(text).toContain('phm node leave --node laptop --session');
      expect(text).toContain('phm node join --node laptop --owner acme --caps build,deploy');
    } finally { vi.restoreAllMocks(); }
  });

  it('counts every fence kind and unions the caps they need', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      // j1 needs 'deploy'; j2 needs 'gh' — an advertised cap but the join's
      // gh login check reports 'missing', so it fences on auth alone; j3
      // needs 'deploy' and 'release' — capsNeeded unions to deploy+release
      // across the fenced set.
      seed(store, [['j1', 'acme', 'deploy'], ['j2', 'acme', 'gh'], ['j3', 'acme', 'deploy,release']]);
      const code = await cmdNodeFleet('join',
        ['--node', 'laptop', '--owner', 'acme', '--caps', 'build,gh', '--json'],
        // Pin the gh login verdict: without the seam the join spawns the real
        // `gh auth status`, a live API check whose verdict (and latency)
        // depends on the host's own gh login, not on this fixture.
        { store, phmVersion: () => '9.9.9', probeAuth: () => 'missing' });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out.fenced.jobs).toBe(3);
      expect(out.fenced.caps).toBe(2);
      expect(out.fenced.auth).toBe(1);
      expect(out.fenced.capsNeeded).toEqual(['deploy', 'release']);
    } finally { vi.restoreAllMocks(); }
  });

  it('leaves fenced absent when every scoped job routes to the node', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      seed(store, [['j1', 'acme', 'build'], ['j2', 'acme']]);
      const code = await cmdNodeFleet('join',
        ['--node', 'laptop', '--owner', 'acme', '--caps', 'build', '--json'],
        { store, phmVersion: () => '9.9.9' });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out.routedJobs).toBe(2);
      expect(out).not.toHaveProperty('fenced');
    } finally { vi.restoreAllMocks(); }
  });

  it('leaves fenced absent on an empty scope', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join',
        ['--node', 'laptop', '--owner', 'acme', '--caps', 'build', '--json'],
        { store, phmVersion: () => '9.9.9' });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out).not.toHaveProperty('fenced');
      expect(out).not.toHaveProperty('routedJobs');
    } finally { vi.restoreAllMocks(); }
  });

  it('names a plan-owned local-model cap on capsLanePlan, never in capsNeeded', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      // j1 requires 'omlx', a lane-plan cap no --caps list can advertise: the
      // fence counts under caps but capsNeeded stays absent, and capsLanePlan
      // names the cap `phm node lanes` would serve instead.
      seed(store, [['j1', 'acme', 'omlx']]);
      const code = await cmdNodeFleet('join',
        ['--node', 'laptop', '--owner', 'acme', '--caps', 'build', '--json'],
        { store, phmVersion: () => '9.9.9' });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out.fenced).toEqual({ jobs: 1, caps: 1, auth: 0, declined: 0, capsLanePlan: ['omlx'] });
    } finally { vi.restoreAllMocks(); }
  });

  it('prints the plan-owned lane cap and its `phm node lanes` fix in text mode', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      seed(store, [['j1', 'acme', 'omlx']]);
      const code = await cmdNodeFleet('join',
        ['--node', 'laptop', '--owner', 'acme', '--caps', 'build'],
        { store, phmVersion: () => '9.9.9' });
      expect(code).toBe(0);
      const text = lines.at(-1)!;
      expect(text).toContain('1 scoped job cannot run here');
      expect(text).toContain('omlx');
      expect(text).toContain('phm node lanes');
      // The lane-plan cap never joins the --caps re-join union.
      expect(text).not.toContain('--caps build,omlx');
    } finally { vi.restoreAllMocks(); }
  });

  it('names a build cap on capsVersion, never in capsNeeded', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      // j1 requires 'phm-99.0.0', a build marker no --caps list can advertise:
      // the fence counts under caps but capsNeeded stays absent, and
      // capsVersion names the build `phm node self-update` would run instead.
      seed(store, [['j1', 'acme', 'phm-99.0.0']]);
      const code = await cmdNodeFleet('join',
        ['--node', 'laptop', '--owner', 'acme', '--caps', 'build', '--json'],
        { store, phmVersion: () => '9.9.9' });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out.fenced).toEqual({ jobs: 1, caps: 1, auth: 0, declined: 0, capsVersion: ['phm-99.0.0'] });
    } finally { vi.restoreAllMocks(); }
  });

  it('prints the build cap and its `phm node self-update` fix in text mode', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      seed(store, [['j1', 'acme', 'phm-99.0.0']]);
      const code = await cmdNodeFleet('join',
        ['--node', 'laptop', '--owner', 'acme', '--caps', 'build'],
        { store, phmVersion: () => '9.9.9' });
      expect(code).toBe(0);
      const text = lines.at(-1)!;
      expect(text).toContain('1 scoped job cannot run here');
      expect(text).toContain('phm-99.0.0');
      expect(text).toContain('phm node self-update');
      // The build cap never joins the --caps re-join union.
      expect(text).not.toContain('--caps build,phm-99.0.0');
    } finally { vi.restoreAllMocks(); }
  });

  it('splits a mixed fence across capsNeeded, capsLanePlan and capsVersion', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      // One job per join-managed/excluded cap kind plus one --caps cap: the
      // three-way split names each on its own field, never folded together.
      seed(store, [['jv', 'acme', 'phm-99.0.0'], ['jl', 'acme', 'omlx'], ['jc', 'acme', 'deploy']]);
      const code = await cmdNodeFleet('join',
        ['--node', 'laptop', '--owner', 'acme', '--caps', 'build', '--json'],
        { store, phmVersion: () => '9.9.9' });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out.fenced).toEqual({ jobs: 3, caps: 3, auth: 0, declined: 0,
        capsNeeded: ['deploy'], capsLanePlan: ['omlx'], capsVersion: ['phm-99.0.0'] });
    } finally { vi.restoreAllMocks(); }
  });

  it('does not count fenced jobs in an owner scope the node did not join', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      // j1 is fenced in 'acme' (the joined scope); j2 is fenced in 'other',
      // which laptop never joined, so the owner fence keeps it out of the
      // count even though laptop lacks its required cap too.
      seed(store, [['j1', 'acme', 'deploy'], ['j2', 'other', 'deploy']]);
      const code = await cmdNodeFleet('join',
        ['--node', 'laptop', '--owner', 'acme', '--caps', 'build', '--json'],
        { store, phmVersion: () => '9.9.9' });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out.fenced).toMatchObject({ jobs: 1, caps: 1, capsNeeded: ['deploy'] });
    } finally { vi.restoreAllMocks(); }
  });
});
