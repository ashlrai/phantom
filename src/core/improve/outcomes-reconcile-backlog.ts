/**
 * Merge-outcome reconciler run journal recurring adverse evidence →
 * self-improvement backlog items.
 *
 * `contrib/mac/metrics-outcomes` (the repo mirror of the pinned
 * ~/.ashlr-runs/bin/metrics-outcomes.sh wrapper, fleet manifest class
 * pinned) is the fleet's only authoritative PR-outcome reconciler:
 * dispatchd spawns it detached at most once per 600 seconds — gated on
 * metrics/.outcomes.stamp — with stdout AND stderr appended to
 * <runs>/metrics/outcomes.log. `reconcile --jobs metrics/jobs.jsonl`
 * re-reads the ledger under metrics/jobs.jsonl.reconcile.lock, finds
 * every PUBLISHED row whose (job, prUrl) pair has no MERGED/CLOSED
 * sibling, resolves each through `gh pr view --json
 * state,mergedAt,closedAt`, and appends one terminal outcome row per
 * resolved PR — the rows CONTRACT-OUTCOME-LEARNING names as the
 * verdicts outcome learning, router weights and merge metrics read.
 *
 * The run journal's closed vocabulary:
 *
 *  - `{"appended": <int>, "errors": <int>}` — the one summary line a
 *    completed pass prints (json.dumps default separators, keys in
 *    that order). `errors` counts this pass's failed `gh pr view`
 *    lookups; the process still exits 1 when errors > 0, but the
 *    summary always prints. A PUBLISHED row whose lookup keeps failing
 *    is retried on EVERY later pass — the done set only holds
 *    terminal outcomes — so one persistently unresolvable PR produces
 *    errors > 0 on every recorded run until it resolves or the row
 *    leaves PUBLISHED;
 *  - `PR reconciliation failed; retry on the next run` — stderr, once
 *    per failed PR lookup inside a pass. The writer deliberately names
 *    no PR: gh output may carry credential-helper detail, so the
 *    journal cannot either;
 *  - `Cannot reconcile: ledger unavailable or malformed` — stderr,
 *    exit 1, NO summary line: reconcile() raised OSError or ValueError
 *    — jobs.jsonl missing, unreadable, not-a-file, or a malformed
 *    line (records() refuses any non-object row, and the per-key
 *    ledger re-read raises the same way on a torn append);
 *  - a `Traceback (most recent call last):` block — an exception that
 *    escaped main()'s (OSError, ValueError) catch: a reconciler bug,
 *    python/stdlib drift under the pinned wrapper, or an unexpected
 *    row shape raising TypeError/KeyError outside the per-PR try.
 *
 * Until now the journal had no reader anywhere in src/: the only
 * consumers of the reconciler's effect are the jobs.jsonl outcome rows
 * it appends on success — its failures leave no trace but this log,
 * which nothing tailed. A reconciler whose gh lookups keep failing, a
 * jobs.jsonl it keeps refusing to read, or a pass that keeps dying
 * mid-run means PUBLISHED rows age without terminal verdicts and the
 * outcome signals router weights and merge metrics consume silently
 * starve — invisible to every fleet surface. outcomesReconcileBacklogItems
 * carries the journal into discoverBacklog like the sibling ops-side
 * feeds.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. outcomes.log is read once through readLedgerTail's
 *    bounded no-follow tail; nothing is written and no process, gh
 *    call or network is touched. A missing, non-file or unreadable
 *    log is the writer's normal state on a host where dispatchd has
 *    not ticked yet and yields no items rather than an error; a
 *    truncated tail folds the retained rows flagged as a lower bound.
 *  - The journal carries NO timestamps — the writer prints bare
 *    lines — so the fold is anchored on record order, never invented
 *    times (the arm-gate convention): recurrence is measured in
 *    recorded runs and recorded failure lines over the retained tail.
 *    The .outcomes.stamp gate spaces passes at least 600 seconds
 *    apart, so N recorded runs span at least N*10 minutes of fleet
 *    time — stated in the prompts, never as days.
 *  - Lines count only under the writer's contract: the summary
 *    grammar above, the two literal stderr lines, traceback blocks.
 *    Argparse usage errors, wrapper noise and anything else are
 *    counted as stray coverage, never guessed.
 *  - Adverse means recorded recurrence: the errors cell emits at
 *    OUTCOMES_ERROR_MIN_RUNS summary runs reporting errors > 0; the
 *    unavailable cell at OUTCOMES_UNAVAILABLE_MIN 'Cannot reconcile'
 *    lines; crashed passes at OUTCOMES_CRASH_MIN traceback blocks.
 *    Healthy context — completed runs, appended outcomes, error-free
 *    runs — is quoted beside every adverse cell, never emitted.
 *  - Fleet machinery only: the journal describes this install's
 *    outcome reconciliation and carries no repository column, so
 *    items emit only when the backlog target's repository name is
 *    'phantom', the same last-segment rule the sibling fleet-evidence
 *    sources apply.
 *  - Dedup is downstream. The item id hashes the cell kind and repo
 *    only, so a refresh re-derives the same id while the condition
 *    persists — the stored prompt re-asserts with the current counts —
 *    and a quiet tail simply stops re-adding.
 *  - Every emitted prompt keeps the evidence framing: counts are
 *    quoted only as recorded, coverage notes state truncation and
 *    off-contract lines, and the no-change escape names transient gh
 *    incidents, recovered bursts, deliberate config, owner-side
 *    causes and pinned ops machinery.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';

/** Items one call may emit; the cell set is three and bounded. */
export const OUTCOMES_RECONCILE_MAX_ITEMS = 3;
const OUTCOMES_RECONCILE_ITEM_HARD_MAX = 25;
/**
 * Bounded tail of metrics/outcomes.log. A completed pass records ~35
 * bytes of summary plus up to one ~60-byte error line per failed PR;
 * even a total gh outage with a few dozen published PRs stays under
 * ~10 KiB per day of passes, so 1 MiB covers months — and any cut is
 * stated as a lower bound.
 */
export const OUTCOMES_RECONCILE_TAIL_BYTES = 1024 * 1024;
/**
 * Summary runs reporting errors > 0 before the cell counts as
 * recurring. The stamp gate spaces passes >= 600 s apart, so three
 * error-reporting runs span at least ~30 minutes of recorded partial
 * failure — and because a persistently failing PR is retried on every
 * pass, recurrence is the expected shape of an unresolved one.
 */
export const OUTCOMES_ERROR_MIN_RUNS = 3;
/** 'Cannot reconcile' lines before whole-pass ledger refusals count as recurring. */
export const OUTCOMES_UNAVAILABLE_MIN = 2;
/** Traceback blocks before crashed passes count as recurring. */
export const OUTCOMES_CRASH_MIN = 2;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** The journal's path inside the fleet runs dir (dispatchd's MD + "/outcomes.log"). */
const OUTCOMES_LOG_RELATIVE = join('metrics', 'outcomes.log');
/** The repository name the machinery serves; the gate matches on it. */
const FLEET_REPO_NAME = 'phantom';
/** The repository name the gate matches: the last path segment, lowercased. */
const fleetRepoName = (repo: string): string =>
  (repo.split('/').pop() ?? repo).trim().toLowerCase();
const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

// ---------------------------------------------------------------------------
// Parse — the writer's closed line grammar
// ---------------------------------------------------------------------------

/** Kinds that can become backlog cells, in emission order (worst first). */
export const OUTCOMES_ITEM_KINDS = ['crash', 'unavailable', 'errors'] as const;
export type OutcomesItemKind = (typeof OUTCOMES_ITEM_KINDS)[number];

/** One validated summary line: a completed pass's appended/error counts. */
export interface OutcomesRun {
  appended: number;
  errors: number;
}

export interface OutcomesLogParse {
  /** Completed passes, in recorded order. */
  runs: OutcomesRun[];
  /** 'PR reconciliation failed; retry on the next run' lines recorded. */
  errorLines: number;
  /** 'Cannot reconcile: ledger unavailable or malformed' lines recorded. */
  unavailable: number;
  /** `Traceback (most recent call last):` blocks — one per crashed pass. */
  tracebacks: number;
  /** '{'-prefixed lines that failed the summary contract. */
  invalidRows: number;
  /** Non-empty lines outside every known shape — wrapper noise, counted never quoted. */
  strayLines: number;
}

const ERROR_LINE = 'PR reconciliation failed; retry on the next run';
const UNAVAILABLE_LINE = 'Cannot reconcile: ledger unavailable or malformed';
const TRACEBACK_RE = /^Traceback \(most recent call last\):/;

/**
 * Pure: classify one '{'-prefixed line as the writer's summary contract —
 * a JSON object carrying exactly `appended` and `errors`, both
 * non-negative safe integers — or null when off-contract. Key order and
 * spacing are not part of the contract; extra keys are.
 */
function parseSummaryLine(line: string): OutcomesRun | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  if (keys.length !== 2 || !keys.includes('appended') || !keys.includes('errors')) return null;
  const { appended, errors } = value as { appended: unknown; errors: unknown };
  if (typeof appended !== 'number' || typeof errors !== 'number') return null;
  if (!Number.isSafeInteger(appended) || !Number.isSafeInteger(errors)) return null;
  if (appended < 0 || errors < 0) return null;
  return { appended, errors };
}

/**
 * Pure: parse outcomes.log text into validated run records plus coverage
 * counts. Only lines inside the writer's closed grammar survive; a
 * '{'-prefixed line that is not the summary contract is invalid (it
 * claimed the summary shape), everything else is stray noise counted
 * for the prompts. Traceback blocks count once at their marker and
 * their frame lines are skipped to the next blank line.
 */
export function parseOutcomesLog(text: string): OutcomesLogParse {
  const runs: OutcomesRun[] = [];
  let errorLines = 0;
  let unavailable = 0;
  let tracebacks = 0;
  let invalidRows = 0;
  let strayLines = 0;
  let inBlock = false;
  for (const raw of text.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.trim() === '') {
      inBlock = false;
      continue;
    }
    if (TRACEBACK_RE.test(line)) {
      tracebacks += 1;
      inBlock = true;
      continue;
    }
    if (inBlock) continue;
    if (line === ERROR_LINE) {
      errorLines += 1;
      continue;
    }
    if (line === UNAVAILABLE_LINE) {
      unavailable += 1;
      continue;
    }
    if (line.startsWith('{')) {
      const run = parseSummaryLine(line);
      if (run === null) invalidRows += 1;
      else runs.push(run);
      continue;
    }
    strayLines += 1;
  }
  return { runs, errorLines, unavailable, tracebacks, invalidRows, strayLines };
}

// ---------------------------------------------------------------------------
// Fold — recorded recurrence over the retained tail, never invented days
// ---------------------------------------------------------------------------

/** Per-cell tallies the emissions and prompts quote. */
export interface OutcomesReconcileFold {
  /** Completed passes recorded. */
  runs: number;
  /** Passes whose summary reported errors === 0. */
  healthyRuns: number;
  /** Passes whose summary reported errors > 0. */
  errorRuns: number;
  /** Sum of appended outcomes across recorded passes. */
  totalAppended: number;
  /** Sum of per-pass errors across recorded passes. */
  totalErrors: number;
  /** Largest single-pass error count recorded. */
  maxRunErrors: number;
  errorLines: number;
  unavailable: number;
  tracebacks: number;
}

/**
 * Pure: fold the parse into the tallies the bars and prompts read. The
 * summary's own `errors` field is the per-pass count — the stderr error
 * lines corroborate it (they can exceed the sum when a crashed pass
 * printed failures but never reached its summary) and are quoted as
 * context, never re-attributed to runs.
 */
export function foldOutcomesLog(parsed: OutcomesLogParse): OutcomesReconcileFold {
  let healthyRuns = 0;
  let errorRuns = 0;
  let totalAppended = 0;
  let totalErrors = 0;
  let maxRunErrors = 0;
  for (const run of parsed.runs) {
    totalAppended += run.appended;
    totalErrors += run.errors;
    maxRunErrors = Math.max(maxRunErrors, run.errors);
    if (run.errors > 0) errorRuns += 1;
    else healthyRuns += 1;
  }
  return {
    runs: parsed.runs.length,
    healthyRuns,
    errorRuns,
    totalAppended,
    totalErrors,
    maxRunErrors,
    errorLines: parsed.errorLines,
    unavailable: parsed.unavailable,
    tracebacks: parsed.tracebacks,
  };
}

/** The cells the fold's bars produce, in OUTCOMES_ITEM_KINDS order. */
export function outcomesEmissions(fold: OutcomesReconcileFold): OutcomesItemKind[] {
  const kinds: OutcomesItemKind[] = [];
  if (fold.tracebacks >= OUTCOMES_CRASH_MIN) kinds.push('crash');
  if (fold.unavailable >= OUTCOMES_UNAVAILABLE_MIN) kinds.push('unavailable');
  if (fold.errorRuns >= OUTCOMES_ERROR_MIN_RUNS) kinds.push('errors');
  return kinds;
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is metrics/outcomes.log under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR) — the append target dispatchd gives the detached `metrics-outcomes.sh` spawn (contrib/mac/dispatchd.py, gated on metrics/.outcomes.stamp to at most one pass per 600 seconds), which wraps `contrib/mac/metrics-outcomes reconcile --jobs <runs>/metrics/jobs.jsonl`. Each completed pass prints one `{"appended": N, "errors": M}` summary; each failed `gh pr view` prints `PR reconciliation failed; retry on the next run`; a pass that cannot read the ledger prints `Cannot reconcile: ledger unavailable or malformed` and no summary; an uncaught exception prints a traceback block. The journal carries no timestamps: recurrence is counted in recorded runs and recorded failure lines over the retained tail, and the stamp gate means N recorded runs span at least N*10 minutes — never days.';

const NO_CHANGE = 'If the retained tail has rolled forward, the failures were a bounded burst the later passes recovered from (gh auth renewed, the API outage ended, the malformed ledger line was fixed or the offending row reached a terminal outcome), the failing PRs were closed or superseded by another path, the wrapper was intentionally retuned or uninstalled, gh lookups for the named repositories were deliberately scoped down, or the cause is owner-side or pinned ops machinery (the metrics-outcomes wrapper and reconciler under ~/.ashlr-runs/bin, host gh auth, jobs.jsonl producers) — report no-change and name the evidence.';

/** Healthy context quoted beside every adverse cell — never evidence. */
function contextText(fold: OutcomesReconcileFold): string {
  const parts = [
    `${fold.runs} completed pass(es)`,
    `${fold.healthyRuns} error-free`,
    `${fold.totalAppended} outcome row(s) appended`,
    `${fold.unavailable} whole-pass refusal(s)`,
    `${fold.tracebacks} crashed pass(es)`,
  ];
  return ` The same tail recorded ${parts.join(', ')}.`;
}

function coverageNote(truncated: boolean, invalidRows: number, strayLines: number): string {
  const notes: string[] = [];
  if (truncated) notes.push('the bounded outcomes.log tail dropped older lines, so every count is a lower bound');
  if (invalidRows > 0) notes.push(`${invalidRows} off-contract summary-shaped line(s) dropped`);
  if (strayLines > 0) notes.push(`${strayLines} non-contract line(s) ignored`);
  return notes.length === 0 ? '' : ` Coverage: ${notes.join('; ')}.`;
}

interface KindSpec {
  title: string;
  lead: string;
  investigate: string;
}

const KINDS: Record<OutcomesItemKind, KindSpec> = {
  crash: {
    title: 'PR-outcome reconciler keeps crashing on unhandled exceptions',
    lead: 'the merge-outcome reconciler keeps dying on unhandled exceptions',
    investigate: 'Each traceback block in outcomes.log is one reconciler pass that died on an exception main() does not catch — the (OSError, ValueError) pair around reconcile() is the whole net, so the escape is a bug in the reconciler or its environment: a row shape raising TypeError/KeyError outside the per-PR try, python or stdlib drift under the pinned metrics-outcomes.sh wrapper, an fcntl/flock failure, or a json edge the contracts do not cover. The pass dies mid-reconcile — outcome rows are fsynced per append so partial progress is safe, but the run\'s summary never prints and every PUBLISHED row it had not yet resolved waits for the next pass. Start from the newest traceback\'s final exception line and frame; reproduce with `python3 -I -B contrib/mac/metrics-outcomes reconcile --jobs <scratch jobs.jsonl>` against a fixture ledger. The live wrapper and reconciler under ~/.ashlr-runs/bin are pinned ops machinery — name drift, do not edit it.',
  },
  unavailable: {
    title: 'PR-outcome reconciler keeps refusing the jobs ledger',
    lead: 'the merge-outcome reconciler keeps failing before it can read jobs.jsonl',
    investigate: 'Each `Cannot reconcile: ledger unavailable or malformed` line is one whole pass that appended zero outcomes: reconcile() raised OSError or ValueError — metrics/jobs.jsonl missing, unreadable, not-a-file, or holding a line records() refuses (any non-object row, and the per-key ledger re-read raises the same way on a torn append from a concurrent writer). Every recorded line is a pass that never reached a single `gh pr view`: PUBLISHED rows keep aging without terminal MERGED/CLOSED verdicts while outcome learning, router weights and merge metrics read a ledger that silently stopped growing outcomes. Check metrics/jobs.jsonl integrity first — a producer writing non-JSON lines, a truncated append, disk or permission damage on the metrics dir — then whether the file is merely absent on this host (a fresh install records this line every pass until the first job publishes). This is distinct from the errors cell: unavailable kills the pass before any GitHub call; errors are per-PR lookup failures inside a pass that still completed and printed its summary.',
  },
  errors: {
    title: 'PR-outcome reconciler keeps failing GitHub PR lookups',
    lead: 'the merge-outcome reconciler keeps failing its gh pr view lookups',
    investigate: 'Each summary run counted here completed its pass but reported errors > 0 — at least one `gh pr view --json state,mergedAt,closedAt` returned nonzero or timed out, printing `PR reconciliation failed; retry on the next run` per failure. Because the reconciler retries every PUBLISHED row lacking a terminal outcome on EVERY pass, one persistently unresolvable PR produces errors on every recorded run until it resolves: the done set only holds MERGED/CLOSED. Recurrence across recorded runs therefore means either gh itself keeps failing (fleet-account auth scope, API rate limiting, network egress, gh version drift on the host) or specific PR rows keep failing (a deleted repo or PR URL that 404s forever, a response shape terminal() refuses). The journal deliberately names no PR — reproduce the lookup on the host instead: list PUBLISHED outcome rows in metrics/jobs.jsonl with no MERGED/CLOSED sibling and run `gh pr view <prUrl> --json state,mergedAt,closedAt` on each. While lookups fail, those jobs\' merge outcomes never land, so the outcome signals router weights and merge metrics consume silently starve. The wrapper, reconciler and host gh auth are pinned/owner-side — name drift, do not edit.',
  },
};

function cellPrompt(kind: OutcomesItemKind, fold: OutcomesReconcileFold, truncated: boolean, invalidRows: number, strayLines: number): string {
  const spec = KINDS[kind];
  const detail = kind === 'errors'
    ? ` In the retained tail ${fold.errorRuns} of ${fold.runs} completed pass(es) reported errors > 0 — ${fold.totalErrors} failed lookup(s) in summaries, worst single pass ${fold.maxRunErrors}, against ${fold.errorLines} recorded failure line(s) and ${fold.totalAppended} appended outcome row(s).`
    : kind === 'unavailable'
      ? ` The retained tail recorded ${fold.unavailable} whole-pass refusal(s) — passes that appended zero outcomes — against ${fold.runs} completed pass(es) and ${fold.totalAppended} appended outcome row(s).`
      : ` The retained tail recorded ${fold.tracebacks} crashed pass(es) — traceback blocks, each one invocation that died before its summary — against ${fold.runs} completed pass(es) and ${fold.totalAppended} appended outcome row(s).`;
  return [
    `${spec.lead}.`,
    '',
    detail + contextText(fold) + coverageNote(truncated, invalidRows, strayLines),
    '',
    EVIDENCE,
    '',
    spec.investigate,
    '',
    `If the retained tail has rolled forward, the failures were a bounded burst the later passes recovered from, the failing PRs reached terminal outcomes by another path, the journal's writer was intentionally retuned or uninstalled, or the cause is owner-side or pinned ops machinery — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function cellItem(kind: OutcomesItemKind, fold: OutcomesReconcileFold, repo: string, truncated: boolean, invalidRows: number, strayLines: number): CloudBacklogItem {
  const spec = KINDS[kind];
  const hash = sha(`outcomes-reconcile:${kind}:${repo.trim().toLowerCase()}`);
  return {
    id: `outcomes-reconcile-${kind}-${hash}`,
    title: spec.title.slice(0, MAX_TITLE_CHARS),
    prompt: cellPrompt(kind, fold, truncated, invalidRows, strayLines),
    area: 'outcomes-reconcile',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

export interface OutcomesReconcileItemsOptions {
  /** Backlog target in owner/name form; the journal describes the fleet repo only. */
  repo: string;
  /** Journal override (default: <runsDir>/metrics/outcomes.log). */
  logPath?: string;
  /** Runs dir for the log default; $ASHLR_RUNS_DIR wins when set. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Most items one call emits (default OUTCOMES_RECONCILE_MAX_ITEMS, hard-capped). */
  limit?: number;
}

/**
 * Backlog items for the merge-outcome reconciler journal's recurring
 * adverse evidence — crashed passes, whole-pass ledger refusals and
 * passes reporting failed PR lookups. Total: any read or fold failure
 * yields no items rather than throwing into discovery.
 */
export async function outcomesReconcileBacklogItems(opts: OutcomesReconcileItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(home, '.ashlr-runs');
    const logPath = opts.logPath ?? join(runsDir, OUTCOMES_LOG_RELATIVE);
    const tail = await readLedgerTail(logPath, OUTCOMES_RECONCILE_TAIL_BYTES);
    // A missing, non-file or unreadable journal is the writer's normal
    // state — dispatchd has not ticked on this host — and contributes
    // nothing.
    if (tail.state !== 'read') return [];
    const parsed = parseOutcomesLog(tail.text);
    const fold = foldOutcomesLog(parsed);
    const kinds = outcomesEmissions(fold);
    if (kinds.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? OUTCOMES_RECONCILE_MAX_ITEMS, OUTCOMES_RECONCILE_ITEM_HARD_MAX));
    return kinds.slice(0, limit).map((kind) =>
      cellItem(kind, fold, repo, tail.truncated, parsed.invalidRows, parsed.strayLines));
  } catch {
    return [];
  }
}
