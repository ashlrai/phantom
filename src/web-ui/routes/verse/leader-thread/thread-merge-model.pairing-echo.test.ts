import { describe, expect, it } from 'vitest';
import { mergeThread } from './thread-merge-model.js';
import { PAIRING_INVITE_TEXT } from './pairing-echo.js';

const entry = (at: string, source: string, id: string, text: string) => ({ at, source, id, text, priority: '—' }) as never;

describe('mergeThread pairing echo', () => {
  it('shows only the real Mason entry, not Phantom\'s own invite', () => {
    const inbox = [
      entry('2026-11-28T18:07:46.824Z', 'imessage', 'imessage-80d125e236f46d14', PAIRING_INVITE_TEXT),
      entry('2026-11-28T18:10:00.000Z', 'imessage', 'imessage-real', 'ship the desktop fix'),
      entry('2026-11-28T18:12:00.000Z', 'imessage', 'imessage-80d125e236f46d15', PAIRING_INVITE_TEXT),
    ];
    const merged = mergeThread([], inbox, Date.parse('2026-11-28T19:00:00Z'));
    const texts = merged.lines.map(l => l.text);
    expect(texts).toEqual(['ship the desktop fix']);
    expect(merged.lines[0]?.id).toBe('inbox-1');
  });
});
