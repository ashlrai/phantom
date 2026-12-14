/**
 * ashlr_agent_bus_board_read: the shared task board's scoped reads over the
 * native MCP surface — the same `BusBoard` methods `phm bus thread
 * list|read|pending|hops|receipts`, `phm bus task list` and single-peer
 * `phm bus board pending` dispatch, where `ashlr_agent_bus_board` serves
 * only the fleet-wide `pendingAll` digest and the isolated fleet server's
 * `fleet_bus_board_read` wraps the identical adapter. An MCP-connected
 * agent can now answer "what did this thread say, what tasks does it
 * carry, did that delivery get acknowledged, what is pending for this
 * peer" — with every per-op filter — without shelling out to `phm`.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * schema validation, the strict argument allowlist that refuses caller
 * roots/paths/clocks, out-of-scope filters and every malformed value
 * before any store read, the KILL switch never gating a read, and the
 * shared secret scrub every native result passes — while the read itself
 * runs against the hermetic ASHLR_HOME exactly as `phm` resolves it: the
 * board, queue and identity registry roots stay server-owned and the board
 * is written through the same `BusBoard` the CLI uses. Direct
 * `readAgentBusBoardRead` calls with an injected `open` cover the
 * missing/unavailable/refused union without a store.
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
import {
  readAgentBusBoardRead, type AgentBusBoardOpen,
} from '../src/core/agents/bus-board-read-mcp.js';
import { BusBoard } from '../src/core/fleet/bus-board.js';
import { SharedStore } from '../src/core/fleet/shared-store.js';

const NAME = 'ashlr_agent_bus_board_read';

let home: string;
let fleetRoot: string;
let boardRoot: string;
let queueRoot: string;
const cfg = { foundry: {} } as AshlrConfig;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bus-board-read-mcp-'));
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

/** The board at the paths the shared open derives for the default fleet
 * root — `<dirname(fleetRoot)>/bus` for state, `<fleetRoot>/bus-queue`
 * for the fleet queue. */
function board() {
  return new BusBoard({ root: boardRoot, fleet: new SharedStore(queueRoot, 60_000), cfg });
}

interface ThreadRow { id: string; members: string[] }
interface DeliveryRow { id: string; threadId: string; sender: string; recipient: string }
interface TaskRow { id: string; threadId: string; itemId: string; hold?: string }
interface ReceiptRow { deliveryId: string; recipient: string; receivedAt: string }
interface PendingPeers {
  peer: string;
  claims: string;
  threads: ThreadRow[];
  deliveries: { matched: number; truncated: boolean; items: DeliveryRow[] };
  tasks: { matched: number; truncated: boolean; items: TaskRow[] };
}

/** Two threads, two senders, two posts in alpha, two fleet items — every
 * op and filter has a live target. */
async function populatedBoard() {
  register('nova');
  register('ghost');
  register('atlas');
  const store = board();
  const alpha = store.createThread('nova', 'Alpha thread').id;
  store.joinThread('ghost', alpha);
  const first = await store.post('nova', alpha, 'alpha work needs review');
  const second = await store.post('nova', alpha, 'second alpha note');
  store.createTask('nova', alpha, 'item-alpha', 'Alpha task');
  const beta = store.createThread('atlas', 'Beta thread').id;
  store.joinThread('nova', beta);
  await store.post('atlas', beta, 'beta note for the record');
  store.createTask('atlas', beta, 'item-beta', 'Beta task');
  return { store, alpha, beta, first, second };
}

const read = async (args: Record<string, unknown>) => {
  const result = await callNativeTool(NAME, args);
  expect(result.isError, JSON.stringify(args)).not.toBe(true);
  return payload(result);
};

describe('ashlr_agent_bus_board_read registration', () => {
  it('is a read-class native tool with the op-dispatched filter schema', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toMatchObject({
      type: 'object', required: ['op'], additionalProperties: false,
      properties: {
        op: { type: 'string', enum: ['pending', 'threads', 'thread', 'thread-pending', 'thread-hops', 'thread-receipts', 'tasks', 'capacity'] },
        peer: { type: 'string' }, thread: { type: 'string' },
        job: { type: 'string' }, id: { type: 'string' }, contains: { type: 'string' },
        since: { type: 'string' }, before: { type: 'string' },
        from: { type: 'string' }, excludeFrom: { type: 'string' },
        limit: { type: 'integer' },
      },
    });
  });
});

describe('ashlr_agent_bus_board_read argument gates', () => {
  it('refuses a missing or unknown op before any store read', async () => {
    for (const args of [{}, { op: 'bogus' }, { op: 5 }, { op: null }, { op: '' }]) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('refuses caller roots, runs dirs, clocks and unknown keys', async () => {
    for (const key of ['root', 'runsDir', 'cwd', 'now', 'path', 'home', 'busRoot', 'agent', 'extra', 'after', 'all']) {
      const result = await callNativeTool(NAME, { op: 'threads', [key]: '/tmp/evil' });
      expect(result.isError, key).toBe(true);
    }
  });

  it('refuses filters the op\'s CLI counterpart never takes — the same per-command sets', async () => {
    const bad: Record<string, unknown>[] = [
      // thread is required on the five scoped ops and refused on the other two.
      { op: 'thread' }, { op: 'thread-pending' }, { op: 'thread-hops' },
      { op: 'thread-receipts' }, { op: 'tasks' },
      { op: 'pending', thread: 't-1' }, { op: 'threads', thread: 't-1' },
      // Time bounds need a recorded timestamp — never the undated lists.
      { op: 'threads', since: '1h' }, { op: 'tasks', thread: 't', before: '1h' },
      // contains never applies to receipt rows.
      { op: 'thread-receipts', thread: 't', contains: 'x' },
      // Sender filters live on the delivery reads and pending only.
      { op: 'threads', from: 'nova' }, { op: 'tasks', thread: 't', excludeFrom: 'nova' },
      { op: 'thread-receipts', thread: 't', from: 'nova' },
      // id never applies to the title lists.
      { op: 'threads', id: 'env-1' }, { op: 'tasks', thread: 't', id: 'env-1' },
      // job scopes pending/threads/tasks only.
      { op: 'thread', thread: 't', job: 'item-1' }, { op: 'thread-receipts', thread: 't', job: 'item-1' },
      // limit never applies to pending's already-capped digest.
      { op: 'pending', limit: 5 },
      // capacity takes no filter and no thread — every key is refused on it.
      { op: 'capacity', thread: 't-1' }, { op: 'capacity', contains: 'x' }, { op: 'capacity', limit: 5 },
      { op: 'capacity', job: 'item-1' }, { op: 'capacity', id: 'env-1' }, { op: 'capacity', since: '1h' },
      { op: 'capacity', before: '1h' }, { op: 'capacity', from: 'nova' }, { op: 'capacity', excludeFrom: 'nova' },
    ];
    for (const args of bad) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('refuses malformed labels, needles, grammars and times before any store read', async () => {
    const bad: Record<string, unknown>[] = [
      { op: 'threads', peer: 'has space' }, { op: 'threads', peer: '' }, { op: 'threads', peer: 5 },
      { op: 'thread', thread: 'has space', peer: 'nova' }, { op: 'thread', thread: '', peer: 'nova' },
      { op: 'thread', thread: 5, peer: 'nova' },
      { op: 'thread', thread: 't', peer: 'nova', from: 'has space' }, { op: 'thread', thread: 't', peer: 'nova', from: '' },
      { op: 'thread', thread: 't', peer: 'nova', excludeFrom: 'has space' },
      { op: 'pending', job: 'has space' }, { op: 'pending', job: '' }, { op: 'pending', job: 5 },
      { op: 'thread', thread: 't', peer: 'nova', id: 'has space' }, { op: 'thread', thread: 't', peer: 'nova', id: '' }, { op: 'thread', thread: 't', peer: 'nova', id: 5 },
      { op: 'threads', contains: '' }, { op: 'threads', contains: '   ' }, { op: 'threads', contains: 'x'.repeat(513) }, { op: 'threads', contains: 5 },
      { op: 'thread', thread: 't', peer: 'nova', since: 'bogus' }, { op: 'thread', thread: 't', peer: 'nova', since: '0x10' },
      { op: 'thread', thread: 't', peer: 'nova', since: 5 }, { op: 'thread', thread: 't', peer: 'nova', before: 'bogus' },
      { op: 'thread', thread: 't', peer: 'nova', since: '1969-12-31T23:59:59.000Z' },
      { op: 'threads', limit: 0 }, { op: 'threads', limit: 1001 }, { op: 'threads', limit: 1.5 }, { op: 'threads', limit: 'x' }, { op: 'threads', limit: null },
    ];
    for (const args of bad) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    const page = await read({ op: 'threads', peer: 'nova' });
    expect(page['status']).toBe('missing');
  });
});

describe('ashlr_agent_bus_board_read open states', () => {
  it('reports a verified-empty board on missing state — never an invented page', async () => {
    const page = await read({ op: 'threads', peer: 'nova' });
    expect(page['status']).toBe('missing');
    expect(page).not.toHaveProperty('result');
    expect(page['schemaVersion']).toBe(1);
    expect(page['snapshotKind']).toBe('local-persisted');
    expect(page['authority']).toBe('none');
    expect(typeof page['generatedAt']).toBe('string');
  });

  it('keeps unavailable honest — a damaged store never reads as an empty board', async () => {
    await populatedBoard();
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'config.json'), 'not json\n');
    const result = await callNativeTool(NAME, { op: 'threads', peer: 'nova' });
    expect(result.isError).not.toBe(true);
    const page = payload(result);
    expect(page['status']).toBe('unavailable');
    expect(page).not.toHaveProperty('result');
  });

  it('maps the open union through the injected seam — missing, unavailable, refused, ok', async () => {
    const missing = await readAgentBusBoardRead(
      { op: 'threads', peer: 'nova' }, { open: () => ({ status: 'missing' }) });
    expect(missing).toMatchObject({ status: 'missing' });
    const unavailable = await readAgentBusBoardRead(
      { op: 'threads', peer: 'nova' }, { open: () => ({ status: 'unavailable' }) });
    expect(unavailable).toMatchObject({ status: 'unavailable' });

    const refusing = {
      pending: () => { throw new Error('Thread missing or peer has not joined'); },
      listThreads: () => { throw new Error('Bus storage is busy or unavailable'); },
    } as unknown as BusBoard;
    const openOk: AgentBusBoardOpen = { status: 'ok', board: refusing, fleetRoot, defaultPeer: 'host-peer' };
    const refused = await readAgentBusBoardRead(
      { op: 'pending', peer: 'nova' }, { open: () => openOk });
    expect(refused).toMatchObject({ status: 'refused', reason: 'Thread missing or peer has not joined' });
    const degraded = await readAgentBusBoardRead(
      { op: 'threads', peer: 'nova' }, { open: () => openOk });
    expect(degraded).toMatchObject({ status: 'unavailable' });
    expect(degraded).not.toHaveProperty('reason');
  });
});

describe('ashlr_agent_bus_board_read scoped reads', () => {
  it('lists the peer\'s joined threads and narrows them by contains and job', async () => {
    const { alpha, beta } = await populatedBoard();
    const nova = (await read({ op: 'threads', peer: 'nova' }))['result'] as ThreadRow[];
    expect(nova.map(thread => thread.id).sort()).toEqual([alpha, beta].sort());
    const ghost = (await read({ op: 'threads', peer: 'ghost' }))['result'] as ThreadRow[];
    expect(ghost.map(thread => thread.id)).toEqual([alpha]);
    const atlas = (await read({ op: 'threads', peer: 'atlas' }))['result'] as ThreadRow[];
    expect(atlas.map(thread => thread.id)).toEqual([beta]);

    const titled = (await read({ op: 'threads', peer: 'nova', contains: 'ALPHA' }))['result'] as ThreadRow[];
    expect(titled.map(thread => thread.id)).toEqual([alpha]);
    const cited = (await read({ op: 'threads', peer: 'nova', job: 'item-beta' }))['result'] as ThreadRow[];
    expect(cited.map(thread => thread.id)).toEqual([beta]);
  });

  it('reads a thread\'s deliveries to the peer — historical, filterable, never acknowledging', async () => {
    const { store, alpha } = await populatedBoard();
    const ghostRows = (await read({ op: 'thread', thread: alpha, peer: 'ghost' }))['result'] as DeliveryRow[];
    expect(ghostRows).toHaveLength(2);
    expect(ghostRows.every(row => row.recipient === 'ghost' && row.sender === 'nova' && row.threadId === alpha)).toBe(true);
    const novaRows = (await read({ op: 'thread', thread: alpha, peer: 'nova' }))['result'] as DeliveryRow[];
    expect(novaRows).toHaveLength(2);

    // The same rows thread pending narrows to unacknowledged deliveries.
    const pendingRows = (await read({ op: 'thread-pending', thread: alpha, peer: 'ghost' }))['result'] as DeliveryRow[];
    expect(pendingRows).toHaveLength(2);
    store.acknowledge('ghost', alpha, pendingRows[0]!.id);
    const after = (await read({ op: 'thread-pending', thread: alpha, peer: 'ghost' }))['result'] as DeliveryRow[];
    expect(after).toHaveLength(1);
    expect(after[0]!.id).not.toBe(pendingRows[0]!.id);
    // thread read is historical — the acknowledged delivery still lists.
    const still = (await read({ op: 'thread', thread: alpha, peer: 'ghost' }))['result'] as DeliveryRow[];
    expect(still).toHaveLength(2);
  });

  it('applies the delivery filters — contains, window, exact sender labels, id', async () => {
    const { alpha, first } = await populatedBoard();
    const needle = (await read({ op: 'thread', thread: alpha, peer: 'ghost', contains: 'review' }))['result'] as DeliveryRow[];
    // Only the first post's text carries 'review' — one delivery to ghost.
    expect(needle).toHaveLength(1);
    expect(first.envelopeIds).toContain(needle[0]!.id);

    const fromNova = (await read({ op: 'thread', thread: alpha, peer: 'ghost', from: 'nova' }))['result'] as DeliveryRow[];
    expect(fromNova).toHaveLength(2);
    // Exact peer labels — an agent-ref spelling matches nothing here.
    const agentLabel = (await read({ op: 'thread', thread: alpha, peer: 'ghost', from: 'agent:nova' }))['result'] as DeliveryRow[];
    expect(agentLabel).toHaveLength(0);
    const excluded = (await read({ op: 'thread', thread: alpha, peer: 'ghost', excludeFrom: 'nova' }))['result'] as DeliveryRow[];
    expect(excluded).toHaveLength(0);

    const ghostRows = (await read({ op: 'thread', thread: alpha, peer: 'ghost' }))['result'] as DeliveryRow[];
    const one = ghostRows[0]!.id;
    const byId = (await read({ op: 'thread', thread: alpha, peer: 'ghost', id: one }))['result'] as DeliveryRow[];
    expect(byId.map(row => row.id)).toEqual([one]);

    const windowed = (await read({
      op: 'thread', thread: alpha, peer: 'ghost',
      since: '2000-01-01T00:00:00Z', before: '2000-01-02T00:00:00Z',
    }))['result'] as DeliveryRow[];
    expect(windowed).toHaveLength(0);
    const wide = (await read({ op: 'thread', thread: alpha, peer: 'ghost', since: '2000-01-01T00:00:00Z' }))['result'] as DeliveryRow[];
    expect(wide).toHaveLength(2);
  });

  it('pages row lists with the honest matched/omitted pair', async () => {
    const { alpha } = await populatedBoard();
    const page = await read({ op: 'thread', thread: alpha, peer: 'ghost', limit: 1 });
    expect(page['matched']).toBe(2);
    expect(page['omitted']).toBe(1);
    expect((page['result'] as DeliveryRow[])).toHaveLength(1);
    const all = await read({ op: 'thread', thread: alpha, peer: 'ghost' });
    expect(all).not.toHaveProperty('matched');
    expect(all).not.toHaveProperty('omitted');
  });

  it('projects hops as metadata only and receipts to the sender', async () => {
    const { store, alpha } = await populatedBoard();
    const hops = (await read({ op: 'thread-hops', thread: alpha, peer: 'ghost' }))['result'] as {
      envelopeId: string; threadId: string; sender: string; recipient: string; createdAt: string;
    }[];
    expect(hops).toHaveLength(2);
    expect(hops.every(hop => hop.threadId === alpha && hop.sender === 'nova' && hop.recipient === 'ghost')).toBe(true);
    expect(hops[0]).not.toHaveProperty('content');
    expect(hops[0]).not.toHaveProperty('message');

    // No receipts yet — ghost has not acknowledged anything.
    const before = (await read({ op: 'thread-receipts', thread: alpha, peer: 'nova' }))['result'] as ReceiptRow[];
    expect(before).toEqual([]);
    const pending = (await read({ op: 'thread-pending', thread: alpha, peer: 'ghost' }))['result'] as DeliveryRow[];
    store.acknowledge('ghost', alpha, pending[0]!.id);
    const after = (await read({ op: 'thread-receipts', thread: alpha, peer: 'nova' }))['result'] as ReceiptRow[];
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ deliveryId: pending[0]!.id, recipient: 'ghost' });
    // Receipts are the sender's view: ghost sent nothing in alpha.
    const ghostView = (await read({ op: 'thread-receipts', thread: alpha, peer: 'ghost' }))['result'] as ReceiptRow[];
    expect(ghostView).toEqual([]);
    // --id on receipts keeps only the receipt naming that deliveryId.
    const other = pending[1]!.id;
    const miss = (await read({ op: 'thread-receipts', thread: alpha, peer: 'nova', id: other }))['result'] as ReceiptRow[];
    expect(miss).toEqual([]);
    const hit = (await read({ op: 'thread-receipts', thread: alpha, peer: 'nova', id: pending[0]!.id }))['result'] as ReceiptRow[];
    expect(hit).toHaveLength(1);
  });

  it('lists a thread\'s tasks under contains and job', async () => {
    const { alpha } = await populatedBoard();
    const tasks = (await read({ op: 'tasks', thread: alpha, peer: 'nova' }))['result'] as TaskRow[];
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ threadId: alpha, itemId: 'item-alpha' });
    const titled = (await read({ op: 'tasks', thread: alpha, peer: 'ghost', contains: 'ALPHA' }))['result'] as TaskRow[];
    expect(titled).toHaveLength(1);
    const cited = (await read({ op: 'tasks', thread: alpha, peer: 'nova', job: 'item-alpha' }))['result'] as TaskRow[];
    expect(cited).toHaveLength(1);
    const missed = (await read({ op: 'tasks', thread: alpha, peer: 'nova', job: 'item-beta' }))['result'] as TaskRow[];
    expect(missed).toEqual([]);
  });

  it('reads one peer\'s pending digest — deliveries addressed to it plus joined-thread tasks', async () => {
    const { alpha, beta } = await populatedBoard();
    const ghost = (await read({ op: 'pending', peer: 'ghost' }))['result'] as PendingPeers;
    expect(ghost.peer).toBe('ghost');
    expect(ghost.claims).toBe('readable');
    // Ghost joined alpha only: its two alpha deliveries, its one alpha task.
    expect(ghost.deliveries.matched).toBe(2);
    expect(ghost.tasks.matched).toBe(1);
    expect(ghost.threads.map(thread => thread.id)).toEqual([alpha]);

    const nova = (await read({ op: 'pending', peer: 'nova' }))['result'] as PendingPeers;
    // Nova joined both threads: two alpha deliveries + one beta delivery,
    // both threads' tasks.
    expect(nova.deliveries.matched).toBe(3);
    expect(nova.tasks.matched).toBe(2);
    expect(nova.threads.map(thread => thread.id).sort()).toEqual([alpha, beta].sort());

    // The sender pair resolves through the identity registry like every
    // other bus read's — tasks record no author and stay honest.
    const fromNova = (await read({ op: 'pending', peer: 'nova', from: 'nova' }))['result'] as PendingPeers;
    expect(fromNova.deliveries.matched).toBe(2);
    expect(fromNova.deliveries.items.every(row => row.sender === 'nova')).toBe(true);
    expect(fromNova.tasks.matched).toBe(0);
    const exclNova = (await read({ op: 'pending', peer: 'nova', excludeFrom: 'nova' }))['result'] as PendingPeers;
    expect(exclNova.deliveries.matched).toBe(1);
    expect(exclNova.tasks.matched).toBe(2);
  });

  it('refuses a peer that never joined the thread — a fixed safe reason, never store internals', async () => {
    const { alpha, beta } = await populatedBoard();
    const page = await read({ op: 'thread', thread: alpha, peer: 'atlas' });
    expect(page['status']).toBe('refused');
    expect(page['reason']).toBe('Thread missing or peer has not joined');
    const tasks = await read({ op: 'tasks', thread: beta, peer: 'ghost' });
    expect(tasks['status']).toBe('refused');
    // A well-formed peer that joined nothing still reads an honest empty page.
    const empty = await read({ op: 'threads', peer: 'lurker' });
    expect(empty['status']).toBe('ok');
    expect(empty['result']).toEqual([]);
  });

  it('reports the store-wide write-wall counts on capacity — the same figures readBusBoardCapacity serves', async () => {
    await populatedBoard();
    const page = await read({ op: 'capacity', peer: 'nova' });
    expect(page['status']).toBe('ok');
    expect(page['op']).toBe('capacity');
    expect(page['peer']).toBe('nova');
    // Two threads, two tasks, six deliveries (each post lands one row per
    // thread member: two alpha posts over two members, one beta post over
    // two), zero receipts — inspect()'s committed-state measures, projected
    // to the capacity read's exact field set (pendingDeliveries stays out).
    expect(page['result']).toEqual({
      bytes: expect.any(Number), threads: 2, tasks: 2, deliveries: 6, receipts: 0,
    });
    expect((page['result'] as Record<string, unknown>)['bytes'] as number).toBeGreaterThan(0);
    expect(page['result']).not.toHaveProperty('pendingDeliveries');
    // peer is reported but never scopes the probe — the default label
    // resolves the same store-wide counts.
    const unscoped = await read({ op: 'capacity' });
    expect(unscoped['status']).toBe('ok');
    expect(unscoped['result']).toEqual(page['result']);
  });

  it('keeps capacity honest on a never-written board — missing, never invented zeros', async () => {
    const page = await read({ op: 'capacity' });
    expect(page['status']).toBe('missing');
    expect(page).not.toHaveProperty('result');
    expect(page).not.toHaveProperty('peer');
  });
});
