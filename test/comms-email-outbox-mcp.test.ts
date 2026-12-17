/**
 * ashlr_comms_email_outbox: the bounded email reply-outbox census over the
 * native MCP surface — the same `readFleetEmailOutbox` projection the
 * isolated fleet server's `fleet_email_outbox` and the
 * `ashlr fleet email-outbox --metadata-only` CLI twin serve (through the
 * `src/mcp/fleet-email-outbox.ts` shim re-exporting the shared
 * `src/core/comms/email-outbox-mcp.ts` adapter), the whole
 * queued/drafted/sent/stuck/missing artifact census with counts and
 * bounded name/state/reason rows.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * the schema check plus the shared parser's strict `limit`-only
 * allowlist that refuses caller dirs, roots, cwds, runs dirs, send,
 * draft, archive, retry and claim options before any filesystem read,
 * the read-class KILL exemption and the honest sourceState degradation
 * a missing config or unreadable outbox reports — while the read itself
 * runs against a stubbed HOME exactly as `phm` resolves it: the saved
 * email-drop config and reply artifacts under `<home>/.ashlr-runs`, the
 * same server-owned runs root the CLI reads, plus the deps seam for the
 * sourceState matrix the native surface cannot inject.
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
  handleCommsEmailOutboxTool,
  parseFleetEmailOutboxArgs,
  readFleetEmailOutbox,
  DEFAULT_FLEET_EMAIL_OUTBOX_ENTRIES, MAX_FLEET_EMAIL_OUTBOX_ENTRIES,
} from '../src/core/comms/email-outbox-mcp.js';
import { parseFleetEmailOutboxArgs as parseShimArgs, readFleetEmailOutbox as readShim } from '../src/mcp/fleet-email-outbox.js';
import { EMAIL_DROP_CONFIG_FILE } from '../src/core/comms/email-drop-config.js';
import { EMAIL_OUTBOX_MAX_BYTES } from '../src/core/comms/email-outbox.js';
import { killSwitchPath } from '../src/core/sandbox/policy.js';

const TOOL_NAME = 'ashlr_comms_email_outbox';

let home: string;
let runsDir: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'comms-email-outbox-mcp-'));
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

describe('ashlr_comms_email_outbox registration', () => {
  it('is a read-class native tool taking only a bounded limit', () => {
    expect(nativeToolSafety(TOOL_NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === TOOL_NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toEqual({
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: MAX_FLEET_EMAIL_OUTBOX_ENTRIES, description: expect.any(String) },
      },
      additionalProperties: false,
    });
  });
});

describe('adapter argument parsing', () => {
  it('accepts an omitted or in-range limit identically on both surfaces', () => {
    expect(parseFleetEmailOutboxArgs({})).toEqual({ limit: DEFAULT_FLEET_EMAIL_OUTBOX_ENTRIES });
    expect(parseShimArgs({})).toEqual({ limit: DEFAULT_FLEET_EMAIL_OUTBOX_ENTRIES });
    for (const limit of [1, 50, MAX_FLEET_EMAIL_OUTBOX_ENTRIES]) {
      expect(parseFleetEmailOutboxArgs({ limit })).toEqual({ limit });
      expect(parseShimArgs({ limit })).toEqual({ limit });
    }
  });

  it('rejects out-of-range limits, wrong types and every foreign key before any read', () => {
    for (const bad of [
      { limit: 0 }, { limit: -1 }, { limit: MAX_FLEET_EMAIL_OUTBOX_ENTRIES + 1 },
      { limit: 1.5 }, { limit: '3' }, { limit: true }, { limit: null },
      { limit: Number.NaN }, { limit: Number.POSITIVE_INFINITY },
      { dir: '/tmp/x' }, { root: '/tmp/x' }, { runsDir: '/tmp/x' }, { cwd: '/tmp' },
      { path: '/tmp/x' }, { home: '/tmp' }, { send: true }, { draft: true },
      { archive: true }, { retry: true }, { claim: 'x' }, { extra: 1 },
    ]) {
      expect(parseFleetEmailOutboxArgs(bad)).toBeNull();
      expect(parseShimArgs(bad)).toBeNull();
    }
  });
});

describe('adapter reader sourceState honesty [comms-email-outbox-mcp]', () => {
  it('reports missing-config with null counts, never an invented healthy outbox', async () => {
    const out = await readFleetEmailOutbox({ limit: 50 }, { runsDir });
    expect(out).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      sourceState: 'missing-config', configEnabled: null, sendReplies: null,
      counts: null, total: null, returned: null, truncated: null, entries: null,
    });
  });

  it('reports invalid-config for a malformed saved config', async () => {
    saveConfig({ v: 2, inboxDir: runsDir, from: ['owner@example.test'] });
    const out = await readFleetEmailOutbox({ limit: 50 }, { runsDir });
    expect(out).toMatchObject({ sourceState: 'invalid-config', counts: null, entries: null });
  });

  it('reports missing-outbox when the resolved directory does not exist', async () => {
    saveConfig(validConfig());
    const out = await readFleetEmailOutbox({ limit: 50 }, { runsDir });
    expect(out).toMatchObject({
      sourceState: 'missing-outbox', configEnabled: true, sendReplies: false, counts: null, entries: null,
    });
  });

  it('reports an available empty outbox without inventing entries', async () => {
    saveConfig(validConfig());
    mkdirSync(join(runsDir, 'outbox'), { recursive: true });
    const out = await readFleetEmailOutbox({ limit: 50 }, { runsDir });
    expect(out).toMatchObject({
      sourceState: 'ok', configEnabled: true, sendReplies: false,
      counts: { queued: 0, drafted: 0, sent: 0, stuck: 0 },
      total: 0, returned: 0, truncated: false, entries: [],
    });
  });

  it('counts every artifact state and strips rows to name/state/reason only', async () => {
    const outbox = join(runsDir, 'outbox');
    // Config without outboxDir exercises the CLI's sibling-of-inboxDir derivation.
    saveConfig({ v: 1, inboxDir: join(runsDir, 'drop'), from: ['owner@example.test'], sendReplies: true });
    writeReply(outbox, 'q1.reply.eml', REPLY);
    writeReply(join(outbox, 'sent'), 's1.reply.eml', REPLY);
    writeReply(join(outbox, 'drafted'), 'd1.reply.eml', 'To: other@example.test\r\nSubject: drafted\r\n\r\nbody\r\n');
    writeReply(outbox, 'big.reply.eml', Buffer.alloc(EMAIL_OUTBOX_MAX_BYTES + 1, 0x61).toString('latin1'));
    const out = await readFleetEmailOutbox({ limit: 50 }, { runsDir });
    expect(out).toMatchObject({
      sourceState: 'ok', configEnabled: true, sendReplies: true,
      counts: { queued: 1, drafted: 1, sent: 1, stuck: 1 }, total: 4, returned: 4, truncated: false,
    });
    expect(out.entries).toEqual([
      { name: 'big.reply.eml', state: 'stuck', reason: 'oversized' },
      { name: 'q1.reply.eml', state: 'queued' },
      { name: 's1.reply.eml', state: 'sent' },
      { name: 'd1.reply.eml', state: 'drafted' },
    ]);
    // Recipients, subjects, bodies and paths never leave the read.
    expect(JSON.stringify(out)).not.toContain('PRIVATE-MARKER');
    expect(JSON.stringify(out)).not.toContain(runsDir);
  });

  it('clips the entry list at limit while counts and total cover the listing', async () => {
    const outbox = join(runsDir, 'outbox');
    saveConfig(validConfig());
    writeReply(outbox, 'a.reply.eml', REPLY);
    writeReply(outbox, 'b.reply.eml', REPLY);
    writeReply(join(outbox, 'sent'), 'c.reply.eml', REPLY);
    const out = await readFleetEmailOutbox({ limit: 2 }, { runsDir });
    expect(out).toMatchObject({
      sourceState: 'ok', limit: 2,
      counts: { queued: 2, drafted: 0, sent: 1, stuck: 0 },
      total: 3, returned: 2, truncated: true,
    });
    expect(out.entries).toHaveLength(2);
  });
});

describe('ashlr_comms_email_outbox argument gates', () => {
  it('refuses malformed arguments and every foreign key before any filesystem read', async () => {
    for (const args of [
      { limit: 0 }, { limit: 201 }, { limit: '3' }, { limit: null }, { limit: 2.5 },
      { dir: '/tmp/fake' }, { root: '/tmp/fake' }, { runsDir: '/tmp/fake' }, { cwd: '/tmp' },
      { path: '/tmp/x' }, { home: '/tmp' }, { send: true }, { draft: true },
      { archive: true }, { retry: true }, { claim: 'x' }, { extra: 1 },
    ]) {
      const result = await callNativeTool(TOOL_NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    saveConfig(validConfig());
    mkdirSync(join(runsDir, 'outbox'), { recursive: true });
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(killSwitchPath(), 'killed\n');
    try {
      const result = await callNativeTool(TOOL_NAME, {});
      expect(result.isError).not.toBe(true);
      expect(payload(result)).toMatchObject({
        schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
        sourceState: 'ok', limit: DEFAULT_FLEET_EMAIL_OUTBOX_ENTRIES,
      });
    } finally {
      rmSync(killSwitchPath(), { force: true });
    }
  });
});

describe('ashlr_comms_email_outbox reads', () => {
  it('serves the real census through the native handler against the server-owned runs root', async () => {
    const outbox = join(runsDir, 'outbox');
    saveConfig(validConfig());
    writeReply(outbox, 'q1.reply.eml', REPLY);
    writeReply(join(outbox, 'sent'), 's1.reply.eml', REPLY);
    const result = await callNativeTool(TOOL_NAME, { limit: 1 });
    expect(result.isError).not.toBe(true);
    const out = payload(result);
    expect(out).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      sourceState: 'ok', limit: 1, configEnabled: true, sendReplies: false,
      counts: { queued: 1, drafted: 0, sent: 1, stuck: 0 },
      total: 2, returned: 1, truncated: true,
    });
    const text = result.content[0]!.text;
    expect(text).not.toContain('PRIVATE-MARKER');
    expect(text).not.toContain(runsDir);
  });

  it('reports missing-config honestly when no saved config exists', async () => {
    const result = await callNativeTool(TOOL_NAME, {});
    expect(result.isError).not.toBe(true);
    expect(payload(result)).toMatchObject({
      sourceState: 'missing-config', configEnabled: null, sendReplies: null, counts: null, entries: null,
    });
  });

  it('handleCommsEmailOutboxTool refuses bad args and serves good ones identically to the fleet surface', async () => {
    expect(await handleCommsEmailOutboxTool({ limit: 0 })).toEqual({ error: 'invalid' });
    expect(await handleCommsEmailOutboxTool({ dir: '/tmp/x' })).toEqual({ error: 'invalid' });
    saveConfig(validConfig());
    mkdirSync(join(runsDir, 'outbox'), { recursive: true });
    const comms = await handleCommsEmailOutboxTool({ limit: 7 });
    const fleet = await readShim({ limit: 7 }, { runsDir });
    expect(comms).toMatchObject({ sourceState: 'ok', limit: 7 });
    expect(fleet).toMatchObject({ sourceState: 'ok', limit: 7 });
  });
});
