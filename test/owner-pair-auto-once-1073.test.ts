/** RQ-PHX-PAIRAUTOONCEONLY1073: the automatic self-tick sends the pairing text at most once per install. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ensureOwnerAdaptersFile } from '../src/core/comms/owner-adapters-file.js';
import { PAIR_TTL_MS, pairTick, readPairState, startOwnerPair, type PairDeps, type PairInbound } from '../src/core/comms/owner-pair.js';

vi.setConfig({ testTimeout: 30_000 });

const roots: string[] = [];
afterEach(() => { roots.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })); });

const NETWORK = '[mason]\nidentities = [{ channel = "telegram", id = "telegram:keep" }]\n\n[team]\nidentities = [\n  { channel = "telegram", id = "telegram:keep" },\n]\n';
const T0 = Date.UTC(2026, 10, 28);

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'pair-once-'));
  roots.push(dir);
  ensureOwnerAdaptersFile(dir);
  writeFileSync(join(dir, 'agent-network.toml'), NETWORK);
  writeFileSync(join(dir, 'comms.toml'), 'confirmedByMason = true\n');
  let now = T0;
  let inbound: PairInbound[] = [];
  const bridge = {
    ownHandles: vi.fn(async () => ['fake-handle']),
    baseline: vi.fn(async () => 10),
    send: vi.fn(async () => true),
    replies: vi.fn(async () => inbound),
  };
  const deps = (): PairDeps => ({ configDir: dir, bridge, now: () => now });
  return { dir, bridge, deps, at: (t: number) => { now = t; }, reply: (rows: PairInbound[]) => { inbound = rows; } };
}

describe('automatic pairing sends once', () => {
  it('fresh state: one send, then expiry stops auto pairing for good', async () => {
    const s = setup();
    expect((await pairTick(s.deps())).action).toBe('started');
    expect(s.bridge.send).toHaveBeenCalledTimes(1);
    s.at(T0 + 3_600_000);
    expect((await pairTick(s.deps())).action).toBe('waiting');
    s.at(T0 + PAIR_TTL_MS + 1);
    const expired = await pairTick(s.deps());
    expect(expired.action).toBe('expired');
    expect(expired.detail).toContain('phm owner pair imessage');
    expect(s.bridge.send).toHaveBeenCalledTimes(1);
    for (const t of [T0 + 2 * PAIR_TTL_MS, T0 + 30 * PAIR_TTL_MS]) {
      s.at(t);
      expect(await pairTick(s.deps())).toEqual({ action: 'none', detail: 'too-soon' });
    }
    expect(s.bridge.send).toHaveBeenCalledTimes(1);
    expect(readPairState(s.dir)).toMatchObject({ state: { autoOff: true, pending: null } });
  });

  it('a legacy state file from an earlier daily cycle does not text again', async () => {
    const s = setup();
    mkdirSync(join(s.dir, 'comms'), { recursive: true });
    writeFileSync(join(s.dir, 'comms', 'owner-pair.json'), JSON.stringify({ pending: null, lastStartAt: T0 - 2 * PAIR_TTL_MS, autoOff: false }));
    expect(await pairTick(s.deps())).toEqual({ action: 'none', detail: 'too-soon' });
    expect(s.bridge.send).not.toHaveBeenCalled();
  });

  it('an explicit pair after the stop sends once more, clears autoOff and binds on YES', async () => {
    const s = setup();
    await pairTick(s.deps());
    s.at(T0 + PAIR_TTL_MS + 1);
    await pairTick(s.deps());
    expect((await startOwnerPair(s.deps())).status).toBe('pending');
    expect(s.bridge.send).toHaveBeenCalledTimes(2);
    expect(readPairState(s.dir)).toMatchObject({ state: { autoOff: false } });
    s.reply([{ rowid: 11, text: 'YES', handle: 'fake-handle' }]);
    expect((await pairTick(s.deps())).action).toBe('bound');
    expect(s.bridge.send).toHaveBeenCalledTimes(2);
  });

  it('a YES before expiry binds with no resend', async () => {
    const s = setup();
    await pairTick(s.deps());
    s.at(T0 + 3_600_000);
    s.reply([{ rowid: 11, text: 'YES', handle: 'fake-handle' }]);
    expect((await pairTick(s.deps())).action).toBe('bound');
    expect(s.bridge.send).toHaveBeenCalledTimes(1);
  });
});
