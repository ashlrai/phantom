/**
 * `phm node join` enforces the engines Node floor at the first command every
 * new node runs: package.json requires stable Node.js >= 22.15.0 and `phm
 * doctor` already reports it, but nothing stopped an older runtime from
 * joining and then failing later as opaque beat/pull errors. The standalone
 * join now refuses with a named fix before any probe or store write; the
 * check lives in the CLI layer because runNodeFleet is shared with the SSH
 * endpoint, where the joining worker's runtime — not this host's — matters.
 * Other verbs are unaffected: the gate is join-only.
 */
import { describe, expect, it, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NodesState, NodesStore } from '../src/core/drive/nodes/index.js';
import { emptyState } from '../src/core/drive/nodes/state.js';
import { cmdNodeFleet, type NodeFleetDeps } from '../src/cli/node-fleet.js';
import { NODE_RUNTIME_MIN, nodeRuntimeSupported } from '../src/core/util/node-runtime.js';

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
afterEach(() => vi.restoreAllMocks());

const joinArgs = (caps = 'build', extra: string[] = []) =>
  ['--node', 'laptop', '--owner', 'acme', '--caps', caps, ...extra];

/** The first-run pointers a join --json reply carries on success and on
 * refusal alike: the add-a-computer walkthrough and the contributor fleet
 * status object — pinned here so a refused first run cannot silently lose
 * the doc or the works-today paths. */
const REFUSAL_POINTERS = {
  guide: 'docs/add-a-computer.md',
  guideUrl: 'https://github.com/ashlrai/phantom/blob/master/docs/add-a-computer.md',
  contributorFleet: {
    command: 'phm node contributor',
    broker: 'not-deployed',
    workDiscovery: 'phm fleet supply --contributor --json',
    readiness: 'phm node contributor status --json',
    nodeJoin: 'phm node join --owner <scope> --watch',
    guide: 'docs/CONTRIBUTE-WITH-AN-AGENT.md',
    guideUrl: 'https://github.com/ashlrai/phantom/blob/master/docs/CONTRIBUTE-WITH-AN-AGENT.md',
  },
};

describe('nodeRuntimeSupported', () => {
  it('accepts stable releases at and above the floor, refuses older and unparseable spellings', () => {
    expect(nodeRuntimeSupported('v22.15.0')).toBe(true);
    expect(nodeRuntimeSupported('v22.16.1')).toBe(true);
    expect(nodeRuntimeSupported('v23.0.0')).toBe(true);
    expect(nodeRuntimeSupported('v24.11.0')).toBe(true);
    expect(nodeRuntimeSupported('v22.14.9')).toBe(false);
    expect(nodeRuntimeSupported('v21.7.3')).toBe(false);
    expect(nodeRuntimeSupported('v20.19.0')).toBe(false);
    // Prerelease and non-stable spellings are unsupported, matching the
    // doctor check this predicate replaced: unknown is never assumed ready.
    expect(nodeRuntimeSupported('v23.0.0-pre')).toBe(false);
    expect(nodeRuntimeSupported('v22.15.0-nightly20240101')).toBe(false);
    expect(nodeRuntimeSupported('22.15.0')).toBe(false);
    expect(nodeRuntimeSupported('not-a-version')).toBe(false);
  });

  it('stays in sync with the package.json engines floor it claims to enforce', () => {
    const pkg = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8')) as { engines?: { node?: string } };
    expect(pkg.engines?.node).toBe(`>=${NODE_RUNTIME_MIN}`);
  });
});

describe('phm node join runtime floor', () => {
  it('refuses an unsupported runtime with a named fix before any probe or store write', async () => {
    const lines = capture();
    const store = new MemoryStore();
    const deps = {
      store,
      phmVersion: () => '9.9.9',
      nodeVersion: () => 'v20.19.0',
      // The sign-in lane probe and installed-CLI probe must never run: the
      // refusal precedes every machine probe, not just the store write.
      providerLanes: () => { throw new Error('the sign-in probe must not run'); },
      installedClis: () => { throw new Error('the CLI probe must not run'); },
    };
    expect(await cmdNodeFleet('join', [...joinArgs('build', ['--json'])], deps)).toBe(1);
    const out = JSON.parse(lines.at(-1)!);
    expect(out).toMatchObject({ schemaVersion: 1, command: 'join',
      error: { code: 'unsupported-runtime' } });
    expect(out.error.message).toContain('v20.19.0');
    expect(out.error.message).toContain(NODE_RUNTIME_MIN);
    expect(out.error.fix).toContain('https://nodejs.org');
    expect(out.error.fix).toContain(`nvm install ${NODE_RUNTIME_MIN.split('.')[0]}`);
    expect(out.error.fix).toContain('node --version');
    // The refused join still names the same first-run pointers a successful
    // one carries — this floor refusal is the common outside-machine case.
    expect(out).toMatchObject(REFUSAL_POINTERS);
    expect(store.state.nodes).toEqual([]);
    // A bare join (no --caps) is refused the same way — the probe order is
    // what the throwing seams above prove.
    expect(await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--json'], deps)).toBe(1);
    expect(JSON.parse(lines.at(-1)!).error.code).toBe('unsupported-runtime');
    expect(store.state.nodes).toEqual([]);
  });

  it('refuses prerelease and unparseable runtime spellings the same way', async () => {
    const lines = capture();
    for (const runtime of ['v23.0.0-pre', 'v22.15.0-nightly20240101', 'not-a-version']) {
      const store = new MemoryStore();
      const deps = { store, nodeVersion: () => runtime,
        providerLanes: () => { throw new Error('the sign-in probe must not run'); } };
      expect(await cmdNodeFleet('join', [...joinArgs('build', ['--json'])], deps), runtime).toBe(1);
      expect(JSON.parse(lines.at(-1)!).error.code, runtime).toBe('unsupported-runtime');
      expect(store.state.nodes).toEqual([]);
    }
  });

  it('prints the refusal on stderr in text mode with the fix', async () => {
    const lines = capture();
    const store = new MemoryStore();
    const deps = { store, nodeVersion: () => 'v22.14.0' };
    expect(await cmdNodeFleet('join', joinArgs('build'), deps)).toBe(1);
    expect(lines.at(-1)!).toContain('Node.js v22.14.0');
    expect(lines.at(-1)!).toContain('Fix:');
    expect(lines.at(-1)!).toContain('https://nodejs.org');
    expect(store.state.nodes).toEqual([]);
  });

  it('join --watch is refused before the keep-alive can start', async () => {
    const lines = capture();
    const store = new MemoryStore();
    let watchRuns = 0;
    const deps = {
      store, nodeVersion: () => 'v20.0.0', phmVersion: () => null,
      watch: { run: async () => { watchRuns += 1; return 0; },
        sleep: async () => undefined, signal: new AbortController().signal },
    };
    expect(await cmdNodeFleet('join', [...joinArgs('build', ['--watch', '--json'])], deps)).toBe(1);
    expect(JSON.parse(lines[0]!).error.code).toBe('unsupported-runtime');
    expect(watchRuns).toBe(0);
    expect(store.state.nodes).toEqual([]);
  });

  it('admits a supported runtime at the floor boundary and above', async () => {
    const lines = capture();
    for (const runtime of ['v22.15.0', 'v24.11.0']) {
      const store = new MemoryStore();
      const deps = { store, phmVersion: () => '9.9.9', nodeVersion: () => runtime };
      expect(await cmdNodeFleet('join', [...joinArgs('build', ['--json'])], deps), runtime).toBe(0);
      expect(JSON.parse(lines.at(-1)!)).toMatchObject({ command: 'join', nodeId: 'laptop' });
      expect(store.state.nodes.map(n => n.nodeId)).toEqual(['laptop']);
    }
  });

  it('leaves the other fleet verbs alone — the gate is join-only', async () => {
    const lines = capture();
    const store = new MemoryStore();
    const deps = { store, nodeVersion: () => 'v20.0.0' };
    expect(await cmdNodeFleet('status', ['--owner', 'acme', '--json'], deps)).toBe(0);
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({ command: 'status', owners: ['acme'] });
  });
});

describe('phm node join refusal pointers', () => {
  // Every parsed join --json reply — success or refusal — names the same
  // first-run pointers: the add-a-computer walkthrough and the contributor
  // fleet status. A refused join used to answer a bare {error} envelope, so
  // the most common first-run failure left an outside machine's agent
  // without the doc or the works-today paths. The pointers are join-only:
  // other verbs' failures and malformed join argvs keep the plain error
  // envelope.
  it('carries them on usage and store refusals alike', async () => {
    const lines = capture();
    // Usage refusal (exit 2): --caps naming nothing.
    let store: NodesStore = new MemoryStore();
    let deps: NodeFleetDeps = { store, phmVersion: () => '9.9.9',
      providerLanes: () => { throw new Error('the sign-in probe must not run'); } };
    expect(await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--caps', '', '--json'], deps)).toBe(2);
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({ command: 'join',
      error: { code: 'bad-caps' }, ...REFUSAL_POINTERS });
    // Operational refusal (exit 1): the store itself cannot be read, so the
    // masked 'rejected' envelope still names the walkthrough and the
    // works-today paths — the join never happened, but the pointers describe
    // what the machine can do next either way.
    store = { transaction: () => { throw new Error('ssh secret detail'); } } as NodesStore;
    deps = { store, phmVersion: () => '9.9.9' };
    expect(await cmdNodeFleet('join', [...joinArgs('build', ['--json'])], deps)).toBe(1);
    const rejected = JSON.parse(lines.at(-1)!);
    expect(rejected).toMatchObject({ command: 'join', error: { code: 'rejected' }, ...REFUSAL_POINTERS });
    expect(rejected.error.message).not.toContain('secret detail');
  });

  it("leaves other verbs' --json failures without the join pointers", async () => {
    const lines = capture();
    const store = new MemoryStore();
    // A beat missing its session flag is a usage refusal on a mutating
    // verb — the same envelope shape minus the join-only pointers.
    expect(await cmdNodeFleet('beat', ['--node', 'laptop', '--json'], { store })).toBe(2);
    const out = JSON.parse(lines.at(-1)!);
    expect(out).toMatchObject({ command: 'beat', error: { code: 'missing-flag' } });
    expect(out.guide).toBeUndefined();
    expect(out.guideUrl).toBeUndefined();
    expect(out.contributorFleet).toBeUndefined();
  });

  it('keeps a malformed join argv minimal — parse refusals carry no pointers', async () => {
    const lines = capture();
    const store = new MemoryStore();
    // A stray positional may be a value the operator meant for a flag, so a
    // parse-level refusal must not echo it — and the pointers' `<scope>`
    // placeholder would itself put the word "scope" into the envelope.
    // Pointers ride only once the argv parsed (joinParsed).
    expect(await cmdNodeFleet('join', ['--node', 'x', '--owner', 'my', 'scope', '--json'], { store })).toBe(2);
    const raw = lines.at(-1)!;
    expect(raw).not.toContain('scope');
    const out = JSON.parse(raw);
    expect(out).toMatchObject({ command: 'join', error: { code: 'unexpected-argument' } });
    expect(out.guide).toBeUndefined();
    expect(out.contributorFleet).toBeUndefined();
    // An unknown flag is the same parse-level refusal.
    expect(await cmdNodeFleet('join', ['--node', 'x', '--owner', 'o', '--bogus', '--json'], { store })).toBe(2);
    const flagged = JSON.parse(lines.at(-1)!);
    expect(flagged.error.code).toBe('unknown-flag');
    expect(flagged.contributorFleet).toBeUndefined();
  });
});
