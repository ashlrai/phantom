/**
 * ashlr_agent_bus_board: the shared task board's fleet-wide pending digest
 * over the native MCP surface — the same `readBusBoardPending`/
 * `BusBoard.pendingAll` read `phm bus board pending`, `phm comms inbox`'s
 * board source, `phm agents bus work mine`'s board section and the
 * isolated fleet server's `fleet_bus_board` serve, so an MCP-connected
 * agent can answer "what is pending on the shared board, fleet-wide, for
 * this job" — with every board filter — without shelling out to `phm` or
 * reaching for the isolated fleet server.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * schema validation, the strict argument allowlist that refuses caller
 * roots/paths/clocks and every malformed filter before any store read,
 * the KILL switch never gating a read, and the shared secret scrub every
 * native result passes — while the read itself runs against the hermetic
 * ASHLR_HOME exactly as `phm` resolves it: the board, queue and identity
 * registry roots stay server-owned and the board is written through the
 * same `BusBoard` the CLI uses.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; the board is populated through `new BusBoard` at the
 * derived `<ASHLR_HOME>/bus` + `<ASHLR_HOME>/fleet/bus-queue` paths and
 * identities through `registerAgentIdentity`. No real ~/.ashlr is touched.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AshlrConfig } from '../src/core/types.js';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import { registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import { BusBoard } from '../src/core/fleet/bus-board.js';
import { SharedStore } from '../src/core/fleet/shared-store.js';

const NAME = 'ashlr_agent_bus_board';

let home: string;
let fleetRoot: string;
let boardRoot: string;
let queueRoot: string;
const cfg = { foundry: {} } as AshlrConfig;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bus-board-mcp-'));
  // Mirror the h1 fixture: ASHLR_HOME relocates the data root while the
  // policy authority (KILL sentinel) and config stay under HOME/.ashlr —
  // here the same directory, exactly as a default install resolves it.
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('PHM_AGENT_ID', '');
  fleetRoot = join(home, '.ashlr', 'fleet');
  boardRoot = join(home, '.ashlr', 'bus');
  queueRoot = join(fleetRoot, 'bus-queue');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;

function register(handle: string) {
  expect(registerAgentIdentity({ handle }, { root: fleetRoot }).status).toBe('created');
}

/** The board at the paths `readBusBoardPending` derives for the default
 * fleet root — `<dirname(busRoot)>/bus` for state, `<busRoot>/bus-queue`
 * for the fleet queue. */
function board() {
  return new BusBoard({ root: boardRoot, fleet: new SharedStore(queueRoot, 60_000), cfg });
}

interface PendingPeers {
  peers: string[];
  claims: string;
  threads: { id: string; members: string[]; pendingDeliveries: number;
    tasks: { open: number; held: number; ambiguous: number; unknown: number } }[];
  deliveries: { matched: number; truncated: boolean;
    items: { id: string; threadId: string; sender: string; recipient: string }[] };
  tasks: { matched: number; truncated: boolean;
    items: { id: string; threadId: string; itemId: string; hold: string; claimed: boolean }[] };
}

/** Two threads, two senders, two fleet items — every filter has a live target. */
async function populatedBoard() {
  register('nova');
  register('ghost');
  register('atlas');
  const store = board();
  const alpha = store.createThread('nova', 'Alpha thread').id;
  store.joinThread('ghost', alpha);
  const alphaPost = await store.post('nova', alpha, 'alpha work needs review');
  store.createTask('nova', alpha, 'item-alpha', 'Alpha task');
  const beta = store.createThread('atlas', 'Beta thread').id;
  store.joinThread('nova', beta);
  await store.post('atlas', beta, 'beta note for the record');
  store.createTask('atlas', beta, 'item-beta', 'Beta task');
  return { store, alpha, beta, alphaPost };
}

const read = async (args: Record<string, unknown> = {}) => {
  const result = await callNativeTool(NAME, args);
  expect(result.isError, JSON.stringify(args)).not.toBe(true);
  return payload(result);
};

describe('ashlr_agent_bus_board registration', () => {
  it('is a read-class native tool with the shared filter schema', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toMatchObject({
      type: 'object', required: [], additionalProperties: false,
      properties: {
        job: { type: 'string' }, id: { type: 'string' }, contains: { type: 'string' },
        since: { type: 'string' }, before: { type: 'string' },
        from: { type: 'string' }, excludeFrom: { type: 'string' },
      },
    });
  });
});

describe('ashlr_agent_bus_board argument gates', () => {
  it('refuses malformed labels, needles, grammars and times before any store read', async () => {
    const bad: Record<string, unknown>[] = [
      { job: 'has space' }, { job: '' }, { job: 'x'.repeat(129) }, { job: 5 }, { job: null },
      { id: 'has space' }, { id: '' }, { id: 5 }, { id: null }, { id: true },
      { contains: '' }, { contains: '   ' }, { contains: 'x'.repeat(513) }, { contains: 5 },
      { since: 'bogus' }, { since: '0x10' }, { since: 5 }, { since: null }, { since: true },
      { since: '1969-12-31T23:59:59.000Z' },
      { before: 'bogus' }, { before: '0x10' }, { before: 5 }, { before: null }, { before: true },
      { before: '1969-12-31T23:59:59.000Z' },
      { from: 'has space' }, { from: '' }, { from: 5 }, { from: null }, { from: true },
      { excludeFrom: 'has space' }, { excludeFrom: '' }, { excludeFrom: 5 }, { excludeFrom: null },
    ];
    for (const args of bad) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('refuses caller roots, runs dirs, clocks and unknown keys', async () => {
    for (const key of ['root', 'runsDir', 'cwd', 'now', 'path', 'home', 'busRoot', 'limit', 'agent', 'extra', 'after']) {
      const result = await callNativeTool(NAME, { [key]: '/tmp/evil' });
      expect(result.isError, key).toBe(true);
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    const page = await read({});
    expect(page['source']).toBe('missing');
  });
});

describe('ashlr_agent_bus_board read', () => {
  it('reports a verified-empty board on missing state — never an invented digest', async () => {
    const page = await read({});
    expect(page['source']).toBe('missing');
    expect(page).not.toHaveProperty('pending');
    expect(page['schemaVersion']).toBe(1);
    expect(page['snapshotKind']).toBe('local-persisted');
    expect(page['authority']).toBe('none');
    expect(typeof page['generatedAt']).toBe('string');
  });

  it('lists the fleet-wide digest with honest peers, claims, rollups and counts', async () => {
    const { alpha, beta } = await populatedBoard();
    const page = await read({});
    expect(page['source']).toBe('available');
    const pending = page['pending'] as PendingPeers;
    expect(pending.claims).toBe('readable');
    expect(pending.peers).toEqual(['atlas', 'ghost', 'nova']);
    // Each post reached every thread member, sender included: 2 posts ×
    // 2 members per thread = 4 unacknowledged deliveries, 2 open tasks.
    expect(pending.deliveries.matched).toBe(4);
    expect(pending.deliveries.truncated).toBe(false);
    expect(pending.tasks.matched).toBe(2);
    expect(pending.tasks.truncated).toBe(false);
    expect(pending.threads).toHaveLength(2);
    const rollupA = pending.threads.find(thread => thread.id === alpha)!;
    expect(rollupA.members.sort()).toEqual(['ghost', 'nova']);
    expect(rollupA.pendingDeliveries).toBe(2);
    expect(rollupA.tasks).toEqual({ open: 1, held: 0, ambiguous: 0, unknown: 0 });
    const rollupB = pending.threads.find(thread => thread.id === beta)!;
    expect(rollupB.pendingDeliveries).toBe(2);
    expect(pending.tasks.items.map(task => task.itemId).sort()).toEqual(['item-alpha', 'item-beta']);
    expect(pending.tasks.items.every(task => task.hold === 'open')).toBe(true);
    // Item text stays the stored untrusted payload: titles for tasks.
    const alphaTask = pending.tasks.items.find(task => task.itemId === 'item-alpha')!;
    expect(alphaTask.claimed).toBe(false);
  });

  it('drops acknowledged deliveries — the digest is pending, not history', async () => {
    const { store, alpha } = await populatedBoard();
    const before = (await read({}))['pending'] as PendingPeers;
    const victim = before.deliveries.items.find(row => row.threadId === alpha && row.recipient === 'ghost')!;
    store.acknowledge('ghost', alpha, victim.id);
    const after = (await read({}))['pending'] as PendingPeers;
    expect(after.deliveries.matched).toBe(before.deliveries.matched - 1);
    expect(after.deliveries.items.some(row => row.id === victim.id)).toBe(false);
  });

  it('applies the job citation — only the cited item\'s threads, tasks and peers survive', async () => {
    await populatedBoard();
    const alpha = (await read({ job: 'item-alpha' }))['pending'] as PendingPeers;
    expect(alpha.deliveries.matched).toBe(2);
    expect(alpha.tasks.matched).toBe(1);
    expect(alpha.tasks.items[0]).toMatchObject({ itemId: 'item-alpha' });
    // peers narrows to the job's thread members only.
    expect(alpha.peers).toEqual(['ghost', 'nova']);
    expect(alpha.threads).toHaveLength(1);

    const beta = (await read({ job: 'item-beta' }))['pending'] as PendingPeers;
    expect(beta.deliveries.matched).toBe(2);
    expect(beta.tasks.matched).toBe(1);
    expect(beta.peers).toEqual(['atlas', 'nova']);

    // An uncited job is an honest empty digest — peers empty, not padded.
    const none = (await read({ job: 'item-none' }))['pending'] as PendingPeers;
    expect(none.deliveries.matched).toBe(0);
    expect(none.tasks.matched).toBe(0);
    expect(none.threads).toEqual([]);
    expect(none.peers).toEqual([]);
  });

  it('applies the exact envelope id — tasks provably never match under it', async () => {
    const { alphaPost, alpha } = await populatedBoard();
    const envelopeId = alphaPost.envelopeIds[0]!;
    const page = (await read({ id: envelopeId }))['pending'] as PendingPeers;
    expect(page.deliveries.matched).toBe(1);
    expect(page.deliveries.items[0]).toMatchObject({ id: envelopeId, threadId: alpha });
    expect(page.tasks.matched).toBe(0);
    expect(page.threads).toHaveLength(1);
    expect(page.threads[0]!.pendingDeliveries).toBe(1);
    expect(page.threads[0]!.tasks).toEqual({ open: 0, held: 0, ambiguous: 0, unknown: 0 });
    // peers still reports board membership — the filter narrows items, not the roster.
    expect(page.peers).toEqual(['atlas', 'ghost', 'nova']);

    const miss = (await read({ id: 'no-such-envelope' }))['pending'] as PendingPeers;
    expect(miss.deliveries.matched).toBe(0);
    expect(miss.tasks.matched).toBe(0);
    expect(miss.threads).toEqual([]);
  });

  it('applies contains over scrubbed display text — deliveries, tasks and thread titles', async () => {
    const { alpha: alphaThread, beta: betaThread } = await populatedBoard();
    const alpha = (await read({ contains: 'alpha' }))['pending'] as PendingPeers;
    // 'alpha work needs review' reaches both alpha-thread members; the
    // 'Alpha task' title matches; the beta thread drops — nothing in it hits.
    expect(alpha.deliveries.matched).toBe(2);
    expect(alpha.tasks.matched).toBe(1);
    expect(alpha.tasks.items[0]).toMatchObject({ itemId: 'item-alpha' });
    expect(alpha.threads.map(thread => thread.id)).toEqual([alphaThread]);
    expect(alpha.peers).toEqual(['atlas', 'ghost', 'nova']);

    const beta = (await read({ contains: 'beta' }))['pending'] as PendingPeers;
    expect(beta.deliveries.matched).toBe(2);
    expect(beta.tasks.matched).toBe(1);
    expect(beta.threads.map(thread => thread.id)).toEqual([betaThread]);

    const review = (await read({ contains: 'REVIEW' }))['pending'] as PendingPeers;
    expect(review.deliveries.matched).toBe(2);
    expect(review.tasks.matched).toBe(0);

    const none = (await read({ contains: 'zzz-no-such-text' }))['pending'] as PendingPeers;
    expect(none.deliveries.matched).toBe(0);
    expect(none.tasks.matched).toBe(0);
    expect(none.threads).toEqual([]);
    expect(none.peers).toEqual(['atlas', 'ghost', 'nova']);
  });

  it('applies the [since, before) window — tasks never match under a time bound', async () => {
    await populatedBoard();
    const since = (await read({ since: '2000-01-01T00:00:00Z' }))['pending'] as PendingPeers;
    expect(since.deliveries.matched).toBe(4);
    expect(since.tasks.matched).toBe(0);
    expect(since.threads).toHaveLength(2);
    expect(since.threads.every(thread => thread.tasks.open === 0)).toBe(true);

    const before = (await read({ before: '2000-01-01T00:00:00Z' }))['pending'] as PendingPeers;
    expect(before.deliveries.matched).toBe(0);
    expect(before.tasks.matched).toBe(0);
    expect(before.threads).toEqual([]);
    expect(before.peers).toEqual(['atlas', 'ghost', 'nova']);

    // Both bounds compose into one window — everything is "now", so a
    // window that ends before now is honestly empty.
    const window = (await read({ since: '2000-01-01T00:00:00Z', before: '2000-01-02T00:00:00Z' }))['pending'] as PendingPeers;
    expect(window.deliveries.matched).toBe(0);
    expect(window.tasks.matched).toBe(0);
    expect(window.threads).toEqual([]);
  });

  it('applies the sender filters through the identity registry — tasks stay honest', async () => {
    await populatedBoard();
    const fromNova = (await read({ from: 'nova' }))['pending'] as PendingPeers;
    expect(fromNova.deliveries.matched).toBe(2);
    expect(fromNova.deliveries.items.every(row => row.sender === 'nova')).toBe(true);
    // `from` never matches tasks — they record no author.
    expect(fromNova.tasks.matched).toBe(0);
    expect(fromNova.threads).toHaveLength(1);

    const exclNova = (await read({ excludeFrom: 'nova' }))['pending'] as PendingPeers;
    expect(exclNova.deliveries.matched).toBe(2);
    expect(exclNova.deliveries.items.every(row => row.sender === 'atlas')).toBe(true);
    // `excludeFrom` drops nothing it cannot prove — both tasks stay listed.
    expect(exclNova.tasks.matched).toBe(2);
    expect(exclNova.threads).toHaveLength(2);

    // Include-then-exclude: a sender both included and excluded matches nothing.
    const both = (await read({ from: 'nova', excludeFrom: 'nova' }))['pending'] as PendingPeers;
    expect(both.deliveries.matched).toBe(0);
    expect(both.tasks.matched).toBe(0);
    expect(both.threads).toEqual([]);

    // An unresolvable ref keeps exact-label matching: no sender is
    // literally 'unregistered', and excludeFrom on it excludes nothing.
    const literal = (await read({ from: 'unregistered' }))['pending'] as PendingPeers;
    expect(literal.deliveries.matched).toBe(0);
    expect(literal.tasks.matched).toBe(0);
    const literalExcl = (await read({ excludeFrom: 'unregistered' }))['pending'] as PendingPeers;
    expect(literalExcl.deliveries.matched).toBe(4);
    expect(literalExcl.tasks.matched).toBe(2);
  });

  it('keeps unavailable honest — a damaged store never reads as an empty board', async () => {
    await populatedBoard();
    // A malformed config is a hard refusal in the strict read — the board
    // reports unavailable, never an invented empty digest.
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'config.json'), 'not json\n');
    const result = await callNativeTool(NAME, {});
    expect(result.isError).not.toBe(true);
    const page = payload(result);
    expect(page['source']).toBe('unavailable');
    expect(page).not.toHaveProperty('pending');
  });
});
