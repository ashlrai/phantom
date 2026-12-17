/**
 * ashlr_comms_imessage_path / ashlr_comms_imessage_acks: the local
 * iMessage leg's bounded read-only evidence over the native MCP surface —
 * the same `checkIMessagePath` and `readImessageAckEvidence` collectors
 * `phm fleet imessage-path`/`imessage-acks`, `ashlr fleet
 * imessage-path`/`imessage-acks` and the isolated fleet server's
 * `fleet_imessage_path`/`fleet_imessage_acks` serve, where
 * `ashlr_comms_channel_health` reports only the bridge's one
 * LIVE/DEGRADED/BLOCKED/UNKNOWN verdict, `ashlr_comms_channels` folds it
 * into the owner-channel matrix row and `ashlr_comms_inbox`'s
 * inbox-acks source covers a different ledger — none answers "which
 * fixed-code states does the local iMessage path carry" or "which intake
 * acknowledgements did the bounded journal tail record, with what
 * coverage" in one call.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * the argument rules that refuse caller roots, runs dirs, configs,
 * probes, send options and every other key before any store read, the
 * read-class KILL exemption and the shared secret scrub every native
 * result passes — while the reads themselves run against the hermetic
 * HOME exactly as `phm` resolves it: config, chat.db probe, cursor and
 * the acks journal all stay under the stubbed home and every store root
 * stays server-owned at `~/.ashlr-runs`.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; fixtures are written through the same on-disk shapes the
 * collectors read (`<home>/.ashlr/config.json`,
 * `<home>/.ashlr-runs/imessage/{cursor.json,acks.jsonl}`), so the read
 * can never disagree with the CLI about a row. No Messages, sqlite3,
 * transport or provider calls.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import type { AckEvidence } from '../src/core/comms/imessage-ack-evidence.js';
import {
  handleCommsImessageAcksTool, handleCommsImessagePathTool,
  parseCommsImessageAcksArgs, parseCommsImessagePathArgs,
  readCommsImessageAcks, readCommsImessagePath,
} from '../src/core/comms/imessage-evidence-mcp.js';
import {
  parseFleetImessageAcksArgs, parseFleetImessagePathArgs,
  readFleetImessageAcks, readFleetImessagePath,
} from '../src/mcp/fleet-imessage-evidence.js';

const PATH_NAME = 'ashlr_comms_imessage_path';
const ACKS_NAME = 'ashlr_comms_imessage_acks';

let home: string;
let runsDir: string;
let imessageDir: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'comms-imessage-mcp-'));
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('PHM_AGENT_ID', '');
  runsDir = join(home, '.ashlr-runs');
  imessageDir = join(runsDir, 'imessage');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;

const PATH_KEYS = [
  'platform', 'configuration', 'chatDb', 'cursor',
  'transport', 'ownerReply', 'collaboratorIntake', 'collaboratorDelivery',
] as const;
const PATH_COVERAGE = 'local-evidence-only-owner-transport-no-collaborator-delivery';
const ACKS_COVERAGE = 'local-evidence-only-recorded-acks-never-sent-or-delivered';

const ackRow = (rowid: number, extra: object = {}) =>
  JSON.stringify({ at: '2026-01-02T03:04:05.000Z', rowid, status: 'accepted', ...extra });

function writeAcks(text: string): void {
  mkdirSync(imessageDir, { recursive: true });
  writeFileSync(join(imessageDir, 'acks.jsonl'), text, { mode: 0o600 });
}

function writeConfig(): void {
  mkdirSync(join(home, '.ashlr'), { recursive: true });
  writeFileSync(join(home, '.ashlr', 'config.json'), JSON.stringify({
    comms: { enabled: true, imessageHandle: '+15550001111' },
  }));
}

describe('ashlr_comms_imessage_path registration', () => {
  it('is a read-class native tool that takes no arguments', () => {
    expect(nativeToolSafety(PATH_NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === PATH_NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toEqual({
      type: 'object', properties: {}, additionalProperties: false,
    });
  });
});

describe('ashlr_comms_imessage_acks registration', () => {
  it('is a read-class native tool whose only argument is the bounded limit', () => {
    expect(nativeToolSafety(ACKS_NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === ACKS_NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toEqual({
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 20, description: expect.any(String) },
      },
      additionalProperties: false,
    });
  });
});

describe('adapter argument parsing', () => {
  it('path accepts only an empty argument object — every store root stays server-owned', () => {
    expect(parseCommsImessagePathArgs({})).toEqual({});
    for (const bad of [
      { runsDir: '/tmp/x' }, { root: '/tmp' }, { path: '/tmp' }, { cwd: '/tmp' },
      { home: '/tmp' }, { config: {} }, { probe: true }, { send: true }, { limit: 1 },
    ]) expect(parseCommsImessagePathArgs(bad)).toBeNull();
  });

  it('acks takes only a bounded integer limit — default 20, range 1–100', () => {
    expect(parseCommsImessageAcksArgs({})).toEqual({ limit: 20 });
    expect(parseCommsImessageAcksArgs({ limit: 1 })).toEqual({ limit: 1 });
    expect(parseCommsImessageAcksArgs({ limit: 100 })).toEqual({ limit: 100 });
    for (const bad of [
      { limit: 0 }, { limit: 101 }, { limit: 1.5 }, { limit: '5' }, { limit: null },
      { limit: true }, { runsDir: '/tmp' }, { rowid: 3 }, { extra: 1 },
    ]) expect(parseCommsImessageAcksArgs(bad)).toBeNull();
  });
});

describe('adapter readers', () => {
  it('path spreads the collector evidence beside the envelope metadata', async () => {
    const evidence = {
      schema: 'fleet.imessage-path.v1',
      platform: { state: 'supported', reason: 'MACOS', nextStep: 'x' },
    };
    const result = await readCommsImessagePath({
      check: () => evidence as never,
    });
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      sourceState: 'ok', coverage: PATH_COVERAGE,
    });
    expect(typeof result.generatedAt).toBe('string');
    expect(result.pathEvidence).toBe(evidence);
  });

  it('path reports unavailable with null evidence when the collector throws', async () => {
    const result = await readCommsImessagePath({
      check: () => { throw new Error('secret detail /Users/x'); },
    });
    expect(result).toMatchObject({ sourceState: 'unavailable', pathEvidence: null });
    expect(JSON.stringify(result)).not.toContain('/Users/');
  });

  it('acks echoes the parsed limit and spreads the journal evidence', async () => {
    const ackEvidence: AckEvidence = {
      sourceState: 'ok', rows: [{ timestamp: '2026-01-02T03:04:05.000Z', rowid: 7, status: 'accepted', delivery: 'unknown' }],
      malformedRows: 0, deliveryProof: false, matched: 1, omitted: 0, tailTruncated: false,
    };
    const seen: unknown[][] = [];
    const result = await readCommsImessageAcks({ limit: 5 }, {
      readAcks: async (limit, runs) => { seen.push([limit, runs]); return ackEvidence; },
      runsDir: '/tmp/runs',
    });
    expect(seen).toEqual([[5, '/tmp/runs']]);
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      sourceState: 'ok', coverage: ACKS_COVERAGE, limit: 5,
    });
    expect(result.ackEvidence).toBe(ackEvidence);
  });

  it('acks reports unavailable with null evidence when the collector throws', async () => {
    const result = await readCommsImessageAcks({ limit: 3 }, {
      readAcks: async () => { throw new Error('boom'); },
    });
    expect(result).toMatchObject({ sourceState: 'unavailable', ackEvidence: null, limit: 3 });
  });
});

describe('ashlr_comms_imessage_path argument gates', () => {
  it('refuses every key before any store read', async () => {
    for (const args of [
      { runsDir: '/tmp/x' }, { root: '/tmp' }, { path: '/tmp' }, { cwd: '/tmp' },
      { home: '/tmp' }, { config: {} }, { probe: true }, { limit: 1 }, { extra: 1 },
    ]) {
      const result = await callNativeTool(PATH_NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    const result = await callNativeTool(PATH_NAME, {});
    expect(result.isError).not.toBe(true);
    expect(payload(result)['sourceState']).toBe('ok');
  });
});

describe('ashlr_comms_imessage_acks argument gates', () => {
  it('refuses malformed limits and every non-limit key before any store read', async () => {
    for (const args of [
      { limit: 0 }, { limit: 101 }, { limit: 1.5 }, { limit: '5' }, { limit: null },
      { runsDir: '/tmp/x' }, { rowid: 3 }, { extra: 1 },
    ]) {
      const result = await callNativeTool(ACKS_NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    const result = await callNativeTool(ACKS_NAME, {});
    expect(result.isError).not.toBe(true);
    expect(payload(result)['sourceState']).toBe('ok');
  });
});

describe('ashlr_comms_imessage_path read', () => {
  it('answers the fixed-code path evidence on an empty home — honest envelope, real states', async () => {
    const page = payload(await callNativeTool(PATH_NAME, {}));
    expect(page['schemaVersion']).toBe(1);
    expect(page['snapshotKind']).toBe('local-persisted');
    expect(page['authority']).toBe('none');
    expect(page['coverage']).toBe(PATH_COVERAGE);
    expect(page['sourceState']).toBe('ok');
    expect(typeof page['generatedAt']).toBe('string');

    const evidence = page['pathEvidence'] as Record<string, unknown>;
    expect(evidence['schema']).toBe('fleet.imessage-path.v1');
    for (const key of PATH_KEYS) {
      const finding = evidence[key] as Record<string, unknown>;
      expect(typeof finding['state'], key).toBe('string');
      expect(typeof finding['reason'], key).toBe('string');
      expect(typeof finding['nextStep'], key).toBe('string');
    }
    // The owner-only transport and unsupported collaborator states stay verbatim.
    expect((evidence['transport'] as Record<string, unknown>)['state']).toBe('owner_only');
    expect((evidence['collaboratorIntake'] as Record<string, unknown>)['state']).toBe('unsupported');
    expect((evidence['collaboratorDelivery'] as Record<string, unknown>)['state']).toBe('unsupported');
  });

  it('reports configuration configured once the stubbed home config enables comms', async () => {
    writeConfig();
    const page = payload(await callNativeTool(PATH_NAME, {}));
    const evidence = page['pathEvidence'] as Record<string, unknown>;
    expect((evidence['configuration'] as Record<string, unknown>)['state']).toBe('configured');
    // The handle itself never leaves through the fixed-code evidence.
    expect(JSON.stringify(page)).not.toContain('+15550001111');
  });

  it('reports the cursor baseline present once the stubbed journal holds one', async () => {
    mkdirSync(imessageDir, { recursive: true });
    writeFileSync(join(imessageDir, 'cursor.json'), JSON.stringify({ version: 1, rowid: 41, updatedAt: '2026-01-02T03:04:05.000Z' }));
    const page = payload(await callNativeTool(PATH_NAME, {}));
    const evidence = page['pathEvidence'] as Record<string, unknown>;
    expect((evidence['cursor'] as Record<string, unknown>)['state']).toBe('present');
  });
});

describe('ashlr_comms_imessage_acks read', () => {
  it('answers a verified-absent journal as an honest empty tail — never unavailable', async () => {
    const page = payload(await callNativeTool(ACKS_NAME, {}));
    expect(page['sourceState']).toBe('ok');
    expect(page['coverage']).toBe(ACKS_COVERAGE);
    expect(page['limit']).toBe(20);
    const evidence = page['ackEvidence'] as Record<string, unknown>;
    expect(evidence['sourceState']).toBe('missing');
    expect(evidence['rows']).toEqual([]);
    expect(evidence['matched']).toBe(0);
    expect(evidence['omitted']).toBe(0);
    expect(evidence['tailTruncated']).toBe(false);
    expect(evidence['deliveryProof']).toBe(false);
  });

  it('projects the bounded newest rows with matched/omitted coverage under limit', async () => {
    writeAcks([
      ackRow(1),
      ackRow(2, { status: 'duplicate' }),
      'not json',
      ackRow(3),
    ].join('\n') + '\n');
    const page = payload(await callNativeTool(ACKS_NAME, { limit: 2 }));
    expect(page['limit']).toBe(2);
    const evidence = page['ackEvidence'] as Record<string, unknown>;
    expect(evidence['sourceState']).toBe('ok');
    expect(evidence['matched']).toBe(3);
    expect(evidence['omitted']).toBe(1);
    expect(evidence['malformedRows']).toBe(1);
    expect(evidence['deliveryProof']).toBe(false);
    const rows = evidence['rows'] as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ rowid: 2, status: 'duplicate', delivery: 'unknown' });
    expect(rows[1]).toMatchObject({ rowid: 3, status: 'accepted', delivery: 'unknown' });
    // A recorded ack is intake evidence only — timestamp/rowid/status/delivery, never text.
    expect(Object.keys(rows[0]!).sort()).toEqual(['delivery', 'rowid', 'status', 'timestamp']);
  });
});

describe('handleCommsImessage*Tool', () => {
  it('refuses malformed arguments as an error payload and accepts the well-formed calls', async () => {
    await expect(handleCommsImessagePathTool({ root: '/tmp/x' })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsImessageAcksTool({ limit: 0 })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsImessageAcksTool({ runsDir: '/tmp' })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsImessagePathTool({})).resolves.toMatchObject({ sourceState: 'ok' });
    await expect(handleCommsImessageAcksTool({})).resolves.toMatchObject({ sourceState: 'ok', limit: 20 });
    await expect(handleCommsImessageAcksTool({ limit: 7 })).resolves.toMatchObject({ sourceState: 'ok', limit: 7 });
  });
});

describe('fleet shim parity [comms-imessage-evidence-mcp]', () => {
  it('validates arguments identically on both surfaces', () => {
    expect(parseFleetImessagePathArgs({})).toEqual({});
    expect(parseFleetImessagePathArgs({ runsDir: '/tmp' })).toBeNull();
    expect(parseFleetImessageAcksArgs({})).toEqual({ limit: 20 });
    expect(parseFleetImessageAcksArgs({ limit: 50 })).toEqual({ limit: 50 });
    for (const bad of [{ limit: 0 }, { limit: 101 }, { rowid: 1 }, { extra: 1 }]) {
      expect(parseFleetImessageAcksArgs(bad)).toBeNull();
      expect(parseCommsImessageAcksArgs(bad)).toBeNull();
    }
  });

  it('serves the same envelope through the fleet-facing readers', async () => {
    const path = await readFleetImessagePath({ runsDir });
    expect(path).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      sourceState: 'ok', coverage: PATH_COVERAGE,
    });
    expect(path.pathEvidence).not.toBeNull();

    writeAcks(ackRow(9) + '\n');
    const acks = await readFleetImessageAcks({ limit: 10 }, { runsDir });
    expect(acks).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      sourceState: 'ok', coverage: ACKS_COVERAGE, limit: 10,
    });
    expect(acks.ackEvidence?.matched).toBe(1);
    expect(acks.ackEvidence?.rows[0]).toMatchObject({ rowid: 9, status: 'accepted', delivery: 'unknown' });
  });

  it('keeps the fleet unavailable verdict identical to the native read', async () => {
    const path = await readFleetImessagePath({ check: () => { throw new Error('boom'); } });
    expect(path).toMatchObject({ sourceState: 'unavailable', pathEvidence: null });
    const acks = await readFleetImessageAcks({ limit: 5 }, { readAcks: async () => { throw new Error('boom'); } });
    expect(acks).toMatchObject({ sourceState: 'unavailable', ackEvidence: null, limit: 5 });
  });
});
