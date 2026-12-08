/**
 * ashlr_agent_bus_board_write: the shared task board's write verbs over the
 * native MCP surface — the same `BusBoard` methods `phm bus thread
 * create|join|post|ack` and `phm bus task create|claim|handoff|renew|
 * release` dispatch, where `ashlr_agent_bus_board` serves only the
 * fleet-wide `pendingAll` digest and `ashlr_agent_bus_board_read` the
 * scoped reads and the isolated fleet server stays read-only by design.
 * An MCP-connected agent can now open a thread, join one, post to it,
 * acknowledge a delivery, file a task and move its fleet claim — the
 * whole board half of the coordination loop — without shelling out to
 * `phm`.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * schema validation, the strict per-op argument allowlist that refuses
 * caller roots/paths/clocks, out-of-scope fields and every malformed
 * value before any store read, the append-class KILL refusal, and the
 * shared secret scrub every native result passes — while the writes
 * themselves run against the hermetic ASHLR_HOME exactly as `phm`
 * resolves it: the board, queue and claim stores stay server-owned and
 * the board is written through the same `BusBoard` the CLI uses.
 * Direct `writeAgentBusBoard` calls with an injected `open` cover the
 * unavailable/refused union without a store.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; the board is populated through the tool itself and
 * `new BusBoard` at the derived `<ASHLR_HOME>/bus` +
 * `<ASHLR_HOME>/fleet/bus-queue` paths. No real ~/.ashlr is touched.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AshlrConfig } from '../src/core/types.js';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import {
  writeAgentBusBoard, type AgentBusBoardWriteOpen,
} from '../src/core/agents/bus-board-write-mcp.js';
import { BusBoard } from '../src/core/fleet/bus-board.js';
import { SharedStore } from '../src/core/fleet/shared-store.js';

const NAME = 'ashlr_agent_bus_board_write';

let home: string;
let fleetRoot: string;
let boardRoot: string;
let queueRoot: string;
const cfg = { foundry: {} } as AshlrConfig;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bus-board-write-mcp-'));
  // Mirror the read suite's fixture: ASHLR_HOME relocates the data root
  // while the policy authority (KILL sentinel) and config stay under
  // HOME/.ashlr — here the same directory, exactly as a default install.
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

/** The board at the paths the shared open derives for the default fleet
 * root — `<dirname(fleetRoot)>/bus` for state, `<fleetRoot>/bus-queue`
 * for the fleet queue. */
function board() {
  return new BusBoard({ root: boardRoot, fleet: new SharedStore(queueRoot, 60_000), cfg });
}

const write = async (args: Record<string, unknown>) => {
  const result = await callNativeTool(NAME, args);
  expect(result.isError, JSON.stringify(args)).not.toBe(true);
  return payload(result);
};

/** A two-member thread with one post and one task — every write op has a
 * live target. */
async function populatedBoard() {
  const created = await write({ op: 'thread-create', peer: 'nova', title: 'Alpha thread' });
  const thread = (created['result'] as { id: string }).id;
  await write({ op: 'thread-join', peer: 'ghost', thread });
  const posted = await write({ op: 'thread-post', peer: 'nova', thread, body: 'alpha work needs review' });
  const task = await write({ op: 'task-create', peer: 'nova', thread, itemId: 'item-alpha', title: 'Alpha task' });
  return { thread, posted, task: task['result'] as { id: string } };
}

describe('ashlr_agent_bus_board_write registration', () => {
  it('is an append-class native tool with the op-dispatched write schema', () => {
    expect(nativeToolSafety(NAME)).toBe('append');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toMatchObject({
      type: 'object', required: ['op'], additionalProperties: false,
      properties: {
        op: { type: 'string', enum: [
          'thread-create', 'thread-join', 'thread-post', 'thread-ack',
          'task-create', 'task-claim', 'task-handoff', 'task-renew', 'task-release',
        ] },
        peer: { type: 'string' }, title: { type: 'string' }, thread: { type: 'string' },
        body: { type: 'string' }, deliveryId: { type: 'string' },
        itemId: { type: 'string' }, task: { type: 'string' }, recipient: { type: 'string' },
      },
    });
  });
});

describe('ashlr_agent_bus_board_write argument gates', () => {
  it('refuses a missing or unknown op before any store read', async () => {
    for (const args of [{}, { op: 'bogus' }, { op: 'read' }, { op: 5 }, { op: null }, { op: '' }]) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('refuses caller roots, runs dirs, clocks and unknown keys', async () => {
    for (const key of ['root', 'queueRoot', 'runsDir', 'cwd', 'now', 'path', 'home', 'busRoot', 'agent', 'extra', 'all', 'job', 'limit']) {
      const result = await callNativeTool(NAME, { op: 'thread-create', title: 't', [key]: '/tmp/evil' });
      expect(result.isError, key).toBe(true);
    }
  });

  it('refuses fields the op\'s CLI counterpart never takes — the same per-command sets', async () => {
    const bad: Record<string, unknown>[] = [
      // Required fields per op.
      { op: 'thread-create' }, { op: 'thread-create', title: '' },
      { op: 'thread-join' }, { op: 'thread-post', thread: 't-1' },
      { op: 'thread-ack', thread: 't-1' }, { op: 'task-create', thread: 't-1', itemId: 'i-1' },
      { op: 'task-claim' }, { op: 'task-handoff', task: 'k-1' },
      { op: 'task-renew' }, { op: 'task-release' },
      // Out-of-scope fields on every op.
      { op: 'thread-create', title: 't', thread: 't-1' },
      { op: 'thread-join', thread: 't-1', body: 'x' },
      { op: 'thread-post', thread: 't-1', body: 'x', deliveryId: 'd-1' },
      { op: 'thread-ack', thread: 't-1', deliveryId: 'd-1', title: 't' },
      { op: 'task-create', thread: 't-1', itemId: 'i-1', title: 't', body: 'x' },
      { op: 'task-claim', task: 'k-1', recipient: 'p-2' },
      { op: 'task-handoff', task: 'k-1', recipient: 'p-2', thread: 't-1' },
      { op: 'task-renew', task: 'k-1', itemId: 'i-1' },
      { op: 'task-release', task: 'k-1', title: 't' },
    ];
    for (const args of bad) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('refuses malformed identifiers, peers and content before any store read', async () => {
    const bad: Record<string, unknown>[] = [
      { op: 'thread-create', title: 't', peer: 'has space' }, { op: 'thread-create', title: 't', peer: '' },
      { op: 'thread-create', title: 't', peer: 5 },
      { op: 'thread-join', thread: 'has space', peer: 'nova' }, { op: 'thread-join', thread: '', peer: 'nova' },
      { op: 'thread-join', thread: 5, peer: 'nova' },
      { op: 'thread-post', thread: 't-1', body: '   ', peer: 'nova' },
      { op: 'thread-post', thread: 't-1', body: 'x'.repeat(16_385), peer: 'nova' },
      { op: 'thread-post', thread: 't-1', body: 5, peer: 'nova' },
      { op: 'thread-ack', thread: 't-1', deliveryId: 'has space', peer: 'nova' },
      { op: 'task-create', thread: 't-1', itemId: 'has space', title: 't', peer: 'nova' },
      { op: 'task-create', thread: 't-1', itemId: 'i-1', title: '  ', peer: 'nova' },
      { op: 'task-handoff', task: 'k-1', recipient: 'has space', peer: 'nova' },
      { op: 'task-claim', task: 'k-1', peer: 'has space' },
      { op: 'thread-create', title: 'x'.repeat(16_385) },
    ];
    for (const args of bad) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('refuses every op while the kill switch is engaged — append-class is KILL-gated', async () => {
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    const result = await callNativeTool(NAME, { op: 'thread-create', peer: 'nova', title: 't' });
    expect(result.isError).toBe(true);
  });
});

describe('ashlr_agent_bus_board_write open states', () => {
  it('reports unavailable on a malformed config — never an invented receipt', async () => {
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'config.json'), 'not json\n');
    const page = await write({ op: 'thread-create', peer: 'nova', title: 't' });
    expect(page['status']).toBe('unavailable');
    expect(page).not.toHaveProperty('result');
    expect(page['schemaVersion']).toBe(1);
    expect(page['snapshotKind']).toBe('local-persisted');
    expect(page['authority']).toBe('none');
    expect(typeof page['generatedAt']).toBe('string');
  });

  it('creates the board on first write — the same state.json the CLI produces', async () => {
    const created = await write({ op: 'thread-create', peer: 'nova', title: 'Fresh board' });
    expect(created['status']).toBe('ok');
    expect(created['peer']).toBe('nova');
    const id = (created['result'] as { id: string }).id;
    expect(typeof id).toBe('string');
    expect(id.length).toBeGreaterThan(0);
    // The write materialized the board the read adapter reports missing
    // before any state.json existed.
    const store = board();
    expect(store.listThreads('nova').map(thread => thread.id)).toEqual([id]);
  });

  it('maps the open union and board failures through the injected seam', async () => {
    const unavailable = await writeAgentBusBoard(
      { op: 'thread-create', title: 't' }, { open: () => ({ status: 'unavailable' }) });
    expect(unavailable).toMatchObject({ status: 'unavailable' });

    const refusing = {
      joinThread: () => { throw new Error('Thread not found'); },
      claimTask: () => { throw new Error('Bus storage is busy or unavailable'); },
      post: () => { throw new Error('Fleet event bus is disabled'); },
    } as unknown as BusBoard;
    const openOk: AgentBusBoardWriteOpen = { status: 'ok', board: refusing, defaultPeer: 'host-peer' };
    const refused = await writeAgentBusBoard(
      { op: 'thread-join', thread: 't-1' }, { open: () => openOk });
    expect(refused).toMatchObject({ status: 'refused', reason: 'Thread not found' });
    const degraded = await writeAgentBusBoard(
      { op: 'task-claim', task: 'k-1' }, { open: () => openOk });
    expect(degraded).toMatchObject({ status: 'unavailable' });
    expect(degraded).not.toHaveProperty('reason');
    const disabled = await writeAgentBusBoard(
      { op: 'thread-post', thread: 't-1', body: 'x' }, { open: () => openOk });
    expect(disabled).toMatchObject({ status: 'unavailable' });
  });
});

describe('ashlr_agent_bus_board_write thread ops', () => {
  it('creates, joins and posts — deliveries fan out to every member', async () => {
    const { thread } = await populatedBoard();
    const page = await write({ op: 'thread-post', peer: 'ghost', thread, body: 'ghost reply' });
    expect(page['status']).toBe('ok');
    const result = page['result'] as { delivered: number; envelopeIds: string[]; unlogged: number };
    // Two members — the post delivers to both, sender included, exactly
    // like `phm bus thread post`.
    expect(result.delivered).toBe(2);
    expect(result.envelopeIds).toHaveLength(2);
    expect(typeof result.unlogged).toBe('number');
  });

  it('defaults the actor to the configured machineId or hostname', async () => {
    const created = await write({ op: 'thread-create', title: 'No peer' });
    expect(created['status']).toBe('ok');
    expect(typeof created['peer']).toBe('string');
    expect((created['peer'] as string).length).toBeGreaterThan(0);
  });

  it('acknowledges a delivery once and reports the receipt', async () => {
    const { thread } = await populatedBoard();
    const pending = board().readThread('ghost', thread, true);
    expect(pending).toHaveLength(1);
    const acked = await write({ op: 'thread-ack', peer: 'ghost', thread, deliveryId: pending[0]!.id });
    expect(acked['status']).toBe('ok');
    const receipt = acked['result'] as { deliveryId: string; recipient: string; receivedAt: string };
    expect(receipt).toMatchObject({ deliveryId: pending[0]!.id, recipient: 'ghost' });
    // Idempotent — a second ack returns the same receipt, never a duplicate.
    const again = await write({ op: 'thread-ack', peer: 'ghost', thread, deliveryId: pending[0]!.id });
    expect(again['status']).toBe('ok');
    expect((again['result'] as { receivedAt: string }).receivedAt).toBe(receipt.receivedAt);
    expect(board().readThread('ghost', thread, true)).toHaveLength(0);
  });

  it('refuses the fixed denials — membership, not-found, delivery lookup', async () => {
    const { thread } = await populatedBoard();
    const outsider = await write({ op: 'thread-post', peer: 'atlas', thread, body: 'intrusion' });
    expect(outsider['status']).toBe('refused');
    expect(outsider['reason']).toBe('Thread missing or peer has not joined');

    const missing = await write({ op: 'thread-join', peer: 'atlas', thread: 'no-such-thread' });
    expect(missing['status']).toBe('refused');
    expect(missing['reason']).toBe('Thread not found');

    const badAck = await write({ op: 'thread-ack', peer: 'ghost', thread, deliveryId: 'no-such-delivery' });
    expect(badAck['status']).toBe('refused');
    expect(badAck['reason']).toBe('Bus delivery not found');
  });
});

describe('ashlr_agent_bus_board_write task ops', () => {
  it('creates, claims, renews, hands off and releases a task', async () => {
    const { task } = await populatedBoard();
    const taskId = task.id;

    const claimed = await write({ op: 'task-claim', peer: 'ghost', task: taskId });
    expect(claimed['status']).toBe('ok');
    const view = claimed['result'] as { owner: { peerId: string; epoch: number; leaseUntil: number } | null };
    expect(view.owner).toMatchObject({ peerId: 'ghost' });
    expect(typeof view.owner!.epoch).toBe('number');
    expect(typeof view.owner!.leaseUntil).toBe('number');
    // The task view never carries claim capability material.
    expect(JSON.stringify(claimed['result'])).not.toContain('ownerKey');
    expect(JSON.stringify(claimed['result'])).not.toContain('ownerToken');

    const renewed = await write({ op: 'task-renew', peer: 'ghost', task: taskId });
    expect(renewed['status']).toBe('ok');
    expect((renewed['result'] as typeof view).owner!.peerId).toBe('ghost');

    // nova is the thread's other member — the handoff target.
    const handed = await write({ op: 'task-handoff', peer: 'ghost', task: taskId, recipient: 'nova' });
    expect(handed['status']).toBe('ok');
    expect((handed['result'] as typeof view).owner!.peerId).toBe('nova');

    const released = await write({ op: 'task-release', peer: 'nova', task: taskId });
    expect(released['status']).toBe('ok');
    expect((released['result'] as typeof view).owner).toBeNull();
  });

  it('refuses the fixed claim denials — conflict, ownership, membership', async () => {
    const { task } = await populatedBoard();
    const taskId = task.id;

    await write({ op: 'task-claim', peer: 'ghost', task: taskId });
    // A second claim while the lease lives conflicts.
    const conflict = await write({ op: 'task-claim', peer: 'nova', task: taskId });
    expect(conflict['status']).toBe('refused');
    expect(conflict['reason']).toBe('Task claim conflict');

    // nova is a member but not the owner — renew and handoff refuse.
    const renew = await write({ op: 'task-renew', peer: 'nova', task: taskId });
    expect(renew['status']).toBe('refused');
    expect(renew['reason']).toBe('Only the current owner can renew');
    const handoff = await write({ op: 'task-handoff', peer: 'nova', task: taskId, recipient: 'ghost' });
    expect(handoff['status']).toBe('refused');
    expect(handoff['reason']).toBe('Only the current owner can hand off');
    // Handoff to a peer outside the thread fails membership first.
    const outsider = await write({ op: 'task-handoff', peer: 'ghost', task: taskId, recipient: 'atlas' });
    expect(outsider['status']).toBe('refused');
    expect(outsider['reason']).toBe('Thread missing or peer has not joined');

    // atlas never joined — every task op refuses at membership.
    const stranger = await write({ op: 'task-release', peer: 'atlas', task: taskId });
    expect(stranger['status']).toBe('refused');
    expect(stranger['reason']).toBe('Thread missing or peer has not joined');

    // Release by a member who does not own the claim refuses.
    await write({ op: 'task-handoff', peer: 'ghost', task: taskId, recipient: 'nova' });
    const wrongOwner = await write({ op: 'task-release', peer: 'ghost', task: taskId });
    expect(wrongOwner['status']).toBe('refused');
    expect(wrongOwner['reason']).toBe('Fleet release refused');
  });

  it('refuses a duplicate fleet item citation and an unknown task', async () => {
    const { thread } = await populatedBoard();
    const dupe = await write({ op: 'task-create', peer: 'nova', thread, itemId: 'item-alpha', title: 'Again' });
    expect(dupe['status']).toBe('refused');
    expect(dupe['reason']).toBe('Fleet item already has a board task');

    // A well-formed but unknown task id is 'Task not found'.
    const unknown = await write({ op: 'task-claim', peer: 'nova', task: 'no-such-task' });
    expect(unknown['status']).toBe('refused');
    expect(unknown['reason']).toBe('Task not found');
  });
});
