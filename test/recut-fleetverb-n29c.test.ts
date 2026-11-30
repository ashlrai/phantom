import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cmdFleetBoardNotify } from '../src/cli/fleet-board-notify.js';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import { boardNotifySnapshotPath } from '../src/core/fleet/work-board-notify.js';

const now = Date.parse('2026-11-01T12:00:00Z');
let root: string;
let stateDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'recut-board-notify-'));
  stateDir = join(root, 'state');
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  for (const id of ['fake-recut-request-a', 'fake-recut-request-b']) {
    expect(appendBusInbox({
      id, from: 'fake-peer', to: 'fake-lane', priority: 'P2', ttl: 60_000,
      channel: 'slack', channel_ref: 'T0FAKEWS/C0FAKECH/1700000000.000001',
      sender: { agent_id: 'fake-peer', vendor: 'fake', human: false, team: true },
      external: false, body: { kind: 'work' },
    }, { root, now: () => now }).status).toBe('posted');
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

async function run(killed: boolean) {
  const code = await cmdFleetBoardNotify(
    ['--root', root, '--state-dir', stateDir, '--limit', '1', '--json'],
    { now: () => now, killed, senders: {} },
  );
  const output = vi.mocked(console.log).mock.lastCall?.[0];
  return { code, report: JSON.parse(String(output)) };
}

it('reports truncated coverage under KILL and leaves the snapshot absent', async () => {
  const { code, report } = await run(true);

  expect(code).toBe(0);
  expect(report).toMatchObject({
    status: 'halted',
    coverage: { truncated: true, inspected: 1, complete: false },
  });
  expect(report).not.toHaveProperty('reason');
  expect(existsSync(stateDir)).toBe(false);
});

it('reports the specific snapshot error on a truncated live scan', async () => {
  mkdirSync(boardNotifySnapshotPath(stateDir), { recursive: true });

  const { code, report } = await run(false);

  expect(code).toBe(1);
  expect(report).toMatchObject({
    status: 'snapshot-persistence-failed', reason: 'snapshot-write-failed',
    coverage: { truncated: true, inspected: 1, complete: false },
  });
});
