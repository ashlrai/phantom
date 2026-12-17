import { describe, expect, it } from 'vitest';
import { ApiError, DispatchDisabledError } from '../../../data/client.js';
import { VerseMutationLockedError } from '../verse-queries.js';
import { readInterjectReceipt, receiptLine, refusalLine } from './interject-dialog-outcome.js';

const at = '2026-10-31T00:52:00Z';
const api = (status: number, code: string | null = null, detail: string | null = null) => new ApiError('failed', status, '/x', detail, code);

describe('readInterjectReceipt', () => {
  it('rejects unconfirmed bodies', () => {
    expect(readInterjectReceipt(null)).toBeNull();
    expect(readInterjectReceipt({ ok: false, at })).toBeNull();
    expect(readInterjectReceipt({ ok: true, at: 'nope' })).toBeNull();
    expect(readInterjectReceipt({ ok: true })).toBeNull();
  });
  it('reads duplicate only when exactly true', () => {
    expect(readInterjectReceipt({ ok: true, at, duplicate: true })?.duplicate).toBe(true);
    expect(readInterjectReceipt({ ok: true, at, duplicate: 'true' })?.duplicate).toBe(false);
  });
  it('trims and caps the command reply', () => {
    expect(readInterjectReceipt({ ok: true, at, command: { status: 'ok', reply: '  Stopped RQ-FAKE.  ' } })?.commandReply).toBe('Stopped RQ-FAKE.');
    expect(readInterjectReceipt({ ok: true, at, command: { reply: 'x'.repeat(400) } })?.commandReply).toHaveLength(300);
    expect(readInterjectReceipt({ ok: true, at, command: { reply: 5 } })?.commandReply).toBeNull();
    expect(readInterjectReceipt({ ok: true, at, command: { reply: '   ' } })?.commandReply).toBeNull();
  });
});

describe('receiptLine', () => {
  it('prefers the command reply, then duplicate, then the landed text', () => {
    expect(receiptLine({ at, duplicate: true, commandReply: 'Stopped.' }, 'Landed')).toBe('Stopped.');
    expect(receiptLine({ at, duplicate: true, commandReply: null }, 'Landed')).toBe('Already in the inbox. This message was sent before, so nothing new was added.');
    expect(receiptLine({ at, duplicate: false, commandReply: null }, 'Landed')).toBe('Landed');
  });
});

describe('refusalLine', () => {
  it.each([
    [new VerseMutationLockedError(), 'Unlock actions with the mutation token first.', false],
    [new DispatchDisabledError('/x'), 'This build has no fleet inbox route yet.', false],
    [api(401), 'The mutation token was refused. Unlock actions again.', false],
    [api(403), 'The mutation token was refused. Unlock actions again.', false],
    [api(422, 'INBOX_REFUSED', 'too long'), 'The inbox refused this message: too long', false],
    [api(400, 'INBOX_REFUSED'), 'The inbox refused this message.', false],
    [api(503, 'INBOX_RECEIPTS_UNREADABLE'), 'The inbox receipt store could not be read, so nothing was written. Try again shortly.', true],
    [api(503, 'INBOX_UNAVAILABLE'), 'The inbox is unavailable right now. Try again shortly.', true],
    [api(503), 'The inbox is unavailable right now. Try again shortly.', true],
    [api(404), 'This build has no fleet inbox route yet.', false],
    [api(400, null, 'Message is too long.'), 'Message is too long.', false],
    [api(400), 'The message was rejected.', false],
    [api(500), 'The message could not be sent. Try again.', true],
    [new Error('boom'), 'The message could not be sent. Try again.', true],
  ])('maps %#', (error, text, retry) => {
    expect(refusalLine(error)).toEqual({ text, retry });
  });
});
