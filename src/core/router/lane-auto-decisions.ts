import { FLEET_ENGINES } from '../fleet/fleet-types.js';
import { runsJournalPath, RUNS_JOURNAL_MAX_BYTES } from '../fleet/fleet-runtime-journal.js';
import {
  isLedgerRecord,
  nonNegativeSafeInt,
  parseJsonObjectLine,
  readLedgerTail,
  type LedgerTailRead,
  type LedgerTailState,
} from './outcomes.js';

// Bounded read of the resident fleet's lane-auto receipt stream: the
// `route.lane-auto.v1` autoModel receipts tick-hooks-live's afterDispatch
// attaches to each fleet.runtime dispatch row in
// ~/.ashlr/fleet/runtime/runs.jsonl (the writer rotates at
// RUNS_JOURNAL_MAX_BYTES keeping one .1 predecessor). Until this reader the
// journal's only explain-surface consumer was the runtime-journal backlog's
// recurring-adverse fold — `phm route explain` reported every other routing
// receipt (posture, typed decisions, shadow comparison, quality, pairing)
// while the scorer's own verdict stream stayed invisible. The rows carry
// the candidates, scores, sample counts and scored/threshold-fallback/held
// reason chooseLaneAuto (src/core/fleet/lane-auto-model.js) recorded when a
// lane's models.json entry resolved 'auto'. Nothing here routes, weights or
// applies anything.

export const LANE_AUTO_DIGEST_SCHEMA = 'route.lane-auto-decisions.v1' as const;
/**
 * Newest-bytes bound retained per journal file — the writer's own rotation
 * size, so the pair covers at most one full rotation window. `truncated`
 * marks a cut tail honestly.
 */
export const LANE_AUTO_JOURNAL_LIMIT = RUNS_JOURNAL_MAX_BYTES;
/** Config cells (lane × tier × via) reported, most receipts first. */
const MAX_CONFIGS = 32;
/** Candidate score rows carried on one config's newest receipt. */
const MAX_NEWEST_CANDIDATES = 16;
/** Candidate entries one receipt's validation scans — the sibling fold's bound; the count stays the array's own length. */
const MAX_CANDIDATE_SCAN = 128;
/** Receipt/model text bounds — the writer scrubs but never length-caps `via`/`model`. */
const MAX_VIA_CHARS = 96;
const MAX_MODEL_CHARS = 128;
const MAX_ITEM_CHARS = 200;
/** Producer bounds for the optional candidate metrics (cost figures stay finite non-negative). */
const MAX_METRIC = 1e12;

const AUTO_LANES: ReadonlySet<string> = new Set(FLEET_ENGINES);
const AUTO_TIERS: ReadonlySet<string> = new Set(['fast', 'mid', 'computer', 'work', 'frontier']);
const AUTO_REASONS: ReadonlySet<string> = new Set(['scored', 'threshold-fallback', 'held']);
/** `via` is a models.json key — `<lane>[.<tier>]` under lane-models.ts's LANE_RE/TIER_RE shapes. */
const SAFE_AUTO_VIA = /^[a-z][a-z0-9-]{0,62}(\.[a-z0-9][a-z0-9_-]{0,31})?$/;

export interface LaneAutoCandidateScore {
  model: string;
  samples: number;
  held_merge_rate: number | null;
  first_pass_ci_rate: number | null;
  usd_per_held_merge: number | null;
}

/** The newest valid receipt's recorded detail for one config cell. */
export interface LaneAutoNewest {
  at: string;
  reason: 'scored' | 'threshold-fallback' | 'held';
  /** The picked model on scored/fallback verdicts; null on held or an unnamed pick. */
  model: string | null;
  minimum_samples: number;
  /** Validated candidate score rows, capped at MAX_NEWEST_CANDIDATES in the receipt's own order. */
  candidates: LaneAutoCandidateScore[];
  /** Validated candidates beyond the emitted bound. */
  candidates_omitted: number;
}

export interface LaneAutoConfigCell {
  lane: string;
  tier: string;
  via: string;
  /** Valid autoModel receipts folded for this config in the retained window. */
  receipts: number;
  scored: number;
  threshold_fallback: number;
  held: number;
  newest: LaneAutoNewest | null;
}

export interface LaneAutoDecisionsDigest {
  schema: typeof LANE_AUTO_DIGEST_SCHEMA;
  /** Journal read state; anything but 'read' leaves every tally empty — unknown, never zeroed. */
  state: LedgerTailState;
  /** True when either retained file's tail was cut; tallies cover the newest bytes only. */
  truncated: boolean;
  /** The current-generation journal path the read anchored on. */
  path: string;
  /** Contract-valid dispatch rows seen across both tails. */
  dispatch_rows: number;
  /** Dispatch rows carrying a valid route.lane-auto.v1 receipt. */
  receipts: number;
  /** Non-blank lines that failed JSON parse, the dispatch contract, or receipt validation. */
  invalid_rows: number;
  /** Per-config cells, most receipts first. */
  configs: LaneAutoConfigCell[];
  /** Config cells beyond MAX_CONFIGS. */
  configs_omitted: number;
  /** ISO bounds of the receipt-carrying rows' recorded `at`; null when none recorded. */
  oldest_at: string | null;
  newest_at: string | null;
}

const boundedText = (value: unknown, max: number): string | null =>
  typeof value === 'string' && value.trim() !== '' && value.length <= max ? value.trim() : null;

const rateOrNull = (value: unknown): number | null | undefined => {
  if (value === null) return null;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1 ? value : undefined;
};

const metricOrNull = (value: unknown): number | null | undefined => {
  if (value === null) return null;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_METRIC ? value : undefined;
};

/** One candidates[] entry under the LaneAutoScore contract; undefined when malformed. */
function candidateFrom(raw: unknown): LaneAutoCandidateScore | undefined {
  if (!isLedgerRecord(raw)) return undefined;
  const model = boundedText(raw['model'], MAX_MODEL_CHARS);
  const samples = nonNegativeSafeInt(raw['samples']);
  if (model === null || samples === null) return undefined;
  const held = rateOrNull(raw['heldMergeRate']);
  const ci = rateOrNull(raw['firstPassCiRate']);
  const cost = metricOrNull(raw['usdPerHeldMerge']);
  if (held === undefined || ci === undefined || cost === undefined) return undefined;
  return { model, samples, held_merge_rate: held, first_pass_ci_rate: ci, usd_per_held_merge: cost };
}

/**
 * Validate one autoModel value against the route.lane-auto.v1 producer
 * contract — the same field gates the runtime-journal backlog applies:
 * closed lane/tier/reason vocabularies, the models.json-key `via` shape, a
 * positive finite minimumSamples, model null or bounded text, and a
 * candidates array. Returns the validated receipt or null; a malformed
 * receipt is corrupt evidence, never a partial pick.
 */
export function laneAutoReceiptFrom(raw: unknown): {
  lane: string;
  tier: string;
  via: string;
  model: string | null;
  reason: 'scored' | 'threshold-fallback' | 'held';
  minimum_samples: number;
  candidates: LaneAutoCandidateScore[];
} | null {
  if (!isLedgerRecord(raw) || raw['schema'] !== 'route.lane-auto.v1') return null;
  const lane = raw['lane'];
  const tier = raw['tier'];
  const via = raw['via'];
  const reason = raw['reason'];
  if (typeof lane !== 'string' || !AUTO_LANES.has(lane)) return null;
  if (typeof tier !== 'string' || !AUTO_TIERS.has(tier)) return null;
  if (typeof via !== 'string' || via.length > MAX_VIA_CHARS || !SAFE_AUTO_VIA.test(via)) return null;
  if (typeof reason !== 'string' || !AUTO_REASONS.has(reason)) return null;
  const minimumSamples = raw['minimumSamples'];
  if (typeof minimumSamples !== 'number' || !Number.isFinite(minimumSamples) || minimumSamples <= 0) return null;
  // Same model semantics as the backlog's parseAutoReceipt: the picked model
  // is null unless the receipt recorded a non-empty bounded string.
  const modelRaw = raw['model'];
  const model = typeof modelRaw === 'string' && modelRaw.trim() !== '' ? boundedText(modelRaw, MAX_MODEL_CHARS) : null;
  const candidates = raw['candidates'];
  if (!Array.isArray(candidates)) return null;
  const validated: LaneAutoCandidateScore[] = [];
  for (const entry of candidates.slice(0, MAX_CANDIDATE_SCAN)) {
    const candidate = candidateFrom(entry);
    if (candidate !== undefined) validated.push(candidate);
  }
  return {
    lane, tier, via,
    model,
    reason: reason as 'scored' | 'threshold-fallback' | 'held',
    minimum_samples: minimumSamples,
    candidates: validated,
  };
}

/** The dispatch-row contract fields the fold needs; null for anything else. */
function dispatchRowFrom(raw: unknown): { at: string; atMs: number } | null {
  if (!isLedgerRecord(raw) || raw['v'] !== 1 || raw['type'] !== 'dispatch') return null;
  const at = raw['at'];
  if (typeof at !== 'string' || at.length > 64) return null;
  const atMs = Date.parse(at);
  if (!Number.isFinite(atMs)) return null;
  const itemId = raw['itemId'];
  if (typeof itemId !== 'string' || itemId.trim() === '' || itemId.length > MAX_ITEM_CHARS) return null;
  if (typeof raw['dispatched'] !== 'boolean') return null;
  return { at: at.trim(), atMs };
}

const emptyDigest = (state: LedgerTailState, path: string, truncated = false): LaneAutoDecisionsDigest => ({
  schema: LANE_AUTO_DIGEST_SCHEMA,
  state,
  truncated,
  path,
  dispatch_rows: 0,
  receipts: 0,
  invalid_rows: 0,
  configs: [],
  configs_omitted: 0,
  oldest_at: null,
  newest_at: null,
});

const configKey = (lane: string, tier: string, via: string): string => `${lane}${tier}${via}`;

/**
 * Pure: fold journal texts — the rotated predecessor first, then the
 * current generation, oldest first — into the per-config receipt digest.
 * `landing` rows are the journal's other record kind: real rows, just not
 * dispatch evidence, so they are skipped rather than counted malformed.
 * Dispatch rows count under the writer's contract (v:1, type 'dispatch',
 * parseable `at`, item id, dispatched boolean); rows failing it, non-JSON
 * lines and receipts failing the route.lane-auto.v1 contract all count as
 * invalid_rows — counted, never partially trusted. A dispatch row without
 * an autoModel field is the common case (the lane resolved a concrete
 * model) and contributes its dispatch_rows count only. The newest receipt
 * per config is the last valid one in journal order — appends are
 * chronological, so fold order is record order.
 */
export function foldLaneAutoDecisions(
  texts: readonly string[],
  path: string,
  truncated: boolean,
): LaneAutoDecisionsDigest {
  const digest = emptyDigest('read', path, truncated);
  const cells = new Map<string, LaneAutoConfigCell>();
  let oldestMs: number | null = null;
  let newestMs: number | null = null;
  for (const text of texts) {
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (trimmed === '') continue;
      const parsed = parseJsonObjectLine(trimmed);
      if (parsed === null) { digest.invalid_rows += 1; continue; }
      if (parsed['type'] === 'landing') continue;
      const row = dispatchRowFrom(parsed);
      if (row === null) { digest.invalid_rows += 1; continue; }
      digest.dispatch_rows += 1;
      if (!('autoModel' in parsed)) continue;
      const receipt = laneAutoReceiptFrom(parsed['autoModel']);
      if (receipt === null) { digest.invalid_rows += 1; continue; }
      digest.receipts += 1;
      oldestMs = oldestMs === null ? row.atMs : Math.min(oldestMs, row.atMs);
      newestMs = newestMs === null ? row.atMs : Math.max(newestMs, row.atMs);
      const key = configKey(receipt.lane, receipt.tier, receipt.via);
      let cell = cells.get(key);
      if (cell === undefined) {
        cell = { lane: receipt.lane, tier: receipt.tier, via: receipt.via, receipts: 0, scored: 0, threshold_fallback: 0, held: 0, newest: null };
        cells.set(key, cell);
      }
      cell.receipts += 1;
      if (receipt.reason === 'scored') cell.scored += 1;
      else if (receipt.reason === 'threshold-fallback') cell.threshold_fallback += 1;
      else cell.held += 1;
      // Journal order is record order: the last valid receipt per config is its newest.
      cell.newest = {
        at: new Date(row.atMs).toISOString(),
        reason: receipt.reason,
        model: receipt.model,
        minimum_samples: receipt.minimum_samples,
        candidates: receipt.candidates.slice(0, MAX_NEWEST_CANDIDATES),
        candidates_omitted: Math.max(0, receipt.candidates.length - MAX_NEWEST_CANDIDATES),
      };
    }
  }
  digest.oldest_at = oldestMs === null ? null : new Date(oldestMs).toISOString();
  digest.newest_at = newestMs === null ? null : new Date(newestMs).toISOString();
  const ranked = [...cells.values()].sort((a, b) =>
    b.receipts - a.receipts || a.lane.localeCompare(b.lane) || a.tier.localeCompare(b.tier) || a.via.localeCompare(b.via));
  digest.configs_omitted = Math.max(0, ranked.length - MAX_CONFIGS);
  digest.configs = ranked.slice(0, MAX_CONFIGS);
  return digest;
}

/** Combine the two tails' read states: any successful read is 'read'; else the worst refusal wins. */
function combinedState(current: LedgerTailRead, previous: LedgerTailRead): LedgerTailState {
  if (current.state === 'read' || previous.state === 'read') return 'read';
  if (current.state === 'unreadable' || previous.state === 'unreadable') return 'unreadable';
  if (current.state === 'not-file' || previous.state === 'not-file') return 'not-file';
  return 'missing';
}

export interface LaneAutoDecisionsOptions {
  /** Journal override (default: runsJournalPath(), the writer's own ~/.ashlr/fleet/runtime/runs.jsonl). */
  journalPath?: string;
  /** Per-file newest-bytes bound (default LANE_AUTO_JOURNAL_LIMIT). */
  limit?: number;
}

/**
 * Read the runtime dispatch journal's current and rotated-predecessor tails
 * and fold them into the lane-auto digest. The writer rotates at
 * RUNS_JOURNAL_MAX_BYTES keeping one .1 predecessor; both tails fold oldest
 * first so the retained window reaches back across a rotation. A missing
 * journal is state 'missing' — an absent append-only journal means no
 * recorded lane-auto verdicts, not an error; 'unreadable'/'not-file' mean
 * evidence exists but cannot be trusted. Never throws on file content —
 * degraded input is a state, not an exception.
 */
export async function readLaneAutoDecisions(opts: LaneAutoDecisionsOptions = {}): Promise<LaneAutoDecisionsDigest> {
  const journalPath = opts.journalPath ?? runsJournalPath();
  const limit = opts.limit ?? LANE_AUTO_JOURNAL_LIMIT;
  const previousPath = journalPath.replace(/\.jsonl$/, '.1.jsonl');
  try {
    const [current, previous] = await Promise.all([
      readLedgerTail(journalPath, limit),
      previousPath === journalPath
        ? Promise.resolve<LedgerTailRead>({ state: 'missing' })
        : readLedgerTail(previousPath, limit),
    ]);
    const state = combinedState(current, previous);
    if (state !== 'read') return emptyDigest(state, journalPath);
    const texts: string[] = [];
    let truncated = false;
    if (previous.state === 'read') { texts.push(previous.text); truncated = previous.truncated; }
    if (current.state === 'read') { texts.push(current.text); truncated = truncated || current.truncated; }
    return foldLaneAutoDecisions(texts, journalPath, truncated);
  } catch {
    return emptyDigest('unreadable', journalPath);
  }
}
