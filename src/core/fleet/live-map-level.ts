/** Browser-safe level order for live map node kinds; types only. */
import type { LiveMapNodeKind } from './live-map.js';

export const LIVE_MAP_LEVEL: Readonly<Record<LiveMapNodeKind, number>> = { leader: 0, lane: 1, job: 2, computer: 3, resource: 4, planner: 1 };
