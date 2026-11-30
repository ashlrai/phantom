/**
 * post-merge-watch.json watch-store health → self-improvement backlog items.
 *
 * Every fleet merge and revert landing is registered into the post-merge
 * watch store (~/.ashlr/authority/post-merge-watch.json, resolved by
 * postMergeWatchPath in src/core/fleet/post-merge-watch.ts — the same
 * authorityStateDir the holds and ledger stores share). The store holds
 * {v: 1, watches: [...], history: {...}, ledgerCursor} — one PostMergeWatch
 * per landing with phase 'watching' | 'reverting' | 'done', the suite and
 * CI observations, the revert state, the repair-task record and the
 * pendingLedger rows not yet appended to the authority ledger. The daemon
 * tick's advancePostMergeWatches pass (src/core/fleet/tick-hooks-live.ts)
 * steps each open watch every pass: watching watches must finalize green
 * or unproven once watchUntil + CI_PENDING_GRACE_MS has passed, reverting
 * watches must land the revert or failRevert inside MAX_REVERT_ATTEMPTS /
 * REVERT_PENDING_DEADLINE_MS, and pendingLedger rows flush at the top of
 * every pass.
 *
 * Until now the only readers were listPostMergeWatches — the Fleet API's
 * display view, which throws on a corrupt store and renders "unknown" —
 * and the cloud timeline's per-task watch lookup. Six kinds of recorded
 * evidence never became work:
 *
 *  - A store the writer's own reader rejects. readStoreUnlocked fails on
 *    an unreadable, oversized, non-JSON or off-schema file, and then
 *    EVERY advancePostMergeWatches pass returns ok:false before stepping
 *    a single watch: landings keep registering into a store nobody can
 *    read, no watch finalizes, no quarantine or revert fires, and no
 *    post-merge:result / revert:* row ever reaches the authority ledger.
 *    The whole post-merge safety machinery is dead and the only surface
 *    is a Fleet API "unknown".
 *  - Watching watches past their hard deadline. Past watchUntil +
 *    CI_PENDING_GRACE_MS the step logic has no early return left — every
 *    reachable path finalizes the watch — so an open 'watching' watch
 *    beyond that bound means the pass is not reaching it (dead tick,
 *    pass lock stuck, stepWatch hanging on a dependency) or store writes
 *    are failing. The landing's post-merge verdict is simply never
 *    produced.
 *  - Reverting watches open for over a day. Pending answers are bounded
 *    by REVERT_PENDING_DEADLINE_MS and retryable failures by
 *    MAX_REVERT_ATTEMPTS, so a 'reverting' watch this old is either
 *    waiting out a fleet KILL (legitimate but worth surfacing — a KILL
 *    held for a day is itself notable) or the pass is not reaching it.
 *  - Repair tasks that never filed. fileRepair runs exactly once, inside
 *    the revert-landed branch; a failed enqueueRepairTask records
 *    repairError on the now-done watch and NOTHING retries it — the
 *    reverted change's re-land task is silently never queued.
 *  - pendingLedger rows that outlive the flush. Rows queue only when the
 *    authority-ledger append already failed, and flushPendingLedger
 *    retries them at the top of every pass; rows still present half an
 *    hour later mean appends keep failing (or the pass is dead) and the
 *    post-merge outcome evidence is not reaching the hash-chained ledger.
 *  - Open watches approaching the store bound. MAX_WATCHES caps the
 *    watches array at 1000 and registerInto evicts only FINISHED watches
 *    — with every slot open, 'too many open post-merge watches' throws on
 *    every registration and every saveWatch, killing the pass outright.
 *
 * postMergeWatchBacklogItems carries the same store into discoverBacklog
 * so `phm improve discover` and the scheduler's autoDiscover queue the
 * investigation exactly like the fleet outcome-learning, postmerge,
 * ci-rerun and orchestration sources beside it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The store is read once through readLedgerFile's bounded
 *    no-follow read at the writer's own MAX_STORE_BYTES bound; nothing
 *    is written and no network, git or launchctl is touched. A missing
 *    file is the writer's clean empty store — landings simply never
 *    registered — and yields no items, while a file that exists but is
 *    unreadable, oversized, malformed or off the writer's own schema
 *    emits the invalid cell because that is exactly the state that
 *    makes every pass fail.
 *  - The document counts only under the writer's contract: parseStore
 *    accepts {v: 1, watches: <=1000 records passing isWatch, history
 *    with the four row arrays, ledgerCursor int|null}; the feed mirrors
 *    those checks — landingRefusal for the landing record, the same
 *    ISO/timestamp and array-shape tests — so 'invalid' means the
 *    writer's reader would reject the file too. Fields deeper than
 *    isWatch (suite internals, revert fields, repairError) are read
 *    defensively: a value of unexpected shape simply contributes no
 *    cell, never a guess.
 *  - Recurring means recorded. Overdue and stuck cells group the
 *    recorded open watches by landing repo; repair-error and
 *    pending-ledger cells quote only counts and timestamps the store
 *    itself carries. A watch that resolves simply stops re-adding —
 *    the dedup id hashes the cell kind and repo, never counts.
 *  - Fleet machinery, fleet repo. Every cell describes this install's
 *    daemon tick and authority store, so items emit only for the
 *    fleet's own repository ('phantom'), the same gate the sibling
 *    fleet-evidence feeds apply; the recorded landing repos are quoted
 *    as evidence inside the prompt.
 *  - Dedup is downstream. Item ids hash the cell kind plus the recorded
 *    repo (or the aggregate marker), so a refresh re-derives the same
 *    id while the stall persists and a recovered store stops re-adding.
 *  - Every emitted prompt keeps the evidence framing: counts are quoted
 *    only as recorded, repos, landing ids, suite/revert detail and
 *    repair errors are scrubbed and flattened to one line, lists are
 *    capped, and the brief names the store, postMergeWatchPath,
 *    advancePostMergeWatches and the tick hook with the usual no-change
 *    escape when the window no longer reproduces or the cause is
 *    owner-only (a deliberate KILL, a pinned ops revision).
 */
import { createHash } from 'node:crypto';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import {
  CI_PENDING_GRACE_MS,
  landingRefusal,
  postMergeWatchPath,
  type PostMergeWatch,
} from '../fleet/post-merge-watch.js';
import { readLedgerFile } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** The fleet's own repository label: watch-store health is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Items one call may emit: invalid, capacity, and per-repo stall cells. */
export const POST_MERGE_WATCH_MAX_ITEMS = 8;
/**
 * The writer's own store bound (MAX_STORE_BYTES in post-merge-watch.ts,
 * not exported): readLedgerFile reports 'too-large' past it, which is
 * exactly the size at which the writer's readStableRegularFile refuses —
 * so the bound doubles as the invalid evidence line.
 */
export const POST_MERGE_WATCH_STORE_MAX_BYTES = 8 * 1024 * 1024;
/** The writer's watches-array cap (MAX_WATCHES, not exported). */
const WATCH_STORE_MAX_WATCHES = 1_000;
/** Capacity cell fires at 90% of the writer's cap — early enough to act before registration throws. */
export const POST_MERGE_WATCH_CAPACITY_WARN = 900;
/**
 * A 'reverting' watch open this long is stale evidence: pending answers
 * are bounded by REVERT_PENDING_DEADLINE_MS (60 min) and retryable
 * failures by MAX_REVERT_ATTEMPTS (3), so only a held KILL or a pass
 * that never reaches it explains a day-old revert.
 */
export const POST_MERGE_WATCH_REVERT_STALE_MS = 24 * 3_600_000;
/**
 * pendingLedger rows still present this long after the watch's last
 * recorded activity mean the per-pass flush keeps failing — the rows
 * only exist because an authority-ledger append already failed once.
 */
export const POST_MERGE_WATCH_LEDGER_STALE_MS = 30 * 60_000;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Recorded detail/error text is untrusted store content; flatten, scrub and cap before quoting. */
const MAX_FIELD_CHARS = 120;
/** Example landing ids / repos quoted inside one prompt. */
const MAX_EXAMPLES = 5;

export interface PostMergeWatchItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Store override (default: postMergeWatchPath() — ~/.ashlr/authority/post-merge-watch.json). */
  storePath?: string;
  /** Injectable clock for tests (default: Date.now()). */
  nowMs?: number;
  /** Most items one call emits (default POST_MERGE_WATCH_MAX_ITEMS). */
  limit?: number;
}

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Mirrors the writer's private isIso: a short string Date.parse accepts. */
function isIso(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value));
}

/** Journal-recorded strings are unbounded text; flatten, scrub and cap before use. */
function fieldText(value: unknown, max: number): string {
  return scrubSecrets(typeof value === 'string' ? value : String(value ?? ''))
    .replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

const isoMs = (value: unknown): number | null =>
  isIso(value) ? Date.parse(value) : null;

// ---------------------------------------------------------------------------
// Store — the writer's parseStore contract, mirrored field for field
// ---------------------------------------------------------------------------

export interface PostMergeWatchStore {
  watches: PostMergeWatch[];
  /** Open watches (phase !== 'done') at read time. */
  openCount: number;
}

/**
 * Pure: validate the store document against the writer's own contract.
 * parseStore (post-merge-watch.ts) accepts only {v: 1, watches: an array
 * of at most MAX_WATCHES records passing isWatch, history carrying the
 * four row arrays with isHistoryRow rows, ledgerCursor int|null}; the
 * feed mirrors those checks — landingRefusal for the landing record,
 * the same phase/timestamp/array tests — so 'invalid' means the
 * writer's reader would reject the file too. Anything else returns
 * null: the caller reports the invalid cell, never a partial read.
 */
export function parsePostMergeWatchStore(text: string): PostMergeWatchStore | null {
  let doc: unknown;
  try { doc = JSON.parse(text); } catch { return null; }
  if (!isRecord(doc) || doc['v'] !== 1) return null;
  const watches = doc['watches'];
  if (!Array.isArray(watches) || watches.length > WATCH_STORE_MAX_WATCHES) return null;
  for (const w of watches) {
    if (!isRecord(w) || w['v'] !== 1 || landingRefusal(w['landing']) !== null ||
        (w['phase'] !== 'watching' && w['phase'] !== 'reverting' && w['phase'] !== 'done') ||
        !isIso(w['registeredAt']) || !isIso(w['watchUntil']) ||
        // The writer's isWatch accepts any non-null object here, arrays included.
        w['suite'] === null || typeof w['suite'] !== 'object' ||
        !Array.isArray(w['pendingLedger'])) return null;
  }
  const history = doc['history'];
  if (!isRecord(history)) return null;
  for (const key of ['quarantines', 'reds', 'reverts'] as const) {
    const rows = history[key];
    if (!Array.isArray(rows)) return null;
    for (const row of rows) {
      if (!isRecord(row) || typeof row['repo'] !== 'string' || !isIso(row['at']) ||
          (row['landingId'] !== null && typeof row['landingId'] !== 'string')) return null;
    }
  }
  if (!Array.isArray(history['kills'])) return null;
  const cursor = doc['ledgerCursor'];
  if (cursor !== null && !Number.isSafeInteger(cursor)) return null;
  const typed = watches as PostMergeWatch[];
  return {
    watches: typed,
    openCount: typed.filter((w) => w.phase !== 'done').length,
  };
}

// ---------------------------------------------------------------------------
// Cells — recorded stall shapes only
// ---------------------------------------------------------------------------

export type PostMergeWatchKind =
  | 'invalid'
  | 'capacity'
  | 'overdue'
  | 'revert-stuck'
  | 'repair-error'
  | 'pending-ledger';

/** One emitted cell: a machinery-health shape recorded in the store. */
export interface PostMergeWatchCell {
  kind: PostMergeWatchKind;
  /** Recorded landing repo for per-repo cells; '' for aggregate cells. */
  repo: string;
  /** Open watches inside the cell (overdue/revert-stuck), errored watches, or queued ledger rows. */
  count: number;
  /** Distinct repos inside an aggregate cell. */
  repos: string[];
  /** Newest recorded bound inside the cell (ISO), when one exists. */
  newest: string | null;
  /** Oldest recorded bound inside the cell (ISO), when one exists. */
  oldest: string | null;
  /** Up to MAX_EXAMPLES sanitized landing ids inside the cell. */
  examples: string[];
  /** Sanitized recorded detail (repair error, store read reason). */
  detail: string;
}

interface WatchFacts {
  watch: PostMergeWatch;
  repo: string;
  /** ms epoch of the watch's last recorded activity, or null when no timestamp parses. */
  activityMs: number | null;
}

function watchFacts(w: PostMergeWatch): WatchFacts {
  const activityMs = w.phase === 'done'
    ? (isoMs(w.result?.checkedAt) ?? isoMs(w.lastCheckedAt) ?? isoMs(w.registeredAt))
    : w.phase === 'reverting'
      ? (isoMs(w.revert?.startedAt) ?? isoMs(w.lastCheckedAt) ?? isoMs(w.registeredAt))
      : (isoMs(w.lastCheckedAt) ?? isoMs(w.registeredAt));
  return { watch: w, repo: w.landing.repo, activityMs };
}

/** A watching watch the step logic must have finalized: past watchUntil + the writer's own CI pending grace. */
function isOverdue(w: PostMergeWatch, nowMs: number): boolean {
  const until = isoMs(w.watchUntil);
  return w.phase === 'watching' && until !== null && nowMs - until > CI_PENDING_GRACE_MS;
}

/** A reverting watch older than the stale bound — pending answers and retry attempts are both bounded far below it. */
function isRevertStuck(w: PostMergeWatch, nowMs: number): boolean {
  if (w.phase !== 'reverting') return false;
  const started = isoMs(w.revert?.startedAt);
  return started !== null && nowMs - started > POST_MERGE_WATCH_REVERT_STALE_MS;
}

function hasRepairError(w: PostMergeWatch): boolean {
  return w.phase === 'done' && typeof w.repairError === 'string' && w.repairError.trim() !== '';
}

function pendingLedgerRows(w: PostMergeWatch): number {
  return Array.isArray(w.pendingLedger) ? w.pendingLedger.length : 0;
}

function hasStaleLedger(w: PostMergeWatch, nowMs: number): boolean {
  if (pendingLedgerRows(w) === 0) return false;
  const activity = watchFacts(w).activityMs;
  return activity === null || nowMs - activity > POST_MERGE_WATCH_LEDGER_STALE_MS;
}

function pushBound(bounds: { oldest: string | null; newest: string | null }, iso: string | null): void {
  if (iso === null) return;
  if (bounds.oldest === null || iso < bounds.oldest) bounds.oldest = iso;
  if (bounds.newest === null || iso > bounds.newest) bounds.newest = iso;
}

function boundIso(f: WatchFacts, kind: PostMergeWatchKind): string | null {
  const w = f.watch;
  const candidate = kind === 'revert-stuck' ? w.revert?.startedAt
    : kind === 'repair-error' ? w.result?.checkedAt
    : w.watchUntil;
  return isIso(candidate) ? candidate : null;
}

function groupByRepo(facts: readonly WatchFacts[], pick: (w: PostMergeWatch) => boolean,
  kind: PostMergeWatchKind): PostMergeWatchCell[] {
  const groups = new Map<string, WatchFacts[]>();
  for (const f of facts) {
    if (!pick(f.watch)) continue;
    const key = f.repo === '' ? '(unrecorded repo)' : f.repo;
    const list = groups.get(key);
    if (list === undefined) groups.set(key, [f]);
    else list.push(f);
  }
  const cells: PostMergeWatchCell[] = [];
  for (const [repo, list] of groups) {
    const bounds = { oldest: null as string | null, newest: null as string | null };
    for (const f of list) pushBound(bounds, boundIso(f, kind));
    const repairError = kind === 'repair-error'
      ? fieldText(list.map((f) => f.watch.repairError).find((e): e is string => typeof e === 'string' && e.trim() !== '') ?? '', MAX_FIELD_CHARS)
      : '';
    cells.push({
      kind,
      repo,
      count: list.length,
      repos: repo === '(unrecorded repo)' ? [] : [repo],
      newest: bounds.newest,
      oldest: bounds.oldest,
      examples: list.slice(0, MAX_EXAMPLES).map((f) => fieldText(f.watch.landing?.id, 80)).filter((s) => s !== ''),
      detail: repairError,
    });
  }
  return cells.sort((a, b) => b.count - a.count || a.repo.localeCompare(b.repo));
}

/**
 * Pure: emit-worthy cells from a validated store. invalid and capacity
 * are aggregate; overdue, revert-stuck, repair-error and pending-ledger
 * group the recorded watches (per repo where the landing names one).
 */
export function postMergeWatchCells(store: PostMergeWatchStore | null, invalidReason: string | null,
  nowMs: number): PostMergeWatchCell[] {
  const cells: PostMergeWatchCell[] = [];
  if (store === null) {
    cells.push({
      kind: 'invalid', repo: '', count: 0, repos: [], newest: null, oldest: null, examples: [],
      detail: fieldText(invalidReason ?? 'the store could not be read or validated', MAX_FIELD_CHARS),
    });
    return cells;
  }
  if (store.openCount >= POST_MERGE_WATCH_CAPACITY_WARN) {
    cells.push({
      kind: 'capacity', repo: '', count: store.openCount,
      repos: [...new Set(store.watches.filter((w) => w.phase !== 'done')
        .map((w) => (w.landing as { repo?: unknown }).repo).filter((r): r is string => typeof r === 'string'))]
        .sort().slice(0, MAX_EXAMPLES),
      newest: null, oldest: null, examples: [], detail: '',
    });
  }
  const facts = store.watches.map(watchFacts);
  cells.push(...groupByRepo(facts, (w) => isOverdue(w, nowMs), 'overdue'));
  cells.push(...groupByRepo(facts, (w) => isRevertStuck(w, nowMs), 'revert-stuck'));
  cells.push(...groupByRepo(facts, (w) => hasRepairError(w), 'repair-error'));
  // pending-ledger is one aggregate cell: the authority ledger is shared
  // infrastructure, so the queued rows are evidence about the append
  // path, not about any one repo's landing.
  const ledgerFacts = facts.filter((f) => hasStaleLedger(f.watch, nowMs));
  if (ledgerFacts.length > 0) {
    const rows = ledgerFacts.reduce((sum, f) => sum + pendingLedgerRows(f.watch), 0);
    const bounds = { oldest: null as string | null, newest: null as string | null };
    for (const f of ledgerFacts) pushBound(bounds, f.watch.watchUntil);
    cells.push({
      kind: 'pending-ledger', repo: '', count: rows,
      repos: [...new Set(ledgerFacts.map((f) => f.repo).filter((r) => r !== ''))].sort().slice(0, MAX_EXAMPLES),
      newest: bounds.newest, oldest: bounds.oldest,
      examples: ledgerFacts.slice(0, MAX_EXAMPLES).map((f) => fieldText(f.watch.landing?.id, 80)).filter((s) => s !== ''),
      detail: '',
    });
  }
  // Severity order: dead machinery first, then capacity, then the per-repo stalls deepest-first.
  const rank = (c: PostMergeWatchCell): number =>
    c.kind === 'invalid' ? 0 : c.kind === 'capacity' ? 1 :
    c.kind === 'pending-ledger' ? 2 : c.kind === 'overdue' ? 3 :
    c.kind === 'revert-stuck' ? 4 : 5;
  return cells.sort((a, b) => rank(a) - rank(b) || b.count - a.count || a.repo.localeCompare(b.repo));
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is ~/.ashlr/authority/post-merge-watch.json — the post-merge watch store postMergeWatchPath resolves under the shared authority state dir (~/.ashlr/authority, alongside holds.json and the hash-chained ledger). Every fleet merge and revert landing registers a PostMergeWatch {v:1, phase watching|reverting|done, ci, suite, revert, repairTaskId/repairError, pendingLedger}; the daemon tick advances them through advancePostMergeWatches (src/core/fleet/post-merge-watch.ts, wired in src/core/fleet/tick-hooks-live.ts). The only other readers are listPostMergeWatches (the Fleet API display, which throws on a corrupt store) and the cloud timeline — no self-improvement feed read the store\'s own health until now.';

function cellTitle(cell: PostMergeWatchCell): string {
  const base = cell.kind === 'invalid'
    ? 'Post-merge watch store is unreadable — the whole watch pass is failing'
    : cell.kind === 'capacity'
      ? `Post-merge watch store near its ${WATCH_STORE_MAX_WATCHES}-watch cap`
      : cell.kind === 'overdue'
        ? `Post-merge watches overdue past deadline on ${cell.repo}`
        : cell.kind === 'revert-stuck'
          ? `Post-merge revert stuck open over a day on ${cell.repo}`
          : cell.kind === 'repair-error'
            ? `Post-merge repair task never filed on ${cell.repo}`
            : `Post-merge watch ledger rows stuck unflushed (${cell.count})`;
  return base.slice(0, MAX_TITLE_CHARS);
}

function cellId(cell: PostMergeWatchCell): string {
  const key = cell.kind === 'invalid' || cell.kind === 'capacity' || cell.kind === 'pending-ledger'
    ? cell.kind
    : `${cell.kind}:${cell.repo}`;
  return `fleet-post-merge-watch-${createHash('sha256').update(`post-merge-watch:${key}`).digest('hex').slice(0, 16)}`;
}

function repoList(repos: readonly string[]): string {
  return repos.length === 0 ? '' : ` Recorded repos include: ${repos.join(', ')}.`;
}

function cellPrompt(cell: PostMergeWatchCell, counts: { open: number; total: number } | null): string {
  const scope = cell.kind === 'invalid'
    ? `The post-merge watch store exists but fails the writer's own read contract${cell.detail !== '' ? ` (${cell.detail})` : ''} — every advancePostMergeWatches pass returns ok:false before stepping a watch, so landings keep registering into a store nobody can read: no watch finalizes, no quarantine or revert fires, and no post-merge:result or revert:* row reaches the authority ledger.`
    : cell.kind === 'capacity'
      ? `${cell.count} watches are still open against the store's ${WATCH_STORE_MAX_WATCHES}-watch bound — registerInto evicts only finished watches, so once every slot is open 'too many open post-merge watches' throws on every registration and every saveWatch and the pass dies outright.`
      : cell.kind === 'pending-ledger'
        ? `${cell.count} ledger rows across ${cell.repos.length || 'unattributed'} watch(es) are still queued in pendingLedger half an hour after the watch's last recorded activity — the rows exist only because an authority-ledger append already failed, and flushPendingLedger retries them at the top of every pass, so the appends keep failing or the pass is not running.`
        : cell.kind === 'overdue'
          ? `${cell.count} 'watching' watch(es) on ${cell.repo} are past watchUntil + CI_PENDING_GRACE_MS — past that bound the step logic has no early return left and every reachable path finalizes the watch, so the pass is not reaching them or store writes are failing.`
          : cell.kind === 'revert-stuck'
            ? `${cell.count} 'reverting' watch(es) on ${cell.repo} have been open for over 24 hours — pending answers are bounded by REVERT_PENDING_DEADLINE_MS (60 min) and retryable failures by MAX_REVERT_ATTEMPTS (3), so the revert is either waiting out a fleet KILL or the pass is not reaching it.`
            : `${cell.count} finished watch(es) on ${cell.repo} carry a recorded repairError${cell.detail !== '' ? ` — '${cell.detail}'` : ''} — fileRepair runs exactly once inside the revert-landed branch and nothing retries a failed enqueueRepairTask, so the reverted change's re-land task was never queued.`;
  const examples = cell.examples.length === 0 ? '' : ` Example landing ids: ${cell.examples.join(', ')}.`;
  const times = [
    cell.oldest !== null && cell.newest !== null && cell.oldest !== cell.newest
      ? `recorded bounds span ${cell.oldest} to ${cell.newest}` : null,
    cell.newest !== null && cell.oldest === cell.newest ? `recorded bound ${cell.newest}` : null,
  ].filter((s): s is string => s !== null).join('; ');
  const snapshot = counts === null
    ? ' The store could not be validated, so no watch counts are recorded — unknown stays unknown.'
    : ` The store currently records ${counts.total} watch(es), ${counts.open} still open — a snapshot, not a journal: watches that finalized since simply leave the open set, and done watches are pruned after seven days.`;
  return [
    `Phantom's post-merge watch machinery may be stalled — merges that went red after landing rely on this pass to verify, revert and file repairs, and a dead or stuck pass means that evidence silently stops.`,
    '',
    `${scope}${repoList(cell.repos)}${examples}`,
    '',
    EVIDENCE,
    '',
    `Find which side owns the stall before changing anything: check whether the daemon tick is running at all and whether advancePostMergeWatches returns ok:false each pass (the store read, the pass lock under ~/.ashlr/authority/.post-merge-watch.pass.lock, or a stepWatch dependency hanging — ciStatus, runSuiteAt, landRevert, enqueueRepairTask); for overdue or revert-stuck cells check lastCheckedAt freshness and whether a fleet KILL is deliberately held; for repair-error cells read the recorded error and check whether the repair task exists under a different dedupe key; for pending-ledger cells check the authority ledger append path (appendLedger in src/core/authority/ledger.ts) and the store's own write path. If the store is healthy now — watches finalized, rows flushed, repairs filed — report no-change and name the evidence; a deliberate operator KILL or a pinned ops revision is owner-side, name it rather than working around it.${times === '' ? '' : ` ${times}.`}${snapshot}`,
  ].join('\n');
}

/**
 * Backlog items for the post-merge watch store's recorded health. Total:
 * a missing store is a clean empty source and any read or parse failure
 * yields the invalid cell rather than throwing into discovery.
 */
export async function postMergeWatchBacklogItems(
  opts: PostMergeWatchItemsOptions,
): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const nowMs = opts.nowMs ?? Date.now();
    const storePath = opts.storePath ?? postMergeWatchPath();

    const read = await readLedgerFile(storePath, POST_MERGE_WATCH_STORE_MAX_BYTES);
    if (read.state === 'missing') return [];
    if (read.state !== 'read') {
      const cells = postMergeWatchCells(null, `the store read returned '${read.state}'`, nowMs);
      return emitItems(cells, repo, null, opts.limit);
    }
    const store = parsePostMergeWatchStore(read.text);
    const cells = postMergeWatchCells(store, store === null ? 'the store failed the writer\'s schema' : null, nowMs);
    return emitItems(cells, repo, store === null ? null : { open: store.openCount, total: store.watches.length }, opts.limit);
  } catch {
    return [];
  }
}

function emitItems(cells: PostMergeWatchCell[], repo: string, counts: { open: number; total: number } | null,
  limit: number | undefined): CloudBacklogItem[] {
  const bounded = Math.max(1, Math.min(limit ?? POST_MERGE_WATCH_MAX_ITEMS, POST_MERGE_WATCH_MAX_ITEMS));
  return cells.slice(0, bounded).map((cell) => ({
    id: cellId(cell),
    title: cellTitle(cell),
    prompt: cellPrompt(cell, counts),
    area: 'post-merge-watch',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  }));
}
