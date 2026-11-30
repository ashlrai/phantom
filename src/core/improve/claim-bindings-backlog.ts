/**
 * Claim → Slack-thread bindings store health → self-improvement backlog
 * items.
 *
 * `claim-thread-bindings.jsonl` under the fleet runs root
 * ($ASHLR_RUNS_DIR when set, else ~/.ashlr-runs — claimNoticeDir's own
 * resolution in src/core/fleet/claim-notice-send.ts) is the durable map
 * `runClaimNoticePass` reads to decide where ASSIGNED / RELEASED /
 * BLOCKED / VERIFIED notices go: one {v: 1, claimId, repo, threadKey,
 * pr?, head?, at} row per bind or rebind, appended by
 * appendClaimThreadBinding (src/core/fleet/claim-thread-binding-write.ts)
 * from the claim path (fleet-coordination-mutate-api), `phm fleet
 * claim-bind` and `phm fleet coordination claim --thread`.
 *
 * The store is append-only with no reaper and no compaction — unlike
 * its sibling claim-notice-sent.jsonl, which trims itself to
 * CLAIM_NOTICE_SENT_MAX_KEYS on every append. Rows for ended claims
 * are never retired and every head rebind appends another row, so the
 * file only grows. Two hard bounds decide whether the channel works at
 * all, and both fail closed:
 *
 *  - Bytes: readClaimThreadBindingsState reads through
 *    readPrivateFileCapped at BINDINGS_MAX_BYTES (4 MiB). A file over
 *    the cap reads `truncated` and the reader returns null — EVERY
 *    claim-notice pass then halts 'bindings-unavailable' and no
 *    thread hears anything until the file is repaired by hand.
 *    appendClaimThreadBinding refuses writes that would cross the
 *    same cap ('bindings-over-budget'), so the wedge is silent: the
 *    API caller gets a 503, nothing is journaled.
 *  - Pairs: the reader returns null once distinct claimId+repo pairs
 *    pass SNAPSHOT_MAX_ROWS (5000). The writer refuses NEW pairs at
 *    the same bound ('bindings-at-capacity') but keeps appending
 *    rebinds for known pairs — new claims can then never bind, and
 *    the planner drops their notices as ordinary unbound work.
 *  - Rows: ANY nonblank line that fails the v1 row contract — a torn
 *    tail from a crashed append, a hand edit, schema drift — makes
 *    the reader return null for the whole file. One bad line mutes
 *    every binding until repair; the writer's own pair census
 *    tolerates the same line, so binds keep "succeeding" against a
 *    store the reader already distrusts.
 *
 * Until now the file's only readers were the notice pass itself
 * (readClaimThreadBindingsState inside claimNoticeFileDeps) and the
 * point-in-time surfaces built on it — claim-notice-view,
 * fleet-slack-trace, the web claim-notices query. Its growth had no
 * watcher: a store months away from the byte cap, or one already
 * wedged by a single torn row, looked identical to a healthy one
 * until the passes started halting — and even then the halt cells in
 * the Slack outbound journal name only 'bindings-unavailable', never
 * which bound or which row broke it. claimBindingsBacklogItems
 * carries the store's own measured state into discoverBacklog, so
 * `phm improve discover` and the scheduler's autoDiscover queue the
 * pressure BEFORE the mute and the cause AT it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The file is read once through readPrivateFileCapped's
 *    bounded no-follow read at the reader's own byte bound; nothing
 *    is written, compacted or repaired, and no board, ledger or
 *    network is touched. Row parsing mirrors
 *    readClaimThreadBindingsState's contract exactly — v1 rows with
 *    bounded claimId/repo/threadKey and optional pr/head — so the
 *    trust verdict this fold reports is the verdict the notice pass
 *    will reach on its next read.
 *  - Missing is clean, present-but-untrusted is work. An absent or
 *    empty file is a verified-empty store (nothing was ever bound —
 *    or the feature is unused here) and yields no items. A file that
 *    exists but cannot be trusted — over the byte cap, over the pair
 *    bound, carrying any invalid row, or present yet unreadable
 *    (not a regular file, symlink, custody) — yields the
 *    store-untrusted item with every detected cause named, because
 *    the reader's null already halts every pass.
 *  - Utilization is measured, never guessed. bytes is the file's real
 *    stat size even when the capped read truncated; pairs counts
 *    distinct claimId+repo keys across fully-valid rows exactly the
 *    way the reader's Map does. A capacity item emits only while a
 *    measured ratio sits at or above
 *    CLAIM_BINDINGS_CAPACITY_WARN_RATIO of its bound — the hard caps
 *    fail closed with no warning, so the fold warns inside the last
 *    quarter. Counts quote recorded values; under an oversize read
 *    the row census covers only the retained prefix and the prompt
 *    says so.
 *  - The `at` field is context, not contract. The writer stamps epoch
 *    ms on every row but the reader never validates it, so bind-age
 *    stats count only rows whose `at` is a safe non-negative integer
 *    and report the rest as undated — never invented timestamps.
 *  - The store describes this install's fleet claim machinery and
 *    carries no repository column, so like the sibling fleet-evidence
 *    feeds items emit only when the backlog target's repository name
 *    is 'phantom'.
 *  - Dedup is downstream. Item ids hash the cell identity — kind,
 *    sorted untrusted causes or capacity axis, and repo — never the
 *    counts, so a refresh re-derives the same ids and
 *    appendUserBacklogItems adds only what is new; a store that is
 *    compacted or removed simply stops re-adding.
 *  - Every emitted prompt keeps the evidence framing and the
 *    no-change escape: counts are quoted only as recorded, and the
 *    brief names the compaction-safe repair (latest row per pair is
 *    exactly what the reader keeps) without performing it.
 */
import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readPrivateFileCapped } from '../verse/preferences.js';

/** The bindings file under the runs root — claimNoticePaths(root).bindings
 * in src/core/fleet/claim-notice-send.ts spells the same join. */
const CLAIM_BINDINGS_FILENAME = 'claim-thread-bindings.jsonl';
/**
 * Must match BINDINGS_MAX_BYTES / SNAPSHOT_MAX_ROWS in
 * src/core/fleet/claim-notice-send.ts — the reader's hard bounds, which
 * appendClaimThreadBinding (src/core/fleet/claim-thread-binding-write.ts)
 * already mirrors the same way. Duplicated rather than imported so this
 * fold does not pull the fleet notice machinery into the Tier-1
 * authority import closure; test/improve-claim-bindings-backlog.test.ts
 * asserts the pair stays equal.
 */
export const CLAIM_BINDINGS_MAX_BYTES = 4 * 1024 * 1024;
export const CLAIM_BINDINGS_MAX_PAIRS = 5000;

/** Items one call may emit; the cell space is untrusted ∪ {bytes, pairs} capacity. */
export const CLAIM_BINDINGS_BACKLOG_MAX_ITEMS = 4;
const CLAIM_BINDINGS_ITEM_HARD_MAX = 25;
/**
 * Utilization at which a trusted store earns a capacity item: within the
 * last quarter of either hard bound. The reader and writer both fail
 * closed at the bound itself, so the fold's job is to surface the approach
 * while a session can still compact or reap — 75% leaves roughly a
 * megabyte or a thousand pairs of headroom on either axis.
 */
export const CLAIM_BINDINGS_CAPACITY_WARN_RATIO = 0.75;
/** The fleet's own repository label: the store describes this install only. */
const FLEET_REPO_NAME = 'phantom';
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;

export type ClaimBindingsCellKind = 'store-untrusted' | 'capacity-bytes' | 'capacity-pairs';

export interface ClaimBindingsItemsOptions {
  /** Backlog target in owner/name form; the store describes the fleet install only. */
  repo: string;
  /** Runs dir holding claim-thread-bindings.jsonl; $ASHLR_RUNS_DIR wins when set. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Most items one call emits (default CLAIM_BINDINGS_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
}

// ---------------------------------------------------------------------------
// Scan — one bounded read, mirrored on the reader's own contract
// ---------------------------------------------------------------------------

export type ClaimBindingsScanState =
  | 'absent'      // verified-empty: no file, or lstat proves ENOENT
  | 'unreadable'  // present (or unprovable) but the bounded read failed
  | 'oversize'    // real size over BINDINGS_MAX_BYTES — reader returns null on truncated
  | 'untrusted'   // read fine but invalid rows or too many pairs — reader returns null
  | 'trusted';    // the reader would return the deduped binding set

export interface ClaimBindingsScan {
  state: ClaimBindingsScanState;
  /** Sorted untrusted cause keys; empty unless state is 'untrusted'/'oversize'/'unreadable'. */
  causes: string[];
  /** Real file size in bytes (stat.size — exact even when the read truncated); null when unreadable/absent. */
  bytes: number | null;
  /** File mtime epoch ms; null when unreadable/absent. */
  mtimeMs: number | null;
  /** Nonblank lines parsed — under 'oversize' this covers only the retained prefix. */
  rows: number | null;
  /** Rows satisfying the reader's v1 contract. */
  validRows: number | null;
  /** Nonblank lines failing the reader's v1 contract (torn tail counts). */
  invalidRows: number | null;
  /** Distinct claimId+repo pairs across valid rows — the reader's Map size. */
  pairs: number | null;
  /** Valid rows carrying a safe non-negative integer `at`. */
  atKnown: number | null;
  /** Earliest/latest recorded bind timestamp (epoch ms); null when none parse. */
  atMinMs: number | null;
  atMaxMs: number | null;
}

const bounded = (v: unknown, max: number): v is string =>
  typeof v === 'string' && v.length >= 1 && v.length <= max;
const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

/** The reader's row contract, negated for counting: claim-notice-send.ts readClaimThreadBindingsState. */
function bindingRowValid(row: Record<string, unknown>): boolean {
  return row.v === 1
    && bounded(row.claimId, 128)
    && bounded(row.repo, 256)
    && bounded(row.threadKey, 256)
    && (row.pr === undefined || (Number.isSafeInteger(row.pr) && (row.pr as number) >= 0))
    && (row.head === undefined || bounded(row.head, 128));
}

const pairKey = (claimId: string, repo: string): string => JSON.stringify([claimId, repo]);

/**
 * Pure-ish: scan the bindings file once and report the state the notice
 * pass's next readClaimThreadBindingsState call will reach, plus the
 * utilization numbers a capacity item quotes. Never throws — an
 * unreadable lstat or read degrades to 'unreadable'/'absent', matching
 * the reader's own null-vs-empty split.
 */
export function scanClaimThreadBindings(path: string): ClaimBindingsScan {
  const empty = (state: ClaimBindingsScanState, causes: string[] = []): ClaimBindingsScan => ({
    state, causes, bytes: null, mtimeMs: null,
    rows: null, validRows: null, invalidRows: null, pairs: null,
    atKnown: null, atMinMs: null, atMaxMs: null,
  });
  const read = readPrivateFileCapped(path, CLAIM_BINDINGS_MAX_BYTES);
  if (read === null) {
    try {
      lstatSync(path);
      // Present but the private read refused it: not a regular file, a
      // symlink, or unreadable — the reader's null, never a clean empty.
      return empty('unreadable', ['unreadable']);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT'
        ? empty('absent')
        : empty('unreadable', ['unreadable']);
    }
  }
  const base = { bytes: read.bytes, mtimeMs: read.mtimeMs };
  if (read.truncated) {
    // The reader returns null on `truncated` before parsing a single
    // row, so no row census is claimed — bytes is the whole evidence.
    return { ...empty('oversize', ['oversize']), ...base };
  }
  let rows = 0;
  let validRows = 0;
  let invalidRows = 0;
  let atKnown = 0;
  let atMinMs: number | null = null;
  let atMaxMs: number | null = null;
  const pairs = new Set<string>();
  const causes: string[] = [];
  for (const line of read.text.split('\n')) {
    if (!line.trim()) continue;
    rows += 1;
    let row: unknown;
    try { row = JSON.parse(line); } catch { invalidRows += 1; continue; }
    if (!isRecord(row) || !bindingRowValid(row)) { invalidRows += 1; continue; }
    validRows += 1;
    pairs.add(pairKey(row.claimId as string, row.repo as string));
    if (Number.isSafeInteger(row.at) && (row.at as number) >= 0) {
      atKnown += 1;
      const at = row.at as number;
      atMinMs = atMinMs === null ? at : Math.min(atMinMs, at);
      atMaxMs = atMaxMs === null ? at : Math.max(atMaxMs, at);
    }
  }
  if (invalidRows > 0) causes.push('invalid-rows');
  if (pairs.size > CLAIM_BINDINGS_MAX_PAIRS) causes.push('pairs-over-cap');
  const state: ClaimBindingsScanState = causes.length > 0 ? 'untrusted' : 'trusted';
  return {
    state, causes: causes.sort(), ...base,
    rows, validRows, invalidRows, pairs: pairs.size,
    atKnown, atMinMs, atMaxMs,
  };
}

// ---------------------------------------------------------------------------
// Cells — measured state, no recurrence window
// ---------------------------------------------------------------------------

export interface ClaimBindingsCell {
  kind: ClaimBindingsCellKind;
  /** Sorted untrusted cause keys; empty for capacity cells. */
  causes: string[];
  /** Real file size in bytes; null when unreadable/absent. */
  bytes: number | null;
  /** File mtime epoch ms; null when unreadable/absent. */
  mtimeMs: number | null;
  /** Nonblank rows parsed (prefix-only under oversize); null when unreadable/absent. */
  rows: number | null;
  validRows: number | null;
  invalidRows: number | null;
  /** Distinct claimId+repo pairs across valid rows; null when unreadable/absent/oversize. */
  pairs: number | null;
  atKnown: number | null;
  atMinMs: number | null;
  atMaxMs: number | null;
  /** bytes / BINDINGS_MAX_BYTES for capacity-bytes; null otherwise. */
  bytesRatio: number | null;
  /** pairs / SNAPSHOT_MAX_ROWS for capacity-pairs; null otherwise. */
  pairsRatio: number | null;
}

/**
 * Pure: the cells one scan earns. Untrusted states emit exactly one
 * store-untrusted cell naming every detected cause; a trusted scan
 * emits a capacity cell per axis at or above the warn ratio. Absent
 * scans emit nothing.
 */
export function claimBindingsCells(scan: ClaimBindingsScan): ClaimBindingsCell[] {
  if (scan.state === 'absent') return [];
  const cell = (kind: ClaimBindingsCellKind, extra: Partial<ClaimBindingsCell> = {}): ClaimBindingsCell => ({
    kind,
    causes: scan.causes,
    bytes: scan.bytes,
    mtimeMs: scan.mtimeMs,
    rows: scan.rows,
    validRows: scan.validRows,
    invalidRows: scan.invalidRows,
    pairs: scan.pairs,
    atKnown: scan.atKnown,
    atMinMs: scan.atMinMs,
    atMaxMs: scan.atMaxMs,
    bytesRatio: null,
    pairsRatio: null,
    ...extra,
  });
  if (scan.state === 'unreadable' || scan.state === 'oversize' || scan.state === 'untrusted') {
    return [cell('store-untrusted')];
  }
  const cells: ClaimBindingsCell[] = [];
  if (scan.bytes !== null && scan.bytes / CLAIM_BINDINGS_MAX_BYTES >= CLAIM_BINDINGS_CAPACITY_WARN_RATIO) {
    cells.push(cell('capacity-bytes', { bytesRatio: scan.bytes / CLAIM_BINDINGS_MAX_BYTES }));
  }
  if (scan.pairs !== null && scan.pairs / CLAIM_BINDINGS_MAX_PAIRS >= CLAIM_BINDINGS_CAPACITY_WARN_RATIO) {
    cells.push(cell('capacity-pairs', { pairsRatio: scan.pairs / CLAIM_BINDINGS_MAX_PAIRS }));
  }
  return cells;
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is <runs dir>/claim-thread-bindings.jsonl — the claimId+repo → Slack threadKey map runClaimNoticePass reads through readClaimThreadBindingsState (src/core/fleet/claim-notice-send.ts) to route ASSIGNED / RELEASED / BLOCKED / VERIFIED notices, appended one {v: 1, claimId, repo, threadKey, pr?, head?, at} row per bind or rebind by appendClaimThreadBinding (src/core/fleet/claim-thread-binding-write.ts) from the fleet claim path, `phm fleet claim-bind` and `phm fleet coordination claim --thread`. The file is append-only with no reaper: ended claims keep their latest row forever and every head rebind appends another. Its sibling claim-notice-sent.jsonl trims itself to CLAIM_NOTICE_SENT_MAX_KEYS on each append; this store has no equivalent.';

const REPRO = 'Reproduce the fold by reading <runs dir>/claim-thread-bindings.jsonl directly: stat the file for its real byte size against the reader\'s 4 MiB bound (BINDINGS_MAX_BYTES in src/core/fleet/claim-notice-send.ts), then apply the reader\'s own contract line by line — nonblank rows must parse to {v: 1, claimId, repo, threadKey} with bounded strings and optional pr/head — count distinct claimId+repo pairs against the 5000-pair bound (SNAPSHOT_MAX_ROWS), and note that readClaimThreadBindingsState returns null — halting every notice pass as \'bindings-unavailable\' — on a truncated read, any invalid row, or a pair count over the bound. `phm fleet slack-trace` and the claim-notices surfaces read the same file; the writers are src/core/fleet/claim-thread-binding-write.ts and its CLI/API callers.';

const NO_CHANGE = 'If the file has since been compacted, repaired or removed, this checkout is not the fleet install the store describes, claim→thread binding is deliberately unused here (no binds were ever recorded), or the pressure came from a one-off bind storm that has already been reaped — report no-change and name the evidence.';

const CAUSE_TEXT: Record<string, string> = {
  oversize: 'the file is over the reader\'s 4 MiB bound — readPrivateFileCapped reports it truncated and readClaimThreadBindingsState returns null before parsing a row',
  'invalid-rows': 'nonblank lines fail the reader\'s v1 row contract — a torn append tail, a hand edit or schema drift makes the WHOLE file untrusted, not just the bad line',
  'pairs-over-cap': 'distinct claimId+repo pairs exceed the reader\'s 5000-pair bound',
  unreadable: 'the file exists (or cannot be proven absent) but the private bounded read refused it — not a regular file, a symlink, or unreadable custody',
};

const KIND_TITLE: Record<ClaimBindingsCellKind, string> = {
  'store-untrusted': 'store is untrusted — claim notices are muted',
  'capacity-bytes': 'store is nearing its byte bound',
  'capacity-pairs': 'store is nearing its pair bound',
};

const isoOrNull = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

function sizeText(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

const pctText = (ratio: number): string => `${Math.round(ratio * 100)}%`;

/** Census sentence shared by capacity prompts; null fields stay unquoted. */
function censusText(cell: ClaimBindingsCell): string {
  const parts: string[] = [];
  if (cell.bytes !== null) parts.push(`${sizeText(cell.bytes)} on disk`);
  if (cell.rows !== null) parts.push(`${cell.rows} nonblank row(s)`);
  if (cell.validRows !== null && cell.invalidRows !== null) {
    parts.push(`${cell.validRows} contract-valid, ${cell.invalidRows} invalid`);
  }
  if (cell.pairs !== null) parts.push(`${cell.pairs} distinct claim pair(s)`);
  if (cell.atKnown !== null && cell.rows !== null && cell.atKnown < cell.rows) {
    parts.push(`${cell.atKnown} row(s) carry a recorded bind time, ${cell.rows - cell.atKnown} undated`);
  }
  const span = isoOrNull(cell.atMinMs) !== null && isoOrNull(cell.atMaxMs) !== null
    ? ` Bind timestamps recorded ${isoOrNull(cell.atMinMs)} through ${isoOrNull(cell.atMaxMs)}.`
    : '';
  return parts.length === 0 ? '' : ` Recorded census: ${parts.join(', ')}.${span}`;
}

function claimBindingsItem(cell: ClaimBindingsCell, repo: string): CloudBacklogItem {
  const causesKey = cell.causes.join(',');
  const hash = createHash('sha256')
    .update(`claim-bindings:${repo.trim().toLowerCase()}:${cell.kind}:${causesKey}`)
    .digest('hex').slice(0, 16);
  // Id-safe fragments: backlog ids admit [A-Za-z0-9._-] only, cap 120 total.
  const idSafe = (value: string, cap: number): string =>
    value.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, cap) || 'unknown';
  const id = `claim-bindings-${cell.kind}-${idSafe(cell.causes.join('-') || 'pressure', 40)}-${hash}`;

  let subject: string;
  let find: string;
  if (cell.kind === 'store-untrusted') {
    const causeList = cell.causes.map((c) => `- ${c}: ${CAUSE_TEXT[c] ?? c}`).join('\n');
    subject = `the bindings store is untrusted (${cell.causes.join(', ')})`;
    find = [
      `Find why the claim-thread bindings store reads untrusted and repair it — every detected cause is listed in the evidence.`,
      '',
      causeList,
      '',
      `While the file stays untrusted, readClaimThreadBindingsState returns null and EVERY claim-notice pass halts 'bindings-unavailable' — claim threads silently stop hearing ASSIGNED / RELEASED / BLOCKED / VERIFIED updates even though the run tick looks healthy (the halt itself is journaled as notice-pass rows in <runs dir>/slack-bridge/outbound.jsonl). The repair is semantics-preserving by construction: the reader keeps only the LAST row per claimId+repo pair, so rewriting the file to one latest-valid row per pair — or removing rows for claims the fleet board no longer holds — loses nothing the reader would have kept. Check the file's custody first (privateOwnerFile's owner/mode/no-follow rules in src/core/verse/preferences.ts), look for a torn final line from an interrupted appendClaimThreadBinding write, and verify no second writer appends outside the v1 contract. The store, its bounds and the pass are this repository's own; whatever corrupted or filled the file (disk, a crashed writer, a manual edit) may be owner-side — name it rather than working around it.`,
    ].join('\n');
  } else if (cell.kind === 'capacity-bytes') {
    subject = `the bindings store is at ${pctText(cell.bytesRatio ?? 0)} of its ${sizeText(CLAIM_BINDINGS_MAX_BYTES)} byte bound`;
    find = `Find why claim-thread-bindings.jsonl keeps growing toward the reader's byte bound and relieve it BEFORE the cap wedges the channel: the file is append-only with no reaper — ended claims keep their latest binding row forever and every head rebind appends another, while its sibling claim-notice-sent.jsonl trims itself to CLAIM_NOTICE_SENT_MAX_KEYS on each append. At BINDINGS_MAX_BYTES (4 MiB) readPrivateFileCapped reports the file truncated, readClaimThreadBindingsState returns null, the writer refuses every append as 'bindings-over-budget', and every claim-notice pass halts 'bindings-unavailable' — the mute is total and silent until then. The safe relief is compaction to the reader's own semantics: keep only the LAST contract-valid row per claimId+repo pair (what the reader's Map already computes) and, better, drop pairs for claims the fleet board no longer holds — both preserve every binding the pass can still use. Rows-per-pair churn (rebinds on head updates) is the growth engine; if live claims rebind so often that even compacted storage cannot fit, that is a design signal worth naming in the report. The store and its writers are this repository's own.`;
  } else {
    subject = `the bindings store holds ${cell.pairs ?? 'unknown'} of ${CLAIM_BINDINGS_MAX_PAIRS} pair slots (${pctText(cell.pairsRatio ?? 0)})`;
    find = `Find why claim-thread-bindings.jsonl is accumulating distinct claimId+repo pairs toward the reader's pair bound and reap dead bindings BEFORE new claims lose their threads: at SNAPSHOT_MAX_ROWS (5000) pairs the writer refuses every NEW pair as 'bindings-at-capacity' while rebinds of known pairs keep appending — new claims can then never bind, and the planner drops their notices as ordinary unbound work with no error anywhere. Ended claims (merged, closed, released, expired) keep their latest row forever because nothing retires bindings; the fleet board's claim set is the live denominator. The relief is reaping: rewrite the file keeping only pairs the board still claims (or a bounded recent-claim window), preserving the last valid row per pair — the same latest-wins semantics the reader applies. If the pair count is inflated by claim-id churn (one logical claim re-claimed under fresh ids), name that as the cause rather than only the symptom. The store, the board read and the writers are this repository's own.`;
  }

  const ratioLine = cell.kind === 'capacity-bytes' && cell.bytesRatio !== null
    ? ` Measured ${pctText(cell.bytesRatio)} of the ${sizeText(CLAIM_BINDINGS_MAX_BYTES)} byte bound (${sizeText(cell.bytes ?? 0)} on disk).`
    : cell.kind === 'capacity-pairs' && cell.pairsRatio !== null
      ? ` Measured ${cell.pairs ?? 'unknown'} distinct pairs — ${pctText(cell.pairsRatio)} of the ${CLAIM_BINDINGS_MAX_PAIRS}-pair bound.`
      : '';
  const prompt = [
    `Phantom's claim-thread bindings store needs attention — ${subject}, the self-improvement work this backlog exists for.`,
    '',
    `${find}${ratioLine}${censusText(cell)}`,
    '',
    EVIDENCE,
    '',
    REPRO,
    '',
    NO_CHANGE,
  ].join('\n');
  const title = `Claim bindings ${KIND_TITLE[cell.kind]}${cell.kind === 'store-untrusted' ? ` (${cell.causes.join(', ')})` : ''}`.slice(0, MAX_TITLE_CHARS);
  return {
    id,
    title,
    prompt,
    area: `claim-bindings-${cell.kind}`,
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/** The repository name the fleet-repo gate matches: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

/**
 * Backlog items for the claim-thread bindings store's measured health.
 * Total: any read or scan failure yields no items rather than throwing
 * into discovery.
 */
export async function claimBindingsBacklogItems(opts: ClaimBindingsItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || !CLOUD_REPO_PATTERN.test(repo)) return [];
    // The store describes this install's fleet claim machinery and
    // carries no repository column — like the sibling fleet-evidence
    // feeds, only the fleet's own repository inherits the items.
    if (fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const runsDir = opts.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(opts.homeDir ?? homedir(), '.ashlr-runs');
    const scan = scanClaimThreadBindings(join(runsDir, CLAIM_BINDINGS_FILENAME));
    const cells = claimBindingsCells(scan);
    const limit = Math.max(1, Math.min(opts.limit ?? CLAIM_BINDINGS_BACKLOG_MAX_ITEMS, CLAIM_BINDINGS_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => claimBindingsItem(cell, repo));
  } catch {
    return [];
  }
}
