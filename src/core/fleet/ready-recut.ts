/**
 * ready-recut.ts — dispatchd's recut admission gate
 * (launch_precheck.RecutAdmission over queue/recut-loop.jsonl in
 * contrib/mac/dispatchd.py's launch fill).
 *
 * The recut loop publishes `RQ-PHX-RECUT<pr>L<k>` jobs for stale conflicting
 * PRs; each durable write lands one JSONL row in queue/recut-loop.jsonl
 * carrying the PR number, the immutable head SHA and (on pre-publication
 * reservations only) a leaseUntil fence. Before the duplicate-request
 * check, dispatchd folds that ledger into RecutAdmission and asks
 * `decide(job, repo)` per ready row — repo must be the literal `phantom`
 * column — with three outcomes:
 *
 *   - `recut-already-merged` (action `skip`): another identity sharing the
 *     row's (pr, headSha) key already has a `merged_jobs(JOBS)` receipt —
 *     the recut's work landed, so dispatchd drops the row before the market
 *     ranks it (`seen.add`, no `rest.append`) and records DONE-NOOP;
 *   - `recut-in-flight` (action `defer`): a different identity job holding
 *     the same key is still alive — dispatchd requeues the line every tick
 *     (`rest.append`) until the owner finishes, and a job never defers
 *     against itself (`owner != j`, like the duplicate-request check);
 *   - `recut-no-current-coverage` (action `ready`): no merged receipt and
 *     no live owner — the row proceeds untouched.
 *
 * Identity rules are dispatchd's verbatim: the ledger `id` must fullmatch
 * `RECUT<n>L<k>`, the row's `pr` must equal `<n>` as an int, `headSha` must
 * be 40 lowercase hex, `leaseUntil` must be absent, and `id` is at most 64
 * chars; a job id whose rows disagree on the key is dropped entirely
 * (ambiguous identity can never satisfy new work). `merged`/`owners` keep
 * only the last job id in sorted order per key, exactly like the Python
 * dict comprehension over `sorted(identities.items())`.
 *
 * The replay's evidence legs: `completed` is the same bounded jobs-ledger
 * tail the DONE-NOOP prediction folds (merged_jobs has no clock, but the
 * tail is the evidence window — an aged-out receipt reads unmodelled, the
 * same lower-bound caveat ready-terminal carries, including its
 * reconciler-projection blind spot). dispatchd's `alive` owner set is
 * process-scan state no runs-root file proves; the replay's modelled leg
 * is ACTIVE_LAUNCHES — the same ledger fold the sibling gates use — so a
 * recut alive only through the process scan, inside a live batch
 * (`bundle_member_of`/`recuts.launched`), or minted earlier in the same
 * tick stays unmodelled in the defer direction, while a stale unreleased
 * launch receipt can hold a defer dispatchd would release. The skip leg
 * needs no liveness at all. queue/recut-loop.jsonl is a runs-root read
 * like the other gate inputs, so the gate evaluates on any host with a
 * runs directory; batcher.parse_rows' fail-open read (missing, unreadable
 * or malformed lines) yields no identities and an empty verdict map —
 * never a guessed admission.
 */
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { parseReadyMarketRows } from './unfed-market.js';
import { foldTerminalLedger } from './ready-terminal.js';

/** The market reason code the replay records for a merged recut key. */
export const RECUT_ALREADY_MERGED = 'recut_already_merged';
/** The market reason code the replay records for a live recut owner. */
export const RECUT_IN_FLIGHT = 'recut_in_flight';

/** queue/recut-loop.jsonl is one small row per published recut; the writer
 * caps itself but the ledger is append-mostly, so keep the read generous. */
const RECUT_LOOP_MAX_BYTES = 8 * 1024 * 1024;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** launch_precheck's `RECUT([1-9][0-9]*)L[1-9][0-9]*` fullmatch. */
const RECUT_IDENT = /^RECUT([1-9][0-9]*)L[1-9][0-9]*$/;
/** launch_precheck's `re.fullmatch(r'[0-9a-f]{40}', head)` head check. */
const HEAD_SHA = /^[0-9a-f]{40}$/;

/**
 * Port of RecutAdmission's identity fold over batcher.parse_rows output:
 * job id (`RQ-PHX-<ident>`) -> key (`<pr>\0<headSha>`) for unambiguous
 * identities only. The Python dict keeps the first consistent key, turns
 * conflicting or malformed rows into None, and a None sticks — a later
 * well-formed row cannot resurrect an ambiguous identity.
 */
export function recutIdentities(loopText: string | null): ReadonlyMap<string, string> {
  const identities = new Map<string, string | null>();
  if (loopText === null) return new Map();
  for (const line of loopText.split('\n')) {
    if (!line.trim()) continue;
    let row: unknown;
    try { row = JSON.parse(line); } catch { continue; }
    if (!isRecord(row)) continue;
    const ident = row['id'];
    if (typeof ident !== 'string' || ident.length > 64) continue;
    const match = RECUT_IDENT.exec(ident);
    if (match === null) continue;
    const pr = row['pr'];
    const head = row['headSha'];
    const key = Number.isInteger(pr) && pr === Number(match[1])
        && typeof head === 'string' && HEAD_SHA.test(head)
        && !Object.hasOwn(row, 'leaseUntil')
      ? `${pr}\u0000${head}` : null;
    const job = `RQ-PHX-${ident}`;
    if (!identities.has(job) || identities.get(job) === key) identities.set(job, key);
    else identities.set(job, null);
  }
  const out = new Map<string, string>();
  for (const [job, key] of identities) {
    if (key !== null) out.set(job, key);
  }
  return out;
}

/** The filesystem seam a caller may substitute; defaults to local probes. */
export interface RecutReadIo {
  /** Bounded text read — null on missing, unreadable, non-file or oversized input. */
  readText?: (path: string, maxBytes: number) => Promise<string | null>;
}

export interface RecutReadOptions {
  io?: RecutReadIo;
}

async function probeReadText(path: string, maxBytes: number): Promise<string | null> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > maxBytes) return null;
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

/**
 * RecutAdmission.decide verdicts for the ready rows the market replay can
 * see: job id -> `recut_already_merged` | `recut_in_flight`, with only
 * gated jobs present. `jobsText` is the same bounded jobs-ledger tail the
 * sibling folds read — its merged_jobs leg has no clock — and
 * `activeAttempts` is dispatchd's ACTIVE_LAUNCHES fold, the replay's
 * modelled leg of the `alive` owner set (process-scan, batch-member and
 * same-tick owners stay unmodelled, so `recut_in_flight` is a lower bound
 * on dispatchd's defer set while a stale unreleased receipt can hold one
 * dispatchd would release — the same ledger-vs-process caveat the sibling
 * folds carry). Returns `undefined` without ready text; a missing or
 * oversized recut-loop.jsonl reads as dispatchd's own empty ledger
 * (parse_rows fail-open) and yields an empty map, never a guessed
 * admission.
 */
export async function readReadyRecuts(
  root: string,
  ready: string | null,
  routerQueue: string | null | undefined,
  jobsText: string | null,
  activeAttempts?: ReadonlySet<string> | null,
  options: RecutReadOptions = {},
): Promise<ReadonlyMap<string, string> | undefined> {
  if (ready === null) return undefined;
  const readText = options.io?.readText ?? probeReadText;
  const { rows } = parseReadyMarketRows(ready, routerQueue);
  // dispatchd's `seen` dedup keeps each job's first valid row — decide()
  // sees that row's repo cell.
  const firstRow = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    if (!firstRow.has(row.id)) firstRow.set(row.id, row);
  }
  const out = new Map<string, string>();
  if (firstRow.size === 0) return out;
  const identities = recutIdentities(
    await readText(join(root, 'queue', 'recut-loop.jsonl'), RECUT_LOOP_MAX_BYTES));
  if (identities.size === 0) return out;
  // Only phantom-column rows can carry a verdict; skip the ledger fold
  // entirely when no ready row can reach decide().
  const candidates = [...firstRow.entries()].filter(([, row]) => row.repoCell === 'phantom' && identities.has(row.id));
  if (candidates.length === 0) return out;
  const fold = jobsText === null ? null : foldTerminalLedger(jobsText, Number.NaN);
  // merged/owners keep the last job id in sorted order per key, like the
  // Python dict comprehension over sorted(identities.items()) — job ids
  // are unique so the sort is by job alone.
  const mergedByKey = new Map<string, string>();
  const ownersByKey = new Map<string, string>();
  const sorted = [...identities.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [job, key] of sorted) {
    if (fold !== null && (fold.repoJob.has(`phantom\u0001${job}`) || fold.anyJob.has(job))) {
      mergedByKey.set(key, job);
    }
    if (activeAttempts?.has(job) === true) ownersByKey.set(key, job);
  }
  for (const [job] of candidates) {
    const key = identities.get(job)!;
    if (mergedByKey.has(key)) {
      out.set(job, RECUT_ALREADY_MERGED);
      continue;
    }
    const owner = ownersByKey.get(key);
    if (owner !== undefined && owner !== job) out.set(job, RECUT_IN_FLIGHT);
  }
  return out;
}
