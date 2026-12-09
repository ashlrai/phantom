/**
 * ashlr_comms_owner_pair: the iMessage owner-pairing status over the
 * native MCP surface — the same `readOwnerPairStatus` projection `phm
 * owner pair status --json` serves, off the one shared implementation
 * in `src/core/comms/owner-pair-mcp.ts`. `ashlr_comms_status`'s
 * per-channel adapter rollup reports configured/enabled/halted but not
 * the pairing lifecycle, `ashlr_comms_channels` folds pairing into one
 * connected row and the unified comms inbox's `owner-pair-waiting`
 * item deep-links `phm owner pair status` — an MCP-connected agent
 * that saw the item could not run the deep link; this is the dedicated
 * pairing-lifecycle read — bound, waiting for YES, expired, stopped or
 * unreadable — so the agent answers "is Mason's iMessage paired" in
 * one call without shelling out to `phm` or reaching for the isolated
 * fleet server.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * the strict argument allowlist that refuses caller roots, config dirs,
 * clocks and every other key before any store read, the read-class KILL
 * exemption and the shared secret scrub every native result passes —
 * while the status read itself runs against the worker's relocated
 * real-home config dir exactly as `fixedOwnerConfigDir()` resolves it:
 * agent-network.toml, comms.toml and the pairing state file all stay
 * under the stubbed home and every store root stays server-owned.
 *
 * Hermetic: the global setup relocates HOME/ASHLR_HOME into a
 * throwaway worker home; crafted pairing fixtures land under
 * <home>/.ashlr and are removed after each test. No real ~/.ashlr is
 * touched.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import { fixedOwnerConfigDir } from '../src/core/comms/owner-channel.js';
import type { OwnerPairStatusV1 } from '../src/core/comms/owner-pair.js';
import {
  handleCommsOwnerPairTool, parseCommsOwnerPairArgs, readCommsOwnerPair,
} from '../src/core/comms/owner-pair-mcp.js';

const NAME = 'ashlr_comms_owner_pair';
const CONFIG_DIR = fixedOwnerConfigDir();
const PAIR_FILE = join(CONFIG_DIR, 'comms', 'owner-pair.json');
const NETWORK_FILE = join(CONFIG_DIR, 'agent-network.toml');
const COMMS_FILE = join(CONFIG_DIR, 'comms.toml');

const touched: string[] = [];
afterEach(() => {
  touched.splice(0).forEach(path => rmSync(path, { recursive: true, force: true }));
  rmSync(join(CONFIG_DIR, 'KILL'), { force: true });
});

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;

const pairFile = (record: unknown): void => {
  mkdirSync(join(CONFIG_DIR, 'comms'), { recursive: true });
  writeFileSync(PAIR_FILE, typeof record === 'string' ? record : JSON.stringify(record));
  touched.push(PAIR_FILE);
};
const networkFile = (text: string): void => {
  writeFileSync(NETWORK_FILE, text);
  touched.push(NETWORK_FILE);
};
const commsFile = (text: string): void => {
  writeFileSync(COMMS_FILE, text);
  touched.push(COMMS_FILE);
};

const status = (over: Partial<OwnerPairStatusV1> = {}): OwnerPairStatusV1 => ({
  schema: 'owner-pair.status.v1',
  state: 'waiting',
  line: 'waiting for YES (sent to 2)',
  since: '2026-11-20T10:00:00.000Z',
  sent: 2,
  ...over,
});

describe('ashlr_comms_owner_pair registration', () => {
  it('is a read-class native tool taking no arguments', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toEqual({ type: 'object', properties: {}, additionalProperties: false });
  });
});

describe('ashlr_comms_owner_pair argument gates', () => {
  it('refuses every key — the read takes no caller input', async () => {
    for (const key of ['root', 'runsDir', 'cwd', 'now', 'path', 'home', 'configDir', 'env', 'channel', 'limit', 'extra', 'reader', 'handle', 'since']) {
      const result = await callNativeTool(NAME, { [key]: '/tmp/evil' });
      expect(result.isError, key).toBe(true);
    }
    const wrongType = await callNativeTool(NAME, { unexpected: 5 });
    expect(wrongType.isError).toBe(true);
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    mkdirSync(CONFIG_DIR, { recursive: true });
    writeFileSync(join(CONFIG_DIR, 'KILL'), 'killed\n');
    touched.push(join(CONFIG_DIR, 'KILL'));
    const result = await callNativeTool(NAME, {});
    expect(result.isError).not.toBe(true);
    expect(payload(result)['schema']).toBe('owner-pair.status.v1');
    // The read reports pairing state; it does not obey the halt.
    expect(payload(result)['state']).toBe('not-paired');
  });
});

describe('ashlr_comms_owner_pair read', () => {
  it('answers the owner-pair.status.v1 projection on an empty home — a verified not-paired', async () => {
    const page = payload(await callNativeTool(NAME, {}));
    expect(page['schema']).toBe('owner-pair.status.v1');
    expect(page['schemaVersion']).toBe(1);
    expect(page['snapshotKind']).toBe('local-persisted');
    expect(page['authority']).toBe('none');
    expect(typeof page['generatedAt']).toBe('string');
    // A verified-absent binding and state file is a fact: not-paired, never unknown.
    expect(page['state']).toBe('not-paired');
    expect(page['line']).toBe('not paired');
    expect('sent' in page).toBe(false);
    expect('since' in page).toBe(false);
    expect('confirmed' in page).toBe(false);
  });

  it('reports a live pending wait as waiting with a handle count — never the handles', async () => {
    const now = Date.now();
    pairFile({
      pending: { handles: ['+15551234567', 'owner@example.com'], startedAt: now - 1_000, expiresAt: now + 3_600_000, afterRowId: 41 },
      lastStartAt: now - 1_000, autoOff: false, autoUnanswered: 0,
    });
    const page = payload(await callNativeTool(NAME, {}));
    expect(page['state']).toBe('waiting');
    expect(page['line']).toBe('waiting for YES (sent to 2)');
    expect(page['sent']).toBe(2);
    expect(typeof page['since']).toBe('string');
    // The pending record's handles never leave the store — count only.
    expect(JSON.stringify(page)).not.toContain('+15551234567');
    expect(JSON.stringify(page)).not.toContain('owner@example.com');
    expect('handles' in page).toBe(false);
  });

  it('reports an expired pending as not-paired with the expired line', async () => {
    const now = Date.now();
    pairFile({
      pending: { handles: ['owner@example.com'], startedAt: now - 7_200_000, expiresAt: now - 3_600_000, afterRowId: 9 },
      lastStartAt: now - 7_200_000, autoOff: false, autoUnanswered: 0,
    });
    const page = payload(await callNativeTool(NAME, {}));
    expect(page['state']).toBe('not-paired');
    expect(page['line']).toBe('not paired (invitation expired)');
    expect('sent' in page).toBe(false);
  });

  it('reports an unreadable state file as unknown — never an invented not-paired', async () => {
    pairFile('{not json');
    const page = payload(await callNativeTool(NAME, {}));
    expect(page['state']).toBe('unknown');
    expect(page['line']).toBe('pairing state unreadable');
  });

  it('reports a bound owner as paired with only the masked handle tail and the confirm verdict', async () => {
    networkFile('[mason]\nidentities = [{ channel = "imessage", id = "fake-owner" }]\n\n[team]\nidentities = []\n');
    commsFile('confirmedByMason = true\n');
    const page = payload(await callNativeTool(NAME, {}));
    expect(page['state']).toBe('paired');
    expect(page['line']).toBe('paired (**er)');
    expect(page['confirmed']).toBe(true);
    expect(JSON.stringify(page)).not.toContain('fake-owner');

    commsFile('confirmedByMason = false\n');
    const unconfirmed = payload(await callNativeTool(NAME, {}));
    expect(unconfirmed['state']).toBe('paired');
    expect(unconfirmed['confirmed']).toBe(false);
  });
});

describe('readCommsOwnerPair deps seam', () => {
  it('passes the status projection through beside the envelope metadata', async () => {
    const seen: unknown[][] = [];
    const read = () => {
      seen.push([]);
      return status();
    };
    const result = await readCommsOwnerPair({ status: read });
    expect(seen).toEqual([[]]);
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      schema: 'owner-pair.status.v1',
      state: 'waiting', line: 'waiting for YES (sent to 2)', sent: 2,
    });
    expect(typeof result.generatedAt).toBe('string');
  });

  it('accepts an async status reader', async () => {
    const result = await readCommsOwnerPair({ status: async () => status({ state: 'not-paired', line: 'not paired' }) });
    expect(result).toMatchObject({ state: 'not-paired', line: 'not paired' });
  });

  it('reports unavailable when the status read throws — never an invented verdict', async () => {
    const result = await readCommsOwnerPair({ status: () => { throw new Error('pairing config unreadable'); } });
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      status: 'unavailable', reason: 'owner-pair-status-unreadable',
    });
    expect('schema' in result).toBe(false);
    expect('state' in result).toBe(false);
  });

  it('reports unavailable when the status reader rejects', async () => {
    const result = await readCommsOwnerPair({ status: async () => { throw new Error('boom'); } });
    expect(result).toMatchObject({ status: 'unavailable', reason: 'owner-pair-status-unreadable' });
  });
});

describe('comms owner-pair shared adapter', () => {
  it('parses only the empty argument object', () => {
    expect(parseCommsOwnerPairArgs({})).toEqual({});
    for (const bad of [
      { root: '/tmp/fake' }, { runsDir: '/tmp/x' }, { cwd: '/tmp' }, { now: 1 },
      { path: '/tmp/x' }, { home: '/tmp' }, { configDir: '/tmp/x' }, { limit: 1 },
      { channel: 'imessage' }, { handle: 'x' }, { extra: 1 }, { json: true }, { reader: 'x' },
    ]) expect(parseCommsOwnerPairArgs(bad)).toBeNull();
  });

  it('returns an error payload for malformed arguments and the status otherwise', async () => {
    expect(await handleCommsOwnerPairTool({ root: '/tmp/evil' })).toEqual({ error: 'invalid' });
    expect(await handleCommsOwnerPairTool({ handle: 'owner@example.com' })).toEqual({ error: 'invalid' });
    const ok = await handleCommsOwnerPairTool({});
    expect(ok).toMatchObject({
      schema: 'owner-pair.status.v1',
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
    });
  });
});
