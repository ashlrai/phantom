/**
 * Claim-notice durable state health → self-improvement backlog items.
 *
 * `runClaimNoticePass` (src/core/fleet/claim-notice-send.ts) — driven by
 * the channels slack run tick every CLAIM_NOTICE_TICK_INTERVAL_MS —
 * keeps three durable files under the fleet runs root
 * ($ASHLR_RUNS_DIR when set, else ~/.ashlr-runs — claimNoticeDir's own
 * resolution, the same join claimNoticePaths spells):
 *
 *  - `claim-notice-prev.json` — the snapshot the next pass diffs
 *    against, rewritten atomically only after a fully clean pass. The
 *    reader (readClaimNoticePrevState) distinguishes 'absent' — a
 *    genuine first pass — from 'unavailable', and ONLY 'unavailable'
 *    halts the pass: every read failure mode (over PREV_MAX_BYTES,
 *    truncated; unparseable JSON; any contract deviation — wrong v,
 *    bad state, claims/messages not arrays or over SNAPSHOT_MAX_ROWS,
 *    a row failing claimShape/messageShape, a non-integer asOf) returns
 *    'unavailable' and the pass reports 'prev-unavailable' forever,
 *    because a halted pass never reaches writePrevSnapshot and so can
 *    never repair the file it choked on.
 *  - `claim-notice-sent.jsonl` — the dedupe fence: one
 *    {v: 1, at, key} row per delivered notice, read by
 *    readClaimNoticeSentRows at LEDGER_MAX_BYTES (4 MiB). Any
 *    nonblank line failing the row contract — a torn append tail, a
 *    hand edit — makes the WHOLE file untrusted and the pass halts
 *    'ledger-unavailable'. The writer self-trims to
 *    CLAIM_NOTICE_SENT_MAX_KEYS (5000) rows on append, but BOTH the
 *    reader and the append refuse a truncated read, so a file that
 *    crosses the byte bound first can never be trimmed back under it:
 *    the wedge is permanent until repaired by hand. Long dedupeKeys
 *    (repo/id/agent/head JSON tuples up to ~800 bytes each) make the
 *    byte bound reachable before the row bound.
 *  - `claim-notice-clocks.jsonl` — the noticeTime attempt clocks:
 *    same row contract and byte bound as the sent ledger, but rows are
 *    retired only by a fully clean pass's writePrevSnapshot, so every
 *    notice whose send keeps failing keeps its clock forever — up to
 *    CLAIM_NOTICE_SENT_MAX_KEYS, at which noticeTime throws 'notice
 *    clock capacity' for any NEW key, and a row dated in the future
 *    makes it throw 'notice clock in future' for that key. Either way
 *    the pass reports 'ledger-unavailable' ('notice-clock-unavailable')
 *    the next time a pending notice plans — a conditional wedge the
 *    reader alone never shows.
 *
 * Until now the only coverage was indirect: the Slack outbound
 * journal's notice-pass cells (slackOutboundBacklogItems) fold halt
 * STATUSES after a three-row/two-day recurrence bar and name only
 * 'prev-unavailable' / 'ledger-unavailable' — never which file, which
 * bound or which row broke it — and the sibling bindings fold covers
 * claim-thread-bindings.jsonl alone. claimNoticeStateBacklogItems
 * carries each store's own measured state into discoverBacklog, so
 * `phm improve discover` and the scheduler's autoDiscover queue the
 * pressure BEFORE the mute and the cause AT it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. Each file is read once through readPrivateFileCapped's
 *    bounded no-follow read at the reader's own byte bound; nothing is
 *    written, compacted or repaired, and no board, ledger, send or
 *    network is touched. Row parsing mirrors the readers' contracts
 *    exactly — the sent/clocks {v: 1, at, key} row shape and the prev
 *    snapshot's v1 document shape — so the trust verdict this fold
 *    reports is the verdict the notice pass reaches on its next read.
 *  - Missing is clean, present-but-untrusted is work. An absent file
 *    is a verified-empty store (nothing was ever sent, clocked or
 *    snapshotted — or the feature is unused here) and yields no items.
 *    A file that exists but cannot be trusted — over the byte cap,
 *    carrying contract violations, past a consumer bound, or present
 *    yet unreadable (not a regular file, symlink, custody) — yields
 *    the store-untrusted item with every detected cause named, because
 *    the pass's next read already fails closed on it.
 *  - Utilization is measured, never guessed. bytes is the file's real
 *    stat size even when the capped read truncated; row counts come
 *    from the same census the reader's contract applies. A capacity
 *    item emits only while a measured ratio sits at or above
 *    CLAIM_NOTICE_STATE_WARN_RATIO of its bound — the hard caps fail
 *    closed with no warning, so the fold warns inside the last quarter.
 *  - The stores describe this install's fleet claim machinery and
 *    carry no repository column, so like the sibling fleet-evidence
 *    feeds items emit only when the backlog target's repository name
 *    is 'phantom'.
 *  - Dedup is downstream. Item ids hash the cell identity — store,
 *    kind, sorted untrusted causes or capacity axis, and repo — never
 *    the counts, so a refresh re-derives the same ids and
 *    appendUserBacklogItems adds only what is new; a store that is
 *    compacted, reset or removed simply stops re-adding.
 *  - Every emitted prompt keeps the evidence framing and the
 *    no-change escape: counts are quoted only as recorded, recorded
 *    text is scrubbed and capped, and the brief names the repair each
 *    store's own semantics allow without performing it.
 */
import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readPrivateFileCapped } from '../verse/preferences.js';
import { scrubSecrets } from '../util/scrub.js';

/** The three durable files under the runs root — claimNoticePaths(root)
 * in src/core/fleet/claim-notice-send.ts spells the same joins. */
export const CLAIM_NOTICE_PREV_FILENAME = 'claim-notice-prev.json';
export const CLAIM_NOTICE_SENT_FILENAME = 'claim-notice-sent.jsonl';
export const CLAIM_NOTICE_CLOCKS_FILENAME = 'claim-notice-clocks.jsonl';

/**
 * Must match the readers' hard bounds in
 * src/core/fleet/claim-notice-send.ts — LEDGER_MAX_BYTES and
 * PREV_MAX_BYTES (both 4 MiB), SNAPSHOT_MAX_ROWS and
 * CLAIM_NOTICE_SENT_MAX_KEYS (both 5000). Duplicated rather than
 * imported so this fold does not pull the fleet notice machinery into
 * the Tier-1 authority import closure;
 * test/improve-claim-notice-state-backlog.test.ts asserts the pair
 * stays equal.
 */
export const CLAIM_NOTICE_STATE_MAX_BYTES = 4 * 1024 * 1024;
export const CLAIM_NOTICE_STATE_MAX_ROWS = 5000;
export const CLAIM_NOTICE_STATE_MAX_KEYS = 5000;
/** The sent/clocks row contract's key bound — bounded(row.key, 4096). */
export const CLAIM_NOTICE_STATE_KEY_MAX = 4096;

/** Items one call may emit; the cell space is 3 stores × {untrusted, bytes, rows}. */
export const CLAIM_NOTICE_STATE_MAX_ITEMS = 6;
const CLAIM_NOTICE_STATE_ITEM_HARD_MAX = 25;
/**
 * Utilization at which a trusted store earns a capacity item: within
 * the last quarter of its hard bound. The readers and writers all fail
 * closed at the bound itself, so the fold's job is to surface the
 * approach while a session can still compact, reset or reap — 75%
 * leaves roughly a megabyte or a thousand rows of headroom.
 */
export const CLAIM_NOTICE_STATE_WARN_RATIO = 0.75;
/** Clock-skew allowance on recorded `at` values before a row counts as
 * future-dated — the sibling folds' clock-drift tolerance. */
const CLAIM_NOTICE_STATE_FUTURE_SKEW_MS = 60_000;
/** The fleet's own repository label: the stores describe this install only. */
const FLEET_REPO_NAME = 'phantom';
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Recorded schema strings are untrusted; flatten, scrub and cap before quoting. */
const MAX_CAUSE_CHARS = 80;

export type ClaimNoticeStoreId = 'prev' | 'sent' | 'clocks';
export type ClaimNoticeCellKind = 'store-untrusted' | 'capacity-bytes' | 'capacity-rows';

const STORE_FILENAME: Record<ClaimNoticeStoreId, string> = {
  prev: CLAIM_NOTICE_PREV_FILENAME,
  sent: CLAIM_NOTICE_SENT_FILENAME,
  clocks: CLAIM_NOTICE_CLOCKS_FILENAME,
};

export interface ClaimNoticeStateItemsOptions {
  /** Backlog target in owner/name form; the stores describe the fleet install only. */
  repo: string;
  /** Runs dir holding the claim-notice files; $ASHLR_RUNS_DIR wins when set. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Most items one call emits (default CLAIM_NOTICE_STATE_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock judging clock-row future dating and nothing else (default: now). */
  now?: Date;
}

// ---------------------------------------------------------------------------
// Scan — one bounded read per store, mirrored on the readers' own contracts
// ---------------------------------------------------------------------------

export type ClaimNoticeScanState =
  | 'absent'      // verified-empty: no file, or lstat proves ENOENT
  | 'unreadable'  // present (or unprovable) but the bounded read failed
  | 'oversize'    // real size over the byte bound — the reader fails closed
  | 'untrusted'   // read fine but contract violations — the reader/consumer fails closed
  | 'trusted';    // the pass's next read reaches its data

export interface ClaimNoticeScan {
  store: ClaimNoticeStoreId;
  state: ClaimNoticeScanState;
  /** Sorted cause keys; empty unless state is 'untrusted'/'oversize'/'unreadable'. */
  causes: string[];
  /** Real file size in bytes (stat.size — exact even when the read truncated); null when unreadable/absent. */
  bytes: number | null;
  /** File mtime epoch ms; null when unreadable/absent. */
  mtimeMs: number | null;
  /** Nonblank lines parsed for the row stores; null for prev/unreadable/oversize/absent. */
  rows: number | null;
  /** Rows satisfying the reader's row contract; null when not applicable. */
  validRows: number | null;
  /** Nonblank lines failing the row contract (a torn tail counts); null when not applicable. */
  invalidRows: number | null;
  /** Valid rows whose `at` is a safe non-negative integer (row stores); null when n/a. */
  atKnown: number | null;
  /** Earliest/latest recorded row timestamp (epoch ms); null when none parse. */
  atMinMs: number | null;
  atMaxMs: number | null;
  /** Clocks store only: valid rows dated past now + skew — noticeTime throws for their keys. */
  futureRows: number | null;
  /** Prev store only: claims/messages array lengths; null when n/a or uncountable. */
  claims: number | null;
  badClaims: number | null;
  messages: number | null;
  badMessages: number | null;
}

const bounded = (v: unknown, max: number): v is string =>
  typeof v === 'string' && v.length >= 1 && v.length <= max;
const safeInt = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

const emptyScan = (store: ClaimNoticeStoreId, state: ClaimNoticeScanState, causes: string[] = []): ClaimNoticeScan => ({
  store, state, causes,
  bytes: null, mtimeMs: null,
  rows: null, validRows: null, invalidRows: null,
  atKnown: null, atMinMs: null, atMaxMs: null, futureRows: null,
  claims: null, badClaims: null, messages: null, badMessages: null,
});

/** lstat proves ENOENT → absent; anything else present-but-unreadable → 'unreadable'. */
function absentOrUnreadable(path: string): 'absent' | 'unreadable' {
  try {
    lstatSync(path);
    return 'unreadable';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'unreadable';
  }
}

/** The sent/clocks row contract, negated for counting: readClaimNoticeSentRows. */
function ledgerRowValid(row: Record<string, unknown>): boolean {
  return row.v === 1 && safeInt(row.at) && bounded(row.key, CLAIM_NOTICE_STATE_KEY_MAX);
}

/**
 * Pure-ish: scan a sent-ledger-shaped JSONL store once and report the
 * state the pass's next readClaimNoticeSentRows call reaches, plus the
 * census a capacity item quotes. For the clocks store, `clocks` adds
 * the two consumer-contract checks noticeTime applies on top of the
 * shared reader: the CLAIM_NOTICE_SENT_MAX_KEYS row bound (a new key
 * throws 'notice clock capacity') and future-dated rows (that key
 * throws 'notice clock in future' until wall time passes them).
 * Never throws — an unreadable lstat or read degrades to
 * 'unreadable'/'absent', matching the reader's own null-vs-empty split.
 */
export function scanClaimNoticeLedgerRows(
  path: string,
  store: 'sent' | 'clocks',
  opts: { nowMs?: number } = {},
): ClaimNoticeScan {
  const read = readPrivateFileCapped(path, CLAIM_NOTICE_STATE_MAX_BYTES);
  if (read === null) {
    const state = absentOrUnreadable(path);
    return emptyScan(store, state, state === 'unreadable' ? ['unreadable'] : []);
  }
  const base = { bytes: read.bytes, mtimeMs: read.mtimeMs };
  if (read.truncated) {
    // The reader returns null on `truncated` before parsing a single
    // row, so no row census is claimed — bytes is the whole evidence.
    return { ...emptyScan(store, 'oversize', ['oversize']), ...base };
  }
  let rows = 0;
  let validRows = 0;
  let invalidRows = 0;
  let atKnown = 0;
  let atMinMs: number | null = null;
  let atMaxMs: number | null = null;
  let futureRows = 0;
  const causes: string[] = [];
  const nowMs = opts.nowMs ?? Date.now();
  const futureBound = nowMs + CLAIM_NOTICE_STATE_FUTURE_SKEW_MS;
  for (const line of read.text.split('\n')) {
    if (!line.trim()) continue;
    rows += 1;
    let row: unknown;
    try { row = JSON.parse(line); } catch { invalidRows += 1; continue; }
    if (!isRecord(row) || !ledgerRowValid(row)) { invalidRows += 1; continue; }
    validRows += 1;
    const at = row.at as number;
    atKnown += 1;
    atMinMs = atMinMs === null ? at : Math.min(atMinMs, at);
    atMaxMs = atMaxMs === null ? at : Math.max(atMaxMs, at);
    if (store === 'clocks' && at > futureBound) futureRows += 1;
  }
  if (invalidRows > 0) causes.push('invalid-rows');
  if (store === 'clocks') {
    // noticeTime fails closed at the key bound for any NEW dedupe key —
    // the reader itself has no row cap, so this is the consumer's bound.
    if (validRows >= CLAIM_NOTICE_STATE_MAX_KEYS) causes.push('rows-over-cap');
    if (futureRows > 0) causes.push('future-rows');
  }
  const state: ClaimNoticeScanState = causes.length > 0 ? 'untrusted' : 'trusted';
  return {
    ...emptyScan(store, state, causes.sort()),
    ...base,
    rows, validRows, invalidRows,
    atKnown, atMinMs, atMaxMs,
    futureRows: store === 'clocks' ? futureRows : null,
  };
}

/** The prev snapshot's claim/message row contracts — readClaimNoticePrevState's claimShape/messageShape. */
function prevClaimValid(row: Record<string, unknown>): boolean {
  return bounded(row.id, 128) && bounded(row.repo, 256) && bounded(row.task, 1024)
    && bounded(row.agent, 128) && safeInt(row.claimedAt) && safeInt(row.expiresAt);
}
function prevMessageValid(row: Record<string, unknown>): boolean {
  return bounded(row.id, 128) && bounded(row.from, 128) && bounded(row.to, 128)
    && bounded(row.body, 8192) && safeInt(row.at) && safeInt(row.expiresAt);
}

/** Count contract-invalid rows inside an array; the array itself was already proven. */
function badRowCount(rows: unknown[], valid: (row: Record<string, unknown>) => boolean): number {
  let bad = 0;
  for (const row of rows) {
    if (!isRecord(row) || !valid(row)) bad += 1;
  }
  return bad;
}

/**
 * Pure-ish: scan claim-notice-prev.json once and report the state the
 * pass's next readClaimNoticePrevState call reaches — 'absent' (ENOENT,
 * a genuine first pass) versus 'unavailable' on every other failure —
 * plus the claims/messages census a capacity item quotes. Never
 * throws; an unreadable lstat or read degrades to
 * 'unreadable'/'absent' exactly like the reader's own split.
 */
export function scanClaimNoticePrev(path: string): ClaimNoticeScan {
  const read = readPrivateFileCapped(path, CLAIM_NOTICE_STATE_MAX_BYTES);
  if (read === null) {
    const state = absentOrUnreadable(path);
    return emptyScan('prev', state, state === 'unreadable' ? ['unreadable'] : []);
  }
  const base = { bytes: read.bytes, mtimeMs: read.mtimeMs };
  if (read.truncated) {
    return { ...emptyScan('prev', 'oversize', ['oversize']), ...base };
  }
  const causes: string[] = [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.text);
  } catch {
    return { ...emptyScan('prev', 'untrusted', ['unparseable']), ...base };
  }
  if (!isRecord(parsed)) {
    return { ...emptyScan('prev', 'untrusted', ['not-a-record']), ...base };
  }
  if (parsed.v !== 1) causes.push('v-mismatch');
  if (parsed.state !== 'known' && parsed.state !== 'unknown') causes.push('state-invalid');
  if (!safeInt(parsed.asOf)) causes.push('asof-invalid');
  let claims: number | null = null;
  let badClaims: number | null = null;
  let messages: number | null = null;
  let badMessages: number | null = null;
  if (!Array.isArray(parsed.claims)) {
    causes.push('claims-not-array');
  } else {
    claims = parsed.claims.length;
    if (claims > CLAIM_NOTICE_STATE_MAX_ROWS) causes.push('claims-over-cap');
    badClaims = badRowCount(parsed.claims, prevClaimValid);
    if (badClaims > 0) causes.push('claim-rows-invalid');
  }
  if (!Array.isArray(parsed.messages)) {
    causes.push('messages-not-array');
  } else {
    messages = parsed.messages.length;
    if (messages > CLAIM_NOTICE_STATE_MAX_ROWS) causes.push('messages-over-cap');
    badMessages = badRowCount(parsed.messages, prevMessageValid);
    if (badMessages > 0) causes.push('message-rows-invalid');
  }
  const state: ClaimNoticeScanState = causes.length > 0 ? 'untrusted' : 'trusted';
  return {
    ...emptyScan('prev', state, causes.sort()),
    ...base,
    claims, badClaims, messages, badMessages,
  };
}

/** Dispatch one store's scan; total — every path returns a scan. */
export function scanClaimNoticeStore(
  store: ClaimNoticeStoreId,
  path: string,
  opts: { nowMs?: number } = {},
): ClaimNoticeScan {
  if (store === 'prev') return scanClaimNoticePrev(path);
  return scanClaimNoticeLedgerRows(path, store, opts);
}

// ---------------------------------------------------------------------------
// Cells — measured state, no recurrence window
// ---------------------------------------------------------------------------

export interface ClaimNoticeStateCell {
  store: ClaimNoticeStoreId;
  kind: ClaimNoticeCellKind;
  /** Sorted untrusted cause keys; empty for capacity cells. */
  causes: string[];
  /** Real file size in bytes; null when unreadable/absent. */
  bytes: number | null;
  /** File mtime epoch ms; null when unreadable/absent. */
  mtimeMs: number | null;
  /** Row-store census; null fields stay unquoted. */
  rows: number | null;
  validRows: number | null;
  invalidRows: number | null;
  futureRows: number | null;
  atKnown: number | null;
  atMinMs: number | null;
  atMaxMs: number | null;
  /** Prev-store census; null fields stay unquoted. */
  claims: number | null;
  badClaims: number | null;
  messages: number | null;
  badMessages: number | null;
  /** bytes / MAX_BYTES for capacity-bytes; null otherwise. */
  bytesRatio: number | null;
  /** Row-metric / its bound for capacity-rows; null otherwise. */
  rowsRatio: number | null;
}

/** The row metric a store's capacity-rows cell measures against its bound. */
function rowsRatioOf(scan: ClaimNoticeScan): number | null {
  if (scan.state !== 'trusted') return null;
  if (scan.store === 'prev') {
    if (scan.claims === null || scan.messages === null) return null;
    return Math.max(scan.claims, scan.messages) / CLAIM_NOTICE_STATE_MAX_ROWS;
  }
  if (scan.rows === null) return null;
  return scan.rows / CLAIM_NOTICE_STATE_MAX_KEYS;
}

/**
 * Pure: the cells one scan earns. Untrusted states emit exactly one
 * store-untrusted cell naming every detected cause; a trusted scan
 * emits a capacity cell per axis at or above the warn ratio. Absent
 * scans emit nothing.
 */
export function claimNoticeStateCells(scan: ClaimNoticeScan): ClaimNoticeStateCell[] {
  if (scan.state === 'absent') return [];
  const cell = (kind: ClaimNoticeCellKind, extra: Partial<ClaimNoticeStateCell> = {}): ClaimNoticeStateCell => ({
    store: scan.store,
    kind,
    causes: scan.causes,
    bytes: scan.bytes,
    mtimeMs: scan.mtimeMs,
    rows: scan.rows,
    validRows: scan.validRows,
    invalidRows: scan.invalidRows,
    futureRows: scan.futureRows,
    atKnown: scan.atKnown,
    atMinMs: scan.atMinMs,
    atMaxMs: scan.atMaxMs,
    claims: scan.claims,
    badClaims: scan.badClaims,
    messages: scan.messages,
    badMessages: scan.badMessages,
    bytesRatio: null,
    rowsRatio: null,
    ...extra,
  });
  if (scan.state === 'unreadable' || scan.state === 'oversize' || scan.state === 'untrusted') {
    return [cell('store-untrusted')];
  }
  const cells: ClaimNoticeStateCell[] = [];
  if (scan.bytes !== null && scan.bytes / CLAIM_NOTICE_STATE_MAX_BYTES >= CLAIM_NOTICE_STATE_WARN_RATIO) {
    cells.push(cell('capacity-bytes', { bytesRatio: scan.bytes / CLAIM_NOTICE_STATE_MAX_BYTES }));
  }
  const rowsRatio = rowsRatioOf(scan);
  if (rowsRatio !== null && rowsRatio >= CLAIM_NOTICE_STATE_WARN_RATIO) {
    cells.push(cell('capacity-rows', { rowsRatio }));
  }
  return cells;
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const STORE_TITLE: Record<ClaimNoticeStoreId, string> = {
  prev: 'prev snapshot',
  sent: 'sent ledger',
  clocks: 'notice clocks',
};

const KIND_TITLE: Record<ClaimNoticeCellKind, string> = {
  'store-untrusted': 'store is untrusted — notice passes are muted',
  'capacity-bytes': 'store is nearing its byte bound',
  'capacity-rows': 'store is nearing its row bound',
};

const CAUSE_TEXT: Record<string, string> = {
  oversize: 'the file is over the reader\'s 4 MiB bound — readPrivateFileCapped reports it truncated and the reader fails closed before parsing',
  unreadable: 'the file exists (or cannot be proven absent) but the private bounded read refused it — not a regular file, a symlink, or unreadable custody',
  unparseable: 'the file is not parseable JSON — a torn or hand-edited write',
  'not-a-record': 'the file parses to a non-object JSON value',
  'v-mismatch': 'the snapshot\'s v field is not 1 — schema drift or a foreign file at an owned path',
  'state-invalid': 'the snapshot\'s state field is neither \'known\' nor \'unknown\'',
  'asof-invalid': 'the snapshot\'s asOf is missing or not a safe non-negative integer',
  'claims-not-array': 'the snapshot\'s claims field is missing or not an array',
  'claims-over-cap': 'the snapshot\'s claims array exceeds the reader\'s 5000-row bound',
  'claim-rows-invalid': 'claims rows fail the reader\'s claim shape — id/repo/task/agent bounds plus safe-integer claimedAt/expiresAt',
  'messages-not-array': 'the snapshot\'s messages field is missing or not an array',
  'messages-over-cap': 'the snapshot\'s messages array exceeds the reader\'s 5000-row bound',
  'message-rows-invalid': 'messages rows fail the reader\'s message shape — id/from/to/body bounds plus safe-integer at/expiresAt',
  'invalid-rows': 'nonblank lines fail the reader\'s {v: 1, at, key} row contract — a torn append tail, a hand edit or schema drift makes the WHOLE file untrusted, not just the bad line',
  'rows-over-cap': 'valid rows reach the 5000-key bound noticeTime enforces — any NEW dedupe key throws \'notice clock capacity\' and the pass halts until rows drain',
  'future-rows': 'rows carry `at` timestamps past the read clock plus skew — noticeTime throws \'notice clock in future\' for those keys while they stay pending',
};

const EVIDENCE: Record<ClaimNoticeStoreId, string> = {
  prev: 'The evidence is <runs dir>/claim-notice-prev.json — the snapshot runClaimNoticePass diffs each pass against, rewritten atomically by writeClaimNoticePrev only after every planned notice is durable, read through readClaimNoticePrevState (src/core/fleet/claim-notice-send.ts) at PREV_MAX_BYTES (4 MiB). \'absent\' is a genuine first pass; every other read failure — oversize, unparseable, any contract deviation, claims or messages over SNAPSHOT_MAX_ROWS (5000) — returns \'unavailable\' and halts the pass as \'prev-unavailable\'. Because the halt precedes the write, a poisoned snapshot can never repair itself: every 30-second tick fails the same way until the file is fixed by hand.',
  sent: 'The evidence is <runs dir>/claim-notice-sent.jsonl — the dedupe fence runClaimNoticePass reads through readClaimNoticeSentRows (src/core/fleet/claim-notice-send.ts) at LEDGER_MAX_BYTES (4 MiB): one {v: 1, at, key} row per delivered notice, appended by appendClaimNoticeSent only after a durable send outcome. The writer self-trims to CLAIM_NOTICE_SENT_MAX_KEYS (5000) rows on append — but BOTH the reader and the append refuse a truncated read, so a file that crosses the byte bound first can never be trimmed back under it. Any single invalid row poisons the whole file the same way: readClaimNoticeSentRows returns null and every pass halts \'ledger-unavailable\' (\'sent-ledger-unreadable\').',
  clocks: 'The evidence is <runs dir>/claim-notice-clocks.jsonl — the noticeTime attempt clocks beside the sent ledger, same {v: 1, at, key} row contract and LEDGER_MAX_BYTES bound, read through the same readClaimNoticeSentRows. Rows are retired only by a fully clean pass\'s writePrevSnapshot, so every notice whose send keeps failing keeps its clock: at CLAIM_NOTICE_SENT_MAX_KEYS (5000) rows noticeTime throws \'notice clock capacity\' for any new key, and a row dated in the future makes it throw \'notice clock in future\' for that key — either way the pass reports \'ledger-unavailable\' (\'notice-clock-unavailable\') the next time a pending notice plans.',
};

const REPRO: Record<ClaimNoticeStoreId, string> = {
  prev: 'Reproduce the fold by reading <runs dir>/claim-notice-prev.json directly: stat the file for its real byte size against the reader\'s 4 MiB bound (PREV_MAX_BYTES in src/core/fleet/claim-notice-send.ts), then apply readClaimNoticePrevState\'s own contract — parseable JSON object with v: 1, state \'known\' or \'unknown\', claims and messages arrays of at most 5000 rows each satisfying the claim/message shapes, and a safe-integer asOf. Any deviation returns \'unavailable\' and halts every pass as \'prev-unavailable\'. The writer is writeClaimNoticePrev in the same module; claim-notice-view and `phm fleet claim-notices` read the same file.',
  sent: 'Reproduce the fold by reading <runs dir>/claim-notice-sent.jsonl directly: stat the file for its real byte size against the reader\'s 4 MiB bound (LEDGER_MAX_BYTES in src/core/fleet/claim-notice-send.ts), then apply readClaimNoticeSentRows\'s own contract line by line — nonblank rows must parse to {v: 1, at, key} with a safe-integer at and a key of 1-4096 chars. Any invalid row returns null and halts every pass as \'ledger-unavailable\'; a truncated read does the same and can never self-trim because appendClaimNoticeSent refuses truncated reads too. The writers are appendClaimNoticeSent and the claimNoticeFileDeps wiring in src/core/fleet/claim-notice-send.ts.',
  clocks: 'Reproduce the fold by reading <runs dir>/claim-notice-clocks.jsonl directly: same {v: 1, at, key} row contract and 4 MiB bound as the sent ledger (readClaimNoticeSentRows in src/core/fleet/claim-notice-send.ts). Then apply noticeTime\'s consumer checks: at 5000 valid rows a new key throws \'notice clock capacity\', and a row whose at is ahead of the read clock throws \'notice clock in future\' for that key — both surface as \'ledger-unavailable\' (\'notice-clock-unavailable\') pass halts. Rows drain only when a pass completes cleanly enough to reach writePrevSnapshot, which resets the file.',
};

const NO_CHANGE = 'If the file has since been compacted, reset or removed, this checkout is not the fleet install the store describes, claim→thread notice binding is deliberately unused here (no notices were ever sent or clocked), or the pressure came from a one-off notice storm that already drained — report no-change and name the evidence.';

/** Journal/path strings quoted inside prompts: scrub, flatten, cap. */
function quoted(value: string, max = MAX_CAUSE_CHARS): string {
  return scrubSecrets(value.replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim()).slice(0, max);
}

const isoOrNull = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

function sizeText(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

const pctText = (ratio: number): string => `${Math.round(ratio * 100)}%`;

/** Census sentence shared by prompts; null fields stay unquoted. */
function censusText(cell: ClaimNoticeStateCell): string {
  const parts: string[] = [];
  if (cell.bytes !== null) parts.push(`${sizeText(cell.bytes)} on disk`);
  if (cell.rows !== null) parts.push(`${cell.rows} nonblank row(s)`);
  if (cell.validRows !== null && cell.invalidRows !== null) {
    parts.push(`${cell.validRows} contract-valid, ${cell.invalidRows} invalid`);
  }
  if (cell.futureRows !== null && cell.futureRows > 0) parts.push(`${cell.futureRows} future-dated`);
  if (cell.claims !== null || cell.messages !== null) {
    const segs: string[] = [];
    if (cell.claims !== null) {
      segs.push(`${cell.claims} claim(s)`);
      if (cell.badClaims !== null && cell.badClaims > 0) segs.push(`${cell.badClaims} invalid`);
    }
    if (cell.messages !== null) {
      segs.push(`${cell.messages} message(s)`);
      if (cell.badMessages !== null && cell.badMessages > 0) segs.push(`${cell.badMessages} invalid`);
    }
    parts.push(segs.join(', '));
  }
  const span = isoOrNull(cell.atMinMs) !== null && isoOrNull(cell.atMaxMs) !== null
    ? ` Row timestamps recorded ${isoOrNull(cell.atMinMs)} through ${isoOrNull(cell.atMaxMs)}.`
    : '';
  return parts.length === 0 ? '' : ` Recorded census: ${parts.join(', ')}.${span}`;
}

function claimNoticeStateItem(cell: ClaimNoticeStateCell, repo: string): CloudBacklogItem {
  const causesKey = cell.causes.join(',');
  const hash = createHash('sha256')
    .update(`claim-notice-state:${repo.trim().toLowerCase()}:${cell.store}:${cell.kind}:${causesKey}`)
    .digest('hex').slice(0, 16);
  // Id-safe fragments: backlog ids admit [A-Za-z0-9._-] only, cap 120 total.
  const idSafe = (value: string, cap: number): string =>
    value.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, cap) || 'unknown';
  const id = `claim-notice-${cell.store}-${cell.kind}-${idSafe(cell.causes.join('-') || 'pressure', 40)}-${hash}`;

  const storeName = STORE_TITLE[cell.store];
  const halt = cell.store === 'prev'
    ? `'prev-unavailable'`
    : cell.store === 'sent'
      ? `'ledger-unavailable' ('sent-ledger-unreadable')`
      : `'ledger-unavailable' ('notice-clock-unavailable')`;

  let subject: string;
  let find: string;
  if (cell.kind === 'store-untrusted') {
    const causeList = cell.causes.map((c) => `- ${c}: ${CAUSE_TEXT[c] ?? c}`).join('\n');
    subject = `the ${storeName} is untrusted (${cell.causes.join(', ')})`;
    find = [
      `Find why the claim-notice ${storeName} reads untrusted and repair it — every detected cause is listed in the evidence.`,
      '',
      causeList,
      '',
      cell.store === 'prev'
        ? `While the file stays untrusted, readClaimNoticePrevState returns 'unavailable' and EVERY claim-notice pass halts ${halt} — claim threads silently stop hearing ASSIGNED / RELEASED / BLOCKED / VERIFIED updates even though the run tick looks healthy (the halt itself is journaled as notice-pass rows in <runs dir>/slack-bridge/outbound.jsonl). Unlike the ledger stores, a missing prev file self-heals as a first pass — it is specifically the PRESENT-but-unusable state that wedges every pass, because the halt precedes writePrevSnapshot and the file can never be rewritten by the machinery that depends on it.`
        : cell.store === 'sent'
          ? `While the file stays untrusted, readClaimNoticeSentRows returns null and EVERY claim-notice pass halts ${halt} — no notice can prove it was not already delivered, so the channel fails closed rather than risk a double-post. The self-trim cannot rescue an oversize or poisoned file: appendClaimNoticeSent refuses truncated reads and never reaches the row bound. The repair preserves dedupe semantics — keep the last contract-valid row per key, or drop rows for notices the fleet board no longer needs fenced.`
          : `While the file stays untrusted, noticeTime throws for the affected keys and the pass halts ${halt} the next time a pending notice plans its clock — sent notices are unaffected because their dedupeKeys are already fenced in the sent ledger, and a fully clean pass resets this file outright. The repair preserves retry semantics — keep the EARLIEST valid clock per key (noticeTime returns the recorded first-attempt time so retries render identical timestamps), or drop rows for notices already fenced in the sent ledger.`,
      `Check the file's custody first (privateOwnerFile's owner/mode/no-follow rules in src/core/verse/preferences.ts), look for a torn final line from an interrupted append, and verify no second writer appends outside the v1 contract. The stores, their bounds and the pass are this repository's own; whatever corrupted or filled the file (disk, a crashed writer, a manual edit, a long notice storm) may be owner-side — name it rather than working around it.`,
    ].join('\n');
  } else if (cell.kind === 'capacity-bytes') {
    subject = `the ${storeName} is at ${pctText(cell.bytesRatio ?? 0)} of its ${sizeText(CLAIM_NOTICE_STATE_MAX_BYTES)} byte bound`;
    find = cell.store === 'prev'
      ? `Find why claim-notice-prev.json keeps growing toward the reader's byte bound and shrink it BEFORE the cap wedges the channel: the snapshot is rewritten atomically each clean pass, so its size tracks the fleet board's live claim+message set — a board carrying thousands of claims or message bodies near the 8192-char bound produces a snapshot over PREV_MAX_BYTES (4 MiB), at which readClaimNoticePrevState returns 'unavailable' and EVERY pass halts 'prev-unavailable' with no self-repair path. The safe relief is upstream: the board snapshot the pass diffs (coordination state) is this repository's own machinery — check whether expired claims or stale messages should age out of the snapshot the planner actually needs, rather than truncating the file (a truncated snapshot reads 'unavailable', never 'absent').`
      : `Find why ${STORE_FILENAME[cell.store]} keeps growing toward the reader's byte bound and relieve it BEFORE the cap wedges the channel: ${cell.store === 'sent'
        ? 'the sent ledger is append-only between self-trims — long dedupeKeys (repo/id/agent/head JSON tuples) let the file cross LEDGER_MAX_BYTES (4 MiB) before the 5000-row trim ever fires, and once over the bound BOTH the reader and the append refuse it, so the mute is permanent until repaired by hand'
        : 'the clocks file drains only on fully clean passes — notices whose sends keep failing keep their clocks forever, and at the byte bound noticeTime throws \'notice clock unavailable\' for every pending key'}. At the cap the pass halts ${halt} and no notice flows. The safe relief differs per store: the sent ledger keeps the last contract-valid row per dedupeKey; the clocks file keeps the EARLIEST clock per pending key or drops rows for notices already fenced in the sent ledger — both preserve the semantics the pass enforces. The stores and their writers are this repository's own.`;
  } else {
    subject = cell.store === 'prev'
      ? `the ${storeName} holds ${cell.claims ?? 'unknown'} claims / ${cell.messages ?? 'unknown'} messages — ${pctText(cell.rowsRatio ?? 0)} of the ${CLAIM_NOTICE_STATE_MAX_ROWS}-row bound`
      : `the ${storeName} holds ${cell.rows ?? 'unknown'} of ${CLAIM_NOTICE_STATE_MAX_KEYS} row slots (${pctText(cell.rowsRatio ?? 0)})`;
    find = cell.store === 'prev'
      ? `Find why the prev snapshot is accumulating claims and messages toward the reader's row bound and shrink it BEFORE the cap wedges the channel: at SNAPSHOT_MAX_ROWS (5000) on EITHER array readClaimNoticePrevState returns 'unavailable' and every pass halts 'prev-unavailable' — the snapshot is rewritten each clean pass, so the growth is the fleet board's live claim/message set, not file churn. Expired claims and stale bus messages are the designed endings; check whether the board read the pass snapshots (coordination state in src/core/fleet/coordination.ts) retains rows past their usefulness, since the planner only diffs transitions. The relief is upstream pruning or a smaller snapshot contract — never a hand-truncated file, which reads 'unavailable' rather than 'absent'.`
      : cell.store === 'sent'
        ? `Find why claim-notice-sent.jsonl is accumulating dedupe rows toward the self-trim bound and whether the trim is becoming the growth engine: at CLAIM_NOTICE_SENT_MAX_KEYS (5000) rows every append rewrites the whole file keeping the last 4999 plus the new row — O(file) per notice — and long keys push the byte bound (the harder wedge) closer. The ledger exists to fence delivered notices forever; rows for notices long since resolved are still load-bearing for replay safety, so reaping needs a proof the transition cannot recur — check whether the planner's dedupeKey space (state/repo/id/agent/claimedAt/head tuples in src/core/fleet/claim-thread-notice.ts) churns keys for the same logical notice, which would inflate the ledger without adding coverage. The store and its writers are this repository's own.`
        : `Find why claim-notice-clocks.jsonl is accumulating pending-attempt clocks toward the noticeTime capacity bound and drain it BEFORE new notices wedge: rows are retired only by a fully clean pass — every notice whose send keeps failing (Slack down, audience gate refusing, transport erroring) keeps its clock, and at CLAIM_NOTICE_SENT_MAX_KEYS (5000) rows noticeTime throws 'notice clock capacity' for any NEW key while existing keys still resolve, so the pass degrades one notice at a time before halting outright. Check whether the send path's failure is the real bug — a permanently failing notice pins its clock forever — and whether clocks for notices already fenced in claim-notice-sent.jsonl can be reaped (they can: a sent notice never re-plans, so its clock is dead weight the next clean pass would have reset anyway). The store, the send path and the pass are this repository's own.`;
  }

  const ratioLine = cell.kind === 'capacity-bytes' && cell.bytesRatio !== null
    ? ` Measured ${pctText(cell.bytesRatio)} of the ${sizeText(CLAIM_NOTICE_STATE_MAX_BYTES)} byte bound (${sizeText(cell.bytes ?? 0)} on disk).`
    : cell.kind === 'capacity-rows' && cell.rowsRatio !== null
      ? cell.store === 'prev'
        ? ` Measured ${cell.claims ?? 'unknown'} claims and ${cell.messages ?? 'unknown'} messages — ${pctText(cell.rowsRatio)} of the ${CLAIM_NOTICE_STATE_MAX_ROWS}-row-per-array bound.`
        : ` Measured ${cell.rows ?? 'unknown'} rows — ${pctText(cell.rowsRatio)} of the ${CLAIM_NOTICE_STATE_MAX_KEYS}-row bound.`
      : '';
  const prompt = [
    `Phantom's claim-notice ${storeName} needs attention — ${subject}, the self-improvement work this backlog exists for.`,
    '',
    `${find}${ratioLine}${censusText(cell)}`,
    '',
    EVIDENCE[cell.store],
    '',
    REPRO[cell.store],
    '',
    NO_CHANGE,
  ].join('\n');
  const title = `Claim notice ${storeName} ${KIND_TITLE[cell.kind]}${cell.kind === 'store-untrusted' ? ` (${cell.causes.map((c) => quoted(c)).join(', ')})` : ''}`.slice(0, MAX_TITLE_CHARS);
  return {
    id,
    title,
    prompt,
    area: `claim-notice-${cell.store}-${cell.kind}`,
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/** The repository name the fleet-repo gate matches: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

/**
 * Backlog items for the claim-notice durable stores' measured health.
 * Total: any read or scan failure yields no items rather than throwing
 * into discovery.
 */
export async function claimNoticeStateBacklogItems(opts: ClaimNoticeStateItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || !CLOUD_REPO_PATTERN.test(repo)) return [];
    // The stores describe this install's fleet claim machinery and
    // carry no repository column — like the sibling fleet-evidence
    // feeds, only the fleet's own repository inherits the items.
    if (fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const runsDir = opts.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(opts.homeDir ?? homedir(), '.ashlr-runs');
    const nowMs = (opts.now ?? new Date()).getTime();
    const cells: ClaimNoticeStateCell[] = [];
    for (const store of ['prev', 'sent', 'clocks'] as const) {
      cells.push(...claimNoticeStateCells(scanClaimNoticeStore(store, join(runsDir, STORE_FILENAME[store]), { nowMs })));
    }
    const limit = Math.max(1, Math.min(opts.limit ?? CLAIM_NOTICE_STATE_MAX_ITEMS, CLAIM_NOTICE_STATE_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => claimNoticeStateItem(cell, repo));
  } catch {
    return [];
  }
}
