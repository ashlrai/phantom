/**
 * Wall-scan containment-refused verdicts → self-improvement backlog items.
 *
 * dispatchd's two wall scanners — ab_scan (usage/quota patterns) and
 * ab_auth_scan (auth-failure streaks) in contrib/mac/dispatchd.py —
 * match a provider wall pattern in a finished job's fresh log tail and
 * then must prove the run's outcome before placing a lane hold. That
 * proof runs through ab_run(), whose third return channel is the
 * containment check: ab_contained() must accept the job's .base
 * worktree path (absolute, no dot segments, not a symlink or
 * non-directory, realpath-stable, directly inside the pinned worktree
 * root with a safe name, outside the denied roots — the runs dir
 * itself, ~/.codex*, ~/.phantom, Keychains, and any path matching
 * vault|/.ashlr-runs/|/g1-pass/|/quarantine/) before any git call is
 * allowed. When it refuses, ab_run() returns src 'unknown' — "no
 * hold" — and the scanner appends one line through ev() to the
 * runs-ROOT <runs>/dispatch-events.log:
 *
 *   YYYY-MM-DD HH:MM:SS USAGE_LIMIT_SEEN <lane> <job> <pattern>: worktree path refused (containment), no hold
 *   YYYY-MM-DD HH:MM:SS AUTH_FAILURE_SEEN <lane> <job> <pattern>: worktree path refused (containment), no hold
 *
 * The same verdict slot carries two sibling outcomes this feed does
 * not claim: 'helper_unavailable, no hold' (the pinned git-safe
 * helper failed ab_gs_ok() — those land as autobackoff_skip /
 * authbackoff_skip metric rows in metrics/jobs.jsonl, which
 * backoff-skip-backlog folds) and 'run produced work, no hold' (the
 * protection working as designed — the wall did not kill the run).
 * The containment verdict is the third disarm class and the only one
 * with NO metric row at all: it exists solely as this journal line.
 *
 * The disarm is permanent per job, not per tick. ab_scan writes the
 * job's .autobackoff.seen marker before ab_run() runs, so a
 * containment-refused job is never re-evaluated; ab_auth_scan
 * persists verdict 'skip' into .authfail.seen, which never counts
 * toward the AB_AUTH_MIN=2 failure streak — so on the auth side the
 * refused job also starves the streak bar, not just the hold. Every
 * containment row is therefore a detected wall whose lane keeps
 * launching with its protection off: the fleet dispatches into
 * walled provider capacity while the hold machinery built for exactly
 * this case stays disarmed, and nothing in jobs.jsonl records it.
 *
 * Until now the only readers counted the lines undifferentiated:
 * mineIncidentSignals (src/core/fleet/incident-gate.ts) folds every
 * USAGE_LIMIT_SEEN/AUTH_FAILURE_SEEN line into a generic
 * event-usage-limit/event-auth-failure lane-error signal regardless
 * of verdict — a 'run produced work' line counts the same as a
 * containment refusal — and the friction fold bumps its usage/auth
 * totals the same way. Neither can say the difference between a wall
 * the fleet survived and a wall the fleet can never again verify.
 * backoffContainmentBacklogItems carries the containment verdict —
 * and only that verdict — into discoverBacklog.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The runs-root dispatch-events.log is read once through
 *    readLedgerTail's bounded no-follow tail; nothing is written and
 *    no network is touched. A missing, unreadable or oversized-tail-
 *    miss yields no items. The candidate-order trap applies: the
 *    planner-side queue/dispatch-events.log is a DIFFERENT stream —
 *    this feed reads the runs-root file dispatchd.py's ev() appends
 *    to, never the queue candidate.
 *  - Rows count only under the writer's contract: a parseable
 *    'YYYY-MM-DD HH:MM:SS' stamp inside the window (the log's local
 *    wall time read as UTC, the same convention the sibling
 *    dispatch-events.log folds apply), one of the two SEEN verbs,
 *    lane/job/pattern tokens inside the producer's own shapes, and a
 *    verdict suffix inside the closed three-verdict vocabulary —
 *    'worktree path refused (containment), no hold' folds, the two
 *    sibling verdicts fold as context only, and any other suffix on a
 *    well-formed row lands in the per-family 'unrecognized' cell so
 *    pinned-writer drift stays visible instead of bypassing the fold.
 *    Timestamped rows that fail the event shape count as malformed,
 *    never guessed; non-SEEN event kinds are simply not evidence.
 *  - Recurring means recorded across distinct jobs and days: a cell
 *    emits only at BACKOFF_CONTAINMENT_MIN_JOBS distinct job ids
 *    across BACKOFF_CONTAINMENT_MIN_DAYS distinct UTC days inside the
 *    window. Both scanners write at most one containment row per job
 *    (the seen markers above), so distinct jobs — never raw line
 *    counts — is the exact recurrence measure.
 *  - Cells key on (scanner family, lane): the refusal is a property
 *    of ab_run()'s path check on the job's worktree, not of which
 *    wall pattern happened to match — the same refused path refuses
 *    every pattern, so pattern ids are recorded tallies inside the
 *    cell, never the cell key. The two families stay separate cells
 *    because the usage and auth scanners fail and starve differently
 *    (the auth 'skip' verdict also blocks the streak bar).
 *  - Truncation is stated, never hidden: when the bounded tail cuts
 *    older rows, every prompt says the counts are a lower bound.
 *  - Fleet machinery only: the journal describes this install's
 *    dispatch machinery and carries no repository column, so items
 *    emit only when the backlog target's repository name is
 *    'phantom' — the same last-segment rule the sibling
 *    fleet-evidence sources apply. Dedup is downstream: the item id
 *    hashes the cell identity (family and lane or the unrecognized
 *    family — never counts, patterns or timestamps), so a refresh
 *    re-derives the same id while the pattern persists and a quiet
 *    window simply stops re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';

/** Items one call may emit; cells are bounded by family x lane x closed-vocabulary diversity. */
export const BACKOFF_CONTAINMENT_MAX_ITEMS = 8;
const BACKOFF_CONTAINMENT_ITEM_HARD_MAX = 25;
/** Evidence window: the sibling fleet-evidence convention. */
export const BACKOFF_CONTAINMENT_WINDOW_HOURS = 168;
/**
 * Bounded tail of the append-only journal — the same 8 MiB the sibling
 * fleet folds (ready-lock, flash-refused, remap, fleet-gap,
 * worktree-retire, reap-timeout) read this log at. At the observed
 * dispatch cadence that covers several days of ticks; prompts state
 * any truncation as a lower bound.
 */
export const BACKOFF_CONTAINMENT_TAIL_BYTES = 8 * 1024 * 1024;
/** Distinct job ids a cell needs inside the window… */
export const BACKOFF_CONTAINMENT_MIN_JOBS = 3;
/** …spread across at least this many distinct UTC days. */
export const BACKOFF_CONTAINMENT_MIN_DAYS = 2;
/** Journal path under the runs dir: the runs-ROOT file dispatchd.py's ev() appends to (never queue/dispatch-events.log, a different stream). */
export const BACKOFF_CONTAINMENT_EVENTS_RELATIVE = 'dispatch-events.log';
/** The fleet's own repository label: wall-verdict evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** The writer's job-id shape (dispatchd.py JID), bounded for the fold. */
const JOB_ID = /^[A-Za-z0-9._-]{1,128}$/;
/** The stricter prompt-safe job-id shape used for quoted examples. */
const SAFE_JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Lane-id shape the sibling folds apply to this journal's lane tokens. */
const LANE = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,63}$/;
/** Wall-pattern id shape: the producers' snake_case pattern names, bounded. */
const PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Example job ids quoted per cell inside one prompt. */
const MAX_EXAMPLE_JOBS = 3;
/** Distinct pattern ids quoted per containment cell before the remainder is summarized. */
const MAX_PATTERNS = 8;
/** Distinct lane tokens quoted per unrecognized cell before the remainder is summarized. */
const MAX_CELL_LANES = 6;
/** Suffix samples quoted per unrecognized cell. */
const MAX_SUFFIX_SAMPLES = 3;

/** The two scanner families the SEEN verbs name; they stay separate cells because they fail differently. */
export type BackoffContainmentFamily = 'usage' | 'auth';

/** The verdict kinds a well-formed SEEN row can carry. */
export type BackoffContainmentKind = 'containment' | 'helper-skip' | 'produced-work' | 'unrecognized';

export interface BackoffContainmentItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding dispatch-events.log; $ASHLR_RUNS_DIR wins when absolute, else ~/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Evidence window in hours (default BACKOFF_CONTAINMENT_WINDOW_HOURS). */
  windowHours?: number;
  /** Journal override (default: <runsDir>/dispatch-events.log). */
  journalPath?: string;
  /** Most items one call emits (default BACKOFF_CONTAINMENT_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/** One recurring cell: a (family, lane) containment group or a per-family unrecognized-verdict group. */
export interface BackoffContainmentCell {
  /** 'containment:<family>:<lane>' for refusal cells, 'unrecognized:<family>' for verdict drift. */
  cellKey: string;
  /** The scanner family the verb names. */
  family: BackoffContainmentFamily;
  /** The recorded lane token on containment cells; null on unrecognized cells. */
  lane: string | null;
  /** Distinct job ids inside the window — the recurring count. */
  jobs: number;
  /** Distinct UTC days the cell's rows span inside the window. */
  days: number;
  /** Total valid rows folded into the cell. */
  rows: number;
  /** Sorted distinct recorded pattern ids on containment cells (capped); empty on unrecognized cells. */
  patterns: string[];
  /** Distinct lane tokens observed on unrecognized cells (capped); empty on containment cells. */
  lanes: string[];
  /** Up to MAX_EXAMPLE_JOBS prompt-safe job ids. */
  examples: string[];
  /** Up to MAX_SUFFIX_SAMPLES recorded verdict suffixes on unrecognized cells; empty otherwise. */
  suffixSamples: string[];
  /** ISO bounds of the cell's recorded rows; null when none carried a usable timestamp. */
  firstSeen: string | null;
  lastSeen: string | null;
}

export interface BackoffContainmentFold {
  cells: BackoffContainmentCell[];
  /** Timestamped SEEN rows whose body failed the event/lane/job/pattern contract. */
  malformedLines: number;
  /** Context tallies for the sibling verdicts this feed does not claim (never cells). */
  helperSkipRows: number;
  helperSkipJobs: number;
  helperSkipDays: number;
  producedRows: number;
  producedJobs: number;
  producedDays: number;
}

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

const dayOfMs = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/**
 * The log's local wall-time stamps carry no zone; reading them as UTC
 * keeps every row on one clock — the same convention
 * reap-timeout-backlog.ts and the other dispatch-events.log folds
 * apply to this journal.
 */
function eventMs(date: string, clock: string): number {
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(clock)) return NaN;
  const ms = Date.parse(date + 'T' + clock + 'Z');
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === date ? ms : NaN;
}

// ---------------------------------------------------------------------------
// Fold — one pass over the journal tail
// ---------------------------------------------------------------------------

const LINE = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) (.*)$/;
const SEEN_VERB = /^(USAGE_LIMIT_SEEN|AUTH_FAILURE_SEEN) /;
const SEEN_BODY = /^(\S+) (\S+) (\S+): (.*)$/;

/** The three verdict suffixes the pinned writer emits, mirrored from ab_scan/ab_auth_scan's ev() calls. */
const CONTAINMENT_SUFFIX = 'worktree path refused (containment), no hold';
const HELPER_SUFFIX = 'helper_unavailable, no hold';
const PRODUCED_SUFFIX = 'run produced work, no hold';

interface ParsedRow {
  ms: number;
  family: BackoffContainmentFamily;
  kind: BackoffContainmentKind;
  lane: string;
  job: string;
  pattern: string;
  suffix: string;
}

/**
 * Parse one journal line's post-timestamp remainder into a wall-scan
 * verdict row. Returns null when the line is not a SEEN event at all,
 * 'malformed' when it carries a SEEN verb but fails the writer's body
 * contract, and a ParsedRow otherwise — including 'unrecognized' for a
 * well-formed row whose verdict suffix sits outside the closed
 * vocabulary.
 */
function parseRow(rest: string, ms: number): ParsedRow | 'malformed' | null {
  const verb = SEEN_VERB.exec(rest);
  if (verb === null) return null;
  const family: BackoffContainmentFamily = verb[1] === 'USAGE_LIMIT_SEEN' ? 'usage' : 'auth';
  const body = SEEN_BODY.exec(rest.slice(verb[0].length));
  if (body === null) return 'malformed';
  const lane = body[1]!;
  const job = body[2]!;
  const pattern = body[3]!;
  const suffix = body[4]!;
  if (!LANE.test(lane) || !JOB_ID.test(job) || !PATTERN.test(pattern)) return 'malformed';
  const kind: BackoffContainmentKind =
    suffix === CONTAINMENT_SUFFIX ? 'containment'
    : suffix === HELPER_SUFFIX ? 'helper-skip'
    : suffix === PRODUCED_SUFFIX ? 'produced-work'
    : 'unrecognized';
  return { ms, family, kind, lane, job, pattern, suffix };
}

interface Acc {
  jobs: Set<string>;
  days: Set<string>;
  rows: number;
  patterns: Set<string>;
  lanes: Set<string>;
  examples: string[];
  suffixSamples: string[];
  firstMs: number | null;
  lastMs: number | null;
}

const newAcc = (): Acc => ({
  jobs: new Set(), days: new Set(), rows: 0, patterns: new Set(), lanes: new Set(),
  examples: [], suffixSamples: [], firstMs: null, lastMs: null,
});

const touch = (acc: Acc, parsed: ParsedRow): void => {
  acc.rows += 1;
  acc.jobs.add(parsed.job);
  acc.days.add(dayOfMs(parsed.ms));
  if (SAFE_JOB_ID.test(parsed.job)
      && acc.examples.length < MAX_EXAMPLE_JOBS && !acc.examples.includes(parsed.job)) {
    acc.examples.push(parsed.job);
  }
  acc.firstMs = acc.firstMs === null ? parsed.ms : Math.min(acc.firstMs, parsed.ms);
  acc.lastMs = acc.lastMs === null ? parsed.ms : Math.max(acc.lastMs, parsed.ms);
};

/**
 * Pure: fold one journal tail into per-(family, lane) containment
 * cells plus per-family unrecognized-verdict cells. Only SEEN rows
 * inside [nowMs - windowHours, nowMs] count; other event kinds,
 * out-of-window rows and malformed bodies are skipped. The two sibling
 * verdicts accumulate as fold-level context — they are other feeds'
 * evidence and the protection working, never cells.
 */
export function foldBackoffContainmentEvents(text: string, nowMs: number, windowHours: number): BackoffContainmentFold {
  const since = nowMs - windowHours * 3_600_000;
  const until = nowMs;
  const fold: BackoffContainmentFold = {
    cells: [], malformedLines: 0,
    helperSkipRows: 0, helperSkipJobs: 0, helperSkipDays: 0,
    producedRows: 0, producedJobs: 0, producedDays: 0,
  };
  const containment = new Map<string, { family: BackoffContainmentFamily; lane: string; acc: Acc }>();
  const unrecognized = new Map<BackoffContainmentFamily, Acc>();
  const helperJobs = new Set<string>();
  const helperDays = new Set<string>();
  const producedJobs = new Set<string>();
  const producedDays = new Set<string>();

  for (const line of text.split('\n')) {
    const m = LINE.exec(line);
    if (m === null) {
      // A timestamped row that fails the event shape is corrupt; unrelated
      // non-event text (a partial append) is simply not evidence.
      if (/^\d{4}-\d{2}-\d{2} /.test(line)) fold.malformedLines += 1;
      continue;
    }
    const rest = m[3]!;
    // The writer's event kinds all open with an uppercase token; a
    // timestamped row that does not is corrupt journal content, the same
    // malformed accounting the sibling dispatch-events.log folds apply.
    if (!/^[A-Z]/.test(rest)) { fold.malformedLines += 1; continue; }
    const ms = eventMs(m[1]!, m[2]!);
    if (!Number.isFinite(ms)) { fold.malformedLines += 1; continue; }
    if (ms < since || ms > until) continue;
    const parsed = parseRow(rest, ms);
    if (parsed === 'malformed') { fold.malformedLines += 1; continue; }
    if (parsed === null) continue;

    if (parsed.kind === 'helper-skip' || parsed.kind === 'produced-work') {
      // Sibling verdicts: the helper check is backoff-skip-backlog's
      // metric-row evidence; a produced-work verdict is the protection
      // working. Both are context tallies, never cells.
      if (parsed.kind === 'helper-skip') {
        fold.helperSkipRows += 1;
        helperJobs.add(parsed.job);
        helperDays.add(dayOfMs(ms));
      } else {
        fold.producedRows += 1;
        producedJobs.add(parsed.job);
        producedDays.add(dayOfMs(ms));
      }
      continue;
    }

    if (parsed.kind === 'containment') {
      const key = `containment:${parsed.family}:${parsed.lane}`;
      let cell = containment.get(key);
      if (cell === undefined) {
        cell = { family: parsed.family, lane: parsed.lane, acc: newAcc() };
        containment.set(key, cell);
      }
      touch(cell.acc, parsed);
      if (cell.acc.patterns.size < MAX_PATTERNS * 4) cell.acc.patterns.add(parsed.pattern);
      continue;
    }

    // 'unrecognized': verdict-drift evidence per scanner family — the
    // suffix is writer-level, so lane/job stay tallies, not the key.
    let acc = unrecognized.get(parsed.family);
    if (acc === undefined) { acc = newAcc(); unrecognized.set(parsed.family, acc); }
    touch(acc, parsed);
    if (acc.lanes.size < MAX_CELL_LANES) acc.lanes.add(parsed.lane);
    if (acc.suffixSamples.length < MAX_SUFFIX_SAMPLES && !acc.suffixSamples.includes(parsed.suffix)) {
      acc.suffixSamples.push(parsed.suffix === '' ? '(none)' : parsed.suffix.slice(0, 120));
    }
  }

  fold.helperSkipJobs = helperJobs.size;
  fold.helperSkipDays = helperDays.size;
  fold.producedJobs = producedJobs.size;
  fold.producedDays = producedDays.size;

  const toCell = (cellKey: string, family: BackoffContainmentFamily, lane: string | null, acc: Acc): BackoffContainmentCell => ({
    cellKey,
    family,
    lane,
    jobs: acc.jobs.size,
    days: acc.days.size,
    rows: acc.rows,
    patterns: [...acc.patterns].sort(),
    lanes: [...acc.lanes].sort(),
    examples: acc.examples,
    suffixSamples: acc.suffixSamples,
    firstSeen: acc.firstMs === null ? null : new Date(acc.firstMs).toISOString(),
    lastSeen: acc.lastMs === null ? null : new Date(acc.lastMs).toISOString(),
  });

  fold.cells = [
    ...[...containment.entries()].map(([key, cell]) => toCell(key, cell.family, cell.lane, cell.acc)),
    ...[...unrecognized.entries()].map(([family, acc]) => toCell(`unrecognized:${family}`, family, null, acc)),
  ].sort((a, b) => b.jobs - a.jobs || b.rows - a.rows || a.cellKey.localeCompare(b.cellKey));
  return fold;
}

// ---------------------------------------------------------------------------
// Cells — recurring evidence only
// ---------------------------------------------------------------------------

/**
 * Pure: cells whose recorded wall-verdict evidence reaches the
 * recurring bars — enough distinct jobs across enough distinct UTC
 * days. Sorted by distinct-job count descending — the hardest
 * patterns first — then row count, then cell key.
 */
export function backoffContainmentCells(fold: BackoffContainmentFold): BackoffContainmentCell[] {
  return fold.cells
    .filter((cell) => cell.jobs >= BACKOFF_CONTAINMENT_MIN_JOBS && cell.days >= BACKOFF_CONTAINMENT_MIN_DAYS)
    .sort((a, b) => b.jobs - a.jobs || b.rows - a.rows || a.cellKey.localeCompare(b.cellKey));
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is dispatch-events.log at the root of the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR) — the runs-ROOT append-only journal contrib/mac/dispatchd.py\'s ev() writes each tick, a different stream from queue/dispatch-events.log (planner events) and from metrics/jobs.jsonl (the metric() receipts). ab_scan and ab_auth_scan — the usage/quota and auth-failure wall scanners — emit the SEEN family: on a finished job\'s fresh log tail matching a provider wall pattern they call ab_run() to prove the run\'s outcome before holding the lane, and ab_run()\'s containment check ab_contained() must accept the job\'s .base worktree path (absolute, no dot segments, not a symlink or non-directory, realpath-stable, directly inside the pinned worktree root with a safe name, outside the denied roots) before any git call. A refusal returns src \'unknown\' and the scanner records `<verb> <lane> <job> <pattern>: worktree path refused (containment), no hold` — no metric row exists for this verdict; the sibling verdicts are `helper_unavailable, no hold` (autobackoff_skip/authbackoff_skip metric rows, folded by backoff-skip-backlog) and `run produced work, no hold` (the protection working). The scanners, ab_contained()\'s rule list, the .autobackoff.seen/.authfail.seen markers and the pinned git-safe helper are Security-reviewed ops machinery in contrib/mac/dispatchd.py that agents never edit live.';

const NO_CHANGE = 'If the window has rolled forward, the refusals traced to a deliberate operator state (worktrees intentionally placed outside the pinned root for a maintenance window, a lane parked on manual holds), the worktree layout was already fixed or re-conformed, this checkout is not the fleet repository the journal describes, or the cause is pinned/host-side machinery — report no-change and name the evidence.';

const boundNote = (lowerBound: boolean): string =>
  lowerBound ? ' The journal tail was truncated at the bounded read, so these counts cover only the retained window — a lower bound, not the full window.' : '';

function seenText(cell: BackoffContainmentCell): string {
  if (cell.firstSeen === null || cell.lastSeen === null) return '';
  return cell.firstSeen === cell.lastSeen
    ? ` Recorded ${cell.firstSeen}.`
    : ` Recorded ${cell.firstSeen} through ${cell.lastSeen}.`;
}

function examplesText(cell: BackoffContainmentCell): string {
  return cell.examples.length === 0 ? '' : ` Example job ids: ${cell.examples.join(', ')}.`;
}

function contextText(fold: BackoffContainmentFold): string {
  const parts: string[] = [];
  if (fold.helperSkipJobs > 0) {
    parts.push(`${fold.helperSkipJobs} distinct job(s) recorded the sibling 'helper_unavailable, no hold' verdict (${fold.helperSkipRows} row(s) across ${fold.helperSkipDays} UTC day(s)) — the pinned-helper disarm backoff-skip-backlog owns through its metric rows`);
  }
  if (fold.producedJobs > 0) {
    parts.push(`${fold.producedJobs} distinct job(s) recorded 'run produced work, no hold' (${fold.producedRows} row(s) across ${fold.producedDays} UTC day(s)) — walls the scanners verified as survived, the protection working`);
  }
  return parts.length === 0 ? '' : ` Window context: ${parts.join('; ')}.`;
}

const FAMILY_TEXT: Record<BackoffContainmentFamily, { verb: string; wall: string; starve: string; hunt: string }> = {
  usage: {
    verb: 'USAGE_LIMIT_SEEN',
    wall: 'usage/quota',
    starve: 'ab_scan writes the job\'s .autobackoff.seen marker before ab_run() runs, so a containment-refused job is never re-evaluated — that wall\'s protection is off for the job permanently',
    hunt: 'whether the named jobs\' .base worktree paths genuinely fail ab_contained() — inspect field 3 of a few <job>.base files under the runs dir against the rule list (absolute path, no dot segments, not a symlink or non-directory, realpath-stable, directly inside the pinned worktree root with a safe name, outside the denied roots including the runs dir itself, g1-pass and quarantine) — and whether this repository\'s worktree provisioning (the bridge and launch paths under src/ that create or place job worktrees, plus any outside-seat or node-pool job classes that legitimately run elsewhere) keeps producing layouts the pinned check refuses. A fleet whose worktrees moved root — a renamed checkout, a symlinked Projects dir, jobs staged under a different convention — refuses every wall on every job at once; a single job class (batches, outside contributions, manual reruns) refusing while the rest verify points at that class\'s placement instead',
  },
  auth: {
    verb: 'AUTH_FAILURE_SEEN',
    wall: 'auth-failure',
    starve: 'ab_auth_scan persists verdict \'skip\' into the job\'s .authfail.seen marker, which never counts toward the AB_AUTH_MIN=2 failure streak — the refused job starves the streak bar, not just the hold',
    hunt: 'the same containment question as the usage family — which .base worktree paths fail ab_contained() and why — plus the auth-specific consequence: every containment-refused job\'s auth evidence is recorded as \'skip\', so lanes whose jobs keep refusing can never accumulate the two-failure streak the hold requires even while credentials genuinely die. Check whether the named jobs\' .base paths fail the same rule list, whether this repository\'s worktree producers explain the refused layouts, and whether credential-health or lane evidence in src/ should surface unverifiable auth streaks earlier than the streak bar allows',
  },
};

function containmentPrompt(cell: BackoffContainmentCell, fold: BackoffContainmentFold, lowerBound: boolean): string {
  const family = FAMILY_TEXT[cell.family];
  const patternsText = cell.patterns.length === 0
    ? ''
    : ` Recorded wall pattern(s): ${cell.patterns.slice(0, MAX_PATTERNS).join(', ')}${cell.patterns.length > MAX_PATTERNS ? ' (and more)' : ''}.`;
  return [
    `Phantom's dispatcher keeps recording ${family.wall} walls it cannot verify on lane '${cell.lane}' — ${cell.jobs} distinct job(s) across ${cell.rows} recorded ${family.verb} row(s) spanning ${cell.days} UTC day(s) inside the window, the self-improvement work this backlog exists for.`,
    '',
    `Each '${family.verb} <lane> <job> <pattern>: worktree path refused (containment), no hold' row is dispatchd's own verdict that protection was needed but the outcome check refused to decide: the scanner matched a provider ${family.wall} pattern in a finished job's fresh log tail, then ab_run() had to prove failed-vs-work through git evidence — and ab_contained() rejected the job's .base worktree path before any git call, so the outcome stayed 'unknown' and NO lane hold was placed. ${family.starve}.${seenText(cell)}${examplesText(cell)}${patternsText}${contextText(fold)}${boundNote(lowerBound)}`,
    '',
    EVIDENCE,
    '',
    `Find which side owns the recurring refusals before changing anything: ${family.hunt}. Fix what lives here — for example worktree-path producers in src/ that place job worktrees outside the layout ab_contained() accepts, readers that should treat containment-refused walls as degraded protection evidence the way this backlog item does, or queue/launch evidence that surfaces unverifiable wall outcomes before the next launch. If the pinned rule list is what drifted — contrib/mac/dispatchd.py is the reviewed source and the live copy installs only through the Security-reviewed path — name the drift; a containment rule that refuses legitimate fleet worktrees is a finding with the offending .base paths attached, never a check to weaken, bypass or re-pin from a session.`,
    '',
    `If the window has rolled forward, the refusals traced to deliberate operator state or a one-off host stall, the worktree layout was already fixed, this checkout is not the fleet repository the journal describes, or the cause is pinned/host-side machinery — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function unrecognizedPrompt(cell: BackoffContainmentCell, fold: BackoffContainmentFold, lowerBound: boolean): string {
  const family = FAMILY_TEXT[cell.family];
  const lanesText = cell.lanes.length === 0
    ? ' No lane attribution is recorded beyond the rows themselves.'
    : ` Recorded lanes: ${cell.lanes.slice(0, MAX_CELL_LANES).join(', ')}${cell.lanes.length > MAX_CELL_LANES ? ' (and more)' : ''}.`;
  const suffixText = cell.suffixSamples.length === 0
    ? ''
    : ` Recorded verdict suffix sample(s): ${cell.suffixSamples.map((s) => `'${s}'`).join(', ')}.`;
  return [
    `Phantom's wall scanners keep emitting ${cell.family === 'usage' ? 'USAGE_LIMIT_SEEN' : 'AUTH_FAILURE_SEEN'} verdicts outside the writer's closed vocabulary — ${cell.jobs} distinct job(s) across ${cell.rows} row(s) spanning ${cell.days} UTC day(s) inside the window.${lanesText}`,
    '',
    `Each row carries the SEEN body shape — lane, job and wall-pattern tokens — but a verdict suffix no fold recognizes. The pinned writer's verdict slot is closed at three outcomes ('worktree path refused (containment), no hold', 'helper_unavailable, no hold', 'run produced work, no hold'), so an unknown suffix means either contrib/mac/dispatchd.py drifted from the reviewed source or a new verdict class landed without a reader — and whatever it means, it is wall-scan evidence this repository cannot yet classify.${seenText(cell)}${examplesText(cell)}${suffixText}${contextText(fold)}${boundNote(lowerBound)}`,
    '',
    EVIDENCE,
    '',
    `Find which side owns the drift before changing anything: diff the live ~/.ashlr-runs/bin/dispatchd.py against contrib/mac/dispatchd.py (the pinned file installs only through the reviewed path — a live diff means the pin broke, a Security matter to report), and check whether the recorded suffixes name a new scanner verdict this repository should fold — the ${family.wall} scanner's outcome proof runs through ab_run() and its callers are the only writers of this vocabulary. If the suffixes are a deliberate ops-side change, the fold needs a reviewed update naming the new verdict; if they are corruption or forgery, the journal's integrity is the finding. ${family.hunt}`,
    '',
    `If the window has rolled forward, the drift was a transient pinned-file state that has since re-converged, this checkout is not the fleet repository the journal describes, or the cause is pinned/host-side machinery — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function backoffContainmentItem(cell: BackoffContainmentCell, fold: BackoffContainmentFold, repo: string, truncated: boolean): CloudBacklogItem {
  const isContainment = cell.lane !== null;
  const cellIdentity = isContainment ? `containment:${cell.family}:${cell.lane}` : `unrecognized:${cell.family}`;
  const title = (isContainment
    ? cell.family === 'usage'
      ? `Usage-limit walls stay unverifiable on lane '${cell.lane}'`
      : `Auth-failure streaks stay unverifiable on lane '${cell.lane}'`
    : `Wall-scan verdicts outside the writer's vocabulary (${cell.family})`
  ).slice(0, MAX_TITLE_CHARS);
  return {
    id: `fleet-backoff-containment-${sha(`backoff-containment:${cellIdentity}`)}`,
    title,
    prompt: isContainment ? containmentPrompt(cell, fold, truncated) : unrecognizedPrompt(cell, fold, truncated),
    area: 'backoff-containment',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the dispatch-events journal's recurring
 * wall-scan containment cells. Total: any read or fold failure yields
 * no items rather than throwing into discovery.
 */
export async function backoffContainmentBacklogItems(opts: BackoffContainmentItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    // Same precedence the sibling fleet-evidence feeds apply: explicit dir,
    // then an absolute ASHLR_RUNS_DIR, then ~/.ashlr-runs — a relative or
    // empty env value is never the process cwd.
    const envRuns = process.env['ASHLR_RUNS_DIR'];
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns.startsWith('/') ? envRuns : join(home, '.ashlr-runs'));
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowHours = opts.windowHours ?? BACKOFF_CONTAINMENT_WINDOW_HOURS;
    const path = opts.journalPath ?? join(runsDir, BACKOFF_CONTAINMENT_EVENTS_RELATIVE);
    const tail = await readLedgerTail(path, BACKOFF_CONTAINMENT_TAIL_BYTES);
    if (tail.state !== 'read') return [];
    const fold = foldBackoffContainmentEvents(tail.text, nowMs, windowHours);
    const cells = backoffContainmentCells(fold);
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? BACKOFF_CONTAINMENT_MAX_ITEMS, BACKOFF_CONTAINMENT_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => backoffContainmentItem(cell, fold, repo, tail.truncated));
  } catch {
    return [];
  }
}
