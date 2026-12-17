import { describe, expect, it } from 'vitest';
import type { BusFeedItem } from '../fleet-events/bus-feed-items.js';
import { awaitingReply } from './comms-await.js';

const T = (min: number) => new Date(Date.UTC(2026, 0, 10, 12, min)).toISOString();
const item = (id: string, min: number | string, text: string): BusFeedItem =>
  ({ id, at: typeof min === 'number' ? T(min) : min, kind: 'bus', text, url: null });
const ids = (items: BusFeedItem[]) => [...awaitingReply(items).ids].sort();

describe('awaitingReply', () => {
  it('treats a later reply from the target as an answer', () => {
    expect(ids([item('a', 0, 'mason -> planner-a [P2] hi'), item('b', 1, 'planner-a -> mason [P2] ok')])).toEqual([]);
  });
  it('ignores a reply from the wrong agent', () => {
    expect(ids([item('a', 0, 'mason -> planner-a hi'), item('b', 1, 'worker-b -> mason ok')])).toEqual(['a']);
  });
  it('ignores a reply to someone else', () => {
    expect(ids([item('a', 0, 'mason -> planner-a hi'), item('b', 1, 'planner-a -> worker-b ok')])).toEqual(['a']);
  });
  it('ignores an earlier reply', () => {
    expect(ids([item('b', 0, 'planner-a -> mason ok'), item('a', 1, 'mason -> planner-a hi')])).toEqual(['a']);
  });
  it('does not count equal timestamps as a reply', () => {
    expect(ids([item('a', 0, 'mason -> planner-a hi'), item('b', 0, 'planner-a -> mason ok')])).toEqual(['a']);
  });
  it('lets any later non-Mason row to Mason answer a broadcast', () => {
    for (const t of ['*', 'all', 'fleet', 'broadcast', 'ALL', 'leaders']) {
      expect(ids([item('a', 0, `Mason -> ${t} hi`), item('b', 1, 'worker-b -> MASON ok')])).toEqual([]);
    }
    expect(ids([item('a', 0, 'mason -> all hi'), item('b', 1, 'worker-b -> planner-a ok')])).toEqual(['a']);
  });
  it('requires a later receipt from the addressed agent for an exact reply ID', () => {
    const request = { ...item('bus:A', 0, 'mason -> planner-a hi'), receipt: { cursor: 2, replyToId: null } };
    const reply = (from: string, cursor: number, replyToId: string) => ({
      ...item('bus:r', 1, `${from} -> mason ok`), receipt: { cursor, replyToId },
    });
    for (const other of [reply('worker-b', 3, 'A'), reply('planner-a', 1, 'A'), reply('planner-a', 3, 'a')]) {
      expect(ids([other, request])).toEqual(['bus:A']);
    }
    expect(ids([reply('planner-a', 3, 'A'), request])).toEqual([]);
    expect(ids([reply('worker-b', 3, 'A'), { ...request, text: 'mason -> all hi' }])).toEqual([]);
  });
  it('compares names case-insensitively', () => {
    expect(ids([item('a', 0, 'MASON -> Planner-A hi'), item('b', 1, 'planner-a -> Mason ok')])).toEqual([]);
  });
  it('never judges a Mason row with an unparseable time', () => {
    expect(awaitingReply([item('a', 'nope', 'mason -> planner-a hi')]).count).toBe(0);
  });
  it('lets an unparseable reply answer nothing', () => {
    expect(ids([item('a', 0, 'mason -> planner-a hi'), item('b', 'nope', 'planner-a -> mason ok')])).toEqual(['a']);
  });
  it('ignores a "mason -> x" inside a body', () => {
    const r = awaitingReply([item('a', 0, 'planner-a -> worker-b relay mason -> worker-b hi'), item('b', 1, 'not a header')]);
    expect(r.count).toBe(0);
    expect(r.text).toBeNull();
  });
  it('words the status line in singular and plural', () => {
    expect(awaitingReply([item('a', 0, 'mason -> planner-a hi')]).text).toBe('1 of your messages has no reply yet');
    expect(awaitingReply([item('a', 0, 'mason -> planner-a hi'), item('b', 1, 'mason -> worker-b hi')]).text)
      .toBe('2 of your messages have no reply yet');
  });
  it('does not depend on input order and does not mutate it', () => {
    const list = [item('a', 0, 'mason -> planner-a hi'), item('b', 1, 'planner-a -> mason ok'), item('c', 2, 'mason -> worker-b hi')];
    const snapshot = list.map((i) => i.id);
    const expected = ids(list);
    expect(expected).toEqual(['c']);
    expect(ids([...list].reverse())).toEqual(expected);
    expect(ids([list[2]!, list[0]!, list[1]!])).toEqual(expected);
    expect(list.map((i) => i.id)).toEqual(snapshot);
  });
  it('never throws on malformed items', () => {
    expect(awaitingReply([{ id: 'x', at: T(0), kind: 'bus', text: undefined as unknown as string, url: null }]).count).toBe(0);
  });
});
