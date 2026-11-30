/**
 * Scheduled ideation-tick run journal recurring adverse evidence →
 * self-improvement backlog items.
 *
 * `phm fleet ideation schedule --config <path>` (src/cli/fleet-ideation.ts
 * → ideationSchedule in src/core/research/ideation-loop.ts) installs a
 * per-user launchd agent (macOS) or systemd user timer (Linux) that
 * runs `phm fleet ideation tick --config <path> --apply --json` daily
 * and appends the command's stdout AND stderr to
 * ~/.ashlr/logs/ideation.jsonl under the user's home. Each completed
 * run prints one single-line JSON document — runIdeation
 * (src/core/research/ideation-loop.ts) building the day's
 * RQ-IDEATION-<day> frontier session, linting its READY line through
 * lintRestockLine, writing <state>/<day>.request.json and queueing
 * the session through researchQueueTransaction — carrying the
 * session id, the scheduled/already-scheduled/planned/completed
 * status, the ideationQuality outcome fold and the applied flag. A
 * run that throws before printing its verdict — unreadable or
 * off-schema config, a present ~/.ashlr/KILL Stop file, a refused
 * admission verdict, or a failed queue transaction — appends the
 * command's one contract error line instead and exits 1.
 *
 * Until now the journal had no reader at all: the tick's other
 * surfaces are `phm fleet ideation-status` (a point-in-time report
 * someone had to run) and the sibling ideationOutcomeBacklogItems
 * fold, which reads the RQ-IDEA-* proposal jobs the tick's queued
 * session later produces — downstream artifacts that only exist
 * when a tick got far enough to schedule one. A tick that keeps
 * failing before it can queue mints no session at all, so the
 * outcome fold sees nothing and the daily loop dies silently; a
 * tick that keeps completing without --apply queues nothing while
 * looking alive in the log. This feed covers the run journal's
 * recurring adverse verdicts; the sibling feed keeps covering the
 * proposal outcomes that did land.
 *
 * ideationTickBacklogItems carries the journal into
 * discoverBacklog, so `phm improve discover` and the scheduler's
 * autoDiscover queue it exactly like the sibling evidence sources
 * beside it.
 *
 * Two evidence axes, each anchored to the writer's own line
 * contract and each requiring IDEATION_TICK_MIN_RUNS consecutive
 * recorded runs carrying the adverse verdict:
 *
 *  - failure: a run that printed the contract error line died before
 *    its verdict — config parse, the Stop check, admission lint or
 *    the queue transaction threw. A streak of them is the daily
 *    loop failing outright.
 *  - planned: a document whose status stayed 'planned' (applied
 *    false) means the run computed the day's plan but wrote no
 *    request file and queued no session — the unit argv always
 *    carries --apply, so a streak means the installed schedule stopped
 *    applying (argv drift) or non-unit runs are landing in the
 *    journal. 'scheduled', 'already-scheduled' and 'completed'
 *    documents are applied verdicts and break the streak; a failure
 *    run is unmeasured for this axis and breaks it too.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through readLedgerTail's
 *    bounded no-follow tail read (1 MiB); lines are classified
 *    against the writer's contract — the exact error line is a
 *    failed run, a single-line JSON document is validated against
 *    the tick result shape (session id, status vocabulary, applied
 *    flag, the ideationQuality fold), and everything else —
 *    stderr noise, usage errors, torn document fragments, JSON that
 *    fails the contract — counts as coverage, never guessed.
 *    Nothing is written and no network is touched.
 *  - Documents carry no timestamp. The tick result has no `at`
 *    field and the unit appends whatever the command printed, so
 *    recurrence is measured in recorded runs — the consecutive
 *    suffix of the run stream carrying each adverse verdict — never
 *    in days. Prompts say "consecutive recorded runs"; a host whose
 *    unit fires more often than daily still produces one line per
 *    run and the count stays honest.
 *  - Run framing is unambiguous. The writer emits exactly one line
 *    per invocation — one JSON document on success, the one error
 *    line on failure — so each non-empty line classifies
 *    independently: a line that parses as JSON but fails the
 *    document contract, or starts with '{' without parsing (a torn
 *    write), counts as invalidDocs; any other non-empty line is
 *    strayLines.
 *  - Missing or unreadable evidence yields no items. A missing,
 *    non-file or unreadable journal is the writer's normal state —
 *    the schedule is opt-in --install — and contributes nothing
 *    rather than an error.
 *  - Recurring means recorded. A cell emits only while its adverse
 *    verdict holds on every one of the newest IDEATION_TICK_MIN_RUNS
 *    recorded runs: a clear verdict breaks the streak, a failed run
 *    is unmeasured for the planned axis and breaks it, and a
 *    truncated tail is stated as a lower bound.
 *  - The evidence carries no repository dimension — it describes
 *    this install's ideation loop and queue. Items therefore emit
 *    only when the backlog target's repository name is 'phantom',
 *    the same last-segment rule the sibling fleet-evidence sources
 *    apply.
 *  - Dedup is downstream. Each id embeds a stable hash of the
 *    cell's kind (never counts or measurements), so a refresh
 *    re-derives the same id and appendUserBacklogItems adds only
 *    what is new; shifted tallies do not spawn twin items and a
 *    recovered axis stops emitting.
 *  - Every emitted prompt keeps the evidence framing: counts are
 *    quoted only as recorded, the session id shape is the only
 *    journal text quoted (it is writer-fixed), absolute paths and
 *    vendor details stay out of the item (the journal path, the
 *    config path and the state dir are named instead), and the
 *    brief names `phm fleet ideation`, the journal and the sibling
 *    ideation feeds — with the usual no-change escape when the
 *    streak has rolled forward or the cause is owner-side.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';

/** Items one call may emit; the axes are two singletons. */
export const IDEATION_TICK_MAX_ITEMS = 4;
const IDEATION_TICK_ITEM_HARD_MAX = 8;
/**
 * Bounded tail of the journal. Documents run a few KiB each (the
 * quality fold lists every tracked proposal id), so 1 MiB covers
 * hundreds of daily runs — far past any streak this feed emits; a
 * contract-violating larger file still folds its newest lines
 * flagged as a lower bound.
 */
export const IDEATION_TICK_TAIL_BYTES = 1024 * 1024;
/** Consecutive recorded runs an adverse verdict needs before it counts as recurring. */
export const IDEATION_TICK_MIN_RUNS = 3;
/** The fleet's own repository label: ideation evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/**
 * The one failure line cmdFleetIdeation prints on a thrown run
 * (src/cli/fleet-ideation.ts): input, admission, Stop or queue
 * transaction refused, exit 1. Matched exactly — any other stderr
 * shape is coverage, never a guessed verdict.
 */
export const IDEATION_TICK_FAILURE_LINE =
  'ideation: input, admission, Stop, or queue transaction refused; no model or credential call was made by this command';
/** The writer's session-id shape: RQ-IDEATION-<UTC day compacted> (runIdeation). */
const SESSION_RE = /^RQ-IDEATION-(\d{4})(\d{2})(\d{2})$/;
/** The writer's status vocabulary across the tick and complete verbs. */
const STATUS_VOCABULARY = new Set(['scheduled', 'already-scheduled', 'planned', 'completed']);
/** The writer's per-proposal outcome vocabulary (ideationQuality in src/core/research/ideation.ts). */
const OUTCOME_VOCABULARY = new Set(['merged', 'died', 'unresolved']);

export interface IdeationTickItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Home the journal resolves under (default: os.homedir()); the unit writes <home>/.ashlr/logs/ideation.jsonl. */
  homeDir?: string;
  /** Journal path override (default: <homeDir>/.ashlr/logs/ideation.jsonl). */
  journalPath?: string;
  /** Most items one call emits (default IDEATION_TICK_MAX_ITEMS, hard-capped). */
  limit?: number;
}

/** The ideationQuality fold a journaled document carries, kept as recorded context. */
export interface IdeationTickQuality {
  merged: number;
  died: number;
  unresolved: number;
  /** merged/(merged+died), null when nothing resolved — the writer's own null semantics. */
  winRate: number | null;
  /** How many proposal outcomes the fold tracked (the id/state rows themselves are not quoted). */
  outcomes: number;
}

/** One validated ideation.jsonl document: a completed `phm fleet ideation … --json` run's result. */
export interface IdeationTickDoc {
  /** The day's session id, e.g. RQ-IDEATION-20261124 — writer-fixed shape, safe to quote. */
  session: string;
  status: 'scheduled' | 'already-scheduled' | 'planned' | 'completed';
  /** Whether the run applied its plan (writes request file, receipt, strategy, queue lines). */
  applied: boolean;
  quality: IdeationTickQuality;
}

/**
 * One recorded run in the journal's run stream. 'failure' is the
 * contract error line — the run died before printing a verdict;
 * 'doc' is a validated tick/complete result document.
 */
export type IdeationTickRun =
  | { kind: 'failure' }
  | { kind: 'doc'; doc: IdeationTickDoc };

/** Journal coverage the prompts state: what the bounded read and line parse actually saw. */
export interface IdeationTickCoverage {
  /** Lines that looked like documents — JSON that fails the contract, or '{'-led text that never parsed — never guessed. */
  invalidDocs: number;
  /** Non-empty lines that are neither the error line nor document-shaped — stderr noise between runs, counted never quoted. */
  strayLines: number;
  /** True when the bounded tail cut older bytes: counts are a lower bound. */
  truncated: boolean;
  /** The ledger read's own state when it was not 'read'. */
  sourceState: string;
}

/**
 * One recurring adverse cell. Discriminated on kind: 'failure' is
 * the report-level run-death singleton; 'planned' is the
 * non-application singleton. Both key on 'tick' — there is one
 * journal and one scheduled verb.
 */
export type IdeationTickCell =
  | {
      kind: 'failure';
      key: 'tick';
      /** Consecutive newest recorded runs that printed the contract error line. */
      runs: number;
    }
  | {
      kind: 'planned';
      key: 'tick';
      /** Consecutive newest recorded runs whose document stayed status:'planned' (applied false). */
      runs: number;
      /** The newest streak document's session id and quality fold, quoted as recorded. */
      session: string;
      quality: IdeationTickQuality;
    };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** A non-negative safe integer, the shape every recorded count takes. */
function nonNegativeInt(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

/**
 * Pure: validate one parsed ideation.jsonl line against the shape
 * runIdeation returns and the CLI prints — the session id contract,
 * the status vocabulary, the applied flag and the ideationQuality
 * fold (merged/died/unresolved counts, winRate, the outcome rows).
 * Anything else is not a journal document.
 */
export function parseIdeationTickDoc(value: unknown): IdeationTickDoc | null {
  if (!isRecord(value)) return null;
  const session = value['session'];
  if (typeof session !== 'string') return null;
  const match = SESSION_RE.exec(session);
  if (match === null) return null;
  // The writer only emits days that round-trip as real UTC dates.
  const day = `${match[1]}-${match[2]}-${match[3]}`;
  const parsedDay = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(parsedDay.getTime()) || parsedDay.toISOString().slice(0, 10) !== day) return null;
  const status = value['status'];
  if (typeof status !== 'string' || !STATUS_VOCABULARY.has(status)) return null;
  const applied = value['applied'];
  if (typeof applied !== 'boolean') return null;
  // The writer derives status from the same apply flag: 'planned' is
  // the only unapplied verdict, 'scheduled'/'completed' only exist
  // applied, and 'already-scheduled' reports either.
  if (status === 'planned' ? applied : status !== 'already-scheduled' && !applied) return null;
  const quality = value['quality'];
  if (!isRecord(quality)) return null;
  const merged = quality['merged'];
  const died = quality['died'];
  const unresolved = quality['unresolved'];
  if (!nonNegativeInt(merged) || !nonNegativeInt(died) || !nonNegativeInt(unresolved)) return null;
  const winRate = quality['winRate'];
  if (winRate !== null && (typeof winRate !== 'number' || !Number.isFinite(winRate) || winRate < 0 || winRate > 1)) return null;
  const outcomes = quality['outcomes'];
  if (!Array.isArray(outcomes)) return null;
  for (const row of outcomes) {
    if (!isRecord(row)) return null;
    if (typeof row['id'] !== 'string' || typeof row['state'] !== 'string' || !OUTCOME_VOCABULARY.has(row['state'])) return null;
  }
  return {
    session,
    status: status as IdeationTickDoc['status'],
    applied,
    quality: { merged, died, unresolved, winRate, outcomes: outcomes.length },
  };
}

/**
 * Pure: parse one ideation.jsonl file's text into the run stream
 * plus coverage. The writer emits exactly one line per invocation —
 * the single-line result document on success, the one contract
 * error line on failure — so each non-empty line classifies on its
 * own: the exact error line is a 'failure' run, a line that parses
 * as JSON and validates is a 'doc' run, a line that parses but
 * fails the contract or opens with '{' without parsing is an
 * invalidDoc (torn write or corrupt document), and anything else
 * is a strayLine.
 */
export function parseIdeationTickJournal(text: string): { runs: IdeationTickRun[]; coverage: Omit<IdeationTickCoverage, 'truncated' | 'sourceState'> } {
  const runs: IdeationTickRun[] = [];
  let invalidDocs = 0;
  let strayLines = 0;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    if (trimmed === IDEATION_TICK_FAILURE_LINE) {
      runs.push({ kind: 'failure' });
      continue;
    }
    let value: unknown;
    try {
      value = JSON.parse(trimmed);
    } catch {
      if (trimmed.startsWith('{')) invalidDocs += 1;
      else strayLines += 1;
      continue;
    }
    const doc = parseIdeationTickDoc(value);
    if (doc === null) { invalidDocs += 1; continue; }
    runs.push({ kind: 'doc', doc });
  }
  return { runs, coverage: { invalidDocs, strayLines } };
}

/**
 * Pure: fold the run stream into per-axis consecutive adverse
 * streaks, each scanning newest-to-oldest and stopping at the
 * first run that does not carry the verdict:
 *
 *  - failure: adverse while the run printed the contract error
 *    line; any document is a completed verdict and breaks the
 *    streak.
 *  - planned: adverse while the run's document recorded
 *    status:'planned'; 'scheduled', 'already-scheduled' and
 *    'completed' documents are applied verdicts and break the
 *    streak, and a failure run measured no document at all —
 *    unmeasured for this axis — so it breaks the streak too.
 *
 * Invalid documents and stray lines never enter the run stream at
 * all (they are not a completed run's verdict). Cells sort by
 * streak length desc, then axis order (failure, planned).
 */
export function foldIdeationTickEvidence(runs: readonly IdeationTickRun[]): IdeationTickCell[] {
  const cells: IdeationTickCell[] = [];

  // Failure: consecutive newest runs that died before their verdict.
  let failureRuns = 0;
  for (let i = runs.length - 1; i >= 0; i -= 1) {
    if (runs[i]!.kind !== 'failure') break;
    failureRuns += 1;
  }
  if (failureRuns > 0) {
    cells.push({ kind: 'failure', key: 'tick', runs: failureRuns });
  }

  // Planned: consecutive newest runs whose document stayed unapplied.
  let plannedRuns = 0;
  let plannedSession = '';
  let plannedQuality: IdeationTickQuality | null = null;
  for (let i = runs.length - 1; i >= 0; i -= 1) {
    const run = runs[i]!;
    if (run.kind !== 'doc' || run.doc.status !== 'planned') break;
    plannedRuns += 1;
    if (plannedRuns === 1) {
      plannedSession = run.doc.session;
      plannedQuality = run.doc.quality;
    }
  }
  if (plannedRuns > 0 && plannedQuality !== null) {
    cells.push({ kind: 'planned', key: 'tick', runs: plannedRuns, session: plannedSession, quality: plannedQuality });
  }

  const order = { failure: 0, planned: 1 } as const;
  return cells.sort((a, b) => b.runs - a.runs || order[a.kind] - order[b.kind]);
}

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

function coverageNote(coverage: IdeationTickCoverage): string {
  const parts: string[] = [];
  if (coverage.invalidDocs > 0) parts.push(`${coverage.invalidDocs} line(s) failed the run-document contract and were not counted`);
  if (coverage.strayLines > 0) parts.push(`${coverage.strayLines} non-run line(s) between runs`);
  if (coverage.truncated) parts.push('the bounded tail cut older lines, so counts are a lower bound');
  if (coverage.sourceState !== 'read') parts.push(`the journal read state was '${coverage.sourceState}'`);
  return parts.length === 0 ? '' : ` Journal coverage: ${parts.join('; ')}.`;
}

const EVIDENCE = 'The evidence is ~/.ashlr/logs/ideation.jsonl under the user\'s home — the stdout+stderr sink ideationSchedule (src/core/research/ideation-loop.ts) gives the daily `phm fleet ideation tick --config <path> --apply --json` unit (launchd ai.ashlr.phm.ideation / systemd phm-ideation.{service,timer}), one single-line JSON result document per completed run or the one contract error line per failed run. runIdeation builds the day\'s RQ-IDEATION-<day> frontier session — collecting vitals, resources, the jobs-ledger tail, open org issues and research notes into ideationPrompt, linting the READY line through lintRestockLine, writing <state>/<day>.request.json and queueing the session through researchQueueTransaction — and reports the ideationQuality outcome fold alongside. The tick result carries no timestamp, so this feed counts consecutive recorded runs, never days. Until now the journal\'s only surfaces were the log file itself and `phm fleet ideation-status` — a point-in-time report someone had to run — while ideationOutcomeBacklogItems folds the RQ-IDEA-* proposal outcomes the queued session later produces, artifacts that only exist when a tick got far enough to schedule one; a tick dying before it can queue left no folded evidence anywhere.';

const NO_CHANGE = 'If the newest journal lines show the axis recovered — a scheduled or already-scheduled document ending the failure streak, or an applied document ending the planned streak — the streak was a bounded outage the later runs recovered from, the config, queue, Stop file or installed unit was already fixed or uninstalled, or the cause is owner-side or pinned ops machinery — report no-change and name the evidence.';

function failurePrompt(cell: Extract<IdeationTickCell, { kind: 'failure' }>, coverage: IdeationTickCoverage): string {
  return [
    `Phantom's daily ideation tick has failed on ${cell.runs} consecutive recorded runs — the self-improvement work this backlog exists for.`,
    '',
    `Each line is one \`phm fleet ideation tick --config <path> --apply --json\` run under the installed schedule. Every run in the streak printed the contract error line '${IDEATION_TICK_FAILURE_LINE}' — runIdeation (src/core/research/ideation-loop.ts) or the CLI threw before printing its verdict, so no RQ-IDEATION session was built, linted, request-filed or queued that day, and the ideationOutcomeBacklogItems fold sees nothing because no session ever entered the queue.${coverageNote(coverage)}`,
    '',
    EVIDENCE,
    '',
    `Find why the tick keeps dying before its verdict: reproduce with \`phm fleet ideation tick --config <the unit's config path> --json\` (dry — no --apply writes nothing) and the journal tail. The throw sites are enumerable: the --config file missing, unreadable or off the strict ideationConfig schema (repoRoot/reposRoot/queue/state/jobs/vitals/resources/research absolute paths); a present ~/.ashlr/KILL Stop file tripping stopped(); a corrupt <state>/<day>.result.json breaking the history read; lintRestockLine refusing the READY line ('ideation session admission refused'); or researchQueueTransaction failing on the queue file. Check whether the unit's --config path still exists after a move, whether the queue file is healthy, and whether the failure started with a config or schema change. Fix what lives in this repository — the loop, the schema, the lint or the transaction path; if the config path, Stop file, queue store or installed unit is owner-side state or pinned ops machinery — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function plannedPrompt(cell: Extract<IdeationTickCell, { kind: 'planned' }>, coverage: IdeationTickCoverage): string {
  const q = cell.quality;
  const qualityText = ` The newest streak document (${cell.session}) recorded the quality fold merged:${q.merged} died:${q.died} unresolved:${q.unresolved}${q.winRate === null ? '' : ` winRate:${q.winRate}`}.`;
  return [
    `Phantom's scheduled ideation tick keeps completing without applying — ${cell.runs} consecutive recorded runs printed status:'planned' — the self-improvement work this backlog exists for.`,
    '',
    `Each line is one \`phm fleet ideation tick --config <path> --apply --json\` run under the installed schedule. A 'planned' document means runIdeation computed the day's session plan but wrote no <state>/<day>.request.json and queued no RQ-IDEATION READY line — the loop looks alive in the journal while minting nothing.${qualityText}${coverageNote(coverage)}`,
    '',
    EVIDENCE,
    '',
    `Find why the installed tick stopped applying: the unit argv always carries --apply (ideationSchedule hardcodes it), so a 'planned' streak means the installed launchd plist or systemd unit was regenerated or edited without it — ops-side machinery drift — or non-unit invocations are appending to the journal. Check the installed unit's ProgramArguments/ExecStart for the --apply flag, whether \`phm fleet ideation schedule\` was re-run against a changed spec, and whether the journal's planned lines carry session ids the unit could not have produced. Fix what lives in this repository only if the schedule spec itself drifted; if the installed unit is owner-side or pinned ops machinery — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function cellPrompt(cell: IdeationTickCell, coverage: IdeationTickCoverage): string {
  switch (cell.kind) {
    case 'failure': return failurePrompt(cell, coverage);
    case 'planned': return plannedPrompt(cell, coverage);
  }
}

function cellTitle(cell: IdeationTickCell): string {
  switch (cell.kind) {
    case 'failure': return 'Daily ideation tick keeps failing before it can queue';
    case 'planned': return 'Daily ideation tick keeps completing without applying';
  }
}

function cellItem(cell: IdeationTickCell, coverage: IdeationTickCoverage, repo: string): CloudBacklogItem {
  // The hash covers the full cell identity (kind + key); both axes
  // are singletons today but the shape leaves room for per-key cells.
  const hash = createHash('sha256')
    .update(`ideationtick:${repo.trim().toLowerCase()}:${cell.kind}:${cell.key}`)
    .digest('hex').slice(0, 16);
  const id = `ideationtick-${cell.kind}-${hash}`;
  return {
    id,
    title: cellTitle(cell).slice(0, MAX_TITLE_CHARS),
    prompt: cellPrompt(cell, coverage),
    area: 'ideation-outcomes',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the ideation-tick journal's recurring adverse
 * evidence: run-death and non-application streaks across the newest
 * IDEATION_TICK_MIN_RUNS consecutive recorded runs per axis. Total:
 * any read or fold failure yields no items rather than throwing
 * into discovery.
 */
export async function ideationTickBacklogItems(opts: IdeationTickItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const journalPath = opts.journalPath ?? join(home, '.ashlr', 'logs', 'ideation.jsonl');
    const read = await readLedgerTail(journalPath, IDEATION_TICK_TAIL_BYTES);
    // A missing, non-file or unreadable journal is the writer's normal
    // state — the schedule is opt-in --install — and contributes nothing.
    if (read.state !== 'read') return [];
    const parsed = parseIdeationTickJournal(read.text);
    if (parsed.runs.length === 0) return [];
    const cells = foldIdeationTickEvidence(parsed.runs);
    const coverage: IdeationTickCoverage = {
      ...parsed.coverage,
      truncated: read.truncated,
      sourceState: read.state,
    };
    const items: CloudBacklogItem[] = [];
    for (const cell of cells) {
      if (cell.runs < IDEATION_TICK_MIN_RUNS) break;
      items.push(cellItem(cell, coverage, repo));
      if (items.length >= IDEATION_TICK_MAX_ITEMS) break;
    }
    const limit = Math.max(1, Math.min(opts.limit ?? IDEATION_TICK_MAX_ITEMS, IDEATION_TICK_ITEM_HARD_MAX));
    return items.slice(0, limit);
  } catch {
    return [];
  }
}
