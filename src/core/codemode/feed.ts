/**
 * Read-only code mode feed (codemode.v1) behind GET /api/app/codemode and
 * `phm codemode status --json`: each family's compiled version, promotion
 * evidence, baseline and measured savings from the replay ledger.
 */
import { defaultRunsDir } from '../fleet/landed-closes-read.js';
import { BUILTIN_TEMPLATES } from './builtin.js';
import { isDemoted, readCompiled, readLedger, savings, type FamilySavings } from './store.js';
import type { FamilyBaseline } from './types.js';

export const CODEMODE_FEED_PATH = '/api/app/codemode';

export interface CodemodeFamilyRow {
  family: string;
  title: string;
  match: string;
  compiled: {
    version: number;
    status: 'promoted' | 'candidate';
    demoted: boolean;
    compiledAt: string;
    evidenceRuns: number;
    minRuns: number;
    baseline: FamilyBaseline;
  } | null;
  savings: FamilySavings | null;
}

export interface CodemodeFeedV1 {
  schema: 'codemode.v1';
  generatedAt: string;
  families: CodemodeFamilyRow[];
  totals: { replays: number; settled: number; wallSavedS: number; tokensSaved: number | null };
}

export function readCodemodeFeed(runs: string = defaultRunsDir(), now: Date = new Date()): CodemodeFeedV1 {
  const ledger = readLedger(runs);
  const sav = new Map(savings(ledger).map((s) => [s.family, s]));
  const families = BUILTIN_TEMPLATES.map((t): CodemodeFamilyRow => {
    const c = readCompiled(runs, t.family);
    return {
      family: t.family,
      title: t.title,
      match: t.match,
      compiled: c
        ? { version: c.version, status: c.status, demoted: isDemoted(c, ledger), compiledAt: c.compiledAt, evidenceRuns: c.evidence.runs, minRuns: c.evidence.minRuns, baseline: c.evidence.baseline }
        : null,
      savings: sav.get(t.family) ?? null,
    };
  });
  const all = [...sav.values()];
  const tok = all.filter((s) => s.tokensSaved !== null);
  return {
    schema: 'codemode.v1',
    generatedAt: now.toISOString(),
    families,
    totals: {
      replays: all.reduce((a, s) => a + s.replays, 0),
      settled: all.reduce((a, s) => a + s.noops, 0),
      wallSavedS: all.reduce((a, s) => a + s.wallSavedS, 0),
      tokensSaved: tok.length ? tok.reduce((a, s) => a + (s.tokensSaved ?? 0), 0) : null,
    },
  };
}
