/**
 * GET /api/verse/resources/providers — the Resources sidebar, grouped by
 * provider, one row per distinct resource kind (a subscription window, an API
 * key connection, a promo credit grant, an agent). Types only, no I/O, so the
 * web UI imports them without pulling in a file reader.
 *
 * Freshness travels as data, not as a verdict: each row carries the reading's
 * own time (`observedAt`) and the instant it stops being current
 * (`staleAfter`, derived from the SOURCE's cadence). The client re-evaluates
 * against its own clock, so a page left open turns a row stale on time and a
 * freshly written source never shows stale.
 */

export const PROVIDER_RESOURCES_PATH = '/api/verse/resources/providers';
export const PROVIDER_RESOURCES_SCHEMA = 'provider-resources.v1';

/** live: inside its cadence; stale: a reading exists but is past it; awaiting: no reading has ever arrived. */
export type ResourceFreshness = 'live' | 'stale' | 'awaiting';

export type ProviderGroupId = 'openai' | 'anthropic' | 'google' | 'cognition' | 'xai' | 'zai' | 'local' | 'agents';

export interface ResourceMeter {
  unit: 'percent' | 'usd';
  /** 0–100, how much is left. */
  leftPercent: number;
  /** usd only: dollars left and the grant/limit. */
  remaining: number | null;
  limit: number | null;
}

export interface ResourceStatus {
  connected: boolean;
  /** null = never checked (no sanctioned check exists). */
  verified: boolean | null;
  running: boolean;
  /** Active jobs on the lane right now, when known. */
  activeJobs: number | null;
}

export interface ProviderResourceRow {
  /** Stable across reads, e.g. `openai:codex-cli`. */
  id: string;
  /** Brand registry id for the mark (BrandMark). */
  brand: string;
  title: string;
  /** What kind of resource this is, in words: "ChatGPT plan · weekly". */
  subtitle: string;
  /** meter: a bar; status: connected/verified/running, no bar (no limit exists); shared: draws on another row's limit. */
  kind: 'meter' | 'status' | 'shared';
  meter: ResourceMeter | null;
  status: ResourceStatus | null;
  /** For kind 'shared': the row id whose limit this draws on. */
  sharesWith: string | null;
  resetsAt: string | null;
  expiresAt: string | null;
  observedAt: string | null;
  staleAfter: string | null;
  freshness: ResourceFreshness;
  /** One calm sentence for the tooltip; never a raw error. */
  note: string | null;
  /** Where the reading comes from, for the tooltip. */
  source: string | null;
  /**
   * A dollar budget the owner set for this resource (Claude Duet: about $500 a
   * week). `spentUsd` is null whenever no source meters the spend; the row
   * then shows the budget in words beside the shared limit's meter, never an
   * invented number. Absent on rows without a budget and from older servers.
   */
  budget?: { weeklyUsd: number; spentUsd: number | null; resetsAt: string | null } | null;
  /**
   * The measured burn of this row's window, in percent of the limit per hour,
   * from the resource-live history (at least fifteen minutes of contiguous
   * readings in the same reset window). Present only when that history's
   * window is this row's window; the client turns it into a pace against its
   * own clock and drops it after `staleAfter`. Absent = pace unknown.
   */
  pace?: ResourcePace | null;
  /**
   * A short rolling cap inside the weekly allowance (Claude Duet's 24-hour
   * cap). Absent when the source reports none.
   */
  cap?: ResourceCap | null;
}

export interface ResourcePace {
  pctPerHour: number;
  /** First and last readings the measured rate spans. */
  measuredFrom: string;
  measuredTo: string;
  /** After this the rate describes another moment and the pace is unknown. */
  staleAfter: string;
}

export interface ResourceCap {
  label: string;
  usedUsd: number;
  limitUsd: number;
  resetsAt: string | null;
}

export interface ProviderResourceGroup {
  id: ProviderGroupId;
  label: string;
  brand: string;
  rows: ProviderResourceRow[];
}

export type ProviderSourceState = 'ok' | 'missing' | 'invalid';

export interface ProviderResourcesSource {
  state: ProviderSourceState;
  generatedAt: string | null;
  cadenceS: number | null;
}

export interface ProviderResourcesView {
  schema: typeof PROVIDER_RESOURCES_SCHEMA;
  generatedAt: string;
  sources: {
    poolUsage: ProviderResourcesSource;
    poolsBalance: ProviderResourcesSource;
    resourcePool: ProviderResourcesSource;
  };
  providers: ProviderResourceGroup[];
}

const FRESHNESS = new Set<ResourceFreshness>(['live', 'stale', 'awaiting']);
const KINDS = new Set(['meter', 'status', 'shared']);

const isoOrNull = (value: unknown): boolean => value === null || (typeof value === 'string' && Number.isFinite(Date.parse(value)));
const finiteOrNull = (value: unknown): boolean => value === null || (typeof value === 'number' && Number.isFinite(value));

function isRow(value: unknown): value is ProviderResourceRow {
  if (!value || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  if (typeof row['id'] !== 'string' || typeof row['brand'] !== 'string' || typeof row['title'] !== 'string'
    || typeof row['subtitle'] !== 'string' || !KINDS.has(row['kind'] as string)
    || !FRESHNESS.has(row['freshness'] as ResourceFreshness)) return false;
  if (!['resetsAt', 'expiresAt', 'observedAt', 'staleAfter'].every(key => isoOrNull(row[key]))) return false;
  if (!(row['note'] === null || typeof row['note'] === 'string') || !(row['source'] === null || typeof row['source'] === 'string')) return false;
  if (!(row['sharesWith'] === null || typeof row['sharesWith'] === 'string')) return false;
  const meter = row['meter'] as Record<string, unknown> | null;
  if (meter !== null && (typeof meter !== 'object' || !['percent', 'usd'].includes(meter['unit'] as string)
    || typeof meter['leftPercent'] !== 'number' || !Number.isFinite(meter['leftPercent'])
    || !finiteOrNull(meter['remaining']) || !finiteOrNull(meter['limit']))) return false;
  const status = row['status'] as Record<string, unknown> | null;
  if (status !== null && (typeof status !== 'object' || typeof status['connected'] !== 'boolean'
    || !(status['verified'] === null || typeof status['verified'] === 'boolean')
    || typeof status['running'] !== 'boolean' || !finiteOrNull(status['activeJobs']))) return false;
  const budget = row['budget'] as Record<string, unknown> | null | undefined;
  if (budget !== undefined && budget !== null && (typeof budget !== 'object' || typeof budget['weeklyUsd'] !== 'number'
    || !Number.isFinite(budget['weeklyUsd']) || !finiteOrNull(budget['spentUsd']) || !isoOrNull(budget['resetsAt']))) return false;
  const pace = row['pace'] as Record<string, unknown> | null | undefined;
  if (pace !== undefined && pace !== null && (typeof pace !== 'object' || typeof pace['pctPerHour'] !== 'number'
    || !Number.isFinite(pace['pctPerHour']) || pace['pctPerHour'] < 0
    || !['measuredFrom', 'measuredTo', 'staleAfter'].every(key => typeof pace[key] === 'string' && isoOrNull(pace[key])))) return false;
  const cap = row['cap'] as Record<string, unknown> | null | undefined;
  if (cap !== undefined && cap !== null && (typeof cap !== 'object' || typeof cap['label'] !== 'string'
    || typeof cap['usedUsd'] !== 'number' || !Number.isFinite(cap['usedUsd']) || cap['usedUsd'] < 0
    || typeof cap['limitUsd'] !== 'number' || !Number.isFinite(cap['limitUsd']) || cap['limitUsd'] <= 0
    || !isoOrNull(cap['resetsAt']))) return false;
  return true;
}

/** Web-side guard: an unrecognised shape renders nothing rather than a guess. */
export function narrowProviderResourcesView(raw: unknown): ProviderResourcesView | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const view = raw as Record<string, unknown>;
  if (view['schema'] !== PROVIDER_RESOURCES_SCHEMA || typeof view['generatedAt'] !== 'string') return null;
  if (!Array.isArray(view['providers'])) return null;
  for (const group of view['providers'] as unknown[]) {
    if (!group || typeof group !== 'object') return null;
    const g = group as Record<string, unknown>;
    if (typeof g['id'] !== 'string' || typeof g['label'] !== 'string' || typeof g['brand'] !== 'string' || !Array.isArray(g['rows'])) return null;
    if (!(g['rows'] as unknown[]).every(isRow)) return null;
  }
  return raw as unknown as ProviderResourcesView;
}
