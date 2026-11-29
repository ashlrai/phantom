/**
 * RQ-PHX-PAIRECHOINTAKEREAD1076: Phantom's own iMessage pairing invitation, stored
 * again by chat.db as a received row from Mason's handle in the self-chat, is
 * consumed by the intake without a receipt, and copies already in MASON-INBOX.md
 * are hidden from readInboxEntries without rewriting the file.
 *
 * Hermetic: node:child_process is mocked (no sqlite3 or osascript runs), HOME and
 * runsDir are temp dirs, and the handles are plainly fake.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let calls: { file: string; args: string[] }[] = [];
let stdoutFor: (args: string[]) => string = () => '';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFile: (file: string, args: string[], _opts: unknown, cb: (e: Error | null, out: string, err: string) => void) => {
      calls.push({ file, args });
      cb(null, stdoutFor(args), '');
      return {} as ReturnType<typeof actual.execFile>;
    },
  };
});

vi.mock('../src/core/comms/imessage-outbox.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/comms/imessage-outbox.js')>();
  return { ...actual, sendIMessageOutbox: (...args: Parameters<typeof actual.sendIMessageOutbox>) =>
    withDarwin(() => actual.sendIMessageOutbox(...args)) };
});

import { pollInboundSince, readCursor, writeCursor } from '../src/core/integrations/imessage.js';
import { ingestIMessages } from '../src/core/comms/imessage-inbox-bridge.js';
import { PAIR_TEXT as OWNER_PAIR_TEXT } from '../src/core/comms/owner-pair.js';
import { PAIR_TEXT, isOwnPairEcho } from '../src/core/fleet/inbox-channel-line.js';
import { readInboxEntries } from '../src/core/fleet/mason-inbox.js';
import { QueueStore } from '../src/core/queue/store.js';
import type { AshlrConfig } from '../src/core/types.js';

const MASON = '+15550100';
const TEAMMATE = 'owner@example.invalid';
const APPLE_OFFSET_MS = 978_307_200_000;

const cfg = (comms: Record<string, unknown> = {}): AshlrConfig =>
  ({ comms: { enabled: true, imessageHandle: MASON, ...comms } } as unknown as AshlrConfig);
const row = (rowid: number, text: string, handle = MASON) =>
  ({ rowid, date: (Date.now() - APPLE_OFFSET_MS) * 1_000_000, handle, text });

let home = '';
let runsDir = '';
let previousHome: string | undefined;
async function withDarwin<T>(run: () => Promise<T>): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...original, value: 'darwin' });
  try { return await run(); } finally { Object.defineProperty(process, 'platform', original); }
}
const pollAsDarwin: typeof pollInboundSince = (...args) => withDarwin(() => pollInboundSince(...args));
const ingestDeps = () => ({ runsDir, platform: 'darwin' as const, poll: pollAsDarwin });
const inboxPath = () => join(runsDir, 'leader', 'MASON-INBOX.md');
const acksPath = () => join(runsDir, 'imessage', 'acks.jsonl');
const queuedJobs = async () => (await new QueueStore(join(runsDir, 'queue'), 250).read()).jobs;

beforeEach(() => {
  calls = [];
  previousHome = process.env['HOME'];
  home = mkdtempSync(join(tmpdir(), 'imsg-echo-home-'));
  runsDir = mkdtempSync(join(tmpdir(), 'imsg-echo-runs-'));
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

describe('isOwnPairEcho', () => {
  it('keeps its copy equal to the text owner-pair.ts sends', () => {
    expect(PAIR_TEXT).toBe(OWNER_PAIR_TEXT);
  });

  it('matches only the exact pairing text', () => {
    expect(isOwnPairEcho(PAIR_TEXT)).toBe(true);
    expect(isOwnPairEcho(`  ${PAIR_TEXT}\n`)).toBe(true);
    expect(isOwnPairEcho(`\r\n${PAIR_TEXT}\r\n`)).toBe(true);
    expect(isOwnPairEcho('Phantom: reply YES')).toBe(false);
    expect(isOwnPairEcho(`${PAIR_TEXT} also pause devin`)).toBe(false);
    expect(isOwnPairEcho('Phantom status')).toBe(false);
    expect(isOwnPairEcho('YES')).toBe(false);
    expect(isOwnPairEcho('')).toBe(false);
  });
});

describe('ingestIMessages skips the self-chat pairing echo', () => {
  it('consumes a verified-Mason PAIR_TEXT row: no inbox entry, no queue job, no ack, cursor advances', async () => {
    writeCursor(10, runsDir);
    stdoutFor = () => JSON.stringify([row(11, PAIR_TEXT)]);
    const result = await ingestIMessages(cfg(), ingestDeps());
    expect(result).toMatchObject({ ok: true, state: 'ingested', scanned: 1, accepted: 0, selfEcho: 1, duplicate: 0, refused: 0, notMason: 0, cursor: 11 });
    expect(readCursor(runsDir)).toBe(11);
    expect(existsSync(inboxPath()) ? readFileSync(inboxPath(), 'utf8') : '').not.toContain(PAIR_TEXT);
    expect(await queuedJobs()).toHaveLength(0);
    expect(existsSync(acksPath())).toBe(false);
    expect(calls.filter((c) => c.file === 'osascript')).toHaveLength(0);
  });

  it('also skips the pairing text with surrounding whitespace or CRLF', async () => {
    writeCursor(0, runsDir);
    stdoutFor = () => JSON.stringify([row(1, `  ${PAIR_TEXT}  `), row(2, `${PAIR_TEXT}\r\n`), row(3, `\r\n${PAIR_TEXT}`)]);
    const result = await ingestIMessages(cfg(), ingestDeps());
    expect(result).toMatchObject({ ok: true, accepted: 0, selfEcho: 3, cursor: 3 });
    expect(readCursor(runsDir)).toBe(3);
    expect(await queuedJobs()).toHaveLength(0);
    expect(existsSync(acksPath())).toBe(false);
  });

  it('still receipts Mason texts that merely resemble the invitation', async () => {
    writeCursor(0, runsDir);
    const texts = ['YES', 'Phantom status', `${PAIR_TEXT} also pause devin`];
    for (const [i, text] of texts.entries()) {
      stdoutFor = () => JSON.stringify([row(i + 1, text)]);
      const result = await ingestIMessages(cfg(), ingestDeps());
      expect(result, text).toMatchObject({ ok: true, accepted: 1, selfEcho: 0, cursor: i + 1 });
    }
    const inbox = readFileSync(inboxPath(), 'utf8');
    expect(inbox.match(/\[src:imessage id:/g)).toHaveLength(3);
    expect(inbox).toContain('also pause devin');
    const acks = readFileSync(acksPath(), 'utf8').trim().split('\n');
    expect(acks).toHaveLength(3);
  });

  it('leaves the teammate path unchanged for a non-Mason allowlisted PAIR_TEXT row', async () => {
    writeCursor(0, runsDir);
    stdoutFor = () => JSON.stringify([row(1, PAIR_TEXT, TEAMMATE)]);
    const result = await ingestIMessages(cfg({ imessageAllow: [MASON, TEAMMATE] }), ingestDeps());
    expect(result).toMatchObject({ ok: true, notMason: 1, teammate: 1, selfEcho: 0, accepted: 0, cursor: 1 });
    expect(readFileSync(join(runsDir, 'imessage', 'teammates.jsonl'), 'utf8')).toContain(PAIR_TEXT);
    expect(existsSync(inboxPath())).toBe(false);
  });
});

describe('readInboxEntries hides receipted pairing echoes', () => {
  const fixture = [
    '# Mason inbox',
    '',
    '## 2026-11-20 10:00 ET (Operator, slack) PRIORITY P1',
    'ship the docs fix',
    '',
    `2026-11-24T14:00:00.000Z [src:imessage id:echo-1] ${PAIR_TEXT}`,
    '',
    '2026-11-25T15:30:00.000Z [src:imessage id:real-1] pause the devin lane tonight',
    '',
    `2026-11-26T14:00:00.000Z [src:imessage id:echo-2] ${PAIR_TEXT}`,
    '',
  ].join('\n');

  it('returns only the real entries and leaves the file bytes unchanged', async () => {
    mkdirSync(join(runsDir, 'leader'), { recursive: true });
    writeFileSync(inboxPath(), fixture);
    const before = readFileSync(inboxPath());
    const read = await readInboxEntries({ runsDir });
    expect(read.sourceState).toBe('healthy');
    expect(read.entries.map((e) => e.text)).toEqual(['pause the devin lane tonight', 'ship the docs fix']);
    expect(read.entries[0]).toMatchObject({ channel: 'imessage', id: 'real-1' });
    expect(read.entries[1]).toMatchObject({ source: 'slack', priority: 'P1' });
    expect(readFileSync(inboxPath()).equals(before)).toBe(true);
  });

  it('applies the limit after filtering, so echoes do not take slots', async () => {
    mkdirSync(join(runsDir, 'leader'), { recursive: true });
    writeFileSync(inboxPath(), fixture);
    expect((await readInboxEntries({ runsDir, limit: 1 })).entries.map((e) => e.text)).toEqual(['pause the devin lane tonight']);
    expect((await readInboxEntries({ runsDir, limit: 0 })).entries).toEqual([]);
  });

  it('keeps a pairing-text entry from another channel', async () => {
    mkdirSync(join(runsDir, 'leader'), { recursive: true });
    writeFileSync(inboxPath(), `2026-11-24T14:00:00.000Z [src:desktop id:d-1] ${PAIR_TEXT}\n`);
    expect((await readInboxEntries({ runsDir })).entries.map((e) => e.channel)).toEqual(['desktop']);
  });
});
