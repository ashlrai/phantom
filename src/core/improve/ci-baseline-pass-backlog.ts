/**
 * CI baseline pass journal → self-improvement backlog items.
 *
 * WHY THIS FEED. `phm ci baseline` (src/cli/ci-baseline.ts over
 * analyzeCiBaseline in src/core/fleet/ci-baseline.ts) is the
 * repository's CI baseline analyzer: every run printed its verdict —
 * the failure groups, the master evidence verdict, the repairShadow
 * candidates and the queued/applied tallies — to stdout once and
 * forgot it. A shared-baseline group blocking PRs on Monday was
 * re-derived from scratch by whoever ran the analyzer next, and the
 * repair shadow's projected repairs could never be evaluated for
 * persistence because the projection evaporated with the process.
 * appendCiBaselinePass now writes one bounded
 * {v:1, at, repo, state, signals[], detail, groups, sharedBaseline,
 * masterFail, prsUnknown, masterKnown, queued, applied} row per
 * completed analysis to <runsDir>/metrics/improve-ci-baseline.jsonl
 * — healthy passes included — plus 'pass-error' rows for analyses
 * that threw. ciBaselinePassBacklogItems folds that journal into
 * discoverBacklog.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through readLedgerTail's
 *    bounded no-follow tail; nothing is written and no network is
 *    touched. A missing journal is a clean empty source — the writer
 *    creates it lazily on the first analysis; an unreadable or
 *    non-file one yields the degraded-source item alone rather than
 *    folding partial evidence.
 *  - Rows count only under the writer's contract: v:1, a parseable
 *    `at`, a repo string, a known state, a signals array of bounded
 *    non-empty strings, bounded detail, and tally fields that are
 *    finite numbers or null. Malformed lines are counted, never
 *    guessed; rows outside the window contribute nothing.
 *  - Attribution is per-row: only rows whose recorded `repo` equals
 *    the backlog target fold — an analysis of a different repository
 *    on the same install describes that repo's CI, never this
 *    target's baseline.
 *  - Recurring means recorded across days AND still current: a
 *    signal cell emits only at CI_BASELINE_MIN_PASSES adverse rows
 *    inside the window AND CI_BASELINE_MIN_DAYS distinct UTC days,
 *    AND only while no completed analysis has omitted the signal
 *    since its last sighting — per-signal recovery, so a group that
 *    cleared (or a pass-error streak a later success superseded)
 *    never queues a session, while a DIFFERENT persistent group
 *    keeps its own cell. Error rows are not complete evidence: they
 *    carry 'pass-error' and null tallies, so they neither confirm
 *    nor clear any other signal. There is deliberately no stall
 *    item: `phm ci baseline` runs on demand — silence is a designed
 *    absence, not a dead job.
 *  - One cell is fold-derived rather than writer-recorded:
 *    'master-unproven' fires on a completed row whose masterKnown
 *    tally is 0 — the analysis finished but master evidence could
 *    not prove the tip's checks (no completed head runs at the tip,
 *    unreadable or incomplete job logs, or a failure conclusion
 *    whose log parsed zero recognized failures), so every master
 *    verdict in that report rested on unproven evidence. The fold
 *    reads a tally every journaled row already carries, so analyses
 *    recorded before this derivation existed count; a later
 *    completed analysis recording masterKnown 1 clears the cell
 *    like any other signal, while error rows (null tallies) neither
 *    confirm nor clear it. Chronic master-unproven means the
 *    analyzer is permanently unable to prove master — the failure
 *    shape a red check prints may simply be one
 *    parseBaselineFailures does not recognize.
 *  - The analyzer is this repository's machinery and the journal
 *    describes analyses run on this install, so items emit only when
 *    the backlog target's repository name is 'phantom', the same
 *    last-segment rule the sibling feeds apply. Dedup is downstream:
 *    the item id hashes the signal key, never the counts or
 *    timestamps, so a refresh re-derives the same id and
 *    appendUserBacklogItems adds only what is new; an analysis that
 *    stops flagging the group simply stops re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';
import {
  CI_BASELINE_PASS_JOURNAL_RELATIVE,
  CI_BASELINE_PASS_MAX_DETAIL_CHARS,
  CI_BASELINE_PASS_MAX_SIGNALS,
  CI_BASELINE_PR_EVIDENCE_BLIND,
} from './ci-baseline-pass-journal.js';

/** Items one call may emit; the signal space is bounded by the writer's caps. */
export const CI_BASELINE_BACKLOG_MAX_ITEMS = 10;
const CI_BASELINE_ITEM_HARD_MAX = 24;
/** A signal cell emits only at this many adverse rows inside the window... */
export const CI_BASELINE_MIN_PASSES = 3;
/** ...across at least this many distinct UTC days. */
export const CI_BASELINE_MIN_DAYS = 2;
/**
 * Evidence window: wider than the scheduled-pass siblings' 7 days
 * because the analyzer runs on demand — weekly analyses still land
 * three passes inside three weeks.
 */
export const CI_BASELINE_WINDOW_HOURS = 504;
/**
 * Bounded tail read; rows are small and the on-demand cadence writes
 * at most a handful a day, so a mebibyte keeps months of margin.
 */
const CI_BASELINE_TAIL_BYTES = 1024 * 1024;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: the journal is this install's machinery. */
const FLEET_REPO_NAME = 'phantom';
/** Longest signal key kept as a cell identity. */
const MAX_SIGNAL_CHARS = 80;
/** Example detail lines quoted per cell inside one prompt. */
const MAX_EXAMPLE_DETAILS = 2;
/** Per-example character bound after scrubbing. */
const MAX_EXAMPLE_CHARS = 160;
/** Clock skew tolerated for rows timestamped just past the read instant. */
const CI_BASELINE_FUTURE_SKEW_MS = 60_000;
/**
 * Fold-derived signal key for a completed analysis whose masterKnown
 * tally is 0 — master evidence could not prove the tip's checks, so
 * every master verdict in that report rested on unproven evidence.
 * Never written to the journal: the fold computes it from a tally
 * every row already records.
 */
const CI_BASELINE_MASTER_UNPROVEN = 'master-unproven';

/** Tally fields the writer records as finite numbers or null. */
const TALLY_KEYS = ['groups', 'sharedBaseline', 'masterFail', 'prsUnknown', 'masterKnown', 'queued', 'applied'] as const;

const PASS_STATES: ReadonlySet<string> = new Set(['ok', 'degraded', 'error']);

export interface CiBaselineItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/improve-ci-baseline.jsonl; $ASHLR_RUNS_DIR wins when set and non-empty, else <home>/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Journal override (default: join(runsDir, 'metrics', 'improve-ci-baseline.jsonl')). */
  journalPath?: string;
  /** Evidence window in hours (default CI_BASELINE_WINDOW_HOURS). */
  windowHours?: number;
  /** Most items one call emits (default CI_BASELINE_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

// ---------------------------------------------------------------------------
// Row contract — one pass row exactly as the journal's append functions write it
// ---------------------------------------------------------------------------

/** One projected pass row: the journal's {v:1, at, repo, state, signals[], detail, tallies} flattened for the fold. */
export interface CiBaselinePassRow {
  atMs: number;
  /** Repository the analysis described — rows fold only on an exact match with the backlog target. */
  repo: string;
  state: 'ok' | 'degraded' | 'error';
  signals: string[];
  /** The pass's own compact tally line, when the writer recorded one. */
  detail: string | null;
  /** Recorded tallies — null when the writer left them unknown (error rows, unmeasured passes). */
  groups: number | null;
  sharedBaseline: number | null;
  masterFail: number | null;
  prsUnknown: number | null;
  masterKnown: number | null;
  queued: number | null;
  applied: number | null;
}

/** A tally field: absent or null stays null; a finite number counts; anything else rejects the row. */
function tallyField(row: Record<string, unknown>, key: string): number | null | 'invalid' {
  const raw = row[key];
  if (raw === null || raw === undefined) return null;
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : 'invalid';
}

/**
 * Structural validation of one persisted pass row against the writer's
 * contract: v:1, a parseable `at`, a repo string, a known state, a
 * signals array of bounded non-empty strings, optional bounded detail,
 * and tally fields that are finite numbers or null. Returns null for a
 * corrupted or foreign row so the caller counts it skipped rather than
 * let damaged evidence masquerade as a real pass. The fold re-checks
 * the same shape because injected readers are not trusted.
 */
function projectRow(value: unknown): CiBaselinePassRow | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row['v'] !== 1) return null;
  if (typeof row['at'] !== 'string') return null;
  const atMs = Date.parse(row['at']);
  if (!Number.isFinite(atMs)) return null;
  const repoRaw = row['repo'];
  if (typeof repoRaw !== 'string' || repoRaw === '') return null;
  const state = row['state'];
  if (typeof state !== 'string' || !PASS_STATES.has(state)) return null;
  const signalsRaw = row['signals'];
  if (!Array.isArray(signalsRaw) || signalsRaw.length > CI_BASELINE_PASS_MAX_SIGNALS) return null;
  const signals: string[] = [];
  for (const entry of signalsRaw) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > MAX_SIGNAL_CHARS) return null;
    signals.push(entry);
  }
  const detailRaw = row['detail'];
  if (detailRaw !== undefined && (typeof detailRaw !== 'string' || detailRaw.length > CI_BASELINE_PASS_MAX_DETAIL_CHARS)) return null;
  const tallies: Record<string, number | null> = {};
  for (const key of TALLY_KEYS) {
    const field = tallyField(row, key);
    if (field === 'invalid') return null;
    tallies[key] = field;
  }
  return {
    atMs,
    repo: repoRaw,
    state: state as CiBaselinePassRow['state'],
    signals,
    detail: typeof detailRaw === 'string' && detailRaw !== '' ? detailRaw : null,
    groups: tallies['groups'] ?? null,
    sharedBaseline: tallies['sharedBaseline'] ?? null,
    masterFail: tallies['masterFail'] ?? null,
    prsUnknown: tallies['prsUnknown'] ?? null,
    masterKnown: tallies['masterKnown'] ?? null,
    queued: tallies['queued'] ?? null,
    applied: tallies['applied'] ?? null,
  };
}

// ---------------------------------------------------------------------------
// Fold — one pass over the journal's retained rows
// ---------------------------------------------------------------------------

interface SignalAccum {
  signal: string;
  /** Adverse rows carrying this signal inside the window. */
  rows: number;
  /** Distinct UTC days the carrying rows span. */
  days: Set<string>;
  /** Prompt-safe example detail lines (scrubbed, bounded). */
  examples: string[];
  firstMs: number | null;
  lastMs: number | null;
  /**
   * Newest completed-analysis row inside the window that did NOT carry
   * this signal — per-signal recovery evidence. A cell emits only while
   * its last sighting is newer than this.
   */
  lastAbsentMs: number | null;
}

/**
 * The signals one row contributes to the fold: the writer's own keys
 * plus 'master-unproven' when a completed (non-error) analysis
 * recorded masterKnown 0. Error rows never derive it — they measured
 * nothing and their tallies are null by contract; the state check is
 * defensive against a foreign row pairing 'error' with a tally. A
 * null masterKnown (the pass did not measure it) derives nothing:
 * unknown stays unknown.
 */
function effectiveSignals(row: CiBaselinePassRow): readonly string[] {
  if (row.state === 'error' || row.masterKnown !== 0) return row.signals;
  return row.signals.includes(CI_BASELINE_MASTER_UNPROVEN)
    ? row.signals
    : [...row.signals, CI_BASELINE_MASTER_UNPROVEN];
}

export interface CiBaselineFold {
  /** Per-signal accumulators for in-window rows of the target repo. */
  cells: Map<string, SignalAccum>;
  /** Valid pass rows seen inside the window for the target repo. */
  rows: number;
  /** Rows skipped for malformed shape or unparseable timestamp. */
  skippedRows: number;
  /** Rows outside the window — normal aging, counted for context only. */
  outOfWindow: number;
  /** Valid rows for OTHER repos — recorded analyses that never fold into this target. */
  otherRepoRows: number;
}

/**
 * Fold projected rows into per-signal tallies inside
 * [now-window, now+skew] for the target repo only. Pure: the same rows
 * always yield the same fold, and rows that cannot be placed inside the
 * window are counted, never guessed. Absence is per-signal: a completed
 * analysis (state 'ok' or 'degraded' with a measured group list —
 * groups !== null) that omits the signal marks its lastAbsentMs, so a
 * cleared group or a superseded error streak stops emitting while a
 * still-flagged one keeps its cell. Error rows never mark absence:
 * they are not complete evidence.
 */
export function foldCiBaselinePasses(
  rows: readonly CiBaselinePassRow[],
  repo: string,
  nowMs: number,
  windowMs: number,
): CiBaselineFold {
  const fold: CiBaselineFold = { cells: new Map(), rows: 0, skippedRows: 0, outOfWindow: 0, otherRepoRows: 0 };
  const windowStartMs = nowMs - windowMs;
  const windowEndMs = nowMs + CI_BASELINE_FUTURE_SKEW_MS;
  const inWindow: CiBaselinePassRow[] = [];
  for (const row of rows) {
    if (!Number.isFinite(row.atMs)) { fold.skippedRows++; continue; }
    if (row.atMs < windowStartMs || row.atMs > windowEndMs) { fold.outOfWindow++; continue; }
    if (row.repo !== repo) { fold.otherRepoRows++; continue; }
    inWindow.push(row);
  }
  const allSignals = new Set<string>();
  for (const row of inWindow) for (const signal of effectiveSignals(row)) allSignals.add(signal);
  for (const row of inWindow) {
    fold.rows++;
    const day = dayOf(row.atMs);
    const example = row.detail === null ? null
      : scrubSecrets(row.detail).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, MAX_EXAMPLE_CHARS);
    for (const signal of new Set(effectiveSignals(row))) {
      let accum = fold.cells.get(signal);
      if (!accum) {
        accum = { signal, rows: 0, days: new Set(), examples: [], firstMs: null, lastMs: null, lastAbsentMs: null };
        fold.cells.set(signal, accum);
      }
      accum.rows++;
      accum.days.add(day);
      if (example !== null && example !== '' && accum.examples.length < MAX_EXAMPLE_DETAILS && !accum.examples.includes(example)) {
        accum.examples.push(example);
      }
      accum.firstMs = accum.firstMs === null ? row.atMs : Math.min(accum.firstMs, row.atMs);
      accum.lastMs = accum.lastMs === null ? row.atMs : Math.max(accum.lastMs, row.atMs);
    }
  }
  // Per-signal absence, second pass so file order cannot matter: a
  // completed analysis that measured its group list and omits this
  // signal is recovery evidence for it. Error rows never mark
  // absence — they are not complete evidence.
  for (const row of inWindow) {
    if (row.state === 'error' || row.groups === null) continue;
    const signalSet = new Set(effectiveSignals(row));
    for (const signal of allSignals) {
      if (signalSet.has(signal)) continue;
      const accum = fold.cells.get(signal);
      if (accum !== undefined) accum.lastAbsentMs = accum.lastAbsentMs === null ? row.atMs : Math.max(accum.lastAbsentMs, row.atMs);
    }
  }
  return fold;
}

/**
 * The cells a fold emits: signals at the recurring bars whose evidence
 * chain no completed analysis has superseded — "keeps flagging", not
 * "flagged repeatedly last month" and not "cleared by the latest
 * pass". A signal seen only on error rows still needs its own bars;
 * rows are adverse rows carrying the signal, whatever the pass state.
 */
export function ciBaselineCells(fold: CiBaselineFold): SignalAccum[] {
  return [...fold.cells.values()]
    .filter((accum) => {
      if (accum.rows < CI_BASELINE_MIN_PASSES || accum.days.size < CI_BASELINE_MIN_DAYS) return false;
      if (accum.lastMs === null) return false;
      return accum.lastAbsentMs === null || accum.lastMs > accum.lastAbsentMs;
    })
    .sort((a, b) => b.rows - a.rows || a.signal.localeCompare(b.signal));
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is <runs dir>/metrics/improve-ci-baseline.jsonl (~/.ashlr-runs or $ASHLR_RUNS_DIR), written by appendCiBaselinePass / appendCiBaselinePassError in src/core/improve/ci-baseline-pass-journal.ts on every completed `phm ci baseline` analysis (src/cli/ci-baseline.ts over analyzeCiBaseline in src/core/fleet/ci-baseline.ts). Until the journal existed each run\'s report — groups, freshness, master verdict, repairShadow candidates, queued/applied tallies — lived only in the process\'s stdout and was forgotten when it exited.';

const NO_CHANGE = 'If the flagged condition was a bounded incident the later analyses recovered from (the newest completed pass for this repo no longer carries the signal — this feed only emits while it does), the analyses stopped being run entirely (an on-demand tool: a quiet journal is a designed absence, not a stall — the last recorded pass\'s timestamp is quoted so staleness is visible), the repository was renamed or the analyses ran against a different owner/name (rows fold only on an exact repo match), or repairing the cause needs an owner decision (credentials, billing, a protected gate) — report no-change and name the evidence.';

function ageText(ageMs: number): string {
  const hours = ageMs / 3_600_000;
  if (hours >= 48) return `${(hours / 24).toFixed(1)} day(s)`;
  return `${hours.toFixed(1)} hour(s)`;
}

function signalKindText(signal: string): string {
  if (signal === 'pass-error') return 'the analysis pass — `phm ci baseline` keeps throwing before reporting a result, so every tally stayed null';
  if (signal === CI_BASELINE_MASTER_UNPROVEN) return 'the master evidence check — completed analyses keep failing to prove the master tip\'s checks, so every master verdict in those reports rested on unproven evidence';
  if (signal === CI_BASELINE_PR_EVIDENCE_BLIND) return 'the open-PR evidence read — completed analyses keep failing to list the repository\'s open pull requests, so every PR-side tally (freshness, groups, probable-flake, pr-caused) is absent rather than clean';
  if (signal === 'evidence-degraded') return 'the baseline analysis — the analyzer\'s own degradedReads tallies keep coming back nonzero: workflow-runs lists, job logs, the master ref or failure logs it could not read well enough to prove a verdict, so freshness and master rest on missing proof';
  if (signal === 'master-unproven') return 'the baseline analysis — master evidence keeps failing to prove the tip\'s checks (master.known false), so every shared-baseline verdict rests on an unproven master';
  if (signal === 'prs-unverified') return 'the baseline analysis — every open PR\'s freshness read keeps coming back \'unknown\', so no PR check evidence reaches the grouping at all';
  if (signal.startsWith('bg-')) return `the baseline analysis — the same failure group keeps classifying as a shared baseline with master still failing or unproven, blocking the unaffected PRs the report names`;
  if (signal.startsWith('shadow-')) return `the repair shadow — the same repair class keeps projecting a candidate repair across analyses, so the drift it describes is still live and no repair has landed`;
  return `the baseline analysis — it keeps recording '${signal}'`;
}

function signalTitle(signal: string): string {
  if (signal === 'pass-error') return 'CI baseline analysis keeps failing before reporting';
  if (signal === CI_BASELINE_MASTER_UNPROVEN) return 'CI baseline cannot prove master checks'.slice(0, MAX_TITLE_CHARS);
  if (signal === CI_BASELINE_PR_EVIDENCE_BLIND) return 'CI baseline cannot read open PRs'.slice(0, MAX_TITLE_CHARS);
  if (signal === 'evidence-degraded') return 'CI baseline analyzer keeps losing evidence reads';
  if (signal === 'master-unproven') return 'CI baseline keeps unable to prove master checks';
  if (signal === 'prs-unverified') return 'CI baseline keeps finding every PR unverifiable';
  if (signal.startsWith('bg-')) return `CI baseline keeps flagging master failure '${signal.slice(3)}'`.slice(0, MAX_TITLE_CHARS);
  if (signal.startsWith('shadow-')) return `CI repair shadow keeps projecting '${signal.slice(7)}'`.slice(0, MAX_TITLE_CHARS);
  return `CI baseline analysis keeps recording '${signal}'`.slice(0, MAX_TITLE_CHARS);
}

function signalPrompt(accum: SignalAccum, fold: CiBaselineFold, repo: string, nowMs: number): string {
  const windowDays = Math.round(CI_BASELINE_WINDOW_HOURS / 24);
  const lastSeen = accum.lastMs === null ? 'unknown' : `${ageText(nowMs - accum.lastMs)} ago (${new Date(accum.lastMs).toISOString()})`;
  const examples = accum.examples.length === 0 ? ''
    : ` Recorded detail: ${accum.examples.map((e) => `'${e}'`).join('; ')}.`;
  const coverage = [
    fold.skippedRows > 0 ? `${fold.skippedRows} malformed row(s) skipped` : '',
    fold.outOfWindow > 0 ? `${fold.outOfWindow} older row(s) aged out` : '',
    fold.otherRepoRows > 0 ? `${fold.otherRepoRows} row(s) for other repositories` : '',
  ].filter((s) => s !== '').join('; ');
  const derivedNote = accum.signal === CI_BASELINE_MASTER_UNPROVEN
    ? ' \'master-unproven\' is not a writer signal key: the fold derives it from the masterKnown tally every row records — 0 means the analysis completed but master evidence could not prove the tip\'s checks, so every master verdict in that report (each bg- group\'s included) rested on unproven evidence rather than a measured pass or fail.'
    : '';
  return [
    `Phantom's CI baseline analyzer on ${repo} keeps recording '${accum.signal}' — ${accum.rows} adverse analysis row(s) carrying the signal recorded across ${accum.days.size} distinct UTC day(s) inside the ${windowDays}-day journal window, the signal still present in the newest completed analysis that carried it (last seen ${lastSeen}) with no later completed analysis omitting it, so whatever the signal names is still live evidence.` ,
    '',
    `Each row is one completed \`phm ci baseline\` run: the analyzer groups fresh check failures on open PRs and master, classifies each group shared-baseline / probable-flake / pr-caused, projects the deterministic repairShadow advisory, and on opt-in flags enqueues master-fix briefs or applies verified update-branch calls. '${accum.signal}' is the writer's own classification of that report — 'bg-<slug>' is one shared-baseline failure group whose master verdict is not 'pass' (the slug is the group's testId lowercased and truncated; resolve the exact testId and jobId from a fresh \`phm ci baseline --repo ${repo} --json\`), 'shadow-<class>' is one repairShadow candidate repairClass, 'pass-error' is an analysis that threw before reporting, and 'pr-evidence-blind' is an analysis whose open-PR list read failed outright — report.errors carried 'open PRs unreadable' or 'invalid PR list', leaving prs empty so every PR-side tally reads empty while the pass still completed.${derivedNote} ${fold.rows} pass row(s) for ${repo} sit inside the window.${examples}`,
    '',
    `Find why ${signalKindText(accum.signal)} keeps recurring: for 'bg-' check whether a fix for that group is already queued or in flight (the report's jobId is RQ-CIBASE-<hash> and --queue appends master-fix briefs to the router queue), whether the group's master verdict is genuinely still failing or the classification is misfiring on stale evidence, and whether update-branch applications are being skipped; for 'master-unproven' run a fresh \`phm ci baseline --repo ${repo} --json\` and inspect report.master.known and report.errors — determine whether the tip simply has no completed runs yet (transient: the next analysis proves it and this cell clears), whether job logs keep returning null or incomplete for a specific workflow (an API shape change, a checkout that can no longer prove the head, a cancelled or timed-out run), or whether a red master check prints a failure shape parseBaselineFailures does not recognize so every failure-concluded job reads unexplained; for 'pr-evidence-blind' run a fresh \`phm ci baseline --repo ${repo} --json\` and inspect report.errors — 'open PRs unreadable' points at the \`gh pr list\` call itself (auth, a GitHub API shape change, rate limits or a timeout) and 'invalid PR list' at a payload that parsed but was not an array; while it fires every PR-side classification (freshness, failure groups, probable-flake, pr-caused) is absent evidence rather than a clean bill, so master-side 'bg-' cells on the same rows may still be real — check whether the master half of the report is healthy and whether the blindness is repo-wide (every analysis) or a bounded API window; for 'shadow-' check whether the drift the class covers still reproduces on master and whether a repair ran but the shadow's proof bars never saw it land; for 'pass-error' find which phase threw (gh auth, an API shape change, repo validation). Fix what lives in this repository — the analyzer, the repair-shadow projection, the queue/apply path or this feed — and run the affected suite. ${NO_CHANGE}`,
    `Each row is one completed \`phm ci baseline\` run: the analyzer groups fresh check failures on open PRs and master, classifies each group shared-baseline / probable-flake / pr-caused, projects the deterministic repairShadow advisory, and on opt-in flags enqueues master-fix briefs or applies verified update-branch calls. '${accum.signal}' is the writer's own classification of that report — 'evidence-degraded' is the analyzer's degradedReads tallies coming back nonzero (unreadable runs lists, job logs, the master ref or unparsed failure logs), 'master-unproven' is master.known false, 'prs-unverified' is every freshness verdict 'unknown', 'bg-<slug>' is one shared-baseline failure group whose master verdict is not 'pass' (the slug is the group's testId lowercased and truncated; resolve the exact testId and jobId from a fresh \`phm ci baseline --repo ${repo} --json\`), 'shadow-<class>' is one repairShadow candidate repairClass, and 'pass-error' is an analysis that threw before reporting. ${fold.rows} pass row(s) for ${repo} sit inside the window.${examples}`,
    '',
    `Find why ${signalKindText(accum.signal)} keeps recurring: for 'evidence-degraded', 'master-unproven' and 'prs-unverified' check whether gh auth or API shape changed, whether a workflow was renamed, disabled or path-filtered so no head-verifiable runs exist, and whether the recorded detail's degRuns/degLogs/degParse/degRef tallies point at reads or at parser drift; for 'bg-' check whether a fix for that group is already queued or in flight (the report's jobId is RQ-CIBASE-<hash> and --queue appends master-fix briefs to the router queue), whether the group's master verdict is genuinely still failing or the classification is misfiring on stale evidence, and whether update-branch applications are being skipped; for 'shadow-' check whether the drift the class covers still reproduces on master and whether a repair ran but the shadow's proof bars never saw it land; for 'pass-error' find which phase threw (gh auth, an API shape change, repo validation). Fix what lives in this repository — the analyzer, the repair-shadow projection, the queue/apply path or this feed — and run the affected suite. ${NO_CHANGE}`,
    '',
    EVIDENCE,
    '',
    coverage === '' ? '' : `Coverage: ${coverage}.`,
  ].filter((line) => line !== '').join('\n');
}

function degradedItem(state: string, repo: string): CloudBacklogItem {
  const id = `improve-ci-baseline-degraded-${sha(`improve-ci-baseline-degraded:${state}`)}`;
  return {
    id,
    title: 'CI baseline pass journal cannot be read'.slice(0, MAX_TITLE_CHARS),
    prompt: [
      `Phantom's CI baseline pass journal at metrics/improve-ci-baseline.jsonl under the runs dir reads as '${state}' — the per-analysis evidence the \`phm ci baseline\` pass writes can no longer be folded, so a persistent master failure or an unlanded repair-shadow prediction would go dark exactly as it did before the journal existed.`,
      '',
      'The journal is append-only evidence written by the appendCiBaselinePass functions in src/core/improve/ci-baseline-pass-journal.ts inside the CLI\'s analysis path; readLedgerTail refuses symlinks, non-regular files and unstable reads, so this state means the file is missing-readably broken — a directory at the path, a permission or custody failure, or a torn environment — not merely empty (a missing journal is a clean empty source: no analysis has been recorded yet).',
      '',
      EVIDENCE,
      '',
      `Find why the journal cannot be read: check the runs dir resolution ($ASHLR_RUNS_DIR else ~/.ashlr-runs), the metrics/ directory, file ownership and mode (the writer opens 0600 O_APPEND|O_NOFOLLOW), and whether a foreign process replaced the file. If no \`phm ci baseline\` has ever run on this install the journal legitimately does not exist — report no-change. ${NO_CHANGE}`,
    ].join('\n'),
    area: 'improve-ci-baseline',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

interface Emittable {
  id: string;
  title: string;
  prompt: string;
}

function signalItem(accum: SignalAccum, fold: CiBaselineFold, repo: string, nowMs: number): Emittable {
  return {
    id: `improve-ci-baseline-${sha(`improve-ci-baseline:${accum.signal}`)}`,
    title: signalTitle(accum.signal),
    prompt: signalPrompt(accum, fold, repo, nowMs),
  };
}

function toBacklogItem(emittable: Emittable, repo: string): CloudBacklogItem {
  return {
    id: emittable.id,
    title: emittable.title,
    prompt: scrubSecrets(emittable.prompt),
    area: 'improve-ci-baseline',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for recurring adverse signals in the CI baseline pass
 * journal. Total: a missing journal yields no items (no analysis has
 * been recorded — a clean empty source), an unreadable or non-file
 * journal yields the degraded-source item alone, and any read or fold
 * failure yields no items rather than throwing into discovery. No
 * deliberate-silence or stall gate applies: the analyzer runs on
 * demand, so a quiet journal is a designed absence — the item text
 * quotes each signal's last-seen age so staleness stays visible.
 */
export async function ciBaselinePassBacklogItems(opts: CiBaselineItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? (() => {
      const env = process.env['ASHLR_RUNS_DIR'];
      return env !== undefined && env !== '' ? env : join(home, '.ashlr-runs');
    })();
    const journalPath = opts.journalPath ?? join(runsDir, CI_BASELINE_PASS_JOURNAL_RELATIVE);
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowMs = opts.windowHours !== undefined && Number.isFinite(opts.windowHours) && opts.windowHours > 0
      ? opts.windowHours * 3_600_000
      : CI_BASELINE_WINDOW_HOURS * 3_600_000;
    const tail = await readLedgerTail(journalPath, CI_BASELINE_TAIL_BYTES);
    if (tail.state === 'missing') return [];
    if (tail.state !== 'read') return [degradedItem(tail.state, repo)];
    const rows: CiBaselinePassRow[] = [];
    let skippedRows = 0;
    for (const line of tail.text.split('\n')) {
      if (line.trim() === '') continue;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { skippedRows++; continue; }
      const row = projectRow(parsed);
      if (row === null) { skippedRows++; continue; }
      rows.push(row);
    }
    const fold = foldCiBaselinePasses(rows, repo, nowMs, windowMs);
    fold.skippedRows += skippedRows;
    const cells = ciBaselineCells(fold);
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? CI_BASELINE_BACKLOG_MAX_ITEMS, CI_BASELINE_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => toBacklogItem(signalItem(cell, fold, repo, nowMs), repo));
  } catch {
    return [];
  }
}
