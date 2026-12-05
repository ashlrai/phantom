/**
 * ashlr_comms_email_outbox_await / ashlr_comms_email_outbox_batch_await:
 * the bounded waits for named reply artifacts to leave `queued` over the
 * native MCP surface — the same `readFleetEmailOutboxAwait` /
 * `readFleetEmailOutboxBatchAwait` projections the isolated fleet server's
 * `fleet_email_outbox_await` / `fleet_email_outbox_batch_await` and the
 * `phm fleet email-outbox-await` / `email-outbox-batch-await` CLI twins
 * serve (through the `src/mcp/fleet-email-outbox-*-await.ts` shim
 * re-exports of the shared `src/core/comms/email-outbox-*-await-mcp.ts`
 * adapters).
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * the schema check plus the shared parsers' strict name/timeoutMs/pollMs
 * allowlists that refuse caller dirs, roots, cwds, runs dirs, send,
 * draft, archive, retry and claim options before any filesystem read,
 * the read-class KILL exemption and the honest sourceState degradation a
 * missing config or unreadable outbox reports — while the readers run
 * against a stubbed HOME exactly as `phm` resolves it: the saved
 * email-drop config and reply artifacts under `<home>/.ashlr-runs`, the
 * same server-owned runs root the CLI reads, plus the deps seam for the
 * sourceState matrix and the await seam for instant terminal rows the
 * native surface cannot inject.
 *
 * Hermetic: HOME/ASHLR_HOME are stubbed per test into a mkdtemp root;
 * fixtures are written under that root only. No real ~/.ashlr is touched.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import {
  handleCommsEmailOutboxAwaitTool,
  parseFleetEmailOutboxAwaitArgs,
  readFleetEmailOutboxAwait,
  MAX_FLEET_EMAIL_OUTBOX_AWAIT_MS,
} from '../src/core/comms/email-outbox-await-mcp.js';
import {
  handleCommsEmailOutboxBatchAwaitTool,
  parseFleetEmailOutboxBatchAwaitArgs,
  readFleetEmailOutboxBatchAwait,
  MAX_FLEET_EMAIL_OUTBOX_BATCH_AWAIT_NAMES,
} from '../src/core/comms/email-outbox-batch-await-mcp.js';
import {
  parseFleetEmailOutboxAwaitArgs as parseAwaitShimArgs,
  readFleetEmailOutboxAwait as readAwaitShim,
} from '../src/mcp/fleet-email-outbox-await.js';
import {
  parseFleetEmailOutboxBatchAwaitArgs as parseBatchShimArgs,
  readFleetEmailOutboxBatchAwait as readBatchShim,
} from '../src/mcp/fleet-email-outbox-batch-await.js';
import { EMAIL_DROP_CONFIG_FILE } from '../src/core/comms/email-drop-config.js';
import { EMAIL_OUTBOX_MAX_BYTES } from '../src/core/comms/email-outbox.js';
import { killSwitchPath } from '../src/core/sandbox/policy.js';

const AWAIT_TOOL = 'ashlr_comms_email_outbox_await';
const BATCH_TOOL = 'ashlr_comms_email_outbox_batch_await';

let home: string;
let runsDir: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'comms-email-outbox-await-mcp-'));
  runsDir = join(home, '.ashlr-runs');
  vi.stubEnv('HOME', home);
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;

function saveConfig(config: Record<string, unknown>, dir: string = runsDir): void {
  mkdirSync(join(dir, 'queue'), { recursive: true });
  writeFileSync(join(dir, EMAIL_DROP_CONFIG_FILE), `${JSON.stringify(config)}\n`, { mode: 0o600 });
}
function writeReply(dir: string, name: string, text: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), text, { mode: 0o600 });
}
const REPLY = 'To: PRIVATE-MARKER-RECIPIENT <owner@example.test>\r\nSubject: PRIVATE-MARKER-SUBJECT\r\n\r\nPRIVATE-MARKER-BODY\r\n';
const validConfig = () => ({ v: 1, inboxDir: join(runsDir, 'inbox'), outboxDir: join(runsDir, 'outbox'), from: ['owner@example.test'] });

describe('ashlr_comms_email_outbox_await registration', () => {
  it('is a read-class native tool taking name/timeoutMs/pollMs only', () => {
    expect(nativeToolSafety(AWAIT_TOOL)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === AWAIT_TOOL);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toEqual({
      type: 'object',
      properties: {
        name: { type: 'string', description: expect.any(String) },
        timeoutMs: { type: 'integer', minimum: 1, maximum: MAX_FLEET_EMAIL_OUTBOX_AWAIT_MS, description: expect.any(String) },
        pollMs: { type: 'integer', minimum: 100, maximum: 10_000, description: expect.any(String) },
      },
      required: ['name', 'timeoutMs'],
      additionalProperties: false,
    });
  });
});

describe('ashlr_comms_email_outbox_batch_await registration', () => {
  it('is a read-class native tool taking names/timeoutMs/pollMs only', () => {
    expect(nativeToolSafety(BATCH_TOOL)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === BATCH_TOOL);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toEqual({
      type: 'object',
      properties: {
        names: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: MAX_FLEET_EMAIL_OUTBOX_BATCH_AWAIT_NAMES, description: expect.any(String) },
        timeoutMs: { type: 'integer', minimum: 1, maximum: MAX_FLEET_EMAIL_OUTBOX_AWAIT_MS, description: expect.any(String) },
        pollMs: { type: 'integer', minimum: 100, maximum: 10_000, description: expect.any(String) },
      },
      required: ['names', 'timeoutMs'],
      additionalProperties: false,
    });
  });
});

describe('adapter argument parsing parity', () => {
  it('accepts a well-formed await identically on core and fleet shim surfaces', () => {
    for (const args of [
      { name: 'a.reply.eml', timeoutMs: 1 },
      { name: 'A.REPLY.EML', timeoutMs: MAX_FLEET_EMAIL_OUTBOX_AWAIT_MS, pollMs: 100 },
      { name: 'x-y_z.9.reply.eml', timeoutMs: 250, pollMs: 10_000 },
    ]) {
      expect(parseFleetEmailOutboxAwaitArgs(args)).toEqual(parseAwaitShimArgs(args));
      expect(parseFleetEmailOutboxAwaitArgs(args)).not.toBeNull();
    }
    expect(parseFleetEmailOutboxAwaitArgs({ name: 'a.reply.eml', timeoutMs: 100 })).toEqual({ name: 'a.reply.eml', timeoutMs: 100 });
  });

  it('rejects malformed names, out-of-range bounds and every foreign key', () => {
    for (const bad of [
      { timeoutMs: 100 }, { name: 'a.reply.eml' }, { name: 'a.eml', timeoutMs: 100 },
      { name: 'a.reply.emlx', timeoutMs: 100 }, { name: '../a.reply.eml', timeoutMs: 100 },
      { name: 'a/../b.reply.eml', timeoutMs: 100 }, { name: 'dir/a.reply.eml', timeoutMs: 100 },
      { name: 'a\\b.reply.eml', timeoutMs: 100 }, { name: 'a.reply.eml\0x', timeoutMs: 100 },
      { name: 7, timeoutMs: 100 }, { name: 'a.reply.eml', timeoutMs: 0 },
      { name: 'a.reply.eml', timeoutMs: MAX_FLEET_EMAIL_OUTBOX_AWAIT_MS + 1 },
      { name: 'a.reply.eml', timeoutMs: 1.5 }, { name: 'a.reply.eml', timeoutMs: '100' },
      { name: 'a.reply.eml', timeoutMs: 100, pollMs: 99 },
      { name: 'a.reply.eml', timeoutMs: 100, pollMs: 10_001 },
      { name: 'a.reply.eml', timeoutMs: 100, pollMs: 1.5 },
      { dir: '/tmp/x' }, { root: '/tmp/x' }, { runsDir: '/tmp/x' }, { cwd: '/tmp' },
      { path: '/tmp/x' }, { home: '/tmp' }, { send: true }, { draft: true },
      { archive: true }, { retry: true }, { claim: 'x' }, { extra: 1 },
    ]) {
      expect(parseFleetEmailOutboxAwaitArgs(bad)).toBeNull();
      expect(parseAwaitShimArgs(bad)).toBeNull();
    }
  });

  it('accepts a well-formed batch identically on core and fleet shim surfaces', () => {
    const args = { names: ['a.reply.eml', 'B.REPLY.EML'], timeoutMs: 500, pollMs: 250 };
    expect(parseFleetEmailOutboxBatchAwaitArgs(args)).toEqual(parseBatchShimArgs(args));
    expect(parseFleetEmailOutboxBatchAwaitArgs(args)).toEqual({
      names: ['a.reply.eml', 'B.REPLY.EML'], timeoutMs: 500, pollMs: 250,
    });
    const many = Array.from({ length: MAX_FLEET_EMAIL_OUTBOX_BATCH_AWAIT_NAMES }, (_, i) => `n${i}.reply.eml`);
    expect(parseFleetEmailOutboxBatchAwaitArgs({ names: many, timeoutMs: 100 })).not.toBeNull();
  });

  it('rejects empty, oversized, duplicate or malformed batch names and foreign keys', () => {
    for (const bad of [
      { names: [], timeoutMs: 100 }, { names: 'a.reply.eml', timeoutMs: 100 },
      { names: ['a.eml'], timeoutMs: 100 }, { names: ['a.reply.eml', 'a.reply.eml'], timeoutMs: 100 },
      { names: ['../a.reply.eml'], timeoutMs: 100 }, { names: ['a/b.reply.eml'], timeoutMs: 100 },
      { names: [7], timeoutMs: 100 },
      { names: Array.from({ length: MAX_FLEET_EMAIL_OUTBOX_BATCH_AWAIT_NAMES + 1 }, (_, i) => `n${i}.reply.eml`), timeoutMs: 100 },
      { names: ['a.reply.eml'], timeoutMs: 0 }, { names: ['a.reply.eml'], timeoutMs: MAX_FLEET_EMAIL_OUTBOX_AWAIT_MS + 1 },
      { names: ['a.reply.eml'], timeoutMs: 100, pollMs: 99 },
      { names: ['a.reply.eml'], timeoutMs: 100, pollMs: 10_001 },
      { dir: '/tmp/x' }, { root: '/tmp/x' }, { runsDir: '/tmp/x' }, { cwd: '/tmp' },
      { send: true }, { draft: true }, { archive: true }, { retry: true }, { claim: 'x' }, { extra: 1 },
    ]) {
      expect(parseFleetEmailOutboxBatchAwaitArgs(bad)).toBeNull();
      expect(parseBatchShimArgs(bad)).toBeNull();
    }
  });
});

describe('adapter reader sourceState honesty', () => {
  it('reports missing-config with null state, never an invented observation', async () => {
    const out = await readFleetEmailOutboxAwait({ name: 'a.reply.eml', timeoutMs: 50 }, undefined, { runsDir });
    expect(out).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      sourceState: 'missing-config', name: 'a.reply.eml',
      state: null, reason: 'source-failure', timedOut: false, cancelled: false,
    });
    const batch = await readFleetEmailOutboxBatchAwait({ names: ['a.reply.eml'], timeoutMs: 50 }, undefined, { runsDir });
    expect(batch).toMatchObject({
      sourceState: 'missing-config', rows: null, timedOut: false, cancelled: false, sourceFailure: true,
    });
  });

  it('reports invalid-config for a malformed saved config', async () => {
    saveConfig({ v: 2, inboxDir: runsDir, from: ['owner@example.test'] });
    const out = await readFleetEmailOutboxAwait({ name: 'a.reply.eml', timeoutMs: 50 }, undefined, { runsDir });
    expect(out).toMatchObject({ sourceState: 'invalid-config', reason: 'source-failure', state: null });
  });

  it('reports missing-outbox when the resolved directory does not exist', async () => {
    saveConfig(validConfig());
    const out = await readFleetEmailOutboxAwait({ name: 'a.reply.eml', timeoutMs: 50 }, undefined, { runsDir });
    expect(out).toMatchObject({ sourceState: 'missing-outbox', reason: 'source-failure', state: null });
  });

  it('reports unobserved/cancelled for a pre-aborted signal on both readers', async () => {
    const controller = new AbortController();
    controller.abort();
    const out = await readFleetEmailOutboxAwait({ name: 'a.reply.eml', timeoutMs: 50 }, controller.signal, { runsDir });
    expect(out).toMatchObject({ sourceState: 'unobserved', cancelled: true, state: null });
    const batch = await readFleetEmailOutboxBatchAwait({ names: ['a.reply.eml'], timeoutMs: 50 }, controller.signal, { runsDir });
    expect(batch).toMatchObject({ sourceState: 'unobserved', cancelled: true, rows: null });
  });

  it('returns a terminal sent row immediately and strips markers from the report', async () => {
    const outbox = join(runsDir, 'outbox');
    saveConfig(validConfig());
    writeReply(join(outbox, 'sent'), 's1.reply.eml', REPLY);
    const started = Date.now();
    const out = await readFleetEmailOutboxAwait({ name: 's1.reply.eml', timeoutMs: 60_000, pollMs: 100 }, undefined, { runsDir });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(out).toMatchObject({
      sourceState: 'ok', name: 's1.reply.eml', state: 'sent', reason: null,
      timedOut: false, cancelled: false,
    });
    expect(JSON.stringify(out)).not.toContain('PRIVATE-MARKER');
    expect(JSON.stringify(out)).not.toContain(runsDir);
  });

  it('times out honestly on a queued artifact and reports its last observed state', async () => {
    const outbox = join(runsDir, 'outbox');
    saveConfig(validConfig());
    writeReply(outbox, 'q1.reply.eml', REPLY);
    const out = await readFleetEmailOutboxAwait({ name: 'q1.reply.eml', timeoutMs: 150, pollMs: 100 }, undefined, { runsDir });
    expect(out).toMatchObject({ sourceState: 'ok', state: 'queued', timedOut: true, cancelled: false });
  });

  it('times out with null state for a name that never appeared — no invented observation', async () => {
    saveConfig(validConfig());
    mkdirSync(join(runsDir, 'outbox'), { recursive: true });
    const out = await readFleetEmailOutboxAwait({ name: 'ghost.reply.eml', timeoutMs: 150, pollMs: 100 }, undefined, { runsDir });
    expect(out).toMatchObject({ sourceState: 'ok', state: null, reason: null, timedOut: true });
  });

  it('reports a stuck artifact terminally with its fixed reason', async () => {
    const outbox = join(runsDir, 'outbox');
    saveConfig(validConfig());
    writeReply(outbox, 'big.reply.eml', Buffer.alloc(EMAIL_OUTBOX_MAX_BYTES + 1, 0x61).toString('latin1'));
    const out = await readFleetEmailOutboxAwait({ name: 'big.reply.eml', timeoutMs: 60_000, pollMs: 100 }, undefined, { runsDir });
    expect(out).toMatchObject({ sourceState: 'ok', state: 'stuck', reason: 'oversized', timedOut: false });
  });
});

describe('batch reader honesty', () => {
  it('returns per-name terminal rows in input order', async () => {
    const outbox = join(runsDir, 'outbox');
    saveConfig(validConfig());
    writeReply(join(outbox, 'sent'), 's1.reply.eml', REPLY);
    writeReply(join(outbox, 'drafted'), 'd1.reply.eml', 'To: other@example.test\r\nSubject: d\r\n\r\nbody\r\n');
    writeReply(outbox, 'big.reply.eml', Buffer.alloc(EMAIL_OUTBOX_MAX_BYTES + 1, 0x61).toString('latin1'));
    const out = await readFleetEmailOutboxBatchAwait(
      { names: ['s1.reply.eml', 'ghost.reply.eml', 'd1.reply.eml', 'big.reply.eml'], timeoutMs: 200, pollMs: 100 },
      undefined, { runsDir });
    // ghost never reaches a terminal state inside the budget, so the batch
    // reports timedOut with every row's latest honest observation.
    expect(out).toMatchObject({ sourceState: 'ok', timedOut: true, sourceFailure: false });
    expect(out.rows).toEqual([
      { name: 's1.reply.eml', state: 'sent' },
      { name: 'ghost.reply.eml', state: 'missing' },
      { name: 'd1.reply.eml', state: 'drafted' },
      { name: 'big.reply.eml', state: 'stuck', reason: 'oversized' },
    ]);
  });

  it('returns immediately once every named artifact is terminal', async () => {
    const outbox = join(runsDir, 'outbox');
    saveConfig(validConfig());
    writeReply(join(outbox, 'sent'), 's1.reply.eml', REPLY);
    writeReply(join(outbox, 'drafted'), 'd1.reply.eml', 'To: other@example.test\r\nSubject: d\r\n\r\nbody\r\n');
    const started = Date.now();
    const out = await readFleetEmailOutboxBatchAwait(
      { names: ['s1.reply.eml', 'd1.reply.eml'], timeoutMs: 60_000, pollMs: 100 },
      undefined, { runsDir });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(out).toMatchObject({ sourceState: 'ok', timedOut: false, cancelled: false, sourceFailure: false });
    expect(out.rows).toEqual([
      { name: 's1.reply.eml', state: 'sent' },
      { name: 'd1.reply.eml', state: 'drafted' },
    ]);
  });
});

describe('native argument gates', () => {
  it('refuses malformed arguments and every foreign key before any filesystem read', async () => {
    for (const args of [
      { timeoutMs: 100 }, { name: 'a.eml', timeoutMs: 100 }, { name: 'a.reply.eml' },
      { name: 'a.reply.eml', timeoutMs: 0 }, { name: 'a.reply.eml', timeoutMs: 300_001 },
      { name: 'a.reply.eml', timeoutMs: 100, pollMs: 99 },
      { name: '../a.reply.eml', timeoutMs: 100 }, { name: 'dir/a.reply.eml', timeoutMs: 100 },
      { dir: '/tmp/fake' }, { root: '/tmp/fake' },
      { runsDir: '/tmp/fake' }, { cwd: '/tmp' }, { path: '/tmp/x' }, { home: '/tmp' },
      { send: true }, { draft: true }, { archive: true }, { retry: true }, { claim: 'x' }, { extra: 1 },
    ]) {
      for (const tool of [AWAIT_TOOL, BATCH_TOOL]) {
        const result = await callNativeTool(tool, args);
        expect(result.isError, `${tool} ${JSON.stringify(args)}`).toBe(true);
      }
    }
  });

  it('refuses oversized and duplicate batch name lists through the native gate', async () => {
    const tooMany = Array.from({ length: MAX_FLEET_EMAIL_OUTBOX_BATCH_AWAIT_NAMES + 1 }, (_, i) => `n${i}.reply.eml`);
    for (const args of [
      { names: [], timeoutMs: 100 }, { names: 'a.reply.eml', timeoutMs: 100 },
      { names: ['a.reply.eml', 'a.reply.eml'], timeoutMs: 100 },
      { names: tooMany, timeoutMs: 100 }, { names: ['a.eml'], timeoutMs: 100 },
    ]) {
      const result = await callNativeTool(BATCH_TOOL, args);
      expect(result.isError, JSON.stringify(args).slice(0, 80)).toBe(true);
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    saveConfig(validConfig());
    mkdirSync(join(runsDir, 'outbox'), { recursive: true });
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(killSwitchPath(), 'killed\n');
    try {
      const result = await callNativeTool(AWAIT_TOOL, { name: 'ghost.reply.eml', timeoutMs: 120, pollMs: 100 });
      expect(result.isError).not.toBe(true);
      expect(payload(result)).toMatchObject({ sourceState: 'ok', state: null, timedOut: true });
    } finally {
      rmSync(killSwitchPath(), { force: true });
    }
  });
});

describe('native reads', () => {
  it('serves a terminal await row through the native handler against the server-owned runs root', async () => {
    const outbox = join(runsDir, 'outbox');
    saveConfig(validConfig());
    writeReply(join(outbox, 'sent'), 's1.reply.eml', REPLY);
    const result = await callNativeTool(AWAIT_TOOL, { name: 's1.reply.eml', timeoutMs: 5_000, pollMs: 100 });
    expect(result.isError).not.toBe(true);
    const out = payload(result);
    expect(out).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      sourceState: 'ok', name: 's1.reply.eml', state: 'sent', timedOut: false, cancelled: false,
    });
    const text = result.content[0]!.text;
    expect(text).not.toContain('PRIVATE-MARKER');
    expect(text).not.toContain(runsDir);
  });

  it('serves a batch await with honest per-name rows through the native handler', async () => {
    const outbox = join(runsDir, 'outbox');
    saveConfig(validConfig());
    writeReply(join(outbox, 'sent'), 's1.reply.eml', REPLY);
    writeReply(join(outbox, 'drafted'), 'd1.reply.eml', 'To: other@example.test\r\nSubject: d\r\n\r\nbody\r\n');
    const result = await callNativeTool(BATCH_TOOL, { names: ['s1.reply.eml', 'd1.reply.eml'], timeoutMs: 5_000, pollMs: 100 });
    expect(result.isError).not.toBe(true);
    expect(payload(result)).toMatchObject({
      sourceState: 'ok', timedOut: false, cancelled: false, sourceFailure: false,
      rows: [
        { name: 's1.reply.eml', state: 'sent' },
        { name: 'd1.reply.eml', state: 'drafted' },
      ],
    });
  });

  it('reports missing-config honestly when no saved config exists', async () => {
    const result = await callNativeTool(AWAIT_TOOL, { name: 'a.reply.eml', timeoutMs: 120, pollMs: 100 });
    expect(result.isError).not.toBe(true);
    expect(payload(result)).toMatchObject({
      sourceState: 'missing-config', state: null, reason: 'source-failure',
    });
    const batch = await callNativeTool(BATCH_TOOL, { names: ['a.reply.eml'], timeoutMs: 120, pollMs: 100 });
    expect(payload(batch)).toMatchObject({ sourceState: 'missing-config', rows: null, sourceFailure: true });
  });

  it('handleComms*Tool refuses bad args and serves good ones identically to the fleet surface', async () => {
    expect(await handleCommsEmailOutboxAwaitTool({ name: 'a.eml', timeoutMs: 100 })).toEqual({ error: 'invalid' });
    expect(await handleCommsEmailOutboxAwaitTool({ dir: '/tmp/x' })).toEqual({ error: 'invalid' });
    expect(await handleCommsEmailOutboxBatchAwaitTool({ names: [], timeoutMs: 100 })).toEqual({ error: 'invalid' });
    expect(await handleCommsEmailOutboxBatchAwaitTool({ send: true })).toEqual({ error: 'invalid' });

    const outbox = join(runsDir, 'outbox');
    saveConfig(validConfig());
    writeReply(join(outbox, 'sent'), 's1.reply.eml', REPLY);
    writeReply(join(outbox, 'drafted'), 'd1.reply.eml', 'To: other@example.test\r\nSubject: d\r\n\r\nbody\r\n');

    const commsAwait = await handleCommsEmailOutboxAwaitTool({ name: 's1.reply.eml', timeoutMs: 5_000, pollMs: 100 });
    const fleetAwait = await readAwaitShim({ name: 's1.reply.eml', timeoutMs: 5_000, pollMs: 100 }, undefined, { runsDir });
    expect(commsAwait).toMatchObject({ sourceState: 'ok', state: 'sent' });
    expect(fleetAwait).toMatchObject({ sourceState: 'ok', state: 'sent' });

    const commsBatch = await handleCommsEmailOutboxBatchAwaitTool({ names: ['s1.reply.eml', 'd1.reply.eml'], timeoutMs: 5_000, pollMs: 100 });
    const fleetBatch = await readBatchShim({ names: ['s1.reply.eml', 'd1.reply.eml'], timeoutMs: 5_000, pollMs: 100 }, undefined, { runsDir });
    expect(commsBatch).toMatchObject({ sourceState: 'ok', timedOut: false });
    expect(fleetBatch).toMatchObject({ sourceState: 'ok', timedOut: false });
  });
});
