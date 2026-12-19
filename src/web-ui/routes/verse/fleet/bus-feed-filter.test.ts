import { afterEach, describe, expect, it, vi } from 'vitest';
import { filteredBusTimeline, readBusFeedFilter, writeBusFeedFilter } from './bus-feed-filter.js';
import { busTimeline } from './bus-feed-model.js';
import type { BusFeedData } from './bus-feed-queries.js';

const at = '2026-11-17T12:00:00Z';
const hop = { id: 'fake-hop', from: 'fake-leader', to: 'fake-worker', inputTokens: 1000, outputTokens: null };
const inbox = { at, kind: 'inbox' as const, text: 'Fake request' };
const incident = { at, kind: 'incident' as const, text: 'Fake incident' };
const fixture = (): BusFeedData => ({
  v: 1, hops: [hop], hopsDropped: 0, lastHopAt: at, events: [inbox, incident], sources: { hops: 'healthy', events: 'healthy' },
});
const storageKey = 'phantom.verse.busFeedFilter';

afterEach(() => { vi.restoreAllMocks(); window.localStorage.removeItem(storageKey); });

describe('Bus feed filters', () => {
  it('preserves the all timeline and event ordering for a mixed fixture', () => {
    const data = fixture();
    const all = filteredBusTimeline(data, 'all');
    expect(all.rows).toEqual(busTimeline(data));
    const events = filteredBusTimeline(data, 'events');
    expect(events.rows).toEqual(all.rows.filter(row => row.kind !== 'hop'));
    expect(events.rows.map(row => row.kind)).toEqual(['incident', 'inbox']);
    expect(events.counts).toEqual({ all: 3, requests: 1, events: 2 });
  });

  it('finds older requests before the 40-row cap, with uncapped counts', () => {
    const data = {
      ...fixture(), lastHopAt: '2026-11-17T12:01:00Z',
      hops: Array.from({ length: 60 }, (_, i) => ({ ...hop, id: `fake-hop-${i}` })),
      events: Array.from({ length: 3 }, (_, i) => ({ ...inbox, text: `Fake request ${i}` })),
    };
    const all = filteredBusTimeline(data, 'all');
    expect(all.rows).toEqual(busTimeline(data));
    expect(all.rows).toHaveLength(40);
    expect(all.rows.every(row => row.kind === 'hop')).toBe(true);
    const requests = filteredBusTimeline(data, 'requests');
    expect(requests.rows).toEqual([2, 1, 0].map(i => ({ ...data.events[i], key: `event:${i}` })));
    expect(requests.counts).toEqual({ all: 63, requests: 3, events: 3 });
  });

  it('caps filtered lists at 40 while counting every matching row', () => {
    const data = { ...fixture(), events: Array.from({ length: 45 }, () => inbox) };
    const requests = filteredBusTimeline(data, 'requests');
    expect(requests.rows).toHaveLength(40);
    expect(requests.counts).toEqual({ all: 46, requests: 45, events: 45 });
  });
});

describe('Bus filter preference', () => {
  it('defaults to all for missing and unknown values and round-trips known values', () => {
    expect(readBusFeedFilter()).toBe('all');
    window.localStorage.setItem(storageKey, 'fake-filter');
    expect(readBusFeedFilter()).toBe('all');
    for (const filter of ['requests', 'events', 'all'] as const) {
      writeBusFeedFilter(filter);
      expect(readBusFeedFilter()).toBe(filter);
    }
  });

  it('handles denied storage reads and writes', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('Storage blocked'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Storage blocked'); });
    expect(readBusFeedFilter()).toBe('all');
    expect(() => writeBusFeedFilter('events')).not.toThrow();
  });
});
