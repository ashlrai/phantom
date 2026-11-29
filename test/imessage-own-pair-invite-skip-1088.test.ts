import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('node:child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  execFile: vi.fn(),
}));

import { readCursor, writeCursor, type IntakeMsg } from '../src/core/integrations/imessage.js';
import { ingestIMessages } from '../src/core/comms/imessage-inbox-bridge.js';
import type { AshlrConfig } from '../src/core/types.js';

const OWNER = 'owner@example.test';
const OTHER = 'friend@example.test';
const INVITE = 'Phantom: reply YES to get fleet updates here.';
const now = () => new Date('2026-11-04T12:00:00Z');
const cfg = { comms: { enabled: true, imessageHandle: OWNER, imessageAllow: [OWNER, OTHER] } } as AshlrConfig;
const row = (rowid: number, handle: string, text: string): IntakeMsg => ({ rowid, handle, text, ts: 1 });
let home: string;
let runsDir: string;
let previousHome: string | undefined;

beforeEach(() => {
  previousHome = process.env['HOME'];
  home = mkdtempSync(join(tmpdir(), 'imsg-home-'));
  runsDir = mkdtempSync(join(tmpdir(), 'imsg-runs-'));
  process.env['HOME'] = home;
  writeCursor(10, runsDir, now);
});
afterEach(() => {
  if (previousHome === undefined) delete process.env['HOME']; else process.env['HOME'] = previousHome;
  rmSync(home, { recursive: true, force: true });
  rmSync(runsDir, { recursive: true, force: true });
});

const ingest = (messages: IntakeMsg[]) => ingestIMessages(cfg, {
  runsDir, now, platform: 'darwin', poll: async () => ({ ok: true, state: 'ok', messages }),
  maxRowId: async () => ({ ok: true, state: 'ok', rowid: 10 }),
});
const inboxPath = () => join(runsDir, 'leader', 'MASON-INBOX.md');

describe('own pairing invite echo', () => {
  it('skips the invite from the owner handle, keeps YES, and advances the cursor', async () => {
    const result = await ingest([
      row(11, OWNER, INVITE),
      row(12, OWNER, '  Phantom:  reply YES to get   fleet updates here. '),
      row(13, OWNER, 'YES'),
    ]);
    expect(result).toMatchObject({ ok: true, selfEcho: 2, accepted: 1, notMason: 0, cursor: 13 });
    expect(readCursor(runsDir)).toBe(13);
    const inbox = readFileSync(inboxPath(), 'utf8');
    expect(inbox).toContain('YES');
    expect(inbox).not.toContain('reply YES to get');
  });
  it('writes no receipt or ack when only the invite arrives, and still advances', async () => {
    expect(await ingest([row(11, OWNER, INVITE)])).toMatchObject({ ok: true, selfEcho: 1, accepted: 0, cursor: 11 });
    expect(readCursor(runsDir)).toBe(11);
    expect(existsSync(inboxPath())).toBe(false);
    expect(existsSync(join(runsDir, 'imessage', 'acks.jsonl'))).toBe(false);
  });
  it('leaves a non-owner sender of the same text on the teammate path', async () => {
    const result = await ingest([row(11, OTHER, INVITE)]);
    expect(result).toMatchObject({ selfEcho: 0, accepted: 0, notMason: 1, teammate: 1, cursor: 11 });
    expect(existsSync(inboxPath())).toBe(false);
  });
});
