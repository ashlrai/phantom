/**
 * GET /api/verse/resources/models — every model each compute pool offers right now, what the fleet routes to,
 * per-model outcomes and spend-down pacing. Pure types, builder and guard (no node imports; the web bundle uses it).
 *
 * Sources (written on the main Mac by the dispatchd runtime, never by Phantom):
 *   state/model-catalog.json  — model_catalog.py, 6 h: per-pool model lists from each CLI/API (agy models, devin models,
 *                               codex debug models, cursor-agent models, grok models, oMLX, OpenAI /v1/models).
 *   state/model-routing.json  — model_router.py, 10 min: lane.tier -> model decisions, bounded trials of new models,
 *                               30-day per-model launches/merges, and needed-vs-actual burn per pool.
 */
export const MODEL_POOLS_PATH = '/api/verse/resources/models';
export const MODEL_POOLS_SCHEMA = 'phantom.model-pools/v1';

export type ModelTier = 'frontier' | 'work' | 'fast';

export interface ModelPoolModel {
  id: string;
  tier: ModelTier;
  launches: number;
  merged: number;
  mergeRate: number | null;
  medianWallS: number | null;
  isNew: boolean;
}

export interface ModelPoolRoute { key: string; model: string; action: string }

export interface ModelPoolPacing {
  usedPct: number | null;
  hoursToReset: number | null;
  neededPctPerH: number | null;
  actualPctPerH: number | null;
  projectedUnusedPct: number | null;
  usdRemaining: number | null;
  usdNeededPerH: number | null;
  verdict: string | null;
}

export interface ModelPoolRow {
  id: string;
  label: string;
  kind: 'pool' | 'proactive_agent';
  lanes: string[];
  limit: string | null;
  billing: string | null;
  modelCount: number;
  includedCount: number;
  tiers: Record<ModelTier, number>;
  newModels: string[];
  routed: ModelPoolRoute[];
  topModels: ModelPoolModel[];
  pacing: ModelPoolPacing | null;
  source: string | null;
}

export interface ModelPoolsView {
  schema: typeof MODEL_POOLS_SCHEMA;
  generatedAt: string;
  catalogAt: string | null;
  routingAt: string | null;
  trials: { key: string; model: string; incumbent: string }[];
  pools: ModelPoolRow[];
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : null);
const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const tierOf = (v: unknown): ModelTier => (v === 'frontier' || v === 'fast' ? v : 'work');

/** Builds the view from the two runtime files; either may be missing (null) and the view still renders what is known. */
export function buildModelPools(catalogRaw: unknown, routingRaw: unknown, nowMs = Date.now()): ModelPoolsView {
  const catalog = obj(catalogRaw);
  const routing = obj(routingRaw);
  const stats = obj(routing?.['stats']) ?? {};
  const decisions = obj(routing?.['decisions']) ?? {};
  const pacingRows = Array.isArray(routing?.['pacing']) ? (routing!['pacing'] as unknown[]).map(obj).filter((r): r is Obj => !!r) : [];
  const pools: ModelPoolRow[] = [];
  for (const raw of Array.isArray(catalog?.['pools']) ? (catalog!['pools'] as unknown[]) : []) {
    const p = obj(raw);
    const id = str(p?.['id']);
    if (!p || !id) continue;
    const lanes = Array.isArray(p['lanes']) ? (p['lanes'] as unknown[]).filter((l): l is string => typeof l === 'string') : [];
    const models = (Array.isArray(p['models']) ? (p['models'] as unknown[]) : []).map(obj).filter((m): m is Obj => !!m && !!str(m['id']));
    const tiers: Record<ModelTier, number> = { frontier: 0, work: 0, fast: 0 };
    let included = 0;
    const newModels: string[] = [];
    const top: ModelPoolModel[] = [];
    for (const m of models) {
      const mid = m['id'] as string;
      const tier = tierOf(m['tier']);
      tiers[tier] += 1;
      if (m['billing'] !== 'paid_per_token') included += 1;
      if (m['new'] === true) newModels.push(mid);
      let launches = 0, merged = 0, wall: number | null = null;
      for (const lane of lanes) {
        const s = obj(stats[lane + '|' + mid]);
        if (!s) continue;
        launches += num(s['launches']) ?? 0;
        merged += num(s['merged']) ?? 0;
        wall = wall ?? num(s['median_wall_s']);
      }
      if (launches > 0) top.push({ id: mid, tier, launches, merged, mergeRate: launches ? Math.round((merged / launches) * 1000) / 1000 : null, medianWallS: wall, isNew: m['new'] === true });
    }
    top.sort((a, b) => b.launches - a.launches);
    const routed: ModelPoolRoute[] = [];
    for (const [key, d] of Object.entries(decisions)) {
      const lane = key.split('.')[0] ?? key;
      const dd = obj(d);
      if (!dd || !lanes.includes(lane)) continue;
      const trial = obj(obj(routing?.['trials'])?.[key]);
      routed.push({ key, model: str(trial?.['model']) ?? str(dd['current']) ?? '?', action: str(dd['action']) ?? 'keep' });
    }
    routed.sort((a, b) => a.key.localeCompare(b.key));
    const pr = pacingRows.find((r) => r['pool'] === id) ?? null;
    pools.push({
      id, label: str(p['label']) ?? id, kind: p['kind'] === 'proactive_agent' ? 'proactive_agent' : 'pool', lanes,
      limit: str(p['limit']), billing: str(p['billing']), modelCount: models.length, includedCount: included, tiers, newModels,
      routed, topModels: top.slice(0, 6), source: str(p['source']),
      pacing: pr ? {
        usedPct: num(pr['used_pct']), hoursToReset: num(pr['hours_to_reset']), neededPctPerH: num(pr['needed_pct_per_h']),
        actualPctPerH: num(pr['actual_pct_per_h']), projectedUnusedPct: num(pr['projected_unused_pct']),
        usdRemaining: num(pr['usd_remaining']), usdNeededPerH: num(pr['usd_needed_per_h']), verdict: str(pr['verdict']),
      } : null,
    });
  }
  const trials = Object.entries(obj(routing?.['trials']) ?? {}).flatMap(([key, t]) => {
    const tt = obj(t);
    const model = str(tt?.['model']);
    const incumbent = str(tt?.['incumbent']);
    return model && incumbent ? [{ key, model, incumbent }] : [];
  });
  return {
    schema: MODEL_POOLS_SCHEMA, generatedAt: new Date(nowMs).toISOString(),
    catalogAt: str(catalog?.['generated_at']), routingAt: str(routing?.['generated_at']), trials, pools,
  };
}

/** Web-side guard: an unrecognised shape renders nothing rather than a guess. */
export function narrowModelPoolsView(raw: unknown): ModelPoolsView | null {
  const v = obj(raw);
  if (!v || v['schema'] !== MODEL_POOLS_SCHEMA || typeof v['generatedAt'] !== 'string' || !Array.isArray(v['pools']) || !Array.isArray(v['trials'])) return null;
  for (const p of v['pools'] as unknown[]) {
    const pp = obj(p);
    if (!pp || typeof pp['id'] !== 'string' || typeof pp['label'] !== 'string' || typeof pp['modelCount'] !== 'number'
      || !Array.isArray(pp['routed']) || !Array.isArray(pp['topModels']) || !Array.isArray(pp['newModels'])) return null;
  }
  return v as unknown as ModelPoolsView;
}

/** One-line pacing summary shared by the CLI and the Resources rows. */
export function pacingLine(p: ModelPoolPacing | null): string | null {
  if (!p) return null;
  if (p.usdRemaining !== null && p.usdNeededPerH !== null) return '$' + p.usdRemaining.toFixed(2) + ' left · needs $' + p.usdNeededPerH.toFixed(2) + '/h';
  if (p.neededPctPerH === null) return p.verdict;
  const actual = p.actualPctPerH === null ? 'no burn reading' : p.actualPctPerH.toFixed(2) + '%/h';
  const unused = p.projectedUnusedPct === null ? '' : ' · ' + Math.round(p.projectedUnusedPct) + '% would go unused';
  return 'needs ' + p.neededPctPerH.toFixed(2) + '%/h · actual ' + actual + unused;
}
