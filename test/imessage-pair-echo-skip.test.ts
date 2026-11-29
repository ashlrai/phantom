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
import { PAIR_TEXT, isOwnerPairEcho } from '../src/core/comms/owner-pair-text.js';
import { PAIR_TEXT as PAIR_TEXT_REEXPORT } from '../src/core/comms/owner-pair.js';
import type { AshlrConfig } from '../src/core/types.js';

const MASON = 'owner@example.invalid';
const now = () => new Date('2026-11-28T12:00:00Z');
const cfg = { comms: { enabled: true, imessageHandle: MASON, imessageAllow: [MASON] } } as AshlrConfig;
const row = (rowid: number, text: string): IntakeMsg => ({ rowid, handle: MASON, text, ts: 1 });
let home: string;
let runsDir: string;
let previousHome: string | undefined;

beforeEach(() => {
  previousHome = process.env['HOME'];
  home = mkdtempSync(join(tmpdir(), 'imsg-echo-home-'));
  runsDir = mkdtempSync(join(tmpdir(), 'imsg-echo-runs-'));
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

describe('pairing invitation self-echo', () => {
  it('skips the invitation, writes nothing and advances the cursor', async () => {
    const r = await ingest([row(11, PAIR_TEXT)]);
    expect(r).toMatchObject({ selfEcho: 1, accepted: 0, refused: 0, cursor: 11 });
    expect(readCursor(runsDir)).toBe(11);
    expect(existsSync(inboxPath())).toBe(false);
    expect(existsSync(join(runsDir, 'imessage', 'acks.jsonl'))).toBe(false);
    expect(existsSync(join(runsDir, 'queue'))).toBe(false);
  });
  it('skips it with surrounding whitespace and newlines', async () => {
    const r = await ingest([row(11, `  ${PAIR_TEXT}  `), row(12, `\n${PAIR_TEXT}\n`)]);
    expect(r).toMatchObject({ selfEcho: 2, accepted: 0, cursor: 12 });
    expect(existsSync(inboxPath())).toBe(false);
  });
  it('receipts only the real rows in a mixed batch', async () => {
    const r = await ingest([row(11, PAIR_TEXT), row(12, 'YES'), row(13, 'phantom status')]);
    expect(r).toMatchObject({ selfEcho: 1, accepted: 2, cursor: 13 });
    const inbox = readFileSync(inboxPath(), 'utf8');
    expect(inbox).not.toContain(PAIR_TEXT);
    expect(inbox).toContain('YES');
    expect(inbox).toContain('phantom status');
  });
});

describe('isOwnerPairEcho', () => {
  it('matches the exact text only', () => {
    expect(isOwnerPairEcho(PAIR_TEXT)).toBe(true);
    expect(isOwnerPairEcho(` ${PAIR_TEXT}\n`)).toBe(true);
    expect(isOwnerPairEcho('YES')).toBe(false);
    expect(isOwnerPairEcho(`${PAIR_TEXT} please`)).toBe(false);
    expect(isOwnerPairEcho(PAIR_TEXT.toLowerCase())).toBe(false);
  });
  it('is re-exported unchanged by owner-pair', () => {
    expect(PAIR_TEXT_REEXPORT).toBe(PAIR_TEXT);
  });
});
