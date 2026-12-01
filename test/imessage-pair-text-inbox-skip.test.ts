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
import { isPhantomOwnText, PHANTOM_OWN_TEXTS } from '../src/core/comms/phantom-own-texts.js';
import { PAIR_TEXT } from '../src/core/comms/owner-pair.js';
import type { AshlrConfig } from '../src/core/types.js';

const MASON = '+15550100';
const now = () => new Date('2026-11-04T12:00:00Z');
const cfg = { comms: { enabled: true, imessageHandle: MASON, imessageAllow: [MASON] } } as AshlrConfig;
const msg = (rowid: number, text: string): IntakeMsg => ({ rowid, handle: MASON, text, ts: 1 });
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

describe('Phantom pairing text in the self-chat', () => {
  it('is skipped, counted and the cursor advances', async () => {
    expect(await ingest([msg(11, PAIR_TEXT)])).toMatchObject({ selfEcho: 1, accepted: 0, cursor: 11 });
    expect(readCursor(runsDir)).toBe(11);
    expect(existsSync(inboxPath())).toBe(false);
    expect(existsSync(join(runsDir, 'imessage', 'acks.jsonl'))).toBe(false);
  });
  it('leaves a following real text receipted', async () => {
    expect(await ingest([msg(11, PAIR_TEXT), msg(12, 'status please')]))
      .toMatchObject({ selfEcho: 1, accepted: 1, cursor: 12 });
    const inbox = readFileSync(inboxPath(), 'utf8');
    expect(inbox).toContain('status please');
    expect(inbox).not.toContain('fleet updates here');
  });
  it('does not skip the text with extra words', async () => {
    expect(await ingest([msg(11, `${PAIR_TEXT} ok`)])).toMatchObject({ selfEcho: 0, accepted: 1 });
  });
});

describe('phantom-own-texts', () => {
  it('stays in sync with PAIR_TEXT', () => {
    expect(PHANTOM_OWN_TEXTS).toContain(PAIR_TEXT);
  });
  it('trims whitespace but is case-sensitive', () => {
    expect(isPhantomOwnText(`  ${PAIR_TEXT}\n`)).toBe(true);
    expect(isPhantomOwnText(PAIR_TEXT.toLowerCase())).toBe(false);
  });
});
