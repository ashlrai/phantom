import { apiGet } from '../../data/client.js';
import type { QueryDef } from '../../data/queries.js';

/** Mirrors codemode.v1 from src/core/codemode/feed.ts; validated, never trusted. */
export interface CodemodeFamilyView {
  family: string;
  title: string;
  state: 'promoted' | 'candidate' | 'demoted' | 'not-compiled';
  version: number | null;
  evidenceRuns: number | null;
  minRuns: number | null;
  agentRuns: number | null;
  agentEmptyRuns: number | null;
  medianEmptyWallS: number | null;
  medianEmptyTokens: number | null;
  replays: number;
  settled: number;
  wallSavedS: number;
  tokensSaved: number | null;
}

export interface CodemodeView {
  generatedAt: string;
  families: CodemodeFamilyView[];
  replays: number;
  settled: number;
  wallSavedS: number;
  tokensSaved: number | null;
}

export const CODEMODE_PATH = '/api/app/codemode';

const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const n = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
const s = (v: unknown): string => (typeof v === 'string' ? v : '');

export function parseCodemode(raw: unknown): CodemodeView {
  const r = obj(raw);
  if (!r || r['schema'] !== 'codemode.v1' || !Array.isArray(r['families'])) throw new Error('codemode feed: unexpected payload');
  const families = (r['families'] as unknown[]).flatMap((f): CodemodeFamilyView[] => {
    const x = obj(f);
    if (!x || !s(x['family'])) return [];
    const c = obj(x['compiled']);
    const b = obj(c?.['baseline']);
    const sv = obj(x['savings']);
    const state: CodemodeFamilyView['state'] = !c ? 'not-compiled' : c['demoted'] === true ? 'demoted' : c['status'] === 'promoted' ? 'promoted' : 'candidate';
    return [{
      family: s(x['family']),
      title: s(x['title']),
      state,
      version: n(c?.['version']),
      evidenceRuns: n(c?.['evidenceRuns']),
      minRuns: n(c?.['minRuns']),
      agentRuns: n(b?.['runs']),
      agentEmptyRuns: n(b?.['emptyRuns']),
      medianEmptyWallS: n(b?.['medianEmptyWallS']),
      medianEmptyTokens: n(b?.['medianEmptyTokens']),
      replays: n(sv?.['replays']) ?? 0,
      settled: n(sv?.['noops']) ?? 0,
      wallSavedS: n(sv?.['wallSavedS']) ?? 0,
      tokensSaved: n(sv?.['tokensSaved']),
    }];
  });
  const t = obj(r['totals']);
  return {
    generatedAt: s(r['generatedAt']),
    families,
    replays: n(t?.['replays']) ?? 0,
    settled: n(t?.['settled']) ?? 0,
    wallSavedS: n(t?.['wallSavedS']) ?? 0,
    tokensSaved: n(t?.['tokensSaved']),
  };
}

export const codemodeQuery: QueryDef<CodemodeView> = {
  key: 'codemode',
  fetch: async (signal) => parseCodemode(await apiGet<unknown>(CODEMODE_PATH, signal)),
};
