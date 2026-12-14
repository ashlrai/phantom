/**
 * Missing --owner refusals name what the store already knows.
 *
 * `phm node status` (and the other scoped verbs) require --owner; on a machine
 * that never joined, the bare "Add --owner <value>" fix dead-ended the first
 * command a new contributor runs. The refusal now reads the store once and
 * names the scopes present — or the join that creates the first — while an
 * unreadable store degrades to the generic fix rather than claiming scopes.
 */
import { describe, expect, it, vi } from 'vitest';
import { DriveNodes, type NodesState, type NodesStore } from '../src/core/drive/nodes/index.js';
import { executeNodeFleet, parseNodeFleetFlags, runNodeFleet, UsageError } from '../src/core/drive/nodes/commands.js';
import { initializePool } from '../src/core/drive/nodes/pool.js';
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

function failure(fn: () => unknown): UsageError {
  try { fn(); } catch (e) { return e as UsageError; }
  throw new Error('expected the verb to refuse');
}

describe('missing --owner names the store scopes or the join', () => {
  it('an empty store points status/list at join and explains the scope on join', () => {
    const nodes = new DriveNodes(new MemoryStore());
    for (const verb of ['status', 'list']) {
      const err = failure(() => executeNodeFleet(verb, [], nodes));
      expect(err).toMatchObject({ code: 'missing-flag', message: '--owner is required.', exit: 2 });
      expect(err.fix).toContain('No owner scope exists in this store yet');
      // The standalone keep-alive is `join --watch`: the first join a new
      // contributor runs must hold the session past the 30 s expiry.
      expect(err.fix).toContain('phm node join --owner <scope> --watch');
    }
    const join = failure(() => executeNodeFleet('join', ['--node', 'x'], nodes));
    expect(join).toMatchObject({ code: 'missing-flag' });
    expect(join.fix).toContain('--owner <scope>');
    expect(join.fix).toContain('label your jobs carry');
    expect(join.fix).not.toContain('store knows');
  });

  it('a pool witness store keeps the plain join hint — join --watch is refused there', () => {
    const store = new MemoryStore();
    initializePool(store, 'primary-mac', 'backup-mac');
    const err = failure(() => executeNodeFleet('status', [], new DriveNodes(store)));
    expect(err).toMatchObject({ code: 'missing-flag' });
    expect(err.fix).toContain('phm node join --owner <scope>');
    expect(err.fix).not.toContain('--watch');
  });

  it('a populated store names every known scope, sorted and deduped', () => {
    const nodes = new DriveNodes(new MemoryStore());
    executeNodeFleet('join', ['--node', 'box', '--owner', 'ops,acme'], nodes);
    executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'personal'], nodes);
    executeNodeFleet('join', ['--node', 'laptop', '--owner', 'acme'], nodes);
    for (const verb of ['status', 'list', 'enqueue', 'withdraw', 'result']) {
      const args = verb === 'status' || verb === 'list' ? [] : ['--job', 'j1'];
      const err = failure(() => executeNodeFleet(verb, args, nodes));
      expect(err, verb).toMatchObject({ code: 'missing-flag' });
      expect(err.fix, verb).toContain('this store knows: acme, ops, personal');
    }
    const join = failure(() => executeNodeFleet('join', ['--node', 'third'], nodes));
    expect(join.fix).toContain('this store knows: acme, ops, personal');
  });

  it('mirrors each verb its own --owner arity in the populated-store fix', () => {
    // join, status and list parse --owner as a comma-separated list; enqueue,
    // withdraw and result take one id. The refusal prints the usage spelling
    // so a multi-scope store teaches the list form only where it parses.
    const nodes = new DriveNodes(new MemoryStore());
    executeNodeFleet('join', ['--node', 'box', '--owner', 'ops,acme'], nodes);
    executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'personal'], nodes);
    for (const verb of ['status', 'list', 'join'] as const) {
      const args = verb === 'join' ? ['--node', 'third'] : [];
      const err = failure(() => executeNodeFleet(verb, args, nodes));
      expect(err.fix, verb).toContain('Add --owner <scope[,scope]>;');
    }
    for (const verb of ['enqueue', 'withdraw', 'result'] as const) {
      const args = verb === 'result' ? ['--job', 'j1'] : ['--job', 'j9'];
      const err = failure(() => executeNodeFleet(verb, args, nodes));
      expect(err.fix, verb).toContain('Add --owner <scope>;');
      expect(err.fix, verb).not.toContain('<scope[,scope]>');
    }
  });

  it('keeps each verb its own check order: enqueue still names --job first', () => {
    const nodes = new DriveNodes(new MemoryStore());
    executeNodeFleet('join', ['--node', 'box', '--owner', 'acme'], nodes);
    const bare = failure(() => executeNodeFleet('enqueue', [], nodes));
    expect(bare).toMatchObject({ code: 'missing-flag', message: '--job is required.' });
    const noOwner = failure(() => executeNodeFleet('enqueue', ['--job', 'j2'], nodes));
    expect(noOwner).toMatchObject({ code: 'missing-flag', message: '--owner is required.' });
    expect(noOwner.fix).toContain('acme');
  });

  it('an unreadable store degrades to the generic fix, never claimed scopes', () => {
    const nodes = new DriveNodes({ transaction: () => { throw new Error('store down'); } });
    const err = failure(() => executeNodeFleet('status', [], nodes));
    expect(err).toMatchObject({ code: 'missing-flag' });
    expect(err.fix).toBe('Add --owner <scope>. Run: phm node --help');
  });

  it('plan keeps --owner optional and --owner present still validates as before', () => {
    const nodes = new DriveNodes(new MemoryStore());
    executeNodeFleet('join', ['--node', 'box', '--owner', 'acme'], nodes);
    expect(executeNodeFleet('plan', [], nodes)).toEqual({ routes: [] });
    // A present-but-malformed --owner is still bad usage, not the missing-flag fix.
    const bad = failure(() => executeNodeFleet('status', ['--owner', 'bad id'], nodes));
    expect(bad).toMatchObject({ code: 'bad-owner', exit: 2 });
  });

  it('keeps the --json error envelope and text Fix line through cmdNodeFleet', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    const errs: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((line: unknown) => { errs.push(String(line)); });
    try {
      const store = new MemoryStore();
      expect(await cmdNodeFleet('status', ['--json'], { store })).toBe(2);
      expect(JSON.parse(lines.at(-1)!)).toMatchObject({ schemaVersion: 1, command: 'status',
        error: { code: 'missing-flag', message: '--owner is required.',
          fix: expect.stringContaining('phm node join --owner <scope>') } });
      lines.length = 0;
      expect(await cmdNodeFleet('status', [], { store })).toBe(2);
      expect(errs.at(-1)).toContain('--owner is required');
      expect(errs.at(-1)).toContain('Fix:');
      expect(errs.at(-1)).toContain('phm node join --owner <scope>');
    } finally { vi.restoreAllMocks(); }
  });
});

describe('read verbs default --owner to the store\'s one known scope', () => {
  // The single-machine contributor joins once under one scope, then every
  // status/list/result would re-type it: with exactly one scope known there
  // is nothing to guess, so the read verbs resolve it. Writes keep the
  // refusal — a defaulted scope could file work under the wrong owner's
  // queue — and multi-scope, empty and unreadable stores are unchanged.
  function singleScopeStore(): { store: MemoryStore; nodes: DriveNodes } {
    const store = new MemoryStore();
    const nodes = new DriveNodes(store);
    executeNodeFleet('join', ['--node', 'box', '--owner', 'acme'], nodes);
    executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'acme'], nodes);
    return { store, nodes };
  }

  it('status and list read the one known scope with no --owner', () => {
    const { nodes } = singleScopeStore();
    for (const verb of ['status', 'list'] as const) {
      const out = executeNodeFleet(verb, [], nodes);
      expect(out['owners'], verb).toEqual(['acme']);
      expect((out['nodes'] as { nodeId: string }[]).map(n => n.nodeId), verb).toEqual(['box']);
      expect((out['jobs'] as { id: string }[]).map(j => j.id), verb).toEqual(['j1']);
    }
  });

  it('result reads the one known scope with no --owner', () => {
    const { nodes } = singleScopeStore();
    const out = executeNodeFleet('result', ['--job', 'j1'], nodes);
    expect(out).toMatchObject({ jobId: 'j1', state: 'pending' });
    // A job outside the scope still answers absent — the default scopes the
    // read exactly as an explicit --owner acme would.
    executeNodeFleet('enqueue', ['--job', 'j2', '--owner', 'acme'], nodes);
    expect(executeNodeFleet('result', ['--job', 'j2'], nodes)).toMatchObject({ jobId: 'j2', state: 'pending' });
  });

  it('an explicit --owner still wins and still validates on the read verbs', () => {
    const { nodes } = singleScopeStore();
    // A scope the store does not know reads empty with the known-scopes hint,
    // exactly as before the default existed.
    const out = executeNodeFleet('status', ['--owner', 'typo'], nodes);
    expect(out['owners']).toEqual(['typo']);
    expect(out['nodes']).toEqual([]);
    const bad = failure(() => executeNodeFleet('status', ['--owner', 'bad id'], nodes));
    expect(bad).toMatchObject({ code: 'bad-owner', exit: 2 });
  });

  it('writes keep the refusal on a single-scope store', () => {
    const { nodes } = singleScopeStore();
    for (const verb of ['enqueue', 'withdraw', 'join'] as const) {
      const args = verb === 'join' ? ['--node', 'third'] : ['--job', 'j9'];
      const err = failure(() => executeNodeFleet(verb, args, nodes));
      expect(err, verb).toMatchObject({ code: 'missing-flag', message: '--owner is required.' });
      expect(err.fix, verb).toContain('this store knows: acme');
    }
  });

  it('a second known scope restores the refusal on the read verbs', () => {
    const { nodes } = singleScopeStore();
    executeNodeFleet('enqueue', ['--job', 'j2', '--owner', 'other'], nodes);
    for (const verb of ['status', 'list'] as const) {
      const err = failure(() => executeNodeFleet(verb, [], nodes));
      expect(err, verb).toMatchObject({ code: 'missing-flag', message: '--owner is required.' });
      expect(err.fix, verb).toContain('this store knows: acme, other');
    }
    const result = failure(() => executeNodeFleet('result', ['--job', 'j1'], nodes));
    expect(result).toMatchObject({ code: 'missing-flag', message: '--owner is required.' });
  });
});

describe('an --owner the store does not know names the scopes it does', () => {
  async function statusText(store: MemoryStore, args: string[]): Promise<string> {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      expect(await cmdNodeFleet('status', args, { store })).toBe(0);
      return lines.at(-1)!;
    } finally { vi.restoreAllMocks(); }
  }

  it('status on an unknown scope names known scopes and still offers join', async () => {
    const store = new MemoryStore();
    const nodes = new DriveNodes(store);
    executeNodeFleet('join', ['--node', 'box', '--owner', 'ops'], nodes);
    executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'personal'], nodes);
    const out = await statusText(store, ['--owner', 'acme']);
    expect(out).toContain('This store knows: ops, personal');
    expect(out).toContain('phm node join --owner acme');
    expect(out).toContain('No nodes joined in this scope.');
  });

  it('list annotates the same way, and a known scope prints no scope hint', async () => {
    const store = new MemoryStore();
    const nodes = new DriveNodes(store);
    executeNodeFleet('join', ['--node', 'box', '--owner', 'ops'], nodes);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      expect(await cmdNodeFleet('list', ['--owner', 'typo'], { store })).toBe(0);
      expect(lines.at(-1)).toContain('This store knows: ops');
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'ops'], { store })).toBe(0);
      expect(lines.at(-1)).toContain('node box');
      expect(lines.at(-1)).not.toContain('This store knows');
    } finally { vi.restoreAllMocks(); }
  });

  it('an empty store and a multi-scope request keep the plain join line / hint once', async () => {
    const empty = new MemoryStore();
    const bare = await statusText(empty, ['--owner', 'acme']);
    expect(bare).toContain('Join this computer: phm node join --owner acme');
    expect(bare).not.toContain('This store knows');
    const store = new MemoryStore();
    const nodes = new DriveNodes(store);
    executeNodeFleet('join', ['--node', 'box', '--owner', 'ops'], nodes);
    const multi = await statusText(store, ['--owner', 'acme,personal']);
    expect(multi).toContain('This store knows: ops —');
    expect(multi).toContain('phm node join --owner acme,personal');
  });

  it('a mixed --owner list names each requested scope the store does not know', async () => {
    const store = new MemoryStore();
    const nodes = new DriveNodes(store);
    executeNodeFleet('join', ['--node', 'box', '--owner', 'ops'], nodes);
    executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'personal'], nodes);
    // ops (node-owned) and personal (job-owned) are scopes the store knows;
    // acme and typo are not — the populated view must name them rather than
    // let the known members' rows read as the whole answer.
    const out = await statusText(store, ['--owner', 'ops,personal,acme,typo']);
    expect(out).toContain('node box');
    expect(out).toContain("This store does not know requested scopes 'acme', 'typo'");
    expect(out).toContain('it knows: ops, personal');
    // A request naming only real scopes — node-owned and job-owned alike —
    // prints no such note.
    const clean = await statusText(store, ['--owner', 'ops,personal']);
    expect(clean).toContain('job j1');
    expect(clean).not.toContain('does not know requested scope');
    // list annotates identically.
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      expect(await cmdNodeFleet('list', ['--owner', 'ops,acme'], { store })).toBe(0);
      expect(lines.at(-1)).toContain("This store does not know requested scope 'acme'");
      expect(lines.at(-1)).toContain('it knows: ops, personal');
    } finally { vi.restoreAllMocks(); }
  });

  it('the --json view stays the scope-filtered projection plus the scope correction', async () => {
    const store = new MemoryStore();
    const nodes = new DriveNodes(store);
    executeNodeFleet('join', ['--node', 'box', '--owner', 'ops'], nodes);
    executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'personal'], nodes);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      // An --owner the store does not know empties the view; --json carries
      // the same "this store knows" correction text prints, under the
      // knownScopes field join/result/withdraw already use — an agent
      // consumer reads it structured instead of parsing the scope line.
      expect(await cmdNodeFleet('status', ['--owner', 'acme', '--json'], { store })).toBe(0);
      const parsed = JSON.parse(lines.at(-1)!);
      expect(Object.keys(parsed).sort()).toEqual(['asOf', 'command', 'hostLatency', 'jobs', 'knownScopes', 'nodes', 'owners', 'readOnly', 'routes', 'schemaVersion']);
      expect(parsed.nodes).toEqual([]);
      expect(parsed.jobs).toEqual([]);
      expect(parsed.knownScopes).toEqual(['ops', 'personal']);
    } finally { vi.restoreAllMocks(); }
  });

  it('--json names the requested scopes a populated view could not serve', async () => {
    const store = new MemoryStore();
    const nodes = new DriveNodes(store);
    executeNodeFleet('join', ['--node', 'box', '--owner', 'ops'], nodes);
    executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'personal'], nodes);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      // ops and personal are known; acme and typo are not — the populated
      // view's rows would otherwise absorb the miss silently. unknownScopes
      // carries the same {missing, known} verdict the text note prints.
      expect(await cmdNodeFleet('status', ['--owner', 'ops,personal,acme,typo', '--json'], { store })).toBe(0);
      const parsed = JSON.parse(lines.at(-1)!);
      expect(parsed.nodes.map((n: { nodeId: string }) => n.nodeId)).toEqual(['box']);
      expect(parsed.unknownScopes).toEqual({ missing: ['acme', 'typo'], known: ['ops', 'personal'] });
      expect(parsed).not.toHaveProperty('knownScopes');
      lines.length = 0;
      // A request naming only real scopes — node-owned and job-owned alike —
      // attaches neither correction field.
      expect(await cmdNodeFleet('status', ['--owner', 'ops,personal', '--json'], { store })).toBe(0);
      const clean = JSON.parse(lines.at(-1)!);
      expect(clean).not.toHaveProperty('knownScopes');
      expect(clean).not.toHaveProperty('unknownScopes');
      lines.length = 0;
      // list annotates identically.
      expect(await cmdNodeFleet('list', ['--owner', 'ops,acme', '--json'], { store })).toBe(0);
      expect(JSON.parse(lines.at(-1)!).unknownScopes).toEqual({ missing: ['acme'], known: ['ops', 'personal'] });
    } finally { vi.restoreAllMocks(); }
  });

  it('--json scope corrections stay absent where none can exist', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      // A bare status resolves the store's one scope itself — never a
      // mistyped --owner — so the default read attaches no correction.
      const store = new MemoryStore();
      const nodes = new DriveNodes(store);
      executeNodeFleet('join', ['--node', 'box', '--owner', 'acme'], nodes);
      executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'acme'], nodes);
      expect(await cmdNodeFleet('status', ['--json'], { store })).toBe(0);
      const bare = JSON.parse(lines.at(-1)!);
      expect(bare.owners).toEqual(['acme']);
      expect(bare).not.toHaveProperty('knownScopes');
      expect(bare).not.toHaveProperty('unknownScopes');
      lines.length = 0;
      // An empty store has no scopes to name — the correction stays absent
      // rather than printing an empty list, the same rule join follows.
      const empty = new MemoryStore();
      expect(await cmdNodeFleet('status', ['--owner', 'acme', '--json'], { store: empty })).toBe(0);
      const fresh = JSON.parse(lines.at(-1)!);
      expect(fresh.nodes).toEqual([]);
      expect(fresh).not.toHaveProperty('knownScopes');
      expect(fresh).not.toHaveProperty('unknownScopes');
    } finally { vi.restoreAllMocks(); }
  });
});

describe('plan on an empty queue names the scopes the store knows', () => {
  async function planText(store: MemoryStore, args: string[]): Promise<string> {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      expect(await cmdNodeFleet('plan', args, { store })).toBe(0);
      return lines.at(-1)!;
    } finally { vi.restoreAllMocks(); }
  }

  it('a mistyped --owner is named alongside the scopes the store knows', async () => {
    const store = new MemoryStore();
    const nodes = new DriveNodes(store);
    executeNodeFleet('join', ['--node', 'box', '--owner', 'ops'], nodes);
    executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'personal'], nodes);
    // j1 sits completed-free but pending under 'personal': plan --owner typo
    // has no jobs, so the note must not invite an enqueue under 'typo' alone.
    const out = await planText(store, ['--owner', 'typo']);
    expect(out).toContain("No jobs queued in owner 'typo'.");
    expect(out).toContain('This store knows: ops, personal.');
    expect(out).toContain('phm node enqueue --job <id> --owner typo');
  });

  it('a scope with a node but no jobs keeps the plain enqueue line', async () => {
    const store = new MemoryStore();
    const nodes = new DriveNodes(store);
    executeNodeFleet('join', ['--node', 'box', '--owner', 'ops'], nodes);
    executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'personal'], nodes);
    // 'ops' is a real scope (it owns a node); an empty queue under it is not a
    // mistyped scope, so no "store knows" correction is printed.
    const out = await planText(store, ['--owner', 'ops']);
    expect(out).toBe("No jobs queued in owner 'ops'. Enqueue one: phm node enqueue --job <id> --owner ops");
  });

  it('a bare plan names the one known scope as a runnable enqueue target', async () => {
    const store = new MemoryStore();
    const nodes = new DriveNodes(store);
    executeNodeFleet('join', ['--node', 'box', '--owner', 'ops'], nodes);
    const out = await planText(store, []);
    expect(out).toBe('No jobs queued in any owner scope. This store knows: ops. Enqueue one: phm node enqueue --job <id> --owner ops');
  });

  it('an empty store leads with the join a node-less scope needs; --json names the scopes the store knows', async () => {
    const store = new MemoryStore();
    // No node belongs to 'acme' yet, so enqueued work would have nothing to
    // route to: the note names the join first, then keeps the enqueue line
    // for work meant to wait pending — the same join-first step status gives.
    const bare = await planText(store, ['--owner', 'acme']);
    expect(bare).toBe("No jobs queued in owner 'acme'. No node belongs to owner 'acme' yet — join this computer first: phm node join --owner acme --watch. Enqueue one: phm node enqueue --job <id> --owner acme");
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const populated = new MemoryStore();
      const nodes = new DriveNodes(populated);
      executeNodeFleet('join', ['--node', 'box', '--owner', 'ops'], nodes);
      expect(await cmdNodeFleet('plan', ['--owner', 'typo', '--json'], { store: populated })).toBe(0);
      // Every requested scope is absent, so --json names the scopes the
      // store does know under knownScopes — the same field join, result,
      // withdraw and status/list attach — instead of leaving {routes:[]}
      // to read as an empty queue. `empty` carries the same queue reading
      // the text note prints: no jobs under 'typo', no node serves it, so
      // the join leads and the enqueue keeps the mistyped scope's own name
      // (knownScopes above is the correction).
      expect(JSON.parse(lines.at(-1)!)).toEqual({ schemaVersion: 1, command: 'plan', readOnly: true, routes: [],
        knownScopes: ['ops'],
        empty: { jobs: 0, join: 'phm node join --owner typo --watch',
          enqueue: 'phm node enqueue --job <id> --owner typo' } });
    } finally { vi.restoreAllMocks(); }
  });

  it('a scope with no node of its own leads with join even when another scope has nodes', async () => {
    const store = new MemoryStore();
    const nodes = new DriveNodes(store);
    // 'ops' owns the only joined computer; 'acme' is a scope nothing serves,
    // so plan --owner acme must not read the ops node as its capacity. The
    // store-knows line still names ops for a possible typo correction.
    executeNodeFleet('join', ['--node', 'box', '--owner', 'ops'], nodes);
    const out = await planText(store, ['--owner', 'acme']);
    expect(out).toContain("No jobs queued in owner 'acme'.");
    expect(out).toContain('This store knows: ops.');
    expect(out).toContain("No node belongs to owner 'acme' yet");
    expect(out).toContain('phm node join --owner acme --watch');
    expect(out).toContain('phm node enqueue --job <id> --owner acme');
  });
});

describe('plan carries the scope correction status/list carry', () => {
  async function planJson(store: MemoryStore, args: string[]): Promise<Record<string, unknown>> {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      expect(await cmdNodeFleet('plan', args, { store })).toBe(0);
      return JSON.parse(lines.at(-1)!);
    } finally { vi.restoreAllMocks(); }
  }
  async function planText(store: MemoryStore, args: string[]): Promise<string> {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      expect(await cmdNodeFleet('plan', args, { store })).toBe(0);
      return lines.at(-1)!;
    } finally { vi.restoreAllMocks(); }
  }

  it('--json names the requested scopes a partial --owner could not serve', async () => {
    const store = new MemoryStore();
    const nodes = new DriveNodes(store);
    executeNodeFleet('join', ['--node', 'box', '--owner', 'ops'], nodes);
    executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'personal'], nodes);
    // ops and personal are known scopes; acme and typo are not. The routes
    // array alone cannot tell the miss — j1's unrouted route reads the same
    // whether 'acme,typo' were served or absent — so unknownScopes carries
    // the same {missing, known} verdict status/list attach to a populated
    // view, and knownScopes stays absent because the request was not all-miss.
    const out = await planJson(store, ['--owner', 'ops,personal,acme,typo', '--json']);
    expect(out.unknownScopes).toEqual({ missing: ['acme', 'typo'], known: ['ops', 'personal'] });
    expect(out).not.toHaveProperty('knownScopes');
    // A request naming only real scopes — node-owned and job-owned alike —
    // attaches neither correction field.
    const clean = await planJson(store, ['--owner', 'ops,personal', '--json']);
    expect(clean).not.toHaveProperty('knownScopes');
    expect(clean).not.toHaveProperty('unknownScopes');
  });

  it('--json keeps the correction beside populated routes', async () => {
    const store = new MemoryStore();
    const nodes = new DriveNodes(store);
    executeNodeFleet('join', ['--node', 'box', '--owner', 'ops'], nodes);
    executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'ops'], nodes);
    // j1 routes to box under 'ops'; 'typo' contributes nothing, but the
    // envelope still names it — scope membership decides the verdict, never
    // the route count.
    const out = await planJson(store, ['--owner', 'ops,typo', '--json']);
    expect(out.routes).toEqual([expect.objectContaining({ jobId: 'j1', nodeId: 'box' })]);
    expect(out.unknownScopes).toEqual({ missing: ['typo'], known: ['ops'] });
  });

  it('--json scope corrections stay absent where none can exist', async () => {
    const store = new MemoryStore();
    const nodes = new DriveNodes(store);
    executeNodeFleet('join', ['--node', 'box', '--owner', 'ops'], nodes);
    // A bare plan scopes every owner itself — never a mistyped --owner — so
    // the default read attaches no correction.
    const bare = await planJson(store, ['--json']);
    expect(bare).not.toHaveProperty('knownScopes');
    expect(bare).not.toHaveProperty('unknownScopes');
    // An empty store has no scopes to name — the correction stays absent
    // rather than printing an empty list, the same rule status/list follow.
    const fresh = await planJson(new MemoryStore(), ['--owner', 'acme', '--json']);
    expect(fresh.routes).toEqual([]);
    expect(fresh).not.toHaveProperty('knownScopes');
    expect(fresh).not.toHaveProperty('unknownScopes');
  });

  it('text appends the does-not-know line after a populated plan', async () => {
    const store = new MemoryStore();
    const nodes = new DriveNodes(store);
    executeNodeFleet('join', ['--node', 'box', '--owner', 'ops'], nodes);
    executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'ops'], nodes);
    const out = await planText(store, ['--owner', 'ops,typo']);
    expect(out).toContain('j1 -> box');
    expect(out).toContain("This store does not know requested scope 'typo' — it knows: ops.");
  });

  it('text appends the line after a counted-jobs empty plan planEmpty cannot name', async () => {
    const store = new MemoryStore();
    const nodes = new DriveNodes(store);
    executeNodeFleet('join', ['--node', 'box', '--owner', 'ops'], nodes);
    // j1 is producer-withdrawn under 'ops': the requested set still holds a
    // job, so planEmpty counts it (as withdrawn) instead of naming the
    // store's scopes — the missing-scope line still owes the 'typo'
    // correction the populated case prints.
    executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'ops'], nodes);
    executeNodeFleet('withdraw', ['--job', 'j1', '--owner', 'ops'], nodes);
    const out = await planText(store, ['--owner', 'ops,typo']);
    expect(out).toContain('No routable jobs.');
    expect(out).toContain('1 withdrawn');
    expect(out).toContain("This store does not know requested scope 'typo' — it knows: ops.");
  });
});

describe('plan --json empty carries the queue reading text prints', () => {
  async function planJson(store: NodesStore, args: string[]): Promise<Record<string, unknown>> {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      expect(await cmdNodeFleet('plan', args, { store })).toBe(0);
      return JSON.parse(lines.at(-1)!);
    } finally { vi.restoreAllMocks(); }
  }

  it('a node-less scope leads with join and keeps the enqueue command', async () => {
    const store = new MemoryStore();
    const nodes = new DriveNodes(store);
    executeNodeFleet('join', ['--node', 'box', '--owner', 'ops'], nodes);
    // 'acme' has no node: the join leads exactly as the text note prints it,
    // and knownScopes beside it corrects a mistyped scope without parsing
    // either command.
    const out = await planJson(store, ['--owner', 'acme', '--json']);
    expect(out.routes).toEqual([]);
    expect(out.knownScopes).toEqual(['ops']);
    expect(out.empty).toEqual({ jobs: 0,
      join: 'phm node join --owner acme --watch',
      enqueue: 'phm node enqueue --job <id> --owner acme' });
  });

  it('a served scope with no jobs carries only the enqueue command', async () => {
    const store = new MemoryStore();
    const nodes = new DriveNodes(store);
    executeNodeFleet('join', ['--node', 'box', '--owner', 'ops'], nodes);
    // 'ops' owns a node, so nothing leads with a join — the empty queue takes
    // the plain enqueue line, and no scope correction attaches.
    const out = await planJson(store, ['--owner', 'ops', '--json']);
    expect(out.routes).toEqual([]);
    expect(out).not.toHaveProperty('knownScopes');
    expect(out).not.toHaveProperty('unknownScopes');
    expect(out.empty).toEqual({ jobs: 0, enqueue: 'phm node enqueue --job <id> --owner ops' });
  });

  it('a bare plan on an empty store targets <scope> in both commands', async () => {
    const out = await planJson(new MemoryStore(), ['--json']);
    expect(out.routes).toEqual([]);
    expect(out.empty).toEqual({ jobs: 0,
      join: 'phm node join --owner <scope> --watch',
      enqueue: 'phm node enqueue --job <id> --owner <scope>' });
  });

  it('a populated route set carries no empty field', async () => {
    const store = new MemoryStore();
    const nodes = new DriveNodes(store);
    executeNodeFleet('join', ['--node', 'box', '--owner', 'acme'], nodes);
    executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'acme'], nodes);
    const out = await planJson(store, ['--owner', 'acme', '--json']);
    expect((out.routes as unknown[]).length).toBeGreaterThan(0);
    expect(out).not.toHaveProperty('empty');
  });

  it('jobs that are all claimed or finished report the state tally, not an empty queue', async () => {
    const store = new MemoryStore();
    const nodes = new DriveNodes(store);
    const joined = executeNodeFleet('join', ['--node', 'box', '--owner', 'acme', '--slots', '4'], nodes) as { session: number };
    for (const jobId of ['j1', 'j2', 'j3']) executeNodeFleet('enqueue', ['--job', jobId, '--owner', 'acme'], nodes);
    // j3 is withdrawn by its producer up front; the other two are pulled —
    // one stays claimed-running, the other completes. None is routable, so
    // routes reads empty while the scope still holds three jobs — the tally
    // says which states they sit in, whichever pull order served them.
    executeNodeFleet('withdraw', ['--job', 'j3', '--owner', 'acme'], nodes);
    const claims: { jobId: string; token: number; leaderToken: number }[] = [];
    for (let i = 0; i < 2; i++) {
      const pulled = executeNodeFleet('pull', ['--node', 'box', '--session', String(joined.session)], nodes) as
        { pulled: boolean; claim: { jobId: string; token: number; leaderToken: number } };
      expect(pulled.pulled).toBe(true);
      claims.push(pulled.claim);
    }
    const done = claims[1]!;
    executeNodeFleet('complete', ['--job', done.jobId, '--node', 'box', '--session', String(joined.session),
      '--token', String(done.token), '--leader-token', String(done.leaderToken)], nodes);
    const out = await planJson(store, ['--owner', 'acme', '--json']);
    expect(out.routes).toEqual([]);
    expect(out.empty).toEqual({ jobs: 3, states: { pending: 0, running: 1, completed: 1, withdrawn: 1 } });
  });

  it('a snapshot that cannot be read reports unreadable, never a guessed empty queue', async () => {
    // plan's own read succeeds; the diagnostic snapshot after it fails. The
    // envelope must say the queue state is unknown rather than invent an
    // empty queue with commands to run.
    const inner = new MemoryStore();
    let calls = 0;
    const store: NodesStore = {
      transaction<T>(fn: (state: NodesState) => T): T {
        calls += 1;
        if (calls === 2) throw new Error('snapshot unavailable');
        return inner.transaction(fn);
      },
    };
    const out = await planJson(store, ['--json']);
    expect(out.routes).toEqual([]);
    expect(out.empty).toEqual({ unreadable: true });
  });
});

describe('unrouted-job join fixes carry --watch on the standalone path', () => {
  // One live node under 'ops' with zero advertised slots and three unrouted
  // jobs: j1 has no node in its owner scope at all (the join fix), j2 has a
  // node that lacks its cap (the caps fix, which names a concrete rejoin),
  // j3 fits the node but the node advertises no slots (the capacity fix,
  // which names no join command).
  function seed(): { store: MemoryStore; nodes: DriveNodes } {
    const store = new MemoryStore();
    const nodes = new DriveNodes(store);
    const joined = executeNodeFleet('join', ['--node', 'box', '--owner', 'ops'], nodes);
    executeNodeFleet('beat', ['--node', 'box', '--session', String(joined['session']), '--slots', '0'], nodes);
    executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'acme'], nodes);
    executeNodeFleet('enqueue', ['--job', 'j2', '--owner', 'ops', '--requires', 'build'], nodes);
    executeNodeFleet('enqueue', ['--job', 'j3', '--owner', 'ops'], nodes);
    return { store, nodes };
  }
  const fixOf = (out: Record<string, unknown>, jobId: string): string | undefined =>
    (out['routes'] as { jobId: string; fix?: string }[]).find(r => r.jobId === jobId)?.fix;
  const jobFixOf = (out: Record<string, unknown>, jobId: string): string | undefined =>
    (out['jobs'] as { id: string; route?: { fix?: string } }[]).find(j => j.id === jobId)?.route?.fix;

  it('the pool endpoint keeps the bare join hint; the standalone path adds --watch', () => {
    const { nodes } = seed();
    // executeNodeFleet is the SSH/pool endpoint: rejoinWatch stays unset, so
    // the fix keeps the bare join — pool joins release their probe session and
    // `join --watch` is refused there.
    const pooled = executeNodeFleet('plan', ['--owner', 'acme'], nodes);
    expect(fixOf(pooled, 'j1')).toBe("No live node belongs to owner 'acme'. This store knows: ops. Run: phm node join --owner acme");

    // runNodeFleet with rejoinWatch is the standalone CLI path: the same fix
    // ends in --watch so the pasted join also holds the session live.
    const local = runNodeFleet('plan', parseNodeFleetFlags('plan', ['--owner', 'acme']), nodes, () => 'unknown', { rejoinWatch: true });
    expect(fixOf(local, 'j1')).toBe("No live node belongs to owner 'acme'. This store knows: ops. Run: phm node join --owner acme --watch");
  });

  it('status and list carry the same hint; a fix naming no join is untouched', () => {
    const { nodes } = seed();
    for (const verb of ['status', 'list'] as const) {
      const out = runNodeFleet(verb, parseNodeFleetFlags(verb, ['--owner', 'acme,ops']), nodes, () => 'unknown', { rejoinWatch: true });
      expect(fixOf(out, 'j1'), verb).toContain('phm node join --owner acme --watch');
      // The caps fix ends in its concrete rejoin — the declared profile,
      // slot bound included when the join set one — so it carries --watch
      // too. This node's zero came from a beat, not a --slots 0 join, so the
      // rejoin carries no --slots: printing the live zero would pin a
      // transient bound the next measured beat would have re-derived.
      expect(fixOf(out, 'j2'), verb).toBe("No node owned by 'ops' advertises every required cap (build). On box, leave and rejoin — phm node leave --node box --session 1; then rejoin with: phm node join --node box --owner ops --caps build --watch");
      // The capacity fix names no join command, so it is never rewritten —
      // and a beat-advertised zero gets the per-beat remedy, not the
      // declared-bound one.
      expect(fixOf(out, 'j3'), verb).toBe("Nodes owned by 'ops' advertise zero job slots. The zero came from the node's beats, not a --slots 0 it joined with — a measured hold the capacity sample cannot express (cpu or host-slot pressure) sends --slots 0 every keep-alive pass, and a deliberate beat --slots 0 records identically. Wait for the node's own capacity measurement to report free slots again — the next measured beat re-derives the advertised slots, so --slots on one beat or a rejoin changes only the bound that measurement then applies.");
    }
  });

  it('jobs[].route.fix spells the same fix routes[] reports, --watch included', () => {
    const { nodes } = seed();
    for (const verb of ['status', 'list'] as const) {
      const out = runNodeFleet(verb, parseNodeFleetFlags(verb, ['--owner', 'acme,ops']), nodes, () => 'unknown', { rejoinWatch: true });
      // The JobView contract pins route.fix identical to the routes[] entry —
      // a --json consumer reading the per-job field must get the keep-alive
      // join, not the bare spelling that dies 30 s after its last beat.
      for (const jobId of ['j1', 'j2', 'j3']) {
        expect(jobFixOf(out, jobId), `${verb} ${jobId}`).toBe(fixOf(out, jobId));
      }
      expect(jobFixOf(out, 'j1'), verb).toContain('phm node join --owner acme --watch');
      expect(jobFixOf(out, 'j2'), verb).toContain('phm node join --node box --owner ops --caps build --watch');
      // The pool endpoint rewrites neither spelling: pool joins refuse --watch.
      const pooled = executeNodeFleet(verb, ['--owner', 'acme,ops'], nodes);
      for (const jobId of ['j1', 'j2', 'j3']) {
        expect(jobFixOf(pooled, jobId), `pool ${verb} ${jobId}`).toBe(fixOf(pooled, jobId));
      }
      expect(jobFixOf(pooled, 'j1'), verb).not.toContain('--watch');
    }
  });

  it('status text shows the watch hint on the pending job line end to end', async () => {
    const { store } = seed();
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], { store })).toBe(0);
      expect(lines.at(-1)).toContain("job j1 pending — No live node belongs to owner 'acme'. This store knows: ops. Run: phm node join --owner acme --watch");
    } finally { vi.restoreAllMocks(); }
  });

  it('plan text groups unrouted jobs that share one fix; distinct fixes keep their own lines', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      // Three jobs under 'acme', a scope no node serves: every route carries
      // the same owner fix, so text plan prints them as one comma-joined
      // line instead of repeating the sentence per job.
      const shared = new MemoryStore();
      const sharedNodes = new DriveNodes(shared);
      for (const jobId of ['a1', 'a2', 'a3']) {
        executeNodeFleet('enqueue', ['--job', jobId, '--owner', 'acme'], sharedNodes);
      }
      expect(await cmdNodeFleet('plan', ['--owner', 'acme'], { store: shared })).toBe(0);
      expect(lines.at(-1)).toBe("a1, a2, a3 -> nobody. No live node belongs to owner 'acme'. Run: phm node join --owner acme --watch");
      lines.length = 0;
      // seed()'s j2/j3 sit under 'ops' and each carry a different fix (caps,
      // capacity), so each keeps its own line — grouping never merges
      // distinct reasons. (j1's 'acme' owner fix is covered by the
      // shared-fix case above.)
      const { store } = seed();
      expect(await cmdNodeFleet('plan', ['--owner', 'ops'], { store })).toBe(0);
      const out = lines.at(-1)!;
      expect(out.split('\n')).toHaveLength(2);
      expect(out).toContain("j2 -> nobody.");
      expect(out).toContain("j3 -> nobody.");
    } finally { vi.restoreAllMocks(); }
  });
});

describe('an unrouted job under a scope no node serves names the scopes the store knows', () => {
  // `phm node enqueue --owner acmee` (a typo of 'acme') used to answer a fix
  // that taught `join --owner acmee` — fragmenting the registry — while every
  // sibling surface (plan's empty note, status/list's empty scope, join's
  // knownScopes, absent result/withdraw) already names the scopes the store
  // does know. The first-join route fix now carries the same "This store
  // knows" clause, so plan, status/list routes and jobs[].route.fix, result
  // and the enqueue route annotation all print it — and it is advice, never
  // a refusal: a deliberate new scope still joins exactly as typed.
  const routeFix = (out: Record<string, unknown>, jobId: string): string | undefined =>
    (out['routes'] as { jobId: string; fix?: string }[]).find(r => r.jobId === jobId)?.fix;

  it('names node and job scopes beyond the job\'s own owner, sorted and deduped', () => {
    const nodes = new DriveNodes(new MemoryStore());
    executeNodeFleet('join', ['--node', 'box', '--owner', 'acme'], nodes);
    // A job-only scope counts too — ownerScopesFromState's definition of
    // "known" — so 'ops' is named even though no node ever joined it.
    executeNodeFleet('enqueue', ['--job', 'j-ops', '--owner', 'ops'], nodes);
    executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'acmee'], nodes);
    const out = executeNodeFleet('plan', ['--owner', 'acmee'], nodes);
    // The job's own owner is excluded: 'acmee' exists only because j1 does,
    // so listing it would answer the typo with itself.
    expect(routeFix(out, 'j1')).toBe("No live node belongs to owner 'acmee'. This store knows: acme, ops. Run: phm node join --owner acmee");
  });

  it('a store that knows no other scope keeps the bare first-join fix', () => {
    // Two jobs under one fresh scope: 'acmee' exists only because they do, so
    // excluding the job's own owner leaves nothing to name — the clause is
    // absent rather than echoing the scope back.
    const nodes = new DriveNodes(new MemoryStore());
    executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'acmee'], nodes);
    executeNodeFleet('enqueue', ['--job', 'j2', '--owner', 'acmee'], nodes);
    const out = executeNodeFleet('plan', ['--owner', 'acmee'], nodes);
    for (const jobId of ['j1', 'j2']) {
      expect(routeFix(out, jobId), jobId).toBe("No live node belongs to owner 'acmee'. Run: phm node join --owner acmee");
    }
  });

  it('the enqueue route annotation and status jobs[].route.fix carry the same clause', async () => {
    const store = new MemoryStore();
    const nodes = new DriveNodes(store);
    executeNodeFleet('join', ['--node', 'box', '--owner', 'acme'], nodes);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      expect(await cmdNodeFleet('enqueue', ['--job', 'typo-1', '--owner', 'acmee'], { store })).toBe(0);
      expect(lines.at(-1)).toBe("Enqueued typo-1. No live node belongs to owner 'acmee'. This store knows: acme. Run: phm node join --owner acmee --watch");
      lines.length = 0;
      // --json consumers read the same fix on the route object.
      expect(await cmdNodeFleet('enqueue', ['--job', 'typo-2', '--owner', 'acmee', '--json'], { store })).toBe(0);
      expect(JSON.parse(lines.at(-1)!)).toMatchObject({ command: 'enqueue', jobId: 'typo-2', enqueued: true,
        route: { nodeId: null, fix: "No live node belongs to owner 'acmee'. This store knows: acme. Run: phm node join --owner acmee --watch" } });
      lines.length = 0;
      // status inlines the same fix on the job's route field.
      expect(await cmdNodeFleet('status', ['--owner', 'acmee'], { store })).toBe(0);
      const jobLine = lines.at(-1)!.split('\n').find(l => l.startsWith('job typo-1'))!;
      expect(jobLine).toContain("This store knows: acme.");
      expect(jobLine).toContain('phm node join --owner acmee --watch');
    } finally { vi.restoreAllMocks(); }
  });
});

describe('join names the other owner scopes the store knows', () => {
  // A mistyped --owner is silent at join: the node lands in a scope the store
  // may not know while populated ones exist, and only a later status/list on
  // the empty scope names them. The standalone join reply names the scopes it
  // does not — minus the ones this node joined — in --json and text, the same
  // correction the scoped verbs print on an empty view.
  async function joinReply(store: MemoryStore, args: string[]): Promise<{ code: number; json?: Record<string, unknown>; text?: string }> {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const code = await cmdNodeFleet('join', args, { store });
      const last = lines.at(-1)!;
      return { code, ...(args.includes('--json') ? { json: JSON.parse(last) as Record<string, unknown> } : { text: last }) };
    } finally { vi.restoreAllMocks(); }
  }

  it('names other known scopes in text and --json, never the joined ones', async () => {
    const store = new MemoryStore();
    const nodes = new DriveNodes(store);
    executeNodeFleet('join', ['--node', 'box', '--owner', 'ops'], nodes);
    executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'personal'], nodes);
    const text = await joinReply(store, ['--node', 'laptop', '--owner', 'acme', '--caps', 'build']);
    expect(text.code).toBe(0);
    expect(text.text).toContain('This store also knows owner scopes: ops, personal');
    // acme is the scope this node joined, so it is never named as an "other".
    expect(text.text).not.toContain('owner scopes: acme');
    const json = await joinReply(store, ['--node', 'tablet', '--owner', 'globex', '--caps', 'build', '--json']);
    expect(json.code).toBe(0);
    expect(json.json).toMatchObject({ command: 'join', owners: ['globex'], knownScopes: ['acme', 'ops', 'personal'] });
  });

  it('omits the hint when the join covers every scope the store knows', async () => {
    const store = new MemoryStore();
    const nodes = new DriveNodes(store);
    executeNodeFleet('join', ['--node', 'box', '--owner', 'ops'], nodes);
    // Joining the one populated scope leaves no "other" scope to name.
    const same = await joinReply(store, ['--node', 'laptop', '--owner', 'ops', '--caps', 'build', '--json']);
    expect(same.code).toBe(0);
    expect(same.json).toMatchObject({ command: 'join', owners: ['ops'] });
    expect(same.json).not.toHaveProperty('knownScopes');
    // A multi-owner join that already spans every known scope names none either.
    const store2 = new MemoryStore();
    const nodes2 = new DriveNodes(store2);
    executeNodeFleet('join', ['--node', 'box', '--owner', 'ops'], nodes2);
    const multi = await joinReply(store2, ['--node', 'laptop', '--owner', 'ops,personal', '--caps', 'build']);
    expect(multi.code).toBe(0);
    expect(multi.text).not.toContain('also knows owner scopes');
  });

  it('a fresh store joins with no knownScopes — there is no other scope to name', async () => {
    const store = new MemoryStore();
    const json = await joinReply(store, ['--node', 'laptop', '--owner', 'acme', '--caps', 'build', '--json']);
    expect(json.code).toBe(0);
    expect(json.json).toMatchObject({ command: 'join', owners: ['acme'] });
    expect(json.json).not.toHaveProperty('knownScopes');
    const text = await joinReply(store, ['--node', 'desktop', '--owner', 'acme', '--caps', 'build']);
    expect(text.text).not.toContain('also knows owner scopes');
  });
});

describe('absent result/withdraw under an unknown owner names the scopes the store knows', () => {
  // `phm node result --job X --owner typo` and `phm node withdraw` answered a
  // bare `absent` while status, plan, join and the missing-flag refusal all
  // name the scopes a store does know — the same typo correction, on the two
  // verbs a contributor reaches for after enqueue. The hint names scopes
  // only, never which holds the job: another scope's job still answers
  // absent, so the correction cannot reveal cross-scope work.
  function scopedStore(): DriveNodes {
    const nodes = new DriveNodes(new MemoryStore());
    executeNodeFleet('join', ['--node', 'box', '--owner', 'acme'], nodes);
    executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'acme'], nodes);
    return nodes;
  }

  it('result absent under an unknown owner carries knownScopes, sorted like join', () => {
    const nodes = scopedStore();
    executeNodeFleet('enqueue', ['--job', 'j2', '--owner', 'ops'], nodes);
    expect(executeNodeFleet('result', ['--job', 'j9', '--owner', 'typo'], nodes))
      .toMatchObject({ jobId: 'j9', state: 'absent', knownScopes: ['acme', 'ops'] });
  });

  it('withdraw absent under an unknown owner carries the same knownScopes', () => {
    const nodes = scopedStore();
    expect(executeNodeFleet('withdraw', ['--job', 'j9', '--owner', 'typo'], nodes))
      .toMatchObject({ jobId: 'j9', state: 'absent', knownScopes: ['acme'] });
  });

  it('a known owner keeps the bare absent — the job id, not the scope, is the miss', () => {
    const nodes = scopedStore();
    // 'acme' is a real scope; j9 simply is not a job under it. Naming scopes
    // here would misread a job-id typo as an owner typo.
    for (const out of [
      executeNodeFleet('result', ['--job', 'j9', '--owner', 'acme'], nodes),
      executeNodeFleet('withdraw', ['--job', 'j9', '--owner', 'acme'], nodes),
    ]) {
      expect(out).toMatchObject({ state: 'absent' });
      expect(out).not.toHaveProperty('knownScopes');
    }
  });

  it('non-absent outcomes never carry knownScopes', () => {
    const nodes = scopedStore();
    expect(executeNodeFleet('result', ['--job', 'j1', '--owner', 'typo'], nodes))
      .toMatchObject({ state: 'absent' });
    expect(executeNodeFleet('result', ['--job', 'j1', '--owner', 'acme'], nodes))
      .toMatchObject({ state: 'pending' });
    expect(executeNodeFleet('result', ['--job', 'j1', '--owner', 'acme'], nodes))
      .not.toHaveProperty('knownScopes');
  });

  it('an empty store keeps the bare absent — there is no scope to correct toward', () => {
    const nodes = new DriveNodes(new MemoryStore());
    for (const verb of ['result', 'withdraw'] as const) {
      const args = verb === 'result' ? ['--job', 'j9', '--owner', 'typo'] : ['--job', 'j9', '--owner', 'typo'];
      const out = executeNodeFleet(verb, args, nodes);
      expect(out, verb).toMatchObject({ state: 'absent' });
      expect(out, verb).not.toHaveProperty('knownScopes');
    }
  });

  it('the job under a real scope still answers absent — knownScopes names scopes, not the job', async () => {
    const store = new MemoryStore();
    const nodes = new DriveNodes(store);
    executeNodeFleet('join', ['--node', 'box', '--owner', 'acme'], nodes);
    executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'acme'], nodes);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      expect(await cmdNodeFleet('result', ['--job', 'j1', '--owner', 'typo', '--json'], { store })).toBe(0);
      const parsed = JSON.parse(lines.at(-1)!);
      expect(parsed).toMatchObject({ command: 'result', jobId: 'j1', state: 'absent', knownScopes: ['acme'] });
      // The job exists under 'acme', but the reply must not say so — only the
      // scope list, exactly like status's empty-scope projection: no owner,
      // result or completion fields that would name where j1 really lives.
      expect(parsed).not.toHaveProperty('owner');
      expect(parsed).not.toHaveProperty('result');
      expect(parsed).not.toHaveProperty('completedBy');
      lines.length = 0;
      expect(await cmdNodeFleet('result', ['--job', 'j1', '--owner', 'typo'], { store })).toBe(0);
      expect(lines.at(-1)).toContain('absent');
      expect(lines.at(-1)).toContain('this store knows owner scopes: acme');
      lines.length = 0;
      expect(await cmdNodeFleet('withdraw', ['--job', 'j1', '--owner', 'typo'], { store })).toBe(0);
      expect(lines.at(-1)).toContain('This store knows owner scopes: acme');
    } finally { vi.restoreAllMocks(); }
  });
});
