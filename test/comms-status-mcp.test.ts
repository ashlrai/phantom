/**
 * ashlr_comms_status: the owner comms status over the native MCP
 * surface — the same `readOwnerCommsStatus` projection `phm comms
 * status --json`, the owner-thread API and the isolated fleet server's
 * `fleet_comms_status` serve, off the one shared implementation in
 * `src/core/comms/comms-status-mcp.ts`. `ashlr_comms` embeds the same
 * projection only as its `ownerThread` field beside the request-queue
 * counts; this is the dedicated operational rollup — kill/pause
 * verdicts, awaiting/undelivered counts with their coverage marks, the
 * per-channel adapter states and the teammate reply gap — so an
 * MCP-connected agent answers "is the owner thread healthy and what is
 * it waiting on" without shelling out to `phm` or reaching for the
 * isolated fleet server.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * the strict argument allowlist that refuses caller roots, runs dirs,
 * clocks and every other key before any store read, the read-class KILL
 * exemption and the shared secret scrub every native result passes —
 * while the status read itself runs against the worker's relocated
 * real-home dirs exactly as `fixedOwnerConfigDir()`/`fixedOwnerRunsDir()`
 * resolve them: config, the owner thread, delivery receipts, archives
 * and the teammate inbox all stay under the stubbed home and every
 * store root stays server-owned.
 *
 * Hermetic: the global setup relocates HOME/ASHLR_HOME into a
 * throwaway worker home; crafted owner-thread fixtures land under
 * <home>/.ashlr-runs/leader and are removed after each test. No real
 * ~/.ashlr is touched.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import { fixedOwnerRunsDir } from '../src/core/comms/owner-channel.js';
import type { OwnerCommsStatus } from '../src/core/comms/owner-thread.js';
import {
  handleCommsStatusTool, parseCommsStatusArgs, readCommsStatus,
} from '../src/core/comms/comms-status-mcp.js';

const NAME = 'ashlr_comms_status';

const roots: string[] = [];
afterEach(() => {
  roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true }));
  rmSync(join(fixedOwnerRunsDir(), 'leader'), { recursive: true, force: true });
  rmSync(join(dirname(fixedOwnerRunsDir()), '.ashlr', 'KILL'), { force: true });
});

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;

const status = (over: Partial<OwnerCommsStatus> = {}): OwnerCommsStatus => ({
  schema: 'comms.owner-thread.status.v1',
  claimKey: 'queue:RQ-COMMS-UNIFIED-1',
  threadId: 'owner',
  kill: false,
  paused: false,
  messages: 4,
  awaitingReply: 1,
  undeliveredReplies: 0,
  pendingMirrors: 0,
  pendingPlanReplies: 0,
  receiptsCoverage: null,
  archivesCoverage: { archives: 0, skipped: 0 },
  adapters: [{
    id: 'desktop', configured: true, enabled: true, halted: false,
    secretHandle: null, reason: 'Native desktop thread is configured.', nextStep: null,
  }],
  replyGap: [{
    teammate: 'Teammate', lastInboundAt: null, lastOutboundAt: null,
    unansweredCount: 0, oldestUnansweredMs: 0, state: 'unknown',
  }],
  ...over,
});

describe('ashlr_comms_status registration', () => {
  it('is a read-class native tool taking no arguments', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toEqual({ type: 'object', properties: {}, additionalProperties: false });
  });
});

describe('ashlr_comms_status argument gates', () => {
  it('refuses every key — the read takes no caller input', async () => {
    for (const key of ['root', 'runsDir', 'cwd', 'now', 'path', 'home', 'configDir', 'env', 'channel', 'limit', 'extra', 'reader']) {
      const result = await callNativeTool(NAME, { [key]: '/tmp/evil' });
      expect(result.isError, key).toBe(true);
    }
    const wrongType = await callNativeTool(NAME, { unexpected: 5 });
    expect(wrongType.isError).toBe(true);
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    mkdirSync(join(dirname(fixedOwnerRunsDir()), '.ashlr'), { recursive: true });
    writeFileSync(join(dirname(fixedOwnerRunsDir()), '.ashlr', 'KILL'), 'killed\n');
    const result = await callNativeTool(NAME, {});
    expect(result.isError).not.toBe(true);
    expect(payload(result)['schema']).toBe('comms.owner-thread.status.v1');
    // The live kill check still reports the halt — a read reports state, it does not obey it.
    expect(payload(result)['kill']).toBe(true);
  });
});

describe('ashlr_comms_status read', () => {
  it('answers the comms.owner-thread.status.v1 projection on an empty home — verified zeros and honest unknowns', async () => {
    const page = payload(await callNativeTool(NAME, {}));
    expect(page['schema']).toBe('comms.owner-thread.status.v1');
    expect(page['claimKey']).toBe('queue:RQ-COMMS-UNIFIED-1');
    expect(page['threadId']).toBe('owner');
    expect(page['schemaVersion']).toBe(1);
    expect(page['snapshotKind']).toBe('local-persisted');
    expect(page['authority']).toBe('none');
    expect(typeof page['generatedAt']).toBe('string');

    // A verified-empty thread is a fact: real zeros, never unknown.
    expect(page['messages']).toBe(0);
    expect(page['awaitingReply']).toBe(0);
    expect(page['undeliveredReplies']).toBe(0);
    expect(page['pendingMirrors']).toBe(0);
    expect(page['pendingPlanReplies']).toBe(0);
    expect(page['kill']).toBe(false);
    expect(page['paused']).toBe(false);

    // One adapter row per owner channel; an unconfigured home reports
    // disabled rows with fixed reasons — never an invented enabled adapter.
    const adapters = page['adapters'] as Array<Record<string, unknown>>;
    expect(adapters.map(row => row['id']).sort()).toEqual(
      ['desktop', 'email', 'imessage', 'slack', 'telegram']);
    for (const row of adapters) {
      expect(row['configured']).toBe(false);
      expect(row['enabled']).toBe(false);
      expect(row['halted']).toBe(false);
      expect(typeof row['reason']).toBe('string');
    }

    // No teammate evidence on an empty home: the reply gap reports the
    // fixed unknown row — never an invented ok.
    const replyGap = page['replyGap'] as Array<Record<string, unknown>>;
    expect(replyGap).toHaveLength(1);
    expect(replyGap[0]).toMatchObject({ teammate: 'Teammates', state: 'unknown' });
  });

  it('keeps every count null when the thread record is unreadable — unknown stays unknown', async () => {
    const leader = join(fixedOwnerRunsDir(), 'leader');
    mkdirSync(leader, { recursive: true });
    writeFileSync(join(leader, 'owner-thread.json'), '{not json');
    const page = payload(await callNativeTool(NAME, {}));
    expect(page['schema']).toBe('comms.owner-thread.status.v1');
    expect(page['messages']).toBeNull();
    expect(page['awaitingReply']).toBeNull();
    expect(page['undeliveredReplies']).toBeNull();
    expect(page['pendingMirrors']).toBeNull();
    expect(page['receiptsCoverage']).toBeNull();
    // The reply ledger is a separate store: an unreadable thread never
    // hides its verdict — a verified-absent ledger is still a real 0.
    expect(page['pendingPlanReplies']).toBe(0);
    // Adapters and the reply gap are independent reads and still report.
    expect(Array.isArray(page['adapters'])).toBe(true);
    expect(Array.isArray(page['replyGap'])).toBe(true);
  });
});

describe('readCommsStatus deps seam', () => {
  it('passes the status projection through beside the envelope metadata', async () => {
    const seen: unknown[][] = [];
    const read = () => {
      seen.push([]);
      return status();
    };
    const result = await readCommsStatus({ status: read });
    expect(seen).toEqual([[]]);
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      schema: 'comms.owner-thread.status.v1',
      claimKey: 'queue:RQ-COMMS-UNIFIED-1', threadId: 'owner',
      kill: false, paused: false,
      messages: 4, awaitingReply: 1, undeliveredReplies: 0,
    });
    expect(typeof result.generatedAt).toBe('string');
  });

  it('accepts an async status reader', async () => {
    const result = await readCommsStatus({ status: async () => status({ messages: 9 }) });
    expect(result).toMatchObject({ messages: 9 });
  });

  it('reports unavailable when the status read throws — never an invented healthy status', async () => {
    const result = await readCommsStatus({ status: () => { throw new Error('owner-thread store unreadable'); } });
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      status: 'unavailable', reason: 'owner-comms-status-unreadable',
    });
    expect('schema' in result).toBe(false);
    expect('messages' in result).toBe(false);
  });

  it('reports unavailable when the status reader rejects', async () => {
    const result = await readCommsStatus({ status: async () => { throw new Error('boom'); } });
    expect(result).toMatchObject({ status: 'unavailable', reason: 'owner-comms-status-unreadable' });
  });
});

describe('comms status shared adapter', () => {
  it('parses only the empty argument object', () => {
    expect(parseCommsStatusArgs({})).toEqual({});
    for (const bad of [
      { root: '/tmp/fake' }, { runsDir: '/tmp/x' }, { cwd: '/tmp' }, { now: 1 },
      { path: '/tmp/x' }, { home: '/tmp' }, { configDir: '/tmp/x' }, { limit: 1 },
      { channel: 'slack' }, { extra: 1 }, { json: true }, { reader: 'x' },
    ]) expect(parseCommsStatusArgs(bad)).toBeNull();
  });

  it('returns an error payload for malformed arguments and the status otherwise', async () => {
    expect(await handleCommsStatusTool({ root: '/tmp/evil' })).toEqual({ error: 'invalid' });
    expect(await handleCommsStatusTool({ limit: 5 })).toEqual({ error: 'invalid' });
    const ok = await handleCommsStatusTool({});
    expect(ok).toMatchObject({
      schema: 'comms.owner-thread.status.v1',
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
    });
  });
});
