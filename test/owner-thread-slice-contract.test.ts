import { describe, expect, it } from 'vitest';
import { ownerThreadViewPredicate } from '../src/core/comms/owner-thread-view.js';
import type { OwnerThreadMessage } from '../src/core/comms/owner-thread.js';

function msg(over: Partial<OwnerThreadMessage>): OwnerThreadMessage {
  return {
    seq: 1, id: 'id', idempotencyKey: 'k1', channel: 'imessage' as OwnerThreadMessage['channel'], senderId: 's',
    direction: 'inbound', at: '2026-12-18T10:00:00.000Z', text: 'Hello   World', ...over,
  };
}
const keep = (filter: Parameters<typeof ownerThreadViewPredicate>[0], m: OwnerThreadMessage) => ownerThreadViewPredicate(filter)(m);

describe('ownerThreadViewPredicate', () => {
  it('keeps everything with no filter or an empty one', () => {
    expect(keep(undefined, msg({}))).toBe(true);
    expect(keep({}, msg({}))).toBe(true);
  });

  it('filters by direction and channel', () => {
    expect(keep({ direction: 'outbound' }, msg({}))).toBe(false);
    expect(keep({ direction: 'inbound' }, msg({}))).toBe(true);
    expect(keep({ channel: 'slack' as OwnerThreadMessage['channel'] }, msg({}))).toBe(false);
  });

  it('applies since as an inclusive floor and beforeAt as an exclusive ceiling', () => {
    const at = Date.parse('2026-12-18T10:00:00.000Z');
    expect(keep({ since: at }, msg({}))).toBe(true);
    expect(keep({ since: at + 1 }, msg({}))).toBe(false);
    expect(keep({ beforeAt: at }, msg({}))).toBe(false);
    expect(keep({ beforeAt: at + 1 }, msg({}))).toBe(true);
  });

  it('never lets an unparseable timestamp satisfy a time bound', () => {
    const bad = msg({ at: 'not a date' });
    expect(keep({ since: 0 }, bad)).toBe(false);
    expect(keep({ beforeAt: Number.MAX_SAFE_INTEGER }, bad)).toBe(false);
    expect(keep({}, bad)).toBe(true);
  });

  it('matches the text needle case-insensitively with whitespace collapsed on both sides', () => {
    expect(keep({ contains: 'HELLO world' }, msg({}))).toBe(true);
    expect(keep({ contains: '  hello \n world ' }, msg({}))).toBe(true);
    expect(keep({ contains: 'absent' }, msg({}))).toBe(false);
    // a blank needle filters nothing
    expect(keep({ contains: '   ' }, msg({}))).toBe(true);
  });

  it('keeps the message carrying a key plus every reply citing it, nothing else', () => {
    const root = msg({ idempotencyKey: 'root' });
    const reply = msg({ idempotencyKey: 'r1', replyTo: 'root', direction: 'outbound' });
    const other = msg({ idempotencyKey: 'x', replyTo: 'elsewhere' });
    expect([root, reply, other].map((m) => keep({ replyTo: 'root' }, m))).toEqual([true, true, false]);
    expect(keep({ replyTo: 'nothing-carries-this' }, root)).toBe(false);
  });

  it('requires every supplied dimension to pass', () => {
    expect(keep({ direction: 'inbound', contains: 'hello', since: 0 }, msg({}))).toBe(true);
    expect(keep({ direction: 'inbound', contains: 'nope', since: 0 }, msg({}))).toBe(false);
  });
});
