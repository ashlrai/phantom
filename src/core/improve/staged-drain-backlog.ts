/**
 * Staged-push drain tick journal recurring adverse evidence →
 * self-improvement backlog items.
 *
 * `staged_drain.py` (RQ-SELFRUN-STAGED-DRAIN, contrib/mac/staged_drain.py
 * behind contrib/mac/staged-drain.sh) is one deterministic tick for the
 * Mac host — no model turn, no token creation, the only network call a
 * read-only `gh api repos/ashlrai/<repo>/actions/runs?status=queued`
 * poll across the five sibling repos. Fired from launchd
 * (com.ashlr.staged-drain.plist.in, StartInterval) or a dispatchd tick,
 * it drains `$STAGED_DRAIN_WORK/staged-pushes.tsv` (default
 * /workspace/phantom-work/staged-pushes.tsv) in row order under an
 * advisory lock: PARKED rows are skipped, any row touching a `.github`
 * or `release*` path component is committed onto a local
 * `staged-drain/<job>` branch with the diff written to `handoff/`
 * instead of ever pushing, and every other staged row goes to the
 * pinned publisher (`$STAGED_DRAIN_PUBLISH`, default
 * ~/.ashlr-runs/bin/publish.sh) only. The tick holds — changing
 * nothing — while the summed queued Actions runs reach the threshold
 * (default 50) or the poll itself fails, and each processed row is
 * marked `done` or `failed` in place: terminal rows are never
 * reprocessed.
 *
 * Every tick prints `<local-ts> STAGED_DRAIN <msg>` lines through
 * log() — `time.strftime("%F %T")` local wall time, the same stamp
 * convention dispatchd.log uses — and launchd's StandardOutPath
 * appends them to <runs>/logs/staged-drain.out.log under the fleet
 * runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR; the plist
 * template pins __LOG_DIR__ to $HOME/.ashlr-runs/logs). The journal's
 * vocabulary is the tick's own outcome surface:
 *
 *  - `staged=0 drain=idle` — no TSV or no actionable staged rows;
 *  - `read=failed drain=hold` — the TSV could not be read (before
 *    the staged count AND again inside the lock);
 *  - `poll=failed drain=hold` — the queued-runs poll failed, so the
 *    tick holds fail-closed while staged rows wait;
 *  - `queued=<n> threshold=<t> drain=hold staged=<m>` — the summed
 *    queued Actions runs reached the threshold: the designed
 *    backpressure hold, recorded only while staged rows wait;
 *  - `queued=<n> threshold=<t> drain=proceed staged=<m>[ dry-run]` —
 *    the gate opened;
 *  - `lock=unavailable drain=hold` / `lock=busy drain=hold` — the
 *    lock file could not be opened / another tick holds it;
 *  - `write=failed` — the TSV rewrite after processing failed, so
 *    rows keep their `staged` status and the NEXT tick reprocesses
 *    them — publish.sh or handoff() runs again for work already
 *    attempted;
 *  - `done=<n> failed=<n> skipped=<n>` / `planned=<n> skipped=<n>` —
 *    per-pass summaries;
 *  - per-row lines inside a proceed pass:
 *    `row=<n> outcome=skipped reason=malformed` (an unparseable TSV
 *    line, skipped forever and never marked),
 *    `row=<n> job=<j> outcome=skipped route=parked|terminal`
 *    (designed skips),
 *    `row=<n> job=<j> outcome=plan route=<r>[ reason=<b>]` (dry-run
 *    only),
 *    `row=<n> job=<j> outcome=done route=<handoff|publish>`
 *    (success),
 *    `row=<n> job=<j> outcome=failed route=none reason=<b>` (the row
 *    itself is invalid — bad-job, repo-not-allowlisted, bad-base or
 *    paths-unavailable — and is marked `failed`, terminal),
 *    `row=<n> job=<j> outcome=failed route=<handoff|publish>
 *    reason=<e>` (the drain machinery failed — the handoff git/scrub
 *    chain's wt-unavailable/base-unresolved/read-tree-failed/
 *    add-failed/write-tree-failed/diff-failed/empty/scrub-hit/
 *    scrub-error/commit-failed/branch-failed/diff-write-failed, or
 *    the publisher's publisher-unavailable/publish-timeout/
 *    publish-error/publish-exit-<n> — and is marked `failed`,
 *    terminal).
 *
 * Until now the journal had no reader anywhere in src/: the only
 * consumer of staged-drain.out.log was launchd's own log file, the
 * TSV's row statuses are read by nothing but the drain's next pass,
 * and the handoff diffs land in a directory no fold scans. A drain
 * whose publisher kept failing, whose gh poll kept failing, whose
 * lock stayed wedged, or whose TSV kept rejecting rows looked like a
 * healthy scheduled tick — `staged=0 drain=idle` lines on the quiet
 * days and a `done=… failed=…` summary nobody counted — while staged
 * pushes silently never landed. stagedDrainBacklogItems carries the
 * journal into discoverBacklog like the sibling ops-side feeds.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The log is read once through readLedgerTail's
 *    bounded no-follow tail; nothing is written and no process, git
 *    or network is touched. A missing, non-file or unreadable log is
 *    the writer's normal state — the launchd unit is an install
 *    sketch, not a guarantee — and yields no items rather than an
 *    error; a truncated tail folds the retained rows flagged as a
 *    lower bound.
 *  - Rows count only under the writer's contract: a parseable local
 *    timestamp, the `STAGED_DRAIN` marker, and a message inside the
 *    pinned vocabulary above — the closed reason sets for the failed
 *    row kinds, the two lock states, the hold/proceed/summary shapes.
 *    Telemetry (`staged=0 drain=idle`, proceed lines, done/plan/
 *    parked/terminal skips) is the designed-healthy surface and never
 *    becomes evidence; malformed lines, off-contract messages and
 *    unstamped stderr noise are dropped, never guessed.
 *  - Adverse means recorded recurrence, never a single bad tick: a
 *    cell emits only at STAGED_DRAIN_MIN_ROWS adverse rows across
 *    STAGED_DRAIN_MIN_DAYS distinct UTC days inside the 7-day
 *    window — one failed publish or one saturated afternoon never
 *    queues a session's worth of work.
 *  - Job-subject rows aggregate per kind (plus route for the
 *    machinery-failure kind and lock state for the lock kind): the
 *    job ids are ephemeral staged-push names, so recurrence across
 *    distinct jobs — not one job's bad luck — is the systemic
 *    signal, and the distinct-job count is quoted in the prompt.
 *  - The saturation cell is the designed gate, not a defect by
 *    itself: hold lines exist only while staged rows wait, so
 *    recurrence means pushes are starving on a chronic Actions
 *    backlog — the prompt names retuning the repo set or threshold
 *    as the in-repo question and pins/host state as the likely
 *    owner-side cause.
 *  - Fleet machinery only: the journal describes this install's
 *    staged-push pipeline and carries no repository column, so items
 *    emit only when the backlog target's repository name is
 *    'phantom', the same last-segment rule the sibling
 *    fleet-evidence sources apply.
 *  - Dedup is downstream. The item id hashes the cell key only, so a
 *    refresh re-derives the same id while the condition persists —
 *    the stored prompt re-asserts with the current counts — and a
 *    quiet window simply stops re-adding.
 *  - Every emitted prompt keeps the evidence framing: counts are
 *    quoted only as recorded, the span is stated, the no-change
 *    escape names transient incidents, deliberate holds, owner-side
 *    causes and pinned ops machinery.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { localTimestamp } from '../fleet/runs-parked-queue.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; cells sort deterministically before the cap applies. */
export const STAGED_DRAIN_MAX_ITEMS = 8;
const STAGED_DRAIN_ITEM_HARD_MAX = 25;
/** The window every fold anchors on: the fleet's recurring-evidence week. */
export const STAGED_DRAIN_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Future-skew ceiling on log timestamps, the sibling feeds' one-minute
 * tolerance for same-host clock drift.
 */
export const STAGED_DRAIN_FUTURE_SKEW_MS = 60_000;
/** Adverse rows one cell needs inside the window… */
export const STAGED_DRAIN_MIN_ROWS = 3;
/** …spread across at least this many distinct UTC days. */
export const STAGED_DRAIN_MIN_DAYS = 2;
/**
 * Bounded tail for staged-drain.out.log. A quiet tick logs one idle
 * line per StartInterval (~5 min → ~12 KiB/day), so 1 MiB covers
 * months of journal; event bursts are tiny lines too.
 */
export const STAGED_DRAIN_TAIL_BYTES = 1024 * 1024;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Journal-recorded text is unbounded; flatten, scrub and cap before use. */
const FIELD_MAX = 160;
/** Distinct recorded detail strings quoted inside one prompt before the remainder is summarized. */
const PROMPT_DETAILS_MAX = 3;
/** The journal's path inside the fleet runs dir. */
const STAGED_DRAIN_LOG_RELATIVE = join('logs', 'staged-drain.out.log');
/** The repository name the machinery serves; the gate matches on it. */
const FLEET_REPO_NAME = 'phantom';
/** The repository name the gate matches: the last path segment, lowercased. */
const fleetRepoName = (repo: string): string =>
  (repo.split('/').pop() ?? repo).trim().toLowerCase();

export type StagedDrainKind =
  | 'row-malformed' | 'row-invalid' | 'row-failed'
  | 'poll-failed' | 'read-failed' | 'lock-held'
  | 'queue-saturated' | 'write-failed';

/** One validated adverse line inside the staged-drain.out.log tail. */
export interface StagedDrainRow {
  atMs: number;
  utcDay: string;
  kind: StagedDrainKind;
  /** Job id the writer recorded on row lines; null for subject-less kinds. */
  subject: string | null;
  /** Cell-splitting facet: the drain route for row-failed, the lock state for lock-held; null otherwise. */
  facet: string | null;
  /** Recorded reason/detail, scrubbed/flattened/capped; null when the row carries none. */
  detail: string | null;
}

// ---------------------------------------------------------------------------
// Kind table — the writer's pinned adverse vocabulary
// ---------------------------------------------------------------------------

type KindSpec = {
  /** Item title; '{facet}' expands to the cell's facet for facet-keyed kinds. */
  title: string;
  /** Prompt lead sentence; '{facet}' expands likewise. */
  lead: string;
  /** What one recorded row means, plus where the agent should look. */
  investigate: string;
};

const KINDS: Record<StagedDrainKind, KindSpec> = {
  'row-malformed': {
    title: 'staged-push TSV keeps carrying unparseable rows',
    lead: 'the staged-push drain keeps skipping malformed TSV rows',
    investigate: 'Each row is one staged-pushes.tsv line parse() rejected — fewer than five tab fields or only whitespace/comments-adjacent — logged as `row=<n> outcome=skipped reason=malformed`. Malformed lines are skipped forever and never marked, so they are re-skipped on every tick and stay in the file permanently. Recurrence means whatever appends staged rows is writing lines outside the schema v1 contract (job<TAB>repo<TAB>worktree<TAB>base<TAB>status[<TAB>files][<TAB>note]) — find the producer (the staged-push staging path under /workspace/phantom-work or its generator) and fix the row shape it emits; do not "fix" the drain to accept them.',
  },
  'row-invalid': {
    title: 'staged-push rows keep failing route validation',
    lead: 'staged-push rows keep being marked failed at route validation',
    investigate: 'Each row is one staged row route_plan() rejected — bad-job (outside [A-Za-z0-9._-] or `..`/`.lock`-suffixed), repo-not-allowlisted (outside the seven-repo ALLOWED set), bad-base (not a hex commit) or paths-unavailable (no files field and the worktree could not be inspected) — and the drain marked it `failed`, terminal, never retried. Recurrence across distinct jobs means the staging producer keeps minting rows the drain contract refuses; the recorded reason names which gate trips. Check the staged-pushes.tsv rows themselves and whatever writes them — the fix belongs in the producer or the contract, not in loosening route_plan.',
  },
  'row-failed': {
    title: 'staged-push drain keeps failing rows at {facet}',
    lead: 'the staged-push drain keeps failing rows on the {facet} route',
    investigate: 'Each row is one staged push the drain attempted and marked `failed`, terminal — never retried. On the handoff route the recorded reasons are the git/scrub chain\'s own: wt-unavailable or base-unresolved (the worktree or base commit is gone), read-tree/add/write-tree/diff/commit-failed/branch-failed/diff-write-failed (git plumbing errors), empty (the staged diff was empty), scrub-hit or scrub-error (the pinned scrub.pl gate). On the publish route they are publisher-unavailable (publish.sh missing/not executable), publish-timeout, publish-error or publish-exit-<n> (the pinned publisher itself failed). The recorded reason is quoted bounded — start there: scrub-hit rows mean staged content trips the secret gate and need a human look, publisher failures point at ~/.ashlr-runs/bin/publish.sh custody (pinned ops machinery — name it, do not edit the live copy), and vanished worktrees mean the staging side is reaping or moving trees the TSV still references.',
  },
  'poll-failed': {
    title: 'staged-push drain keeps failing its queued-runs poll',
    lead: 'the staged-push drain\'s queued-Actions-runs poll keeps failing',
    investigate: 'Each row is one tick whose `gh api repos/ashlrai/<repo>/actions/runs?status=queued` poll across the five sibling repos returned nonzero, threw, or produced a non-integer — the drain holds fail-closed (`poll=failed drain=hold`) and changes nothing while staged rows wait. Recurrence means staged pushes starve without any row ever being attempted: check gh auth on the host, API rate limits, and whether the sibling repos or the actions/runs endpoint shape changed. The poll is the writer\'s only network call and is deliberately fail-closed; a host-side gh outage is the likely cause — report no-change with the evidence if it is transient or owner-side.',
  },
  'read-failed': {
    title: 'staged-push drain keeps failing to read its TSV',
    lead: 'the staged-push drain keeps failing to read staged-pushes.tsv',
    investigate: 'Each row is one tick that could not read $STAGED_DRAIN_WORK/staged-pushes.tsv — once before counting staged rows and again inside the lock — logging `read=failed drain=hold`. Recurrence means the work file is missing mid-check, permission-denied, a symlink (the writer refuses isfile-or-symlink at the first gate but the read itself can still fail), or the work dir is on a filesystem that keeps failing. Every staged push is frozen while this persists. Check the TSV\'s existence, ownership and mode on the host and whatever produces it; the drain holding is correct behavior — the cause is upstream or host-side.',
  },
  'lock-held': {
    title: 'staged-push drain keeps stalling on its lock ({facet})',
    lead: 'the staged-push drain keeps stalling on its lock — {facet}',
    investigate: 'Each row is one tick that could not take the staged-pushes.tsv.lock advisory lock: `lock=busy` means another process holds the flock (overlapping ticks or a wedged holder), `lock=unavailable` means the lock file itself could not be opened for writing. The tick holds rather than piling up waiters, so recurrence starves every staged push. For busy, look for a second staged-drain process or a tick that outlives its StartInterval (a publish.sh call can run up to PUBLISH_TIMEOUT=1800s against a ~300s interval — overlapping ticks are the designed case the lock exists for, so chronic busy means publishes routinely exceed the interval). For unavailable, check the work dir\'s writability and whether the .lock path is a symlink or on a failing filesystem.',
  },
  'queue-saturated': {
    title: 'staged-push drain keeps holding on a saturated Actions backlog',
    lead: 'the staged-push drain keeps holding because queued Actions runs stay at the threshold',
    investigate: 'Each row is one tick that summed the queued Actions run count across locus, lexicon, ashlr-md, ashlr-stack and ashlr-plugin at or above the threshold (default 50) while staged rows waited — the designed backpressure hold (`queued=<n> threshold=<t> drain=hold staged=<m>`). The gate is working as intended; recurrence across days means the backlog is chronically saturated and staged pushes effectively never drain. Check whether the saturation is real (the sibling repos\' Actions queues genuinely full — owner-side capacity) or the repo set/threshold needs retuning for current fleet volume; STAGED_DRAIN_REPOS and STAGED_DRAIN_THRESHOLD are the writer\'s own knobs. If saturation is the designed steady state, report no-change and name the evidence.',
  },
  'write-failed': {
    title: 'staged-push drain keeps failing to persist row statuses',
    lead: 'the staged-push drain keeps failing to write staged-pushes.tsv back',
    investigate: 'Each row is one pass that processed staged rows but failed the atomic TSV rewrite (`write=failed`) — mkstemp/os.replace under the work dir threw. The in-memory done/failed marks never persisted, so the next tick re-reads the old `staged` statuses and reprocesses every row: publish.sh or handoff() runs again for work already attempted (the publisher\'s own dedupe is the only fence), and a persistently failing rewrite means rows are retried forever while their real outcome is invisible. Check the work dir\'s writability, free space and whether staged-pushes.tsv itself became read-only or a symlink; the drain\'s other holds (read/poll/lock) failing alongside points at a shared filesystem cause.',
  },
};

// ---------------------------------------------------------------------------
// Parse — timestamped STAGED_DRAIN lines only, pinned bodies only
// ---------------------------------------------------------------------------

const LINE_RE = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) STAGED_DRAIN (.*)$/;
/** The writer's row-line job field is whatever TSV column 0 held — capture lazily, never assume the JID shape (invalid rows are exactly the ones that fail it). */
const ROW_RE = /^row=\d+ job=(.*?) outcome=(\S+?)(?: route=(\S+?))?(?: reason=(.*))?$/;
/** The writer's malformed-row line carries no job field: `row=<n> outcome=skipped reason=malformed`. */
const MALFORMED_RE = /^row=\d+ outcome=skipped reason=malformed$/;
/** route_plan's invalid-route reasons — a closed set in staged_drain.py. */
const INVALID_REASONS = new Set(['bad-job', 'repo-not-allowlisted', 'bad-base', 'paths-unavailable']);
/** handoff() and publish()'s failure returns — a closed set plus publish-exit-<digits>. */
const FAILED_REASONS = new Set([
  'wt-unavailable', 'base-unresolved', 'read-tree-failed', 'add-failed',
  'write-tree-failed', 'diff-failed', 'empty', 'scrub-hit', 'scrub-error',
  'commit-failed', 'branch-failed', 'diff-write-failed',
  'publisher-unavailable', 'publish-timeout', 'publish-error',
]);
const PUBLISH_EXIT_RE = /^publish-exit-\d+$/;
const SATURATED_RE = /^queued=(\d+) threshold=(\d+) drain=hold staged=(\d+)$/;
const LOCK_RE = /^lock=(busy|unavailable) drain=hold$/;

/** Journal-recorded text is unbounded; flatten, scrub and cap before use. */
function fieldText(value: string, max = FIELD_MAX): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

const utcDayOf = (atMs: number): string => new Date(atMs).toISOString().slice(0, 10);

function push(rows: StagedDrainRow[], stamp: { at: string; ms: number }, kind: StagedDrainKind,
  subject: string | null, facet: string | null, detail: string | null): void {
  rows.push({
    atMs: stamp.ms,
    utcDay: utcDayOf(stamp.ms),
    kind,
    subject: subject !== null && subject.trim() !== '' ? fieldText(subject) : null,
    facet,
    detail: detail !== null && detail.trim() !== '' ? fieldText(detail) : null,
  });
}

/**
 * Pure: parse staged-drain.out.log text into validated adverse rows.
 * Only lines carrying the writer's `<local-ts> STAGED_DRAIN <msg>`
 * stamp and a body inside the pinned vocabulary survive; idle,
 * proceed, summary and designed-skip lines, telemetry, unstamped
 * noise and off-contract messages are dropped — they simply never
 * become evidence.
 */
export function parseStagedDrainLog(text: string): StagedDrainRow[] {
  const rows: StagedDrainRow[] = [];
  for (const line of text.split('\n')) {
    const m = LINE_RE.exec(line.endsWith('\r') ? line.slice(0, -1) : line);
    if (m === null) continue;
    const stamp = localTimestamp(m[1]!);
    if (!Number.isFinite(stamp.ms)) continue;
    const body = m[2]!;
    if (body === 'poll=failed drain=hold') { push(rows, stamp, 'poll-failed', null, null, null); continue; }
    if (body === 'read=failed drain=hold') { push(rows, stamp, 'read-failed', null, null, null); continue; }
    if (body === 'write=failed') { push(rows, stamp, 'write-failed', null, null, null); continue; }
    const lock = LOCK_RE.exec(body);
    if (lock !== null) { push(rows, stamp, 'lock-held', null, lock[1]!, null); continue; }
    const sat = SATURATED_RE.exec(body);
    if (sat !== null) {
      // The writer only reaches this line while actionable staged rows
      // exist, so staged>=1 is contractual; staged=0 is off-contract.
      if (Number(sat[3]) >= 1) push(rows, stamp, 'queue-saturated', null, null, null);
      continue;
    }
    if (MALFORMED_RE.test(body)) {
      push(rows, stamp, 'row-malformed', null, null, null);
      continue;
    }
    if (!body.startsWith('row=')) continue;
    const rm = ROW_RE.exec(body);
    if (rm === null) continue;
    const outcome = rm[2]!;
    if (outcome !== 'failed') continue;
    const route = rm[3];
    const reason = rm[4];
    if (route === 'none') {
      if (reason !== undefined && INVALID_REASONS.has(reason)) {
        push(rows, stamp, 'row-invalid', rm[1]!, null, reason);
      }
      continue;
    }
    if ((route === 'handoff' || route === 'publish')
      && reason !== undefined
      && (FAILED_REASONS.has(reason) || PUBLISH_EXIT_RE.test(reason))) {
      push(rows, stamp, 'row-failed', rm[1]!, route, reason);
    }
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Fold — one pass over the parsed rows
// ---------------------------------------------------------------------------

/** One recurring adverse cell inside the window. */
export interface StagedDrainCell {
  kind: StagedDrainKind;
  /** Cell-splitting facet (drain route or lock state); null for unfaceted kinds. */
  facet: string | null;
  /** Adverse rows recorded inside the window. */
  rows: number;
  /** Distinct UTC days the rows landed on. */
  days: Set<string>;
  firstMs: number;
  lastMs: number;
  /** Deduped bounded detail strings (recorded reasons), for prompt evidence. */
  details: string[];
  /** Distinct job ids behind a job-subject cell. */
  jobs: Set<string>;
}

/** The fold's output: cells keyed 'kind' or 'kind:facet'. */
export interface StagedDrainFold {
  cells: Map<string, StagedDrainCell>;
}

const newCell = (kind: StagedDrainKind, facet: string | null): StagedDrainCell => ({
  kind, facet, rows: 0, days: new Set(),
  firstMs: Number.POSITIVE_INFINITY, lastMs: Number.NEGATIVE_INFINITY,
  details: [], jobs: new Set(),
});

const cellKeyOf = (kind: StagedDrainKind, facet: string | null): string =>
  facet === null ? kind : `${kind}:${facet}`;

/**
 * Pure: fold validated rows into per-kind cells, split by facet for
 * the route- and lock-keyed kinds. Rows outside the window — before
 * its start or past the evaluation time plus the sibling feeds'
 * future skew — contribute nothing.
 */
export function foldStagedDrainRows(
  rows: readonly StagedDrainRow[],
  nowMs: number,
  windowMs: number = STAGED_DRAIN_WINDOW_MS,
): StagedDrainFold {
  const fold: StagedDrainFold = { cells: new Map() };
  const windowStart = nowMs - windowMs;
  const until = nowMs + STAGED_DRAIN_FUTURE_SKEW_MS;
  for (const row of rows) {
    if (row.atMs < windowStart || row.atMs > until) continue;
    const key = cellKeyOf(row.kind, row.facet);
    let cell = fold.cells.get(key);
    if (cell === undefined) {
      cell = newCell(row.kind, row.facet);
      fold.cells.set(key, cell);
    }
    cell.rows += 1;
    cell.days.add(row.utcDay);
    cell.firstMs = Math.min(cell.firstMs, row.atMs);
    cell.lastMs = Math.max(cell.lastMs, row.atMs);
    if (row.subject !== null) cell.jobs.add(row.subject);
    if (row.detail !== null) {
      const text = fieldText(row.detail);
      if (text !== '' && !cell.details.includes(text) && cell.details.length < PROMPT_DETAILS_MAX) {
        cell.details.push(text);
      }
    }
  }
  return fold;
}

/** Cells meeting the recurring bars, sorted by recorded rows then key — deterministic across refreshes. */
export function stagedDrainCells(fold: StagedDrainFold): StagedDrainCell[] {
  return [...fold.cells.values()]
    .filter((cell) => cell.rows >= STAGED_DRAIN_MIN_ROWS && cell.days.size >= STAGED_DRAIN_MIN_DAYS)
    .sort((a, b) => b.rows - a.rows || cellKeyOf(a.kind, a.facet).localeCompare(cellKeyOf(b.kind, b.facet)));
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is logs/staged-drain.out.log under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR) — the launchd StandardOutPath of com.ashlr.staged-drain (contrib/mac/com.ashlr.staged-drain.plist.in), fed by contrib/mac/staged_drain.py\'s log() as `<local-ts> STAGED_DRAIN <msg>` lines, one deterministic tick that drains $STAGED_DRAIN_WORK/staged-pushes.tsv (default /workspace/phantom-work/staged-pushes.tsv): PARKED rows skip, .github/release*-touching rows hand off as local staged-drain/<job> branches plus handoff/<job>.diff, every other staged row goes to the pinned publisher (~/.ashlr-runs/bin/publish.sh), and the tick holds while queued Actions runs across the five sibling repos reach the threshold or the gh poll fails. Failed and invalid rows are marked `failed` in the TSV — terminal, never retried — and until this feed nothing read the journal: the TSV\'s statuses are read only by the drain\'s own next pass and the handoff diffs by no fold.';

const NO_CHANGE = 'If the window has rolled forward, the failures were a transient gh, git, scrub or publisher incident the later ticks recovered from, the holds reflect deliberate config (threshold or repo set intentionally set, work dir intentionally parked), or the cause is owner-side or pinned ops machinery (the publish.sh/scrub.pl copies under ~/.ashlr-runs/bin, host gh auth, the work dir itself) — report no-change and name the evidence.';

const WINDOW_DAYS = Math.round(STAGED_DRAIN_WINDOW_MS / 86_400_000);
const daySpan = (first: number, last: number): number =>
  Math.max(1, Math.round((last - first) / 86_400_000));

const truncationNote = (truncated: boolean): string =>
  truncated ? ' The staged-drain.out.log tail was truncated at the bounded read, so these counts cover only the retained bytes — treat every tally as a lower bound.' : '';

const spanText = (cell: StagedDrainCell): string =>
  `first ${new Date(cell.firstMs).toISOString()}, last ${new Date(cell.lastMs).toISOString()}`;

const detailsText = (cell: StagedDrainCell): string =>
  cell.details.length === 0
    ? ''
    : ` Recorded detail(s): ${cell.details.map((d) => `'${d}'`).join(', ')}.`;

function cellPrompt(cell: StagedDrainCell, truncated: boolean): string {
  const spec = KINDS[cell.kind];
  const facetText = cell.facet === null ? '' : ` '${cell.facet}'`;
  const jobsText = cell.jobs.size > 0 ? `, spanning ${cell.jobs.size} distinct job(s)` : '';
  const lead = spec.lead.replaceAll('{facet}', cell.facet ?? '');
  return [
    `${lead}.`,
    '',
    `Inside the ${WINDOW_DAYS}-day staged-drain.out.log window the ledger recorded ${cell.rows} adverse row(s)${facetText} across ${cell.days.size} distinct UTC day(s) (${daySpan(cell.firstMs, cell.lastMs)}-day span, ${spanText(cell)})${jobsText}.${detailsText(cell)}${truncationNote(truncated)}`,
    '',
    EVIDENCE,
    '',
    spec.investigate,
    '',
    `If the window has rolled forward, the failure was transient and already fixed, the hold was deliberate config, the cause is pinned/host-side machinery an agent cannot change, or the evidence does not reproduce — report no-change and name it. ${NO_CHANGE}`,
  ].join('\n');
}

function cellItem(cell: StagedDrainCell, repo: string, truncated: boolean): CloudBacklogItem {
  const spec = KINDS[cell.kind];
  const key = cellKeyOf(cell.kind, cell.facet);
  const slug = key.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const hash = createHash('sha256').update(`staged-drain:${key}:${repo.trim().toLowerCase()}`).digest('hex').slice(0, 16);
  return {
    id: `staged-drain-${slug}-${hash}`,
    title: spec.title.replaceAll('{facet}', cell.facet ?? '').slice(0, MAX_TITLE_CHARS),
    prompt: cellPrompt(cell, truncated),
    area: 'staged-drain',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

export interface StagedDrainItemsOptions {
  /** Backlog target in owner/name form; the journal describes the fleet repo only. */
  repo: string;
  /** Log override (default: <runsDir>/logs/staged-drain.out.log). */
  logPath?: string;
  /** Runs dir for the log default; $ASHLR_RUNS_DIR wins when set. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Most items one call emits (default STAGED_DRAIN_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/**
 * Backlog items for the staged-push drain journal's recurring
 * adverse cells, in deterministic order. Total: any read or fold
 * failure yields no items rather than throwing into discovery.
 */
export async function stagedDrainBacklogItems(opts: StagedDrainItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(home, '.ashlr-runs');
    const logPath = opts.logPath ?? join(runsDir, STAGED_DRAIN_LOG_RELATIVE);
    const tail = await readLedgerTail(logPath, STAGED_DRAIN_TAIL_BYTES);
    if (tail.state !== 'read') return [];
    const nowMs = (opts.now ?? new Date()).getTime();
    const fold = foldStagedDrainRows(parseStagedDrainLog(tail.text), nowMs);
    const cells = stagedDrainCells(fold);
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? STAGED_DRAIN_MAX_ITEMS, STAGED_DRAIN_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => cellItem(cell, repo, tail.truncated));
  } catch {
    return [];
  }
}
