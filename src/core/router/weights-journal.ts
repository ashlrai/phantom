/**
 * weights-journal.ts — the metrics/router-weights.jsonl proposal
 * journal's identity, shared by its writer and readers so the two can
 * never drift on what the journal is.
 *
 * `phm router tune --apply` (tune.ts) appends router.weights.v1 proposal
 * rows; tune-weight-ledger.ts folds the same journal into the
 * tune-weights shadow policy's evidence table, and shadow-request-sync
 * reaches it from the daemon loop — a path inside the Tier-1 authority
 * import closure. Keeping these three constants in a leaf module (no
 * imports beyond node:path) means the reader never has to import the
 * writer's 3k-line module to learn the journal's schema, path or read
 * bound, and tune.ts itself stays out of that closure.
 */
import { join } from 'node:path';

export const ROUTER_WEIGHTS_SCHEMA = 'router.weights.v1';
export const ROUTER_WEIGHTS_LEDGER_LIMIT = 4 * 1024 * 1024;
export const ROUTER_WEIGHTS_RELATIVE = join('metrics', 'router-weights.jsonl');
