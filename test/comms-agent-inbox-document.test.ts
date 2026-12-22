/**
 * The comms agent refuses a malformed inbox document whole, so a run can never
 * rewrite mail it could not read. These cases pin what counts as malformed and
 * which fields are canonicalized or merely dropped from the typed view.
 */
import { describe, expect, it } from 'vitest';
import { parseInboxDocument } from '../src/core/comms-agent/triage.js';

const row = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'm1', transport: 'email', from: 'a@example.com', subject: 'Hello', body: 'Hi there', ...over,
});

describe('parseInboxDocument', () => {
  it('accepts an empty inbox', () => {
    expect(parseInboxDocument({ messages: [] })).toEqual({ messages: [], rows: [] });
  });

  it('refuses anything that is not an object with a messages array', () => {
    for (const value of [null, undefined, 'x', 7, [], {}, { messages: 'no' }, { messages: {} }]) {
      expect(parseInboxDocument(value)).toBeNull();
    }
  });

  it('returns the typed message and keeps the stored row with every extra field', () => {
    const parsed = parseInboxDocument({ messages: [row({ labels: ['promo'], receivedAt: '2026-12-21T10:00:00Z', feeder: 'gmail' })] });
    expect(parsed?.messages).toEqual([{
      id: 'm1', transport: 'email', from: 'a@example.com', subject: 'Hello', body: 'Hi there',
      labels: ['promo'], receivedAt: '2026-12-21T10:00:00Z',
    }]);
    expect(parsed?.rows[0]).toMatchObject({ feeder: 'gmail', id: 'm1' });
  });

  it('canonicalizes id and from in both the message and the stored row, but not subject or body', () => {
    const parsed = parseInboxDocument({ messages: [row({ id: '  m1  ', from: '  a@example.com ', subject: ' Hi ', body: ' x ' })] });
    expect(parsed?.messages[0]).toMatchObject({ id: 'm1', from: 'a@example.com', subject: ' Hi ', body: ' x ' });
    expect(parsed?.rows[0]).toMatchObject({ id: 'm1', from: 'a@example.com' });
  });

  it('keeps an empty sender as empty rather than refusing the mail', () => {
    expect(parseInboxDocument({ messages: [row({ from: '   ' })] })?.messages[0]?.from).toBe('');
  });

  it('refuses the whole document when one message is unusable', () => {
    const bad: Record<string, unknown>[] = [
      row({ id: '' }), row({ id: '   ' }), row({ id: 5 }), row({ transport: 'carrier-pigeon' }), row({ transport: 3 }),
      row({ from: 7 }), row({ subject: null }), row({ body: ['x'] }), 'not-an-object' as never,
    ];
    for (const message of bad) {
      expect(parseInboxDocument({ messages: [row({ id: 'ok' }), message] })).toBeNull();
    }
  });

  it('accepts every supported transport', () => {
    for (const transport of ['email', 'imessage', 'linkedin', 'bus', 'slack', 'telegram', 'handoff']) {
      expect(parseInboxDocument({ messages: [row({ transport })] })?.messages[0]?.transport).toBe(transport);
    }
  });

  it('enforces the length bounds at the edge', () => {
    const edge = (over: Record<string, unknown>) => parseInboxDocument({ messages: [row(over)] });
    expect(edge({ id: 'i'.repeat(128) })).not.toBeNull();
    expect(edge({ id: 'i'.repeat(129) })).toBeNull();
    expect(edge({ from: 'f'.repeat(256) })).not.toBeNull();
    expect(edge({ from: 'f'.repeat(257) })).toBeNull();
    expect(edge({ subject: 's'.repeat(300) })).not.toBeNull();
    expect(edge({ subject: 's'.repeat(301) })).toBeNull();
    expect(edge({ body: 'b'.repeat(64 * 1024) })).not.toBeNull();
    expect(edge({ body: 'b'.repeat(64 * 1024 + 1) })).toBeNull();
  });

  it('refuses control characters in identity fields but lets a body carry newlines', () => {
    expect(parseInboxDocument({ messages: [row({ subject: 'line\nbreak' })] })).toBeNull();
    expect(parseInboxDocument({ messages: [row({ from: 'a\u0000b' })] })).toBeNull();
    expect(parseInboxDocument({ messages: [row({ id: 'a\u007fb' })] })).toBeNull();
    expect(parseInboxDocument({ messages: [row({ body: 'line one\nline two\n' })] })?.messages[0]?.body).toBe('line one\nline two\n');
  });

  it('validates labels: at most 16, each short and printable, and omits them when absent', () => {
    expect(parseInboxDocument({ messages: [row()] })?.messages[0]).not.toHaveProperty('labels');
    expect(parseInboxDocument({ messages: [row({ labels: Array.from({ length: 16 }, (_, i) => `l${i}`) })] })).not.toBeNull();
    expect(parseInboxDocument({ messages: [row({ labels: Array.from({ length: 17 }, (_, i) => `l${i}`) })] })).toBeNull();
    expect(parseInboxDocument({ messages: [row({ labels: ['x'.repeat(65)] })] })).toBeNull();
    expect(parseInboxDocument({ messages: [row({ labels: ['a\tb'] })] })).toBeNull();
    expect(parseInboxDocument({ messages: [row({ labels: 'promo' })] })).toBeNull();
    expect(parseInboxDocument({ messages: [row({ labels: [4] })] })).toBeNull();
  });

  it('degrades an unusable receivedAt to absent without refusing the mail or losing the raw row field', () => {
    for (const receivedAt of [12345, 'x'.repeat(65), 'bad\nstamp']) {
      const parsed = parseInboxDocument({ messages: [row({ receivedAt })] });
      expect(parsed).not.toBeNull();
      expect(parsed?.messages[0]).not.toHaveProperty('receivedAt');
      expect(parsed?.rows[0]?.receivedAt).toBe(receivedAt);
    }
  });
});
