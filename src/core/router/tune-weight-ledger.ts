/**
 * tune-weight-ledger.ts — read the router.weights.v1 proposal journal
 * into the weight table the tune-weights shadow policy ranks on.
 *
 * `phm router tune --apply` (src/core/router/tune.ts) appends deduplicated
 * router.weights.v1 rows to <runsDir>/metrics/router-weights.jsonl —
 * bounded per-(work_class, lane) weight multipliers vs the work-class
 * pool merge rate. Until this reader the journal's only consumer was
 * the writer's own dedupe scan: recorded proposals sat unconsumed.
 * syncRouteShadowEvaluations (shadow-request-sync.ts) now folds this
 * table into evaluateShadowPolicy's tune-weights policy, so each new
 * route.shadow-request.v1 row also records what the recorded proposals
 * would have picked — prospective matched evidence on real traffic,
 * the same observational channel class-failure-avoidance already uses.
 *
 * Honesty rules, same as every other journal reader:
 *  - Read-only. One bounded newest-bytes tail through readLedgerTail
 *    (ROUTER_WEIGHTS_LEDGER_LIMIT, the same bound the writer's dedupe
 *    read applies); nothing is written and no network is touched.
 *  - Contract rows only. A line counts as a proposal only under the
 *    writer's exact row shape — schema 'router.weights.v1', a null or
 *    non-empty-string work_class, a non-empty lane, a finite
 *    non-negative weight, a non-negative safe-integer evidence_n and a
 *    parseable updated_at. Anything less is skipped and counted
 *    malformed, never guessed.
 *  - Newest wins per (work_class, lane): the journal is append-only and
 *    chronological, so a later contract row replaces the earlier
 *    proposal for the same cell — the same newest-record rule every
 *    sibling fold applies.
 *  - Unclassified-pool rows (work_class null) never enter the table:
 *    a route request always derives a market work class
 *    (shadowRequestWorkClass), so a null-class proposal can never join
 *    one — keeping it would only inflate the usable-evidence count.
 *  - Unknown stays unknown: a missing, unreadable or non-file journal
 *    reports its state with an empty table; the caller decides whether
 *    absent proposals mean "no tune-weights evaluations" — they do.
 */
import { join } from 'node:path';

import {
  isLedgerRecord, readLedgerTail, resolveRouterRunsDir, type LedgerTailState,
} from './outcomes.js';
import { tuneWeightEvidenceKey } from './shadow-policy.js';
import {
  ROUTER_WEIGHTS_LEDGER_LIMIT,
  ROUTER_WEIGHTS_RELATIVE,
  ROUTER_WEIGHTS_SCHEMA,
} from './weights-journal.js';

export interface TuneWeightTableRead {
  state: LedgerTailState;
  path: string;
  /**
   * tuneWeightEvidenceKey(work_class, lane) -> newest recorded weight
   * multiplier. Only class-scoped rows (work_class non-null) appear —
   * the unclassified pool's proposals have no request-side class to join.
   */
  weights: ReadonlyMap<string, number>;
  /** Contract-valid proposal rows retained, class-scoped and unclassified alike (pre-dedupe). */
  proposals: number;
  /** Retained lines that failed JSON parse or the writer's row contract. */
  malformed: number;
  /** True when the bounded tail cut older rows — weights is then a lower-bound view. */
  truncated: boolean;
}

const empty = (state: LedgerTailState, path: string, truncated = false): TuneWeightTableRead =>
  ({ state, path, weights: new Map(), proposals: 0, malformed: 0, truncated });

/**
 * Fold the newest bounded tail of metrics/router-weights.jsonl into the
 * per-(work_class, lane) weight table. Pure-ish: one bounded read, no
 * writes; journal problems come back as state, never thrown.
 */
export async function readTuneWeightTable(runsDir?: string): Promise<TuneWeightTableRead> {
  const root = resolveRouterRunsDir(runsDir);
  const path = join(root, ROUTER_WEIGHTS_RELATIVE);
  const read = await readLedgerTail(path, ROUTER_WEIGHTS_LEDGER_LIMIT);
  if (read.state !== 'read') return empty(read.state, path);
  const weights = new Map<string, number>();
  let proposals = 0, malformed = 0;
  for (const line of read.text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    let value: unknown;
    try { value = JSON.parse(trimmed); } catch { malformed += 1; continue; }
    if (!isLedgerRecord(value)) { malformed += 1; continue; }
    const row = value;
    const workClass = row['work_class'];
    const lane = row['lane'];
    const weight = row['weight'];
    const evidenceN = row['evidence_n'];
    const updatedAt = row['updated_at'];
    if (row['schema'] !== ROUTER_WEIGHTS_SCHEMA ||
        (workClass !== null && (typeof workClass !== 'string' || workClass === '')) ||
        typeof lane !== 'string' || lane === '' ||
        typeof weight !== 'number' || !Number.isFinite(weight) || weight < 0 ||
        typeof evidenceN !== 'number' || !Number.isSafeInteger(evidenceN) || evidenceN < 0 ||
        typeof updatedAt !== 'string' || !Number.isFinite(Date.parse(updatedAt))) {
      malformed += 1;
      continue;
    }
    proposals += 1;
    // The unclassified pool's proposals can never join a request's
    // derived work class — counted above, kept out of the table.
    if (workClass === null) continue;
    weights.set(tuneWeightEvidenceKey(workClass, lane), weight);
  }
  return { state: 'read', path, weights, proposals, malformed, truncated: read.truncated };
}
