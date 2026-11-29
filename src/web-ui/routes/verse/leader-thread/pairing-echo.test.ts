import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PAIRING_INVITE_TEXT, isPairingInviteEcho } from './pairing-echo.js';

describe('isPairingInviteEcho', () => {
  it('hides the exact invite, with or without an imessage source', () => {
    expect(isPairingInviteEcho(PAIRING_INVITE_TEXT)).toBe(true);
    expect(isPairingInviteEcho(PAIRING_INVITE_TEXT, 'imessage')).toBe(true);
  });
  it('hides it through surrounding and repeated whitespace', () => {
    expect(isPairingInviteEcho(`  ${PAIRING_INVITE_TEXT}\n`)).toBe(true);
    expect(isPairingInviteEcho('Phantom:  reply YES to get fleet updates here.')).toBe(true);
  });
  it('keeps a message that quotes the invite inside other words', () => {
    expect(isPairingInviteEcho(`why did I get "${PAIRING_INVITE_TEXT}"?`)).toBe(false);
  });
  it('keeps YES, other sources, other case and empty bodies', () => {
    expect(isPairingInviteEcho('YES')).toBe(false);
    expect(isPairingInviteEcho(PAIRING_INVITE_TEXT, 'slack')).toBe(false);
    expect(isPairingInviteEcho(PAIRING_INVITE_TEXT.toLowerCase())).toBe(false);
    expect(isPairingInviteEcho('')).toBe(false);
  });
  it('matches PAIR_TEXT in src/core/comms/owner-pair-text.ts', () => {
    const src = readFileSync(join(process.cwd(), 'src/core/comms/owner-pair-text.ts'), 'utf8');
    const m = /export const PAIR_TEXT = '([^']*)';/.exec(src);
    expect(m?.[1]).toBe(PAIRING_INVITE_TEXT);
  });
});
