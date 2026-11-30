/**
 * Recut-sweep mint journal recurring evidence → self-improvement backlog items.
 *
 * `ashlr fleet recut-sweep [--apply]` (src/cli/fleet-recut-sweep.ts) is the
 * manual sweep behind the dirty-landed pipeline: it reads the
 * `fleet.dirty-landed.v1` report (PRs whose changed paths already match
 * master — class `landed` — or still carry unlanded work — `needs-recut` /
 * `partly-landed`), keeps only fleet bridge PRs
 * (`bridge: RQ-…` titles, base main/master, no `.github`/release/desktop
 * owner paths, ≤20 remaining paths), dedupes on `${pr}:${headSha}` against
 * the journal's own history, gates the whole pass through the recut
 * yield/stop checks, and — only under `--apply` — writes one
 * `RQ-PHX-RECUT<pr><MMDD>` drop job per surviving PR and appends one row
 * per minted job to <runs>/queue/recut-sweep.jsonl:
 *
 *   { at: <ISO-8601>, pr: <safe int ≥ 1>, headSha: <40-hex>, id: <drop-job id> }
 *
 * The id is the bare drop-job stem (`RECUT1231124`) — the queue file and
 * jobs-ledger job carry the `RQ-PHX-` prefix — and every appended row
 * survived validateDropJob, so ids match the writer's own
 * /^[A-Z0-9]{3,40}$/ contract and headSha the writer's own
 * /^[a-f0-9]{40}$/ history check. Rows are append-only dedupe evidence:
 * they record that a recut job was minted, never how it ended — the
 * minted job's launches, finishes and merge verdicts live in
 * metrics/jobs.jsonl, which the sibling outcome folds already read.
 *
 * Until now the journal's only reader was the sweep's own dedupe set —
 * `recut.has(`${pr}:${headSha}`)` skips an already-minted pair — so the
 * recurrence patterns never became work. Two evidence kinds were
 * invisible:
 *
 *  - Per-PR recurrence: the same source PR number minted recut jobs on
 *    enough distinct UTC days inside the window — each repeat means the
 *    PR's head moved again or earlier recuts never converged, and every
 *    mint spent a launch slot re-cutting the same merge bottleneck. (A
 *    same-day re-mint on a moved head is the dedupe working as designed
 *    and does not count toward the day bar.)
 *  - Fleet-wide churn: enough mints across enough distinct PRs that the
 *    dirty-landed pipeline is consuming launch slots systematically
 *    rather than for one stuck PR — the systemic version of the same
 *    friction the per-PR cell names.
 *
 * The automatic sibling, queue/recut-loop.jsonl (+ its lease journal), is
 * folded separately by recut-loop-backlog.ts — that feed covers the
 * desktop-armed recutLoopTick's own write/lease journals and joins their
 * job outcomes; this feed covers only the manual sweep's dedupe ledger,
 * whose rows carry no lease and no outcome fields of their own.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through readLedgerTail's
 *    bounded no-follow tail; nothing is written and no network, gh or
 *    git is touched. A missing, unreadable or non-file journal yields
 *    no items — the sweep is a manual verb, so an absent journal is the
 *    writer's normal quiet state, not an error; a truncated tail folds
 *    the retained rows flagged as a lower bound.
 *  - Rows count only under the writer's contract: a JSON object with a
 *    parseable `at`, a safe-integer `pr` >= 1, a `headSha` matching
 *    /^[a-f0-9]{40}$/ and an `id` matching /^[A-Z0-9]{3,40}$/ — the same
 *    fields the sweep's own history parse enforces before deduping.
 *    Non-blank lines that fail the contract are counted as corrupt
 *    evidence, never guessed; blank lines carry no record.
 *  - Materiality is recorded recurrence, never a single mint: a per-PR
 *    cell emits only at RECUT_SWEEP_MIN_ROWS rows across
 *    RECUT_SWEEP_MIN_DAYS distinct UTC days inside the 7-day window —
 *    one re-cut never queues a session — and the churn cell only at
 *    RECUT_SWEEP_CHURN_MIN_ROWS rows across the same day bar spanning
 *    RECUT_SWEEP_CHURN_MIN_PRS distinct PRs.
 *  - Fleet machinery only: the journal describes this install's
 *    dirty-landed pipeline and carries no repository column, so items
 *    emit only when the backlog target's repository name is 'phantom' —
 *    the same last-segment rule the sibling fleet-evidence sources apply.
 *  - Dedup is downstream: the item id hashes the cell key only — never
 *    counts, SHAs or timestamps — so a refresh re-derives the same id
 *    while the condition persists, a quiet window simply stops
 *    re-adding, and a recovered pipeline retires the item.
 *  - Every emitted prompt keeps the evidence framing: counts are quoted
 *    only as recorded, the span is stated, minted job ids are named so
 *    the session can join metrics/jobs.jsonl for outcomes, and the
 *    no-change escape covers transient dirty-landed bursts, deliberate
 *    sweeps and owner-side causes.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';

/** Items one call may emit; cells sort deterministically before the cap applies. */
export const RECUT_SWEEP_MAX_ITEMS = 8;
const RECUT_SWEEP_ITEM_HARD_MAX = 25;
/** The window every fold anchors on: the fleet's recurring-evidence week. */
export const RECUT_SWEEP_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Future-skew ceiling on row timestamps, the sibling feeds' one-minute
 * tolerance for same-host clock drift.
 */
export const RECUT_SWEEP_FUTURE_SKEW_MS = 60_000;
/** Rows one PR cell needs inside the window… */
export const RECUT_SWEEP_MIN_ROWS = 3;
/** …spread across at least this many distinct UTC days. */
export const RECUT_SWEEP_MIN_DAYS = 2;
/** Rows the fleet-wide churn cell needs inside the same window… */
export const RECUT_SWEEP_CHURN_MIN_ROWS = 8;
/** …spread across at least this many distinct PRs. */
export const RECUT_SWEEP_CHURN_MIN_PRS = 3;
/**
 * Bounded tail for queue/recut-sweep.jsonl. Each minted job appends one
 * ~120-byte row and the sweep caps at --limit 5 per invocation, so 256
 * KiB covers tens of thousands of mints — far beyond any honest window.
 */
export const RECUT_SWEEP_TAIL_BYTES = 256 * 1024;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Distinct minted job ids quoted inside one prompt before the remainder is summarized. */
const PROMPT_IDS_MAX = 4;
/** The journal's path inside the fleet runs dir. */
const RECUT_SWEEP_LEDGER_RELATIVE = join('queue', 'recut-sweep.jsonl');
/** The repository name the machinery serves; the gate matches on it. */
const FLEET_REPO_NAME = 'phantom';
/** The repository name the gate matches: the last path segment, lowercased. */
const fleetRepoName = (repo: string): string =>
  (repo.split('/').pop() ?? repo).trim().toLowerCase();

// ---------------------------------------------------------------------------
// Parse — one contract-valid row per line, or a counted rejection
// ---------------------------------------------------------------------------

/** One validated mint row inside the recut-sweep.jsonl tail. */
export interface RecutSweepRow {
  atMs: number;
  utcDay: string;
  pr: number;
  headSha: string;
  /** Bare drop-job stem as journaled (`RECUT<pr><MMDD>`); the queue job carries `RQ-PHX-`. */
  id: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The writer's headSha contract — enforced again by its own history parse. */
const HEAD_SHA_RE = /^[a-f0-9]{40}$/;
/** The writer's drop-job id contract — validateDropJob ran before the append. */
const JOB_ID_RE = /^[A-Z0-9]{3,40}$/;

const utcDayOf = (atMs: number): string => new Date(atMs).toISOString().slice(0, 10);

/**
 * Pure: parse recut-sweep.jsonl text into validated mint rows plus the
 * count of non-blank lines that failed the writer's contract. Blank
 * lines carry no record; malformed lines are evidence of journal
 * corruption, never guessed rows.
 */
export function parseRecutSweepLedger(text: string): { rows: RecutSweepRow[]; malformed: number } {
  const rows: RecutSweepRow[] = [];
  let malformed = 0;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    let value: unknown;
    try { value = JSON.parse(trimmed); } catch { malformed++; continue; }
    if (!isRecord(value)) { malformed++; continue; }
    const at = value['at'];
    const pr = value['pr'];
    const headSha = value['headSha'];
    const id = value['id'];
    if (typeof at !== 'string' || typeof pr !== 'number' || !Number.isSafeInteger(pr) || pr < 1
      || typeof headSha !== 'string' || !HEAD_SHA_RE.test(headSha)
      || typeof id !== 'string' || !JOB_ID_RE.test(id)) {
      malformed++;
      continue;
    }
    const atMs = Date.parse(at);
    if (!Number.isFinite(atMs)) { malformed++; continue; }
    rows.push({ atMs, utcDay: utcDayOf(atMs), pr, headSha, id });
  }
  return { rows, malformed };
}

// ---------------------------------------------------------------------------
// Fold — one pass over the parsed rows
// ---------------------------------------------------------------------------

/** One recurring mint cell: per-PR recurrence or fleet-wide churn. */
export interface RecutSweepCell {
  kind: 'pr-recut' | 'recut-churn';
  /** The source PR for pr-recut cells; null for the fleet-wide churn cell. */
  pr: number | null;
  /** Mint rows recorded inside the window. */
  rows: number;
  /** Distinct UTC days the rows landed on. */
  days: Set<string>;
  firstMs: number;
  lastMs: number;
  /** Distinct recorded head SHAs — each is a different dedupe key the sweep spent. */
  headShas: Set<string>;
  /** Every distinct minted drop-job id seen. */
  ids: Set<string>;
  /** Distinct PRs behind a churn cell; 1 for a per-PR cell. */
  prs: Set<number>;
}

const newCell = (kind: RecutSweepCell['kind'], pr: number | null): RecutSweepCell => ({
  kind, pr, rows: 0, days: new Set(),
  firstMs: Number.POSITIVE_INFINITY, lastMs: Number.NEGATIVE_INFINITY,
  headShas: new Set(), ids: new Set(), prs: new Set(),
});

/**
 * Pure: fold validated rows into cells. Rows outside the window — before
 * its start or past the evaluation time plus the sibling feeds' future
 * skew — contribute nothing. `malformed` counts non-blank lines that
 * failed the writer's contract inside the retained tail.
 */
export function foldRecutSweepRows(
  rows: readonly RecutSweepRow[],
  malformed: number,
  nowMs: number,
  windowMs: number = RECUT_SWEEP_WINDOW_MS,
): { cells: Map<string, RecutSweepCell>; malformed: number } {
  const cells = new Map<string, RecutSweepCell>();
  const windowStart = nowMs - windowMs;
  const until = nowMs + RECUT_SWEEP_FUTURE_SKEW_MS;
  const churn = newCell('recut-churn', null);
  for (const row of rows) {
    if (row.atMs < windowStart || row.atMs > until) continue;
    let cell = cells.get(`pr:${row.pr}`);
    if (cell === undefined) {
      cell = newCell('pr-recut', row.pr);
      cells.set(`pr:${row.pr}`, cell);
    }
    for (const target of [cell, churn]) {
      target.rows += 1;
      target.days.add(row.utcDay);
      target.firstMs = Math.min(target.firstMs, row.atMs);
      target.lastMs = Math.max(target.lastMs, row.atMs);
      target.prs.add(row.pr);
      target.headShas.add(row.headSha);
      target.ids.add(row.id);
    }
  }
  if (churn.rows > 0) cells.set('churn', churn);
  return { cells, malformed };
}

/** Cells meeting the recurring bars, sorted by recorded rows then key — deterministic across refreshes. */
export function recutSweepCells(
  fold: { cells: Map<string, RecutSweepCell> },
): RecutSweepCell[] {
  return [...fold.cells.values()]
    .filter((cell) => {
      if (cell.kind === 'pr-recut') {
        return cell.rows >= RECUT_SWEEP_MIN_ROWS && cell.days.size >= RECUT_SWEEP_MIN_DAYS;
      }
      return cell.rows >= RECUT_SWEEP_CHURN_MIN_ROWS
        && cell.days.size >= RECUT_SWEEP_MIN_DAYS
        && cell.prs.size >= RECUT_SWEEP_CHURN_MIN_PRS;
    })
    .sort((a, b) => b.rows - a.rows
      || (a.pr ?? 0) - (b.pr ?? 0)
      || a.kind.localeCompare(b.kind));
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is queue/recut-sweep.jsonl under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR) — the dedupe ledger `ashlr fleet recut-sweep --apply` (src/cli/fleet-recut-sweep.ts) appends one {at, pr, headSha, id} row to per minted RQ-PHX-RECUT<pr><MMDD> drop job, after the fleet.dirty-landed.v1 report filtered to fleet bridge PRs (needs-recut / partly-landed, base main/master, no owner paths) and the recut yield/stop gate passed. The journal\'s only other reader is the sweep\'s own already-recut dedupe; minted jobs\' launches, finishes and merge verdicts live in metrics/jobs.jsonl under the same runs dir, which `phm jobs yield`, `phm router outcomes` and the sibling outcome folds already read — join the quoted ids there for outcomes. The automatic sibling queue/recut-loop.jsonl is a different writer (the desktop-armed recutLoopTick) folded by its own feed.';

const NO_CHANGE = 'If the window has rolled forward, the mints were a one-off dirty-landed backlog the sweep legitimately cleared, the source PRs have since merged or closed so no further recuts can mint, the churn reflects a deliberate fleet-wide recut campaign, or the cause is owner-side or pinned ops machinery — report no-change and name the evidence.';

const WINDOW_DAYS = Math.round(RECUT_SWEEP_WINDOW_MS / 86_400_000);
const daySpan = (first: number, last: number): number =>
  Math.max(1, Math.round((last - first) / 86_400_000));

const truncationNote = (truncated: boolean): string =>
  truncated ? ' The recut-sweep.jsonl tail was truncated at the bounded read, so these counts cover only the retained bytes — treat every tally as a lower bound.' : '';

const spanText = (cell: RecutSweepCell): string =>
  `first ${new Date(cell.firstMs).toISOString()}, last ${new Date(cell.lastMs).toISOString()}`;

const idsText = (cell: RecutSweepCell): string => {
  if (cell.ids.size === 0) return '';
  const shown = [...cell.ids].slice(0, PROMPT_IDS_MAX).map((id) => `RQ-PHX-${id}`).join(', ');
  const rest = cell.ids.size - Math.min(cell.ids.size, PROMPT_IDS_MAX);
  return ` Minted job id(s): ${shown}${rest > 0 ? ` (+${rest} more)` : ''}.`;
};

function cellPrompt(cell: RecutSweepCell, truncated: boolean): string {
  const subject = cell.kind === 'pr-recut'
    ? `source PR #${cell.pr}`
    : `the fleet-wide sweep across ${cell.prs.size} distinct PR(s)`;
  const lead = cell.kind === 'pr-recut'
    ? `the recut sweep keeps re-minting recut jobs for the same source PR`
    : `the recut sweep keeps minting recut jobs across many PRs`;
  return [
    `${lead}.`,
    '',
    `Inside the ${WINDOW_DAYS}-day recut-sweep.jsonl window the ledger recorded ${cell.rows} mint row(s) for ${subject} across ${cell.days.size} distinct UTC day(s) (${daySpan(cell.firstMs, cell.lastMs)}-day span, ${spanText(cell)}), against ${cell.headShas.size} distinct recorded head SHA(s).${idsText(cell)}${truncationNote(truncated)}`,
    '',
    EVIDENCE,
    '',
    cell.kind === 'pr-recut'
      ? `Each row is one published recut drop job for PR #${cell.pr}: the sweep found its work dirty-landed or partly-landed on the base, minted a fresh RQ-PHX-RECUT job to re-apply only the remaining paths, and journaled the mint. Recurrence across days means the same bottleneck keeps regenerating — the source PR's head keeps moving under the recuts, earlier recuts landed partial again, or the job spec keeps producing work that does not survive merge. Join the minted ids in metrics/jobs.jsonl for their launch/finish/merge outcomes (an empty or reverted recut job is the sharper signal), then check the source PR's diff against what the recut jobs actually produced: is the remaining-paths list too wide, is a concurrent change repeatedly conflicting, or is the verify path letting partial lands through? If the PR has since merged, closed, or gone quiet and the window has rolled — report no-change and name the evidence.`
      : `Each row is one published recut drop job: the sweep keeps finding fleet bridge PRs whose work landed dirty or partial on the base and minting fresh RQ-PHX-RECUT jobs to re-apply the remainder. Recurrence across this many distinct PRs means the dirty-landed pipeline is consuming launch slots systematically — either merges routinely land partial (a verify or merge-queue gap upstream of the sweep) or a burst of legitimately stale PRs is being cleared. Join the minted ids in metrics/jobs.jsonl for outcomes, then check whether the same files or job kinds recur across the recuts — a concentrated path set points at one broken producer, a spread points at systemic partial-landing. If the burst was a deliberate one-off cleanup and the window has rolled — report no-change and name the evidence.`,
    '',
    `If the mints were transient, the affected PRs are resolved, the sweep was run deliberately for a known backlog, or the cause is owner-side or pinned ops machinery an agent cannot change — report no-change and name it. ${NO_CHANGE}`,
  ].join('\n');
}

function cellItem(cell: RecutSweepCell, repo: string, truncated: boolean): CloudBacklogItem {
  const key = cell.kind === 'pr-recut' ? `pr-${cell.pr}` : 'churn';
  const slug = key.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const hash = createHash('sha256').update(`recut-sweep:${key}:${repo.trim().toLowerCase()}`).digest('hex').slice(0, 16);
  const title = cell.kind === 'pr-recut'
    ? `recut sweep keeps re-minting jobs for PR #${cell.pr}`
    : 'recut sweep keeps minting jobs across many PRs';
  return {
    id: `recut-sweep-${slug}-${hash}`,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt: cellPrompt(cell, truncated),
    area: 'recut-sweep',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

// ---------------------------------------------------------------------------
// Corrupt-line cell — non-blank lines that failed the writer's contract
// ---------------------------------------------------------------------------

const CORRUPT_MIN = 3;

function corruptPrompt(malformed: number, truncated: boolean): string {
  return [
    'the recut-sweep dedupe ledger keeps carrying lines that fail its writer contract.',
    '',
    `Inside the retained tail the ledger recorded ${malformed} non-blank line(s) that are not contract-valid {at, pr, headSha, id} mint rows.${truncationNote(truncated)}`,
    '',
    EVIDENCE,
    '',
    'Every sweep pass re-parses this history to build its already-recut dedupe set — and its own parse throws on a malformed row ("ledger"), which fails the whole sweep closed rather than guessing. Recurring corrupt lines mean the journal is being appended by something other than the sweep (a crashed partial write is the honest case — the append is a single writeSync-less appendFile, so a torn line is possible), or the file was edited by hand. Check queue/recut-sweep.jsonl under the runs dir for the offending lines, confirm the only writer is fleet-recut-sweep.ts, and remove or repair torn rows so the dedupe keeps working — the sweep failing closed means no recuts mint while this persists. If the corrupt lines were a one-off torn write already past the bounded tail — report no-change and name the evidence.',
    '',
    `If the window has rolled forward, the corrupt lines were a transient torn append the later rows prove the file still parses around, or the cause is owner-side — report no-change and name it. ${NO_CHANGE}`,
  ].join('\n');
}

function corruptItem(repo: string, malformed: number, truncated: boolean): CloudBacklogItem {
  const hash = createHash('sha256').update(`recut-sweep:corrupt:${repo.trim().toLowerCase()}`).digest('hex').slice(0, 16);
  return {
    id: `recut-sweep-corrupt-${hash}`,
    title: 'recut-sweep dedupe ledger keeps carrying corrupt lines',
    prompt: corruptPrompt(malformed, truncated),
    area: 'recut-sweep',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

export interface RecutSweepItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Ledger override (default: <runsDir>/queue/recut-sweep.jsonl). */
  ledgerPath?: string;
  /** Runs dir for the ledger default; $ASHLR_RUNS_DIR wins when set. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Most items one call emits (default RECUT_SWEEP_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
  /** Injected ledger text (tests); skips the journal read when set — null means missing. */
  ledgerText?: string | null;
}

/**
 * Backlog items for the recut-sweep mint journal's recurring evidence, in
 * deterministic order. Total: any read or fold failure yields no items
 * rather than throwing into discovery.
 */
export async function recutSweepBacklogItems(opts: RecutSweepItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const nowMs = (opts.now ?? new Date()).getTime();
    let text: string | null;
    let truncated = false;
    if (opts.ledgerText !== undefined) {
      text = opts.ledgerText;
    } else {
      const home = opts.homeDir ?? homedir();
      const runsDir = opts.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(home, '.ashlr-runs');
      const ledgerPath = opts.ledgerPath ?? join(runsDir, RECUT_SWEEP_LEDGER_RELATIVE);
      const tail = await readLedgerTail(ledgerPath, RECUT_SWEEP_TAIL_BYTES);
      if (tail.state !== 'read') return [];
      text = tail.text;
      truncated = tail.truncated;
    }
    if (text === null) return [];
    const { rows, malformed } = parseRecutSweepLedger(text);
    const fold = foldRecutSweepRows(rows, malformed, nowMs);
    const cells = recutSweepCells(fold);
    const items: CloudBacklogItem[] = [];
    if (fold.malformed >= CORRUPT_MIN) items.push(corruptItem(repo, fold.malformed, truncated));
    for (const cell of cells) items.push(cellItem(cell, repo, truncated));
    if (items.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? RECUT_SWEEP_MAX_ITEMS, RECUT_SWEEP_ITEM_HARD_MAX));
    return items.slice(0, limit);
  } catch {
    return [];
  }
}
