import type { ResourceState } from '../../../../core/observe/types.js';

/** Lower ranks list first: the rows that need attention sit at the top. */
export const RESOURCE_STATE_RANK: Record<ResourceState, number> = {
  'no-headroom': 0,
  duplicated: 1,
  idle: 2,
  unknown: 3,
  coordinated: 4,
};

function rank(state: string): number {
  return Object.hasOwn(RESOURCE_STATE_RANK, state) ? RESOURCE_STATE_RANK[state as ResourceState] : RESOURCE_STATE_RANK.unknown;
}

/** Stable order by state rank; unrecognised states rank like `unknown`. Returns a new array. */
export function orderResourceItems<T extends { id: string; state: string }>(items: readonly T[]): T[] {
  return items.map((item, index) => ({ item, index }))
    .sort((a, b) => rank(a.item.state) - rank(b.item.state) || a.index - b.index)
    .map(({ item }) => item);
}

export function noHeadroomCount(items: readonly { state: string }[]): number {
  return items.filter((item) => item.state === 'no-headroom').length;
}
