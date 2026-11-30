/** Automatic owner-pair invitations stop after PAIR_AUTO_MAX_UNANSWERED unanswered expiries. Temp config dir, fake bridge. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { ensureOwnerAdaptersFile } from '../src/core/comms/owner-adapters-file.js';
import {
  PAIR_TTL_MS, pairTick, readOwnerPairStatus, readPairState, startOwnerPair,
  type PairBridge, type PairDeps, type PairInbound,
} from '../src/core/comms/owner-pair.js';

// The YES path loads the owner-gated confirm route (the web layer) on demand; a cold transform is slow.
vi.setConfig({ testTimeout: 30_000 });

const roots: string[] = [];
afterEach(() => { roots.splice(0).forEach(r => rmSync(r, { recursive: true, force: true })); });

const HANDLE = 'owner@example.invalid';
const T0 = Date.UTC(2026, 10, 24, 9, 0);
const MIN = 60_000;

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'owner-pair-stop-'));
  roots.push(dir);
  ensureOwnerAdaptersFile(dir);
  writeFileSync(join(dir, 'agent-network.toml'), '[mason]\nidentities = []\n\n[team]\nidentities = []\n');
  writeFileSync(join(dir, 'comms.toml'), 'confirmedByMason = false\n');
  const send = vi.fn(async (_handle: string, _text: string) => true);
  let inbound: PairInbound[] = [];
  const bridge: PairBridge = {
    ownHandles: async () => [HANDLE],
    baseline: async () => 100,
    send,
    replies: async (after, handles) => inbound.filter(m => m.rowid > after && handles.includes(m.handle)),
  };
  let t = T0;
  const deps: PairDeps = { configDir: dir, bridge, now: () => t };
  return { dir, deps, send, at: (ms: number) => { t = T0 + ms; }, reply: (text: string) => { inbound = [{ rowid: 101, text, handle: HANDLE }]; } };
}

it('stops automatic invitations after the first unanswered one, until a manual start', async () => {
  const s = setup();
  expect(await pairTick(s.deps)).toMatchObject({ action: 'started' });
  expect(s.send).toHaveBeenCalledTimes(1);

  // RQ-PHX-PAIRAUTOONCEONLY1073: the expiry no longer re-sends; auto pairing sends once per install.
  s.at(PAIR_TTL_MS + MIN);
  expect(await pairTick(s.deps)).toMatchObject({ action: 'expired' });
  expect(s.send).toHaveBeenCalledTimes(1);
  expect(readPairState(s.dir)).toMatchObject({ state: { autoUnanswered: 1 } });

  s.at(4 * PAIR_TTL_MS);
  expect(await pairTick(s.deps)).toEqual({ action: 'none', detail: 'too-soon' });
  expect(s.send).toHaveBeenCalledTimes(1);
  expect(readOwnerPairStatus(s.dir).state).toBe('not-paired');

  // Manual start sends once and resets the counter.
  expect((await startOwnerPair(s.deps, {})).status).toBe('pending');
  expect(s.send).toHaveBeenCalledTimes(2);
  expect(readPairState(s.dir)).toMatchObject({ state: { autoUnanswered: 0 } });
});

it('loads a state file written before autoUnanswered existed as 0', () => {
  const s = setup();
  mkdirSync(join(s.dir, 'comms'), { recursive: true });
  writeFileSync(join(s.dir, 'comms', 'owner-pair.json'), '{"pending":null,"lastStartAt":null,"autoOff":false}');
  expect(readPairState(s.dir)).toMatchObject({ state: { autoUnanswered: 0 } });
  writeFileSync(join(s.dir, 'comms', 'owner-pair.json'), '{"pending":null,"lastStartAt":null,"autoOff":false,"autoUnanswered":-1}');
  expect(readPairState(s.dir)).toMatchObject({ state: { autoUnanswered: 0 } });
});

it('a YES binds and leaves the counter at 0', async () => {
  const s = setup();
  await pairTick(s.deps);
  s.at(PAIR_TTL_MS + MIN);
  await pairTick(s.deps);
  expect(readPairState(s.dir)).toMatchObject({ state: { autoUnanswered: 1 } });
  expect((await startOwnerPair(s.deps, {})).status).toBe('pending');
  s.at(PAIR_TTL_MS + 2 * MIN);
  s.reply('YES');
  expect(await pairTick(s.deps)).toMatchObject({ action: 'bound' });
  expect(readPairState(s.dir)).toMatchObject({ state: { autoUnanswered: 0 } });
});
