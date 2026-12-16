import { describe, expect, it } from 'vitest';
import type { FeedItem } from '../fleet-events/fleet-events-model.js';
import { commsRows } from './comms-rows.js';

const NOW = Date.parse('2026-01-10T12:00:00.000Z');
const item = (n: number, at: string): FeedItem => ({ id: `bus:${n}`, at, kind: 'bus', text: `fake-a -> fake-b #${n}`, url: null });
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const when = (at: string, now = NOW) => commsRows([item(1, at)], now).rows[0]?.when;

describe('commsRows', () => {
  it('words the age', () => {
    expect(when(ago(5_000))).toBe('just now');
    expect(when(ago(59_000))).toBe('just now');
    expect(when(ago(4 * 60_000))).toBe('4m ago');
    expect(when(ago(3 * 3_600_000))).toBe('3h ago');
    expect(when(ago(2 * 86_400_000))).toBe('2d ago');
  });
  it('gives null rather than inventing a time', () => {
    expect(when('not a date')).toBeNull();
    expect(when('')).toBeNull();
    expect(when(ago(-5 * 60_000))).toBeNull();
    expect(when(ago(-30_000))).toBe('just now');
    expect(when(ago(60_000), Number.NaN)).toBeNull();
    expect(when(ago(60_000), Number.POSITIVE_INFINITY)).toBeNull();
  });
  it('caps rows and counts the hidden ones, keeping order', () => {
    const items = Array.from({ length: 13 }, (_, i) => item(i, ago(i * 60_000)));
    const { rows, hidden } = commsRows(items, NOW);
    expect(rows).toHaveLength(12);
    expect(hidden).toBe(1);
    expect(rows.map((r) => r.id)).toEqual(items.slice(0, 12).map((i) => i.id));
    expect(rows.map((r) => r.at)).toEqual(items.slice(0, 12).map((i) => i.at));
    expect(commsRows(items.slice(0, 3), NOW)).toMatchObject({ hidden: 0, rows: [{ id: 'bus:0' }, { id: 'bus:1' }, { id: 'bus:2' }] });
    expect(commsRows(items, NOW, 5).hidden).toBe(8);
  });
});
