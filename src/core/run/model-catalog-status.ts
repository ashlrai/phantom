/**
 * model-catalog-status.ts — read model over the applied router catalog state.
 *
 * The generated `model-catalog-data.ts` records, alongside MODEL_MODE_TIERS:
 *   - MODEL_CATALOG_UNASSIGNED: discovered models no pattern assigns a tier to
 *     (modelModeTier returns null and they route nowhere);
 *   - MODEL_CATALOG_UNSEEN: catalog models every owning source confirmed
 *     missing, each marked with its first confirmed-miss ISO timestamp.
 *
 * Until now nothing consumed those exports outside the refresh writer, so the
 * applied catalog's unseen/unassigned state — what routing actually sees
 * between weekly refreshes — was invisible. This fold is the first reader:
 * pure, no I/O.
 *
 * The deprecation/proposed-removal horizons mirror diffCatalog's older(30)/
 * older(90) in src/core/routing/catalog-refresh.ts (kept in sync by hand; that
 * module is Tier-1 and intentionally not edited here). A row's horizon fields
 * are the instants the recorded mark crosses each horizon; a refresh reports
 * the model under deprecations/proposedRemovals only when that refresh still
 * confirms the miss with every owning source ok.
 */

import {
  MODEL_CATALOG_UNASSIGNED,
  MODEL_CATALOG_UNSEEN,
  MODEL_MODE_TIERS,
} from './model-catalog-data.js';
import type { ModelModeTier } from './model-mode-data.js';

export const MODEL_CATALOG_STATUS_SCHEMA = 'router.catalog-status.v1' as const;

/** Mirrors diffCatalog's older(days) horizons in routing/catalog-refresh.ts. */
const DEPRECATION_DAYS = 30;
const PROPOSED_REMOVAL_DAYS = 90;
const DAY_MS = 86_400_000;

export interface CatalogStatusInput {
  tiers: Readonly<Record<string, ModelModeTier>>;
  unassigned: readonly string[];
  unseen: Readonly<Record<string, string>>;
}

export type CatalogStatusIssue =
  | 'unseen-not-in-catalog'
  | 'unassigned-also-tiered'
  | 'duplicate-unassigned';

export interface CatalogStatusUnseenRow {
  model: string;
  /** The recorded first-confirmed-miss timestamp, verbatim. */
  unseenSince: string;
  /** Days since the recorded mark; null when unseenSince does not parse. */
  ageDays: number | null;
  /** The mode tier this catalog snapshot assigns the id (same engine:tag rule as modelModeTier); null = no tier. */
  tier: ModelModeTier | null;
  /** Direct member of the applied tier map or unassigned list. */
  catalogued: boolean;
  /** Listed in MODEL_CATALOG_UNASSIGNED. */
  unassigned: boolean;
  /** Instant the mark crosses the 30-day deprecation horizon; null when unseenSince does not parse. */
  deprecationAt: string | null;
  /** Instant the mark crosses the 90-day proposed-removal horizon; null when unseenSince does not parse. */
  proposedRemovalAt: string | null;
}

export interface CatalogStatusInconsistency {
  model: string;
  issue: CatalogStatusIssue;
}

export interface ModelCatalogStatus {
  schema: typeof MODEL_CATALOG_STATUS_SCHEMA;
  generatedAt: string;
  catalog: {
    /** Models carrying a mode tier. */
    tiered: number;
    byTier: Record<ModelModeTier, number>;
    /** Count of unassignedModels. */
    unassigned: number;
  };
  unseen: CatalogStatusUnseenRow[];
  /** Discovered models no pattern tiers, recorded verbatim (sorted). */
  unassignedModels: string[];
  inconsistencies: CatalogStatusInconsistency[];
}

export function catalogStatus(
  data: CatalogStatusInput = {
    tiers: MODEL_MODE_TIERS,
    unassigned: MODEL_CATALOG_UNASSIGNED,
    unseen: MODEL_CATALOG_UNSEEN,
  },
  now: Date = new Date(),
): ModelCatalogStatus {
  const tieredModels = new Set(Object.keys(data.tiers));
  const unassignedSet = new Set(data.unassigned);
  const catalogued = (model: string) => tieredModels.has(model) || unassignedSet.has(model);
  // Same lookup rule as modelModeTier, over the snapshot's own tier map.
  const tierOf = (model: string): ModelModeTier | null => {
    if (Object.hasOwn(data.tiers, model)) return data.tiers[model]!;
    const tag = model.slice(model.indexOf(':') + 1);
    return Object.hasOwn(data.tiers, tag) ? data.tiers[tag]! : null;
  };

  const byTier: Record<ModelModeTier, number> = { lite: 0, normal: 0, ultra: 0 };
  for (const tier of Object.values(data.tiers)) byTier[tier] += 1;

  const unassignedModels = [...data.unassigned].sort();
  const inconsistencies: CatalogStatusInconsistency[] = [];
  const duplicateSeen = new Set<string>();
  for (const model of data.unassigned) {
    if (duplicateSeen.has(model)) inconsistencies.push({ model, issue: 'duplicate-unassigned' });
    duplicateSeen.add(model);
  }
  for (const model of unassignedSet) {
    if (tieredModels.has(model)) inconsistencies.push({ model, issue: 'unassigned-also-tiered' });
  }

  const nowMs = now.getTime();
  const unseen = Object.keys(data.unseen)
    .sort((a, b) => a.localeCompare(b))
    .map((model): CatalogStatusUnseenRow => {
      const unseenSince = data.unseen[model]!;
      const sinceMs = Date.parse(unseenSince);
      const parsed = !Number.isNaN(sinceMs);
      if (!catalogued(model)) inconsistencies.push({ model, issue: 'unseen-not-in-catalog' });
      return {
        model,
        unseenSince,
        ageDays: parsed ? Math.round(((nowMs - sinceMs) / DAY_MS) * 10) / 10 : null,
        tier: tierOf(model),
        catalogued: catalogued(model),
        unassigned: unassignedSet.has(model),
        deprecationAt: parsed ? new Date(sinceMs + DEPRECATION_DAYS * DAY_MS).toISOString() : null,
        proposedRemovalAt: parsed ? new Date(sinceMs + PROPOSED_REMOVAL_DAYS * DAY_MS).toISOString() : null,
      };
    });
  inconsistencies.sort((a, b) =>
    a.model === b.model ? a.issue.localeCompare(b.issue) : a.model.localeCompare(b.model));

  return {
    schema: MODEL_CATALOG_STATUS_SCHEMA,
    generatedAt: now.toISOString(),
    catalog: { tiered: tieredModels.size, byTier, unassigned: unassignedModels.length },
    unseen,
    unassignedModels,
    inconsistencies,
  };
}

export function catalogStatusText(status: ModelCatalogStatus): string {
  const lines = [
    `catalog status: ${status.catalog.tiered} tiered (${status.catalog.byTier.lite} lite, ${status.catalog.byTier.normal} normal, ${status.catalog.byTier.ultra} ultra), ${status.catalog.unassigned} unassigned, ${status.unseen.length} unseen, ${status.inconsistencies.length} inconsistencies`,
  ];
  for (const row of status.unseen) {
    lines.push(
      `unseen model=${row.model} since=${row.unseenSince} age_days=${row.ageDays ?? 'unknown'} tier=${row.tier ?? 'none'} catalogued=${row.catalogued} unassigned=${row.unassigned} deprecation_at=${row.deprecationAt ?? 'unknown'} proposed_removal_at=${row.proposedRemovalAt ?? 'unknown'}`,
    );
  }
  for (const model of status.unassignedModels) lines.push(`unassigned model=${model}`);
  for (const issue of status.inconsistencies) lines.push(`inconsistency model=${issue.model} issue=${issue.issue}`);
  return lines.join('\n');
}
