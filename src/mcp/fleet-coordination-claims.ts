import {
  parseCoordinationClaimsFilters, readCoordinationClaims,
  type CoordinationClaimsFilterInput, type CoordinationClaimsFilters,
} from '../core/fleet/coordination-claims-view.js';

const FILTER_KEYS = ['id', 'claim', 'repo', 'agent', 'since', 'before', 'contains'] as const;
const CLAIMS_KEYS: ReadonlySet<string> = new Set(FILTER_KEYS);

export function parseFleetCoordinationClaimsArgs(args: Record<string, unknown>, now: number): CoordinationClaimsFilters | null {
  if (Object.keys(args).some(key => !CLAIMS_KEYS.has(key))) return null;
  const input: CoordinationClaimsFilterInput = {};
  for (const key of FILTER_KEYS) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== 'string') return null;
    input[key] = value;
  }
  const parsed = parseCoordinationClaimsFilters(input, now);
  return parsed.ok ? parsed.filters : null;
}

export { readCoordinationClaims as readFleetCoordinationClaims };
