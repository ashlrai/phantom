/**
 * ashlr_comms_teammate_latency / fleet_teammate_latency: the teammate
 * (Dot) iMessage reply-latency summary over both MCP surfaces — the
 * same `readTeammateLatency` projection `phm fleet teammate-latency`
 * and `ashlr fleet teammate-latency` print, off the one shared
 * implementation in `src/core/comms/teammate-latency-mcp.ts` (the
 * isolated fleet server reaches it through the
 * `src/mcp/fleet-teammate-latency.ts` shim). `ashlr_comms_status`
 * embeds only the instantaneous reply-gap read, the iMessage
 * path/acks/tasks tools cover other slices and no other native read
 * answers "over this window, how fast do teammate texts get answered".
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * the argument rules that refuse caller roots, runs dirs, clocks,
 * send/reply options and every other key before any store read, the
 * read-class KILL exemption and the shared secret scrub every native
 * result passes — while the reads themselves run against the hermetic
 * HOME exactly as the server-owned root resolves it: the
 * `imessage/teammates.jsonl` fixture lands under the stubbed home's
 * `.ashlr-runs`, the same store the intake bridge writes and the CLI
 * reads, so the read can never disagree with `phm fleet
 * teammate-latency` about a row.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; fixtures are written through the same on-disk JSONL
 * shapes `recordTeammateText`/`markTeammateTextsAnswered` append. No
 * Messages, transport, provider or send calls.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import {
  handleCommsTeammateLatencyTool, parseCommsTeammateLatencyArgs, readCommsTeammateLatency,
  type CommsTeammateLatencyDeps,
} from '../src/core/comms/teammate-latency-mcp.js';
import type { TeammateLatencySummary } from '../src/core/comms/teammate-reply-latency.js';
import {
  parseFleetTeammateLatencyArgs, readFleetTeammateLatency,
} from '../src/mcp/fleet-teammate-latency.js';
import { createFleetServer, type FleetReaders } from '../src/mcp/fleet-server.js';
import { FLEET_MCP_TOOL_NAMES } from './support/fleet-mcp-tools.js';
import { fixedOwnerRunsDir } from '../src/core/comms/owner-channel.js';

const TOOL_NAME = 'ashlr_comms_teammate_latency';
const FLEET_TOOL_NAME = 'fleet_teammate_latency';

const NOW_MS = Date.parse('2026-11-20T12:00:00.000Z');

let home: string;
let runsDir: string;
let imessageDir: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'comms-teammate-latency-mcp-'));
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

/** The on-disk JSONL shapes recordTeammateText/markTeammateTextsAnswered append. */
function writeTeammates(lines: string[]): void {
  mkdirSync(imessageDir, { recursive: true });
  writeFileSync(join(imessageDir, 'teammates.jsonl'), `${lines.join('\n')}\n`);
}

const textRow = (rowid: number, iso: string, text: string) =>
  JSON.stringify({ v: 1, at: iso, rowid, senderId: 'imessage:0123456789abcdef', text });
const answerRow = (rowid: number, iso: string) =>
  JSON.stringify({ v: 1, answered: rowid, at: iso });

/**
 * A store exercising every bucket at NOW_MS = 2026-11-20T12:00Z:
 * rowid 1 answered in 10 min (outside a 1 h window), rowid 2 an
 * unanswered question inside it, rowid 3 an ignorable ack, rowid 4 an
 * unanswered question outside the 1 h window but inside 24 h.
 */
function writeMixedStore(): void {
  writeTeammates([
    textRow(1, '2026-11-20T10:00:00.000Z', 'Can you review the spec?'),
    answerRow(1, '2026-11-20T10:10:00.000Z'),
    textRow(2, '2026-11-20T11:30:00.000Z', 'What is the status?'),
    textRow(3, '2026-11-20T11:45:00.000Z', 'thanks!'),
    textRow(4, '2026-11-20T10:30:00.000Z', 'Did the build pass?'),
  ]);
}

describe('ashlr_comms_teammate_latency registration', () => {
  it('is a read-class native tool taking only the bounded window/target arguments', () => {
    expect(nativeToolSafety(TOOL_NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === TOOL_NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toEqual({
      type: 'object',
      properties: {
        windowHours: { type: 'integer', minimum: 1, maximum: 168, default: 24, description: expect.any(String) },
        targetMinutes: { type: 'integer', minimum: 1, maximum: 120, default: 5, description: expect.any(String) },
      },
      additionalProperties: false,
    });
  });

  it('is advertised on the isolated fleet server in tools/list order', () => {
    const index = FLEET_MCP_TOOL_NAMES.indexOf(FLEET_TOOL_NAME);
    expect(index).toBe(FLEET_MCP_TOOL_NAMES.indexOf('fleet_imessage_doctor') + 1);
    expect(FLEET_MCP_TOOL_NAMES[index + 1]).toBe('fleet_ci_resume_inputs');
  });
});

describe('parseCommsTeammateLatencyArgs', () => {
  it('defaults to the CLI bounds and accepts in-range integers', () => {
    expect(parseCommsTeammateLatencyArgs({})).toEqual({ windowHours: 24, targetMinutes: 5 });
    expect(parseCommsTeammateLatencyArgs({ windowHours: 1, targetMinutes: 120 }))
      .toEqual({ windowHours: 1, targetMinutes: 120 });
    expect(parseCommsTeammateLatencyArgs({ windowHours: 168, targetMinutes: 1 }))
      .toEqual({ windowHours: 168, targetMinutes: 1 });
    expect(parseCommsTeammateLatencyArgs({ windowHours: 48 })).toEqual({ windowHours: 48, targetMinutes: 5 });
  });

  it('rejects unknown keys, nulls, non-integers and out-of-range values before any read', () => {
    for (const bad of [
      { runsDir: '/tmp/x' }, { root: '/tmp' }, { cwd: '/tmp' }, { path: '/tmp' },
      { now: () => 0 }, { send: true }, { reply: true },
      { windowHours: null }, { targetMinutes: null },
      { windowHours: 0 }, { windowHours: 169 }, { windowHours: 24.5 }, { windowHours: '24' },
      { targetMinutes: 0 }, { targetMinutes: 121 }, { targetMinutes: 2.5 }, { targetMinutes: '5' },
      { windowHours: Number.NaN },
    ]) {
      expect(parseCommsTeammateLatencyArgs(bad)).toBeNull();
    }
  });
});

describe('readCommsTeammateLatency', () => {
  it('wraps the summary in the shared envelope and passes every field through verbatim', async () => {
    const summary: TeammateLatencySummary = {
      v: 1, windowHours: 24, targetMinutes: 5, texts: 4, answered: 1, unanswered: 2, ignorable: 1,
      medianMinutes: 10, p90Minutes: 10, maxMinutes: 10, withinTarget: 0,
      oldestUnanswered: { rowid: 4, ageMinutes: 90, intent: 'reply' },
      latestTextAt: '2026-11-20T11:45:00.000Z', sourceState: 'healthy',
    };
    const seen: Array<Record<string, unknown>> = [];
    const deps: CommsTeammateLatencyDeps = {
      now: () => NOW_MS,
      read: (opts) => { seen.push(opts as Record<string, unknown>); return summary; },
    };
    const report = await readCommsTeammateLatency({ windowHours: 48, targetMinutes: 15 }, deps);
    expect(report).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      generatedAt: '2026-11-20T12:00:00.000Z',
      ...summary,
    });
    // The reader saw the server-owned runs root, the window in ms and the target.
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ windowMs: 48 * 3_600_000, targetMinutes: 15 });
    expect(typeof seen[0]!['runsDir']).toBe('string');
    expect(seen[0]!['now']).toBeInstanceOf(Function);
  });

  it('reports unavailable — never raw exception text — when the read throws', async () => {
    const report = await readCommsTeammateLatency({ windowHours: 24, targetMinutes: 5 }, {
      now: () => NOW_MS,
      read: () => { throw new Error('store exploded /secret/path'); },
    });
    expect(report).toEqual({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      generatedAt: '2026-11-20T12:00:00.000Z',
      status: 'unavailable', reason: 'teammate-latency-unreadable',
    });
    expect(JSON.stringify(report)).not.toContain('/secret/path');
  });

  it('reads a real teammates.jsonl fixture exactly as the CLI projection does', async () => {
    writeMixedStore();
    const report = await readCommsTeammateLatency(
      { windowHours: 24, targetMinutes: 5 },
      { runsDir, now: () => NOW_MS },
    );
    expect(report).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      generatedAt: '2026-11-20T12:00:00.000Z',
      v: 1, windowHours: 24, targetMinutes: 5,
      texts: 4, answered: 1, unanswered: 2, ignorable: 1,
      medianMinutes: 10, p90Minutes: 10, maxMinutes: 10, withinTarget: 0,
      oldestUnanswered: { rowid: 4, ageMinutes: 90, intent: 'reply' },
      latestTextAt: '2026-11-20T11:45:00.000Z',
      sourceState: 'healthy',
    });
    // Counts, minutes, rowids and intents only — never text or sender ids.
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain('review the spec');
    expect(serialized).not.toContain('imessage:0123456789abcdef');
  });

  it('honors the window bound: a 1 h window drops the older rows but keeps latestTextAt', async () => {
    writeMixedStore();
    const narrow = await readCommsTeammateLatency(
      { windowHours: 1, targetMinutes: 5 },
      { runsDir, now: () => NOW_MS },
    );
    expect(narrow).toMatchObject({
      windowHours: 1,
      texts: 2, answered: 0, unanswered: 1, ignorable: 1,
      medianMinutes: null, p90Minutes: null, maxMinutes: null,
      oldestUnanswered: { rowid: 2, ageMinutes: 30, intent: 'reply' },
      latestTextAt: '2026-11-20T11:45:00.000Z',
      sourceState: 'healthy',
    });
  });

  it('reports an absent store as missing and damaged rows as degraded with skipped — never healthy', async () => {
    const absent = await readCommsTeammateLatency(
      { windowHours: 24, targetMinutes: 5 },
      { runsDir: join(home, 'no-such-runs'), now: () => NOW_MS },
    );
    expect(absent).toMatchObject({ texts: 0, answered: 0, unanswered: 0,
      medianMinutes: null, oldestUnanswered: null, latestTextAt: null,
      sourceState: 'missing' });

    writeTeammates(['{not json', textRow(7, '2026-11-20T11:50:00.000Z', 'ping?')]);
    const degraded = await readCommsTeammateLatency(
      { windowHours: 24, targetMinutes: 5 },
      { runsDir, now: () => NOW_MS },
    );
    expect(degraded).toMatchObject({ sourceState: 'degraded', skipped: 1, texts: 1, unanswered: 1 });
    expect(degraded).not.toHaveProperty('windowed');
  });
});

describe('handleCommsTeammateLatencyTool', () => {
  it('refuses malformed arguments with the invalid payload', async () => {
    for (const bad of [{ windowHours: 0 }, { targetMinutes: 200 }, { runsDir: '/x' }, { windowHours: '24' }]) {
      expect(await handleCommsTeammateLatencyTool(bad)).toEqual({ error: 'invalid' });
    }
  });
});

describe('callNativeTool pipeline', () => {
  it('serves the real store read under the server-owned root and never leaks text', async () => {
    // The native handler resolves fixedOwnerRunsDir() — the relocated
    // worker home under vitest — so the fixture lands at the same
    // <home>/.ashlr-runs/imessage/teammates.jsonl the intake bridge
    // writes. Timestamps are relative to the real clock: the handler
    // takes no clock override, exactly like the CLI.
    const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
    const ownerRuns = fixedOwnerRunsDir();
    mkdirSync(join(ownerRuns, 'imessage'), { recursive: true });
    writeFileSync(join(ownerRuns, 'imessage', 'teammates.jsonl'),
      `${textRow(1, minutesAgo(60), 'Can you review the spec?')}\n${answerRow(1, minutesAgo(50))}\n`);
    try {
      const result = await callNativeTool(TOOL_NAME, { windowHours: 24, targetMinutes: 5 });
      expect(result.isError).toBeFalsy();
      const body = payload(result);
      expect(body).toMatchObject({
        schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
        v: 1, windowHours: 24, targetMinutes: 5,
        texts: 1, answered: 1, unanswered: 0, ignorable: 0,
        medianMinutes: 10, sourceState: 'healthy',
      });
      expect(typeof body['generatedAt']).toBe('string');
      expect(JSON.stringify(body)).not.toContain('review the spec');
    } finally {
      rmSync(join(ownerRuns, 'imessage'), { recursive: true, force: true });
    }
  });

  it('refuses out-of-contract arguments before any store read', async () => {
    for (const bad of [
      { windowHours: 0 }, { windowHours: 169 }, { windowHours: 1.5 },
      { targetMinutes: 0 }, { targetMinutes: 121 }, { targetMinutes: 'x' },
      { runsDir: '/tmp' }, { root: '/tmp' }, { send: true }, { extra: 1 },
    ]) {
      const result = await callNativeTool(TOOL_NAME, bad);
      expect(result.isError).toBe(true);
    }
  });

  it('still serves the read while the KILL switch is engaged (read class)', async () => {
    const killDir = join(home, '.ashlr');
    mkdirSync(killDir, { recursive: true });
    writeFileSync(join(killDir, 'KILL'), 'kill switch active\n');
    const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
    writeTeammates([textRow(9, minutesAgo(30), 'status?')]);
    const result = await callNativeTool(TOOL_NAME, {});
    expect(result.isError).toBeFalsy();
    expect(payload(result)).toMatchObject({ sourceState: 'healthy', texts: 1, unanswered: 1 });
  });
});

describe('fleet_teammate_latency shim and server', () => {
  it('shares the same parser and reader as the native surface', async () => {
    expect(parseFleetTeammateLatencyArgs({})).toEqual({ windowHours: 24, targetMinutes: 5 });
    expect(parseFleetTeammateLatencyArgs({ windowHours: 0 })).toBeNull();
    expect(parseFleetTeammateLatencyArgs({ runsDir: '/x' })).toBeNull();
    writeMixedStore();
    const report = await readFleetTeammateLatency(
      { windowHours: 24, targetMinutes: 5 },
      { runsDir, now: () => NOW_MS },
    );
    expect(report).toMatchObject({ sourceState: 'healthy', texts: 4, answered: 1, unanswered: 2, ignorable: 1 });
  });

  it('serves the read through the isolated fleet server and refuses bad args', async () => {
    const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
    writeTeammates([textRow(9, minutesAgo(30), 'status?')]);
    const readers: FleetReaders = {
      status: async () => ({}),
      loop: async () => ({}),
      teammateLatency: async input => readFleetTeammateLatency(input, { runsDir }),
    };
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createFleetServer(readers);
    const client = new Client({ name: 'teammate-latency-test', version: '1.0.0' });
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const ok = await client.callTool({ name: FLEET_TOOL_NAME, arguments: {} });
      const content = ok.content as Array<{ type: string; text: string }>;
      expect(JSON.parse(content[0]!.text)).toMatchObject({
        schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
        sourceState: 'healthy', texts: 1, unanswered: 1,
      });
      // Unknown keys and out-of-range values are refused before any read.
      for (const bad of [{ runsDir: '/tmp' }, { windowHours: 0 }, { targetMinutes: 500 }]) {
        await expect(client.callTool({ name: FLEET_TOOL_NAME, arguments: bad }))
          .rejects.toMatchObject({ code: -32602 });
      }
    } finally {
      await Promise.allSettled([client.close(), server.close()]);
    }
  });
});
