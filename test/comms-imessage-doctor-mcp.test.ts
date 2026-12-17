/**
 * ashlr_comms_imessage_doctor / fleet_imessage_doctor: the local
 * iMessage leg's permission-readiness report over both MCP surfaces —
 * the same `buildDoctorReport` five-check projection `phm imessage
 * doctor --json` prints, where `ashlr_comms_channel_health` reports
 * only the bridge's one LIVE/DEGRADED/BLOCKED/UNKNOWN verdict,
 * `ashlr_comms_imessage_path` the fixed-code path states,
 * `ashlr_comms_imessage_acks` the bounded intake-ack tail,
 * `ashlr_comms_imessage_tasks` the task ledger,
 * `ashlr_comms_teammate_latency` the reply-latency summary and
 * `ashlr_comms_readiness` the cutover capability rollup — none answers
 * "is a handle configured, does chat.db open, which app needs the
 * grants, is sqlite3 present and did the last send hit -1743" in one
 * call.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * the argument rules that refuse caller roots, configs, probes and
 * every other key before any store read, the read-class KILL exemption
 * and the shared secret scrub every native result passes — while the
 * fleet `createFleetServer` round trip proves tools/list order, the
 * injected-reader dispatch and the invalid-params refusal. The reads
 * themselves run against the hermetic HOME exactly as `phm` resolves
 * it; the real `buildDoctorReport` runs with its probe seams stubbed
 * so no Messages, chat.db, sqlite3 or process-tree probe escapes the
 * test.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; fixtures are written through the same on-disk shapes
 * the collectors read (`<home>/.ashlr/config.json`,
 * `<home>/.ashlr-runs/imessage/`), so the read can never disagree with
 * the CLI about a check. No Messages, transport or provider calls.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { basename } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import { buildDoctorReport, type DoctorDeps } from '../src/core/integrations/imessage.js';
import type { AshlrConfig } from '../src/core/types.js';
import { createFleetServer, type FleetReaders } from '../src/mcp/fleet-server.js';
import { FLEET_MCP_TOOL_NAMES } from './support/fleet-mcp-tools.js';
import {
  handleCommsImessageDoctorTool, parseCommsImessageDoctorArgs, readCommsImessageDoctor,
} from '../src/core/comms/imessage-doctor-mcp.js';
import {
  parseFleetImessageDoctorArgs, readFleetImessageDoctor,
} from '../src/mcp/fleet-imessage-doctor.js';

const NATIVE_NAME = 'ashlr_comms_imessage_doctor';
const FLEET_NAME = 'fleet_imessage_doctor';
const COVERAGE = 'local-evidence-only-permission-readiness-never-delivery-proof';
const CHECK_IDS = ['config_handle', 'chat_db_readable', 'responsible_binary', 'sqlite3_present', 'automation_messages'];

let home: string;
const connections: Client[] = [];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'comms-imessage-doctor-'));
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('PHM_AGENT_ID', '');
});
afterEach(async () => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
  await Promise.all(connections.splice(0).map(client => client.close()));
});

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;

function writeConfig(comms: Record<string, unknown>): void {
  mkdirSync(join(home, '.ashlr'), { recursive: true });
  writeFileSync(join(home, '.ashlr', 'config.json'), JSON.stringify({ comms }));
}

/** The real builder with every probe seam stubbed — no Messages/sqlite3/ps escapes. */
const stubbedBuild = (over: Partial<DoctorDeps> = {}) =>
  (deps: DoctorDeps) => buildDoctorReport({
    ...deps,
    probe: () => 'missing',
    parentApp: async () => 'Terminal',
    sqliteVersion: async () => '3.45.0',
    lastSend: () => null,
    ...over,
  });

const fakeReport = {
  schemaVersion: 1 as const,
  readOnly: true as const,
  ok: false,
  checks: CHECK_IDS.map(id => ({ id: id as never, state: 'info', detail: 'd', fixHint: 'f' })),
};

async function connect(extra: Partial<FleetReaders> = {}) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createFleetServer({ status: async () => ({}), loop: async () => ({}), ...extra });
  const client = new Client({ name: 'imessage-doctor-test', version: '1.0.0' });
  connections.push(client);
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

describe('ashlr_comms_imessage_doctor registration', () => {
  it('is a read-class native tool that takes no arguments', () => {
    expect(nativeToolSafety(NATIVE_NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NATIVE_NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toEqual({
      type: 'object', properties: {}, additionalProperties: false,
    });
  });

  it('is advertised on the fleet server in tools/list order', async () => {
    expect(FLEET_MCP_TOOL_NAMES).toContain(FLEET_NAME);
    const client = await connect();
    const tools = (await client.listTools()).tools;
    const names = tools.map(entry => entry.name);
    expect(names.indexOf(FLEET_NAME)).toBe(names.indexOf('fleet_imessage_tasks') + 1);
    const tool = tools.find(entry => entry.name === FLEET_NAME);
    expect(tool?.inputSchema).toEqual({ type: 'object', properties: {}, additionalProperties: false });
    expect(tool?.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  });
});

describe('adapter argument parsing', () => {
  it('accepts only an empty argument object on both surfaces — every root stays server-owned', () => {
    expect(parseCommsImessageDoctorArgs({})).toEqual({});
    expect(parseFleetImessageDoctorArgs({})).toEqual({});
    for (const bad of [
      { runsDir: '/tmp/x' }, { root: '/tmp' }, { path: '/tmp' }, { cwd: '/tmp' },
      { home: '/tmp' }, { config: {} }, { probe: true }, { send: true }, { limit: 1 },
    ]) {
      expect(parseCommsImessageDoctorArgs(bad)).toBeNull();
      expect(parseFleetImessageDoctorArgs(bad)).toBeNull();
    }
  });
});

describe('adapter readers', () => {
  it('spreads the doctor report beside the envelope metadata with a basename execPath', async () => {
    let seen: DoctorDeps | undefined;
    const result = await readCommsImessageDoctor({
      cfg: () => ({ comms: { enabled: true, imessageHandle: '+15550001111' } }) as AshlrConfig,
      build: async deps => { seen = deps; return fakeReport; },
    });
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      sourceState: 'ok', coverage: COVERAGE, doctor: fakeReport,
    });
    expect(typeof result.generatedAt).toBe('string');
    // The config loader feeds the builder; the executable reports its
    // basename only — never the absolute install path the CLI prints —
    // and the last-send evidence is pinned to the server-owned runs
    // root, never the caller- or env-selected one.
    expect(seen!.cfg).toMatchObject({ comms: { enabled: true } });
    expect(seen!.execPath).toBe(basename(process.execPath));
    expect(seen!.execPath).not.toContain('/');
    expect(typeof seen!.lastSend).toBe('function');
  });

  it('pins the last-send store to ~/.ashlr-runs — an ASHLR_RUNS_DIR override cannot retarget it', async () => {
    const other = mkdtempSync(join(tmpdir(), 'comms-imessage-doctor-other-'));
    try {
      vi.stubEnv('ASHLR_RUNS_DIR', other);
      mkdirSync(join(home, '.ashlr-runs', 'imessage'), { recursive: true });
      mkdirSync(join(other, 'imessage'), { recursive: true });
      // The pinned home store reports the -1743 Automation block; the
      // env-selected store claims a clean send. The pin must win.
      writeFileSync(join(home, '.ashlr-runs', 'imessage', 'last-send.json'),
        JSON.stringify({ version: 1, at: '2026-01-02T00:00:00.000Z', ok: false, errorCode: '-1743' }), { mode: 0o600 });
      writeFileSync(join(other, 'imessage', 'last-send.json'),
        JSON.stringify({ version: 1, at: '2026-01-03T00:00:00.000Z', ok: true }), { mode: 0o600 });
      const result = await readCommsImessageDoctor({
        build: async deps => buildDoctorReport({
          ...deps,
          probe: () => 'missing',
          parentApp: async () => 'Terminal',
          sqliteVersion: async () => '3.45.0',
        }),
      });
      const doctor = result.doctor!;
      const automation = doctor.checks.find(check => check.id === 'automation_messages')!;
      expect(automation.state).toBe('blocked');
      expect(automation.detail).toContain('-1743');
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it('passes the report through the public-JSON sanitize — home paths collapse to ~ before either wire', async () => {
    const leaky = {
      ...fakeReport,
      checks: [{ id: 'config_handle' as never, state: 'info', detail: `store under ${home}/.ashlr-runs`, fixHint: 'f' }],
    };
    const result = await readCommsImessageDoctor({ build: async () => leaky });
    const text = JSON.stringify(result.doctor);
    expect(text).not.toContain(home);
    expect(text).toContain('~/.ashlr-runs');
  });

  it('runs the real builder: five fixed checks, honest states, no handle or path leaks', async () => {
    writeConfig({ enabled: true, imessageHandle: '+15550001111', imessageAllow: ['+15550002222', '+15550003333'] });
    const result = await readCommsImessageDoctor({ build: stubbedBuild() });
    expect(result.sourceState).toBe('ok');
    const doctor = result.doctor!;
    expect(doctor.checks.map(check => check.id)).toEqual(CHECK_IDS);
    for (const check of doctor.checks) {
      expect(typeof check.state).toBe('string');
      expect(typeof check.detail).toBe('string');
      expect(typeof check.fixHint).toBe('string');
    }
    const by = (id: string) => doctor.checks.find(check => check.id === id)!;
    expect(by('config_handle').state).toBe('set');
    expect(by('config_handle').detail).toContain('2 allowlisted');
    expect(by('chat_db_readable').state).toBe('missing');
    expect(by('responsible_binary').detail).toBe(`execPath=${basename(process.execPath)} parentApp=Terminal`);
    expect(by('sqlite3_present').state).toBe('ok');
    expect(by('automation_messages').state).toBe('unknown');
    expect(doctor.ok).toBe(false);
    const text = JSON.stringify(result);
    expect(text).not.toContain('+15550001111');
    expect(text).not.toContain('+15550002222');
    expect(text).not.toContain('+15550003333');
    expect(text).not.toContain('/usr/');
    expect(text).not.toContain(home);
  });

  it('reports unavailable with null evidence when the builder throws', async () => {
    const result = await readCommsImessageDoctor({
      build: async () => { throw new Error('secret detail /Users/x'); },
    });
    expect(result).toMatchObject({ sourceState: 'unavailable', doctor: null, coverage: COVERAGE });
    expect(JSON.stringify(result)).not.toContain('/Users/');
  });

  it('reports unavailable when the config loader throws — never raw exception text', async () => {
    const result = await readCommsImessageDoctor({
      cfg: () => { throw new Error('config blew up /secret'); },
      build: stubbedBuild(),
    });
    expect(result).toMatchObject({ sourceState: 'unavailable', doctor: null });
    expect(JSON.stringify(result)).not.toContain('/secret');
  });
});

describe('ashlr_comms_imessage_doctor argument gates', () => {
  it('refuses every key before any store read', async () => {
    for (const args of [
      { runsDir: '/tmp/x' }, { root: '/tmp' }, { path: '/tmp' }, { cwd: '/tmp' },
      { home: '/tmp' }, { config: {} }, { probe: true }, { limit: 1 }, { extra: 1 },
    ]) {
      const result = await callNativeTool(NATIVE_NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    const result = await callNativeTool(NATIVE_NAME, {});
    expect(result.isError).not.toBe(true);
    expect(payload(result)['sourceState']).toBe('ok');
    expect(payload(result)['coverage']).toBe(COVERAGE);
  });
});

describe('ashlr_comms_imessage_doctor read', () => {
  it('answers the real five-check report on the stubbed home — honest envelope, real states', async () => {
    writeConfig({ enabled: true, imessageHandle: '+15550001111' });
    const page = payload(await callNativeTool(NATIVE_NAME, {}));
    expect(page['schemaVersion']).toBe(1);
    expect(page['snapshotKind']).toBe('local-persisted');
    expect(page['authority']).toBe('none');
    expect(page['coverage']).toBe(COVERAGE);
    expect(page['sourceState']).toBe('ok');
    expect(typeof page['generatedAt']).toBe('string');

    const doctor = page['doctor'] as Record<string, unknown>;
    expect(doctor['schemaVersion']).toBe(1);
    expect(doctor['readOnly']).toBe(true);
    expect(typeof doctor['ok']).toBe('boolean');
    const checks = doctor['checks'] as Array<Record<string, unknown>>;
    expect(checks.map(check => check['id'])).toEqual(CHECK_IDS);
    const by = (id: string) => checks.find(check => check['id'] === id)!;
    expect(by('config_handle')['state']).toBe('set');
    expect(by('config_handle')['detail']).toContain('1 allowlisted');
    // The handle itself never leaves through the readiness evidence.
    expect(JSON.stringify(page)).not.toContain('+15550001111');
    // responsible_binary reports the executable basename, never an absolute path.
    const responsible = String(by('responsible_binary')['detail']);
    expect(responsible).toContain('execPath=');
    expect(responsible).not.toContain('/');
    expect(responsible).toContain('parentApp=');
  });
});

describe('handleCommsImessageDoctorTool', () => {
  it('refuses malformed arguments as an error payload and accepts the well-formed call', async () => {
    await expect(handleCommsImessageDoctorTool({ root: '/tmp/x' })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsImessageDoctorTool({ runsDir: '/tmp' })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsImessageDoctorTool({ limit: 1 })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsImessageDoctorTool({})).resolves.toMatchObject({ sourceState: 'ok', coverage: COVERAGE });
  });
});

describe('fleet_imessage_doctor over MCP', () => {
  it('serves the injected reader through the shared dispatch', async () => {
    const client = await connect({ imessageDoctor: async () => ({ marker: 'doctor-read' }) });
    const result = await client.callTool({ name: FLEET_NAME, arguments: {} });
    const content = result.content as Array<{ type: string; text: string }>;
    expect(result.isError).not.toBe(true);
    expect(JSON.parse(content[0]!.text)).toEqual({ marker: 'doctor-read' });
  });

  it('rejects every argument before the reader runs', async () => {
    let calls = 0;
    const client = await connect({ imessageDoctor: async () => { calls += 1; return {}; } });
    for (const args of [{ runsDir: '/tmp/x' }, { root: '/tmp' }, { config: {} }, { send: true }]) {
      await expect(client.callTool({ name: FLEET_NAME, arguments: args })).rejects.toMatchObject({ code: -32602 });
    }
    expect(calls).toBe(0);
  });

  it('serves the real read through the default fleet reader', async () => {
    writeConfig({ enabled: true, imessageHandle: '+15550001111' });
    const client = await connect();
    const result = await client.callTool({ name: FLEET_NAME, arguments: {} });
    expect(result.isError).not.toBe(true);
    const content = result.content as Array<{ type: string; text: string }>;
    const page = JSON.parse(content[0]!.text) as Record<string, unknown>;
    expect(page).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      sourceState: 'ok', coverage: COVERAGE,
    });
    const doctor = page['doctor'] as Record<string, unknown>;
    expect((doctor['checks'] as Array<{ id: string }>).map(check => check.id)).toEqual(CHECK_IDS);
    expect(JSON.stringify(page)).not.toContain('+15550001111');
  });

  it('keeps the fleet unavailable verdict identical to the native read', async () => {
    const fleet = await readFleetImessageDoctor({ build: async () => { throw new Error('boom'); } });
    const native = await readCommsImessageDoctor({ build: async () => { throw new Error('boom'); } });
    // Each read stamps its own generatedAt, so compare everything else.
    const { generatedAt: _fleetAt, ...fleetRest } = fleet as Record<string, unknown>;
    const { generatedAt: _nativeAt, ...nativeRest } = native as Record<string, unknown>;
    expect(typeof _fleetAt).toBe('string');
    expect(typeof _nativeAt).toBe('string');
    expect(fleetRest).toEqual(nativeRest);
    expect(fleet).toMatchObject({ sourceState: 'unavailable', doctor: null });
  });
});

describe('fleet shim parity', () => {
  it('validates arguments identically on both surfaces', () => {
    expect(parseFleetImessageDoctorArgs({})).toEqual({});
    for (const bad of [{ runsDir: '/tmp' }, { root: '/tmp' }, { probe: true }, { extra: 1 }]) {
      expect(parseFleetImessageDoctorArgs(bad)).toBeNull();
      expect(parseCommsImessageDoctorArgs(bad)).toBeNull();
    }
  });

  it('serves the same envelope through the fleet-facing reader', async () => {
    const result = await readFleetImessageDoctor({ build: stubbedBuild() });
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      sourceState: 'ok', coverage: COVERAGE,
    });
    expect(result.doctor!.checks.map(check => check.id)).toEqual(CHECK_IDS);
  });
});

describe('MCP catalogs', () => {
  it('documents the tool on both catalog surfaces', async () => {
    const { readFileSync } = await import('node:fs');
    const fleetMd = readFileSync(new URL('../docs/FLEET-MCP-TOOLS.md', import.meta.url), 'utf8');
    expect(fleetMd).toMatch(/^\| `fleet_imessage_doctor` \|/m);
    const md = readFileSync(new URL('../docs/MCP-TOOLS.md', import.meta.url), 'utf8');
    expect(md).toMatch(/^\| `ashlr_comms_imessage_doctor` \|/m);
    expect(md).toMatch(/^\| phantom-fleet \| `fleet_imessage_doctor` \|/m);
  });
});
