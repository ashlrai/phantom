import { acquireLocalStoreLockWithOutcome, releaseLocalStoreLock } from '../src/core/fleet/local-store-lock.js';
import { registerAgentIdentity, createAgentChannel } from '../src/core/agents/bus-identity.js';
import { readAgentChat } from '../src/core/agents/chat.js';
/**
 * RQ-IMSG-BRIDGE-1: iMessage intake channel.
 *
 * Modules under test: integrations/imessage.ts (allowlist, read-only argv, ROWID
 * cursor) and comms/imessage-inbox-bridge.ts (receipt, dedupe, ack record).
 *
 * Hermetic: node:child_process is mocked, HOME and runsDir are tmp dirs, and
 * the handles are placeholders.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let calls: { file: string; args: string[] }[] = [];
let stdoutFor: (args: string[]) => string = () => '';
// Optional per-call error injection (e.g. osascript failing so the ack
// send resolves ok:false); null keeps the success path.
let execErrorFor: ((file: string, args: string[]) => Error | null) | null = null;

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFile: (file: string, args: string[], _opts: unknown, cb: (e: Error | null, out: string, err: string) => void) => {
      calls.push({ file, args });
      const err = execErrorFor?.(file, args) ?? null;
      cb(err, stdoutFor(args), err === null ? '' : String(err));
      return {} as ReturnType<typeof actual.execFile>;
    },
  };
});

vi.mock('../src/core/comms/imessage-outbox.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/comms/imessage-outbox.js')>();
  return { ...actual, sendIMessageOutbox: (...args: Parameters<typeof actual.sendIMessageOutbox>) =>
    withDarwin(() => actual.sendIMessageOutbox(...args)) };
});

import { imessageAllowlist, pollInboundSince, readCursor, readOnlyUri, writeCursor } from '../src/core/integrations/imessage.js';
import { imessageChannelMessage, imessageInboxHealth, ingestIMessages, senderIdFor } from '../src/core/comms/imessage-inbox-bridge.js';
import { QueueStore } from '../src/core/queue/store.js';
import { formatChannelAck } from '../src/core/fleet/channel-ack-text.js';
import type { AshlrConfig } from '../src/core/types.js';

const MASON = '<MASON_HANDLE>';
const OTHER = '<OTHER_HANDLE>';
const APPLE_OFFSET_MS = 978_307_200_000;

function cfg(comms: Record<string, unknown> = {}): AshlrConfig {
  return { comms: { enabled: true, imessageHandle: MASON, ...comms } } as unknown as AshlrConfig;
}

const row = (rowid: number, text: string, handle = MASON) =>
  ({ rowid, date: (Date.now() - APPLE_OFFSET_MS) * 1_000_000, handle, text });

let home = '';
let runsDir = '';
let previousHome: string | undefined;
// Intake/native transport availability is simulated only at the mocked process boundary.
// Durable queue/receipt/lock operations must observe the real filesystem platform.
async function withDarwin<T>(run: () => Promise<T>): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...original, value: 'darwin' });
  try { return await run(); } finally { Object.defineProperty(process, 'platform', original); }
}
const pollAsDarwin: typeof pollInboundSince = (...args) => withDarwin(() => pollInboundSince(...args));
const ingestDeps = () => ({ runsDir, platform: 'darwin' as const, poll: pollAsDarwin });

const sqliteCalls = () => calls.filter((c) => c.file === 'sqlite3');
const inbox = () => readFileSync(join(runsDir, 'leader', 'MASON-INBOX.md'), 'utf8');

beforeEach(() => {
  calls = [];
  execErrorFor = null;
  previousHome = process.env['HOME'];
  home = mkdtempSync(join(tmpdir(), 'imsg-home-'));
  runsDir = mkdtempSync(join(tmpdir(), 'imsg-runs-'));
  process.env['HOME'] = home;
  mkdirSync(join(home, 'Library', 'Messages'), { recursive: true });
  writeFileSync(join(home, 'Library', 'Messages', 'chat.db'), '');
  stdoutFor = () => '[]';
});

afterEach(() => {
  if (previousHome === undefined) delete process.env['HOME']; else process.env['HOME'] = previousHome;
  rmSync(home, { recursive: true, force: true });
  rmSync(runsDir, { recursive: true, force: true });
});

describe('imessageAllowlist', () => {
  it('uses imessageAllow when set', () => {
    expect(imessageAllowlist(cfg({ imessageAllow: [MASON, OTHER, ' ', 5] }))).toEqual([MASON, OTHER]);
  });
  it('falls back to [imessageHandle] when imessageAllow is unset or empty', () => {
    expect(imessageAllowlist(cfg())).toEqual([MASON]);
    expect(imessageAllowlist(cfg({ imessageAllow: [] }))).toEqual([MASON]);
  });
  it('is empty when nothing is configured (never a built-in handle)', () => {
    expect(imessageAllowlist({ comms: { enabled: true } } as AshlrConfig)).toEqual([]);
  });
});

describe('pollInboundSince', () => {
  it('opens chat.db read-only via execFile argv, with the allowlist and cursor in the SQL', async () => {
    await pollAsDarwin(41, cfg({ imessageAllow: [MASON, OTHER] }));
    const [call] = sqliteCalls();
    expect(call!.args[0]).toBe('-readonly');
    const uri = call!.args.find((a) => a.startsWith('file:'))!;
    expect(uri).toMatch(/\?mode=ro$/);
    expect(uri).toBe(readOnlyUri(join(home, 'Library', 'Messages', 'chat.db')));
    const sql = call!.args[call!.args.length - 1]!;
    expect(sql).toContain('m.ROWID > 41');
    expect(sql).toContain("lower(h.id) IN ('<mason_handle>','<other_handle>')");
    expect(sql).toContain('is_from_me = 0');
  });

  it('falls back to private-only intake when native provenance columns are unavailable', async () => {
    stdoutFor = args => { if (args.at(-1)!.includes('account_guid')) throw new Error('no such column'); return JSON.stringify([row(5, 'private')]); };
    const result = await pollAsDarwin(4, cfg());
    expect(result.ok && result.messages[0]!.identity).toBeUndefined();
    expect(result.ok && result.messages[0]!.rowid).toBe(5);
    expect(sqliteCalls()).toHaveLength(2);
  });
  it('does not mask unrelated sqlite errors with a private-only retry', async () => {
    stdoutFor = args => { if (args.at(-1)!.includes('account_guid')) throw new Error('database is locked'); return JSON.stringify([row(5, 'private')]); };
    expect(await pollAsDarwin(4, cfg())).toEqual({ ok: false, state: 'error' });
    expect(sqliteCalls()).toHaveLength(1);
  });
  it('drops rows from non-allowlisted handles even if the database returned them', async () => {
    stdoutFor = () => JSON.stringify([row(5, 'mine'), row(6, 'not yours', OTHER), row(7, 'again mine', MASON.toUpperCase())]);
    const polled = await pollAsDarwin(4, cfg());
    expect(polled.ok && polled.messages.map((m) => m.rowid)).toEqual([5, 7]);
  });

  it('probes one row past the batch cap so a full batch reports hasMore', async () => {
    await pollAsDarwin(4, cfg());
    expect(sqliteCalls()[0]!.args.at(-1)).toContain('LIMIT 201');
  });

  it('returns at most one batch and flags hasMore when a 201st intake row exists', async () => {
    const backlog = Array.from({ length: 201 }, (_, i) => row(i + 1, `waiting ${i + 1}`));
    stdoutFor = () => JSON.stringify(backlog);
    const polled = await pollAsDarwin(0, cfg());
    expect(polled.ok).toBe(true);
    if (!polled.ok) return;
    expect(polled.messages).toHaveLength(200);
    expect(polled.messages.at(-1)!.rowid).toBe(200);
    expect(polled.hasMore).toBe(true);
  });

  it('reports hasMore false when the backlog fits inside one batch', async () => {
    stdoutFor = () => JSON.stringify([row(1, 'one'), row(2, 'two')]);
    const polled = await pollAsDarwin(0, cfg());
    expect(polled.ok && polled.hasMore).toBe(false);
    stdoutFor = () => JSON.stringify(Array.from({ length: 200 }, (_, i) => row(i + 1, `m${i}`)));
    const edge = await pollAsDarwin(0, cfg());
    expect(edge.ok && edge.messages).toHaveLength(200);
    expect(edge.ok && edge.hasMore).toBe(false);
  });

  it('keeps newlines and pipes in text inside one record', async () => {
    stdoutFor = () => JSON.stringify([row(9, 'a|b\nc|d')]);
    const polled = await pollAsDarwin(8, cfg());
    expect(polled.ok && polled.messages).toHaveLength(1);
  });

  it('is disabled without comms.enabled and unsupported off darwin', async () => {
    expect(await pollInboundSince(0, cfg({ enabled: false }))).toEqual({ ok: false, state: 'disabled' });
    const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...original, value: 'linux' });
    try { expect(await pollInboundSince(0, cfg())).toEqual({ ok: false, state: 'unsupported' }); }
    finally { Object.defineProperty(process, 'platform', original); }
    expect(sqliteCalls()).toHaveLength(0);
  });
});

describe('cursor file', () => {
  it('persists the ROWID with mode 0600 and rejects garbage', () => {
    writeCursor(12, runsDir);
    const file = join(runsDir, 'imessage', 'cursor.json');
    expect(readCursor(runsDir)).toBe(12);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    writeFileSync(file, '{"rowid":-3}');
    expect(readCursor(runsDir)).toBeNull();
    expect(() => writeCursor(1.5, runsDir)).toThrow();
  });
});

describe('ingestIMessages', () => {
  it('reports an unwritable owner inbox and stops without advancing or deferring', async () => {
    writeCursor(10, runsDir);
    mkdirSync(join(runsDir, 'leader'), { recursive: true });
    const path = join(runsDir, 'leader', 'MASON-INBOX.md');
    writeFileSync(path, '');
    chmodSync(path, 0o444);
    const busRoot = join(home, 'fleet');
    expect(await imessageInboxHealth(runsDir, busRoot)).toEqual({ inboxHealth: 'permission-denied' });
    stdoutFor = () => JSON.stringify([row(11, 'check the build')]);
    const result = await ingestIMessages(cfg(), { ...ingestDeps(), busRoot });
    expect(result).toMatchObject({ ok: false, inboxHealth: 'permission-denied', deferred: false, cursor: 10 });
    expect(readCursor(runsDir)).toBe(10);
    chmodSync(path, 0o644);
    expect(await imessageInboxHealth(runsDir, busRoot)).toEqual({});
    expect(await ingestIMessages(cfg(), { ...ingestDeps(), busRoot })).toMatchObject({ ok: true, accepted: 1, cursor: 11 });
  });

  it('reports a missing inbox', async () => {
    expect(await imessageInboxHealth(runsDir, join(home, 'fleet'))).toEqual({ inboxHealth: 'missing' });
  });

  it('first run baselines to the newest ROWID and ingests no history', async () => {
    stdoutFor = (args) => (args.some((a) => /MAX\(ROWID\)/.test(a)) ? '120\n' : JSON.stringify([row(1, 'old history')]));
    const result = await ingestIMessages(cfg(), ingestDeps());
    expect(result).toMatchObject({ ok: true, state: 'baselined', cursor: 120, accepted: 0 });
    expect(readCursor(runsDir)).toBe(120);
    expect(existsSync(join(runsDir, 'leader', 'MASON-INBOX.md'))).toBe(false);
    expect(sqliteCalls().every((c) => c.args[0] === '-readonly')).toBe(true);
  });

  it('receipts allowlisted messages as channel imessage and advances the ROWID cursor', async () => {
    writeCursor(10, runsDir);
    stdoutFor = () => JSON.stringify([row(11, 'focus the fleet on billing'), row(14, 'also check the queue')]);
    const result = await ingestIMessages(cfg(), ingestDeps());
    expect(result).toMatchObject({ ok: true, state: 'ingested', scanned: 2, accepted: 2, duplicate: 0, refused: 0, cursor: 14 });
    expect(readCursor(runsDir)).toBe(14);

    const text = inbox();
    expect(text.match(/\[src:imessage id:/g)).toHaveLength(2);
    expect(text).toContain('focus the fleet on billing');
    expect(text).not.toContain(MASON);

    // Commands reach the chief-of-staff queue through the shared receiver.
    const jobs = (await new QueueStore(join(runsDir, 'queue'), 250).read()).jobs;
    expect(jobs).toHaveLength(2);
    expect(jobs.map((j) => j.scope).sort()).toEqual(['also check the queue', 'focus the fleet on billing']);
    expect(jobs[0]!.acceptance).toContain(senderIdFor(MASON));
    expect(jobs[0]!.acceptance).not.toContain(MASON);
  });

  it('records the shared ack text and delivers it only through the self-only outbox', async () => {
    writeCursor(0, runsDir);
    stdoutFor = () => JSON.stringify([row(3, 'hello fleet')]);
    await ingestIMessages(cfg(), ingestDeps());
    const lines = readFileSync(join(runsDir, 'imessage', 'acks.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ rowid: 3, status: 'accepted', delivery: 'recorded-not-sent' });
    expect(lines[0].text).toBe(formatChannelAck({ channel: 'imessage', dedupeKey: lines[0].receipt, status: 'accepted' }));
    expect(JSON.stringify(lines[0])).not.toContain('hello fleet');
    const osa = calls.filter((c) => c.file === 'osascript');
    expect(osa).toHaveLength(1);
    expect(osa[0]!.args[1]).toContain(`participant "${MASON}"`);
    expect(osa[0]!.args[1]).toContain(lines[0].text);
    // The send outcome is journaled: 'sent' is the transport's ok report.
    const sends = readFileSync(join(runsDir, 'imessage', 'ack-sends.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({ rowid: 3, receipt: lines[0].receipt, send: 'sent' });
    expect(JSON.stringify(sends[0])).not.toContain('hello fleet');
  });

  it('journals a failed ack send when the transport reports not-ok', async () => {
    writeCursor(0, runsDir);
    execErrorFor = (file) => (file === 'osascript' ? new Error('execution error: Not authorized (-1743)') : null);
    stdoutFor = () => JSON.stringify([row(3, 'hello fleet')]);
    const result = await ingestIMessages(cfg(), ingestDeps());
    // The receipt still lands; only the send outcome is 'failed'.
    expect(result).toMatchObject({ ok: true, accepted: 1, cursor: 3 });
    const sends = readFileSync(join(runsDir, 'imessage', 'ack-sends.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({ rowid: 3, send: 'failed' });
  });

  it('a repeat of the same words is a duplicate, not a second entry', async () => {
    writeCursor(0, runsDir);
    stdoutFor = () => JSON.stringify([row(1, 'same words twice'), row(2, 'same words twice')]);
    const result = await ingestIMessages(cfg(), ingestDeps());
    expect(result).toMatchObject({ accepted: 1, duplicate: 1, cursor: 2 });
    expect(inbox().match(/\[src:imessage id:/g)).toHaveLength(1);
    // A same-channel repeat is recorded but not re-sent: one outbound ack only.
    expect(calls.filter((c) => c.file === 'osascript')).toHaveLength(1);
    // And only the attempted send journals an outcome — the pure duplicate writes none.
    const sends = readFileSync(join(runsDir, 'imessage', 'ack-sends.jsonl'), 'utf8').trim().split('\n');
    expect(sends).toHaveLength(1);
    expect(JSON.parse(sends[0]!)).toMatchObject({ rowid: 1, send: 'sent' });
  });

  it('refuses secret-shaped text without storing it, and still moves the cursor past it', async () => {
    writeCursor(0, runsDir);
    stdoutFor = () => JSON.stringify([row(1, 'password=plainly-fake-example'), row(2, 'a normal note')]);
    const result = await ingestIMessages(cfg(), ingestDeps());
    expect(result).toMatchObject({ accepted: 1, refused: 1, cursor: 2 });
    expect(inbox()).not.toContain('plainly-fake-example');
  });

  it('does nothing when disabled or without an allowlist', async () => {
    expect(await ingestIMessages(cfg({ enabled: false }), ingestDeps())).toMatchObject({ ok: false, state: 'disabled' });
    expect(await ingestIMessages({ comms: { enabled: true } } as AshlrConfig, ingestDeps())).toMatchObject({ state: 'disabled' });
    expect(sqliteCalls()).toHaveLength(0);
  });

  it('reports a blocked chat.db and leaves the cursor alone', async () => {
    writeCursor(7, runsDir);
    const result = await ingestIMessages(cfg(), { ...ingestDeps(), poll: async () => ({ ok: false, state: 'blocked_full_disk_access' }) });
    expect(result).toMatchObject({ ok: false, state: 'blocked_full_disk_access', cursor: 7 });
    expect(readCursor(runsDir)).toBe(7);
  });

  it('carries the poll hasMore flag into the result and keeps it null without a poll', async () => {
    const msg = (rowid: number, text: string) => ({ rowid, text, ts: 1_700_000_000_000, handle: MASON });
    writeCursor(0, runsDir);
    const full = await ingestIMessages(cfg(), { ...ingestDeps(), poll: async () => ({ ok: true, hasMore: true, messages: [msg(1, 'one'), msg(2, 'two')] }) });
    expect(full).toMatchObject({ ok: true, state: 'ingested', hasMore: true, cursor: 2 });
    writeCursor(2, runsDir);
    const drained = await ingestIMessages(cfg(), { ...ingestDeps(), poll: async () => ({ ok: true, hasMore: false, messages: [] }) });
    expect(drained).toMatchObject({ ok: true, state: 'ingested', hasMore: false });
    const unmeasured = await ingestIMessages(cfg(), { ...ingestDeps(), poll: async () => ({ ok: true, messages: [] }) });
    expect(unmeasured.hasMore).toBeNull();
    expect((await ingestIMessages(cfg({ enabled: false }), ingestDeps())).hasMore).toBeNull();
  });

  it('a real poll past the batch cap ingests one batch and reports hasMore', async () => {
    writeCursor(0, runsDir);
    stdoutFor = () => JSON.stringify(Array.from({ length: 201 }, (_, i) => row(i + 1, `backlog ${i + 1}`)));
    const result = await ingestIMessages(cfg(), ingestDeps());
    expect(result).toMatchObject({ ok: true, state: 'ingested', scanned: 200, hasMore: true });
    expect(readCursor(runsDir)).toBe(200);
  }, 20000);
});

describe('imessageChannelMessage', () => {
  it('maps to channel imessage with a hashed sender and the ROWID as thread', () => {
    const m = imessageChannelMessage({ rowid: 5, text: 'hi', ts: 1, handle: MASON })!;
    expect(m).toEqual({ channel: 'imessage', verifiedSenderId: senderIdFor(MASON), body: 'hi', threadId: '5' });
    expect(m.verifiedSenderId).not.toContain(MASON);
    expect(senderIdFor(MASON.toUpperCase())).toBe(senderIdFor(MASON));
  });
  it('rejects a non-positive ROWID or empty handle', () => {
    expect(imessageChannelMessage({ rowid: 0, text: 'hi', ts: 1, handle: MASON })).toBeNull();
    expect(imessageChannelMessage({ rowid: 3, text: 'hi', ts: 1, handle: ' ' })).toBeNull();
  });
});


describe('owner thread recording', () => {
  const ownerConfig = (ownerId = MASON.toLowerCase()) => {
    const policyDir = join(home, '.ashlr');
    mkdirSync(join(policyDir, 'comms'), { recursive: true, mode: 0o700 });
    writeFileSync(join(policyDir, 'agent-network.toml'),
      `[mason]\nidentities=[{channel="imessage",id="${ownerId}"}]\n[team]\nidentities=[{channel="imessage",id="${ownerId}"}]`, { mode: 0o600 });
    writeFileSync(join(policyDir, 'comms', 'owner-adapters.toml'), '[imessage]\nbridge = "loopback"\n', { mode: 0o600 });
  };
  const threadState = () => JSON.parse(readFileSync(join(runsDir, 'leader', 'owner-thread.json'), 'utf8')) as {
    messages: Array<Record<string, unknown>>;
  };

  it('records a verified Mason text in the unified owner thread without a second inbox entry', async () => {
    ownerConfig();
    writeCursor(0, runsDir);
    stdoutFor = () => JSON.stringify([row(3, 'ship the fix')]);
    const busRoot = join(runsDir, 'fleet');
    const result = await ingestIMessages(cfg(), { ...ingestDeps(), busRoot });
    expect(result).toMatchObject({ ok: true, accepted: 1, cursor: 3 });
    expect(inbox().match(/\[src:imessage id:/g)).toHaveLength(1);

    const state = threadState();
    expect(state.messages).toHaveLength(1);
    // The configured owner id is canonical: intake verifies handles
    // case-insensitively while ownerAllowed compares exactly.
    expect(state.messages[0]).toMatchObject({
      channel: 'imessage', direction: 'inbound', senderId: MASON.toLowerCase(),
      text: 'ship the fix', channelRef: '3',
    });
    expect(state.messages[0]!.idempotencyKey).toMatch(/^[A-Za-z0-9._:-]{8,80}$/);

    // The bus mirror is the redacted owner-thread envelope: no message text.
    const mirror = JSON.parse(readFileSync(join(busRoot, 'bus-inbox', 'messages.json'), 'utf8')) as {
      rows: Array<{ envelope: { body: Record<string, unknown> } }>;
    };
    const ownerMirror = mirror.rows.filter(row => row.envelope.body.kind === 'owner-thread');
    expect(ownerMirror).toHaveLength(1);
    expect(ownerMirror[0]!.envelope.body).toMatchObject({ kind: 'owner-thread', channel: 'imessage', redacted: true });
    expect(JSON.stringify(ownerMirror[0]!.envelope.body)).not.toContain('ship the fix');
  });

  it('leaves intake untouched when the owner-thread adapter is not configured', async () => {
    writeCursor(0, runsDir);
    stdoutFor = () => JSON.stringify([row(3, 'ship the fix')]);
    const result = await ingestIMessages(cfg(), ingestDeps());
    expect(result).toMatchObject({ ok: true, accepted: 1, cursor: 3 });
    expect(inbox()).toContain('ship the fix');
    expect(existsSync(join(runsDir, 'leader', 'owner-thread.json'))).toBe(false);
  });
});

describe('explicit owner group sharing native path', () => {
  it('retains the checkpoint on pending write then recovers once through authenticated receiver', async () => {
    const policyDir = join(home, '.ashlr'), busRoot = join(runsDir, 'fleet');
    mkdirSync(policyDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(policyDir, 'agent-network.toml'), `[mason]\nidentities=[{channel="imessage",id="${MASON}"}]\n[team]\nidentities=[{channel="bus",id="agent:alice"}]`, { mode: 0o600 });
    writeFileSync(join(policyDir, 'comms.toml'), 'confirmedByMason=true', { mode: 0o600 });
    registerAgentIdentity({ handle: 'alice' }, { root: busRoot });
    createAgentChannel({ name: 'engineering', createdBy: 'alice' }, { root: busRoot });
    writeCursor(0, runsDir);
    const data = { ...row(1, JSON.stringify({ kind: 'agent-chat.share', channel: 'engineering', thread: 'run:one', text: 'Review this task.' })),
      guid: '22222222-2222-4222-8222-222222222222', account_guid: '11111111-1111-4111-8111-111111111111' };
    stdoutFor = () => JSON.stringify([data]);
    const dir = join(busRoot, 'owner-chat-receipts'); mkdirSync(dir, { mode: 0o700 });
    const held = acquireLocalStoreLockWithOutcome(join(dir, 'writer.lock'), 0, { anchorPath: busRoot, exactPrivateStorage: true });
    if (held.state !== 'acquired') throw new Error('fixture lock failed');
    try { expect(await ingestIMessages(cfg(), { ...ingestDeps(), busRoot })).toMatchObject({ deferred: true, cursor: 0 }); }
    finally { releaseLocalStoreLock(held.lock); }
    expect(readCursor(runsDir)).toBe(0);
    expect(await ingestIMessages(cfg(), { ...ingestDeps(), busRoot })).toMatchObject({ ok: true, deferred: false, cursor: 1 });
    expect(readAgentChat({ channel: 'engineering', thread: 'run:one' }, { root: busRoot })).toMatchObject({ status: 'ok', messages: [expect.objectContaining({ kind: 'interjection', text: 'Review this task.' })] });
  });
});
