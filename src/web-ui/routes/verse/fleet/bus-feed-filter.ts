import { describeHop } from './bus-feed-model.js';
import type { BusFeedData } from './bus-feed-queries.js';

export type BusFeedFilter = 'all' | 'requests' | 'events';

export function filteredBusTimeline(data: BusFeedData, filter: BusFeedFilter) {
  // Match busTimeline's row keys and ordering, without its display cap.
  const hops = data.hops.map((hop, i) => ({ key: `hop:${i}:${hop.id}`, at: data.lastHopAt, kind: 'hop' as const, text: describeHop(hop) }));
  const events = data.events.map((event, i) => ({ ...event, key: `event:${i}` }));
  const all = [...hops, ...events].reverse().sort((a, b) => (b.at ? Date.parse(b.at) : -Infinity) - (a.at ? Date.parse(a.at) : -Infinity));
  const eventRows = all.filter(row => row.kind !== 'hop');
  const requests = eventRows.filter(row => row.kind === 'inbox');
  const lists = { all, requests, events: eventRows };
  return {
    rows: lists[filter].slice(0, 40),
    counts: { all: all.length, requests: requests.length, events: eventRows.length },
  };
}

const STORAGE_KEY = 'phantom.verse.busFeedFilter';

export function readBusFeedFilter(): BusFeedFilter {
  try {
    const value = window.localStorage.getItem(STORAGE_KEY);
    return value === 'requests' || value === 'events' ? value : 'all';
  } catch {
    return 'all';
  }
}

export function writeBusFeedFilter(filter: BusFeedFilter): void {
  try { window.localStorage.setItem(STORAGE_KEY, filter); }
  catch { /* The current selection still works without storage. */ }
}
