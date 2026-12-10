/**
 * Counterfactual replay pass journal → self-improvement backlog items.
 *
 * WHY THIS FEED. runCounterfactualReplay
 * (src/core/fleet/counterfactual.ts) is the daemon's judge-calibration
 * replay: inside the ancillary-maintenance budget (foundry.
 * counterfactual === true, gated to roughly every twentieth tick with
 * a pending-retry flag, src/core/daemon/loop.ts) each eligible pass
 * re-judges outcome-linked proposals with the CURRENT frontier judge
 * — one that never saw the realized outcome — and persists a
 * secret-scrubbed CounterfactualReport to ~/.ashlr/fleet/
 * calibration.json, the per-engine kappa and per-work-source
 * accuracy counterfactual-calibration-backlog.ts folds into
 * discoverBacklog. Until counterfactual-pass-journal.ts the pass's
 * whole CounterfactualReport was discarded on return — the daemon
 * consumed nothing from it — and two degraded classes left NO durable
 * trace at all because they return before persist:
 *
 *  - 'calibration withheld: proposal source is degraded or
 *    incomplete' — every replay withheld while the complete
 *    proposal-snapshot read stays degraded. calibration.json keeps
 *    whatever the last successful persist wrote, so the report feed
 *    sees only staleness a week later while proposal persistence is
 *    unhealthy NOW.
 *  - 'replay skipped: <ancillary-budget|phase-cancelled>' — an
 *    interrupted pass. It writes no journal row by design: the
 *    ancillary budget's own onSkip record (tick phase + audit) is
 *    already its evidence, the same convention every sibling pass
 *    journal keeps.
 *  - a thrown pass — runCounterfactualReplay is contracted never to
 *    throw, so a throw is a contract violation (or a module-load
 *    failure) the stage's catch journals as a 'pass-error' row,
 *    state 'error', the same appendXPassError convention the
 *    sibling journals keep for passes that never reported.
 *
 * And one degraded class persisted but stayed invisible per-pass:
 * persistReport swallows its own write errors, so a pass that
 * generated a healthy report but could not land it on disk looked
 * identical to success until the report feed's staleness window
 * fired — the pass heartbeat this journal adds is what makes
 * "replay ran, report stale" visible at all.
 *
 * appendCounterfactualPass now writes one bounded
 * {v:1, at, state, signals[], detail} row per completed replay to
 * <runsDir>/metrics/improve-counterfactual.jsonl — healthy and
 * designed-quiet passes included, so the journal doubles as the
 * pass's heartbeat — and counterfactualPassBacklogItems folds that
 * journal into discoverBacklog.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through readLedgerTail's
 *    bounded no-follow tail; nothing is written and no network is
 *    touched. A missing journal is a clean empty source — the writer
 *    creates it lazily on the first completed replay; an unreadable
 *    or non-file one yields the degraded-source item alone rather
 *    than folding partial evidence.
 *  - Rows count only under the writer's contract: v:1, a parseable
 *    `at`, a known state, a signals array of bounded non-empty
 *    strings, and bounded detail. Malformed lines are counted, never
 *    guessed; rows outside the window contribute nothing to signal
 *    cells.
 *  - Recurring means recorded across days AND still current: a
 *    signal cell emits only at COUNTERFACTUAL_MIN_PASSES adverse
 *    rows inside the window AND COUNTERFACTUAL_MIN_DAYS distinct UTC
 *    days, only while the signal's last sighting sits inside the
 *    COUNTERFACTUAL_SIGNAL_RECENT_HOURS recency bound, and only
 *    while no signal-free pass has landed after that sighting — a
 *    condition the replay has since recovered from never queues a
 *    session, and rotating failure modes each stay reportable while
 *    they keep occurring.
 *  - Report cells stay with their owner:
 *    counterfactual-calibration-backlog.ts already folds the
 *    PERSISTED report's per-engine kappa, per-source accuracy,
 *    persisted-note classes and staleness — this feed items only
 *    pass-health signals the artifact cannot carry and never
 *    re-items report cells.
 *  - NO STALL ITEM, deliberately: the stage is flag-gated
 *    (foundry.counterfactual) and cadence-gated (every twentieth
 *    tick or a pending retry), and a stopped or dry-running daemon
 *    journals nothing anywhere — three designed silences this fold
 *    cannot see. Silence is a designed absence here, the same call
 *    the sibling pass feeds make for their gated jobs; the degraded
 *    journal and recurring-signal cells are the whole feed.
 *  - Fleet machinery only: the journal describes this install's
 *    runs dir and its judge-calibration pipeline — items emit only
 *    when the backlog target's repository name is 'phantom', the
 *    same last-segment rule the sibling feeds apply. Dedup is
 *    downstream: the item id hashes the signal key, never the
 *    counts or timestamps, so a refresh re-derives the same id and
 *    appendUserBacklogItems adds only what is new; a pass that
 *    recovers simply stops re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';
import {
  COUNTERFACTUAL_PASS_JOURNAL_RELATIVE,
  COUNTERFACTUAL_PASS_MAX_DETAIL_CHARS,
  COUNTERFACTUAL_PASS_MAX_SIGNALS,
} from './counterfactual-pass-journal.js';

/** Items one call may emit; the signal space is bounded by the writer's vocabulary. */
export const COUNTERFACTUAL_BACKLOG_MAX_ITEMS = 8;
const COUNTERFACTUAL_ITEM_HARD_MAX = 16;
/** A signal cell emits only at this many adverse rows inside the window... */
export const COUNTERFACTUAL_MIN_PASSES = 3;
/** ...across at least this many distinct UTC days. */
export const COUNTERFACTUAL_MIN_DAYS = 2;
/** Evidence window: the sibling fleet-evidence convention. */
export const COUNTERFACTUAL_WINDOW_HOURS = 168;
/**
 * A signal cell's last adverse row must sit inside this recency
 * bound to emit — "still occurring recently", not merely recurring
 * somewhere in the window. The stage runs on a roughly
 * every-twentieth-tick cadence plus pending retries, so passes can
 * be many hours apart on a quiet fleet; three days of silence
 * already means a missed cadence or a recovered condition.
 */
export const COUNTERFACTUAL_SIGNAL_RECENT_HOURS = 72;
/** Bounded tail read; one row per completed replay keeps months inside this. */
const COUNTERFACTUAL_TAIL_BYTES = 512 * 1024;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: the journal is this install's machinery. */
const FLEET_REPO_NAME = 'phantom';
/** Longest signal key kept as a cell identity — mirrors the writer's bound. */
const MAX_SIGNAL_CHARS = 96;
/** Example detail lines quoted per cell inside one prompt. */
const MAX_EXAMPLE_DETAILS = 2;
/** Per-example character bound after scrubbing. */
const MAX_EXAMPLE_CHARS = 160;
/** Clock skew tolerated for rows timestamped just past the read instant. */
const COUNTERFACTUAL_FUTURE_SKEW_MS = 60_000;

const PASS_STATES: ReadonlySet<string> = new Set(['ok', 'degraded', 'error']);

/** Human-facing names for the pass-level signal keys, used across titles and prompts. */
const PASS_SIGNAL_LABELS: Record<string, { label: string; title: string }> = {
  'judge-unavailable': {
    label: 'the pass keeps reporting no frontier judge client — resolveFrontierJudgeClient yields no client, so every replay ends empty and the judge-calibration pipeline produces no kappa or accuracy evidence at all',
    title: 'Counterfactual replay keeps finding no frontier judge client',
  },
  'diffs-unrecoverable': {
    label: 'the pass keeps reporting diffs unrecoverable — outcome-linked traces exist but every candidate proposal lacks a recoverable diff, so nothing can be re-judged and the calibration report stays empty',
    title: 'Counterfactual replay keeps finding no recoverable diffs',
  },
  'authority-unrecoverable': {
    label: 'the pass keeps reporting merged proposal authority missing or unrecoverable — qualified merged outcomes exist but their proposal bindings cannot be recovered, so the replayable set collapses to nothing',
    title: 'Counterfactual replay keeps losing merged proposal authority',
  },
  'replay-error': {
    label: 'the pass keeps reporting unexpected error — runCounterfactualReplay\'s catch-all fired; the replay never throws by contract, so this note IS its error channel and the report it persisted is empty',
    title: 'Counterfactual replay keeps erroring internally',
  },
  'source-withheld': {
    label: 'the pass keeps reporting calibration withheld — the complete proposal-snapshot read stays degraded or incomplete, so every replay returns before persist and calibration.json keeps only whatever the last successful persist wrote',
    title: 'Counterfactual replay keeps withholding calibration',
  },
  'pass-error': {
    label: 'the pass keeps throwing before reporting — runCounterfactualReplay is contracted never to throw, so this row means the contract broke or the module failed to load, and the tick ledger\'s ancillary lastError carries the same failure the report cannot',
    title: 'Counterfactual replay keeps throwing before reporting',
  },
};

export interface CounterfactualPassItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/improve-counterfactual.jsonl; $ASHLR_RUNS_DIR wins when set and non-empty, else <home>/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Journal override (default: join(runsDir, 'metrics', 'improve-counterfactual.jsonl')). */
  journalPath?: string;
  /** Evidence window in hours (default COUNTERFACTUAL_WINDOW_HOURS). */
  windowHours?: number;
  /** Most items one call emits (default COUNTERFACTUAL_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window and staleness (default: now). */
  now?: Date;
}

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

// ---------------------------------------------------------------------------
// Row contract — one pass row exactly as the journal's append function writes it
// ---------------------------------------------------------------------------

/** One projected pass row: the journal's {v:1, at, state, signals[], detail} flattened for the fold. */
export interface CounterfactualPassRow {
  atMs: number;
  state: 'ok' | 'degraded' | 'error';
  signals: string[];
  /** The pass's own compact tally line, when the writer recorded one. */
  detail: string | null;
}

/**
 * Structural validation of one persisted pass row against the writer's
 * contract: v:1, a parseable `at`, a known state, a signals array of
 * bounded non-empty strings, optional bounded detail. Returns null for
 * a corrupted or foreign row so the caller counts it skipped rather
 * than let damaged evidence masquerade as a real pass. The fold
 * re-checks the same shape because injected readers are not trusted.
 */
function projectRow(value: unknown): CounterfactualPassRow | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row['v'] !== 1) return null;
  if (typeof row['at'] !== 'string') return null;
  const atMs = Date.parse(row['at']);
  if (!Number.isFinite(atMs)) return null;
  const state = row['state'];
  if (typeof state !== 'string' || !PASS_STATES.has(state)) return null;
  const signalsRaw = row['signals'];
  if (!Array.isArray(signalsRaw) || signalsRaw.length > COUNTERFACTUAL_PASS_MAX_SIGNALS) return null;
  const signals: string[] = [];
  for (const entry of signalsRaw) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > MAX_SIGNAL_CHARS) return null;
    signals.push(entry);
  }
  const detailRaw = row['detail'];
  if (detailRaw !== undefined && (typeof detailRaw !== 'string' || detailRaw.length > COUNTERFACTUAL_PASS_MAX_DETAIL_CHARS)) return null;
  return {
    atMs,
    state: state as CounterfactualPassRow['state'],
    signals,
    detail: typeof detailRaw === 'string' && detailRaw !== '' ? detailRaw : null,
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
}

export interface CounterfactualPassFold {
  /** Per-signal accumulators for in-window rows. */
  cells: Map<string, SignalAccum>;
  /** Newest retained row by timestamp — the journal's last word on whether the pass is alive and how it ended. */
  newest: CounterfactualPassRow | null;
  /** Newest signal-free ('ok') row — a clean pass newer than a signal's last sighting is recovery evidence. */
  newestClean: CounterfactualPassRow | null;
  /** The clock instant the fold ran against — signal recency is measured from it. */
  nowMs: number;
  /** Valid pass rows seen inside the window (rows with a usable timestamp). */
  rows: number;
  /** Rows skipped for malformed shape or unparseable timestamp. */
  skippedRows: number;
  /** Rows outside the window — normal aging, counted for context only. */
  outOfWindow: number;
}

/**
 * Fold projected rows into per-signal tallies inside
 * [now-window, now+skew] plus the newest-row verdicts. Pure: the
 * same rows always yield the same fold, and rows that cannot be
 * placed inside the window are counted, never guessed. The newest
 * row decides whether the pass is alive and how it ended; a fresh
 * adverse row keeps its signal cells eligible and a fresh 'ok' row
 * suppresses them (the condition recovered).
 */
export function foldCounterfactualPasses(
  rows: readonly CounterfactualPassRow[],
  nowMs: number,
  windowMs: number,
): CounterfactualPassFold {
  const fold: CounterfactualPassFold = { cells: new Map(), newest: null, newestClean: null, nowMs, rows: 0, skippedRows: 0, outOfWindow: 0 };
  const windowStartMs = nowMs - windowMs;
  const windowEndMs = nowMs + COUNTERFACTUAL_FUTURE_SKEW_MS;
  // Newest retained row by timestamp — the journal's last word on
  // whether the pass is alive and how it ended. The writer appends
  // chronologically so file order normally agrees, but a skewed stamp
  // must not make an older pass look newer: max `at` wins, with later
  // file position breaking ties. Rows stamped past now+skew are
  // corrupt or replayed evidence — they can neither prove a pass
  // alive nor mark a recovery, so they never become the newest.
  let newest: CounterfactualPassRow | null = null;
  let newestClean: CounterfactualPassRow | null = null;
  for (const row of rows) {
    if (!Number.isFinite(row.atMs)) { fold.skippedRows++; continue; }
    if (row.atMs <= windowEndMs) {
      if (newest === null || row.atMs >= newest.atMs) newest = row;
      if (row.signals.length === 0 && (newestClean === null || row.atMs >= newestClean.atMs)) newestClean = row;
    }
    if (row.atMs < windowStartMs || row.atMs > windowEndMs) { fold.outOfWindow++; continue; }
    fold.rows++;
    const day = dayOf(row.atMs);
    const example = row.detail === null ? null
      : scrubSecrets(row.detail).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, MAX_EXAMPLE_CHARS);
    for (const signal of new Set(row.signals)) {
      let accum = fold.cells.get(signal);
      if (!accum) {
        accum = { signal, rows: 0, days: new Set(), examples: [], firstMs: null, lastMs: null };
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
  fold.newest = newest;
  fold.newestClean = newestClean;
  return fold;
}

/**
 * The cells a fold emits: signals at the recurring bar whose signal
 * was still seen inside the recency bound AND whose evidence chain no
 * clean pass has superseded — "keeps failing", not "failed repeatedly
 * last week" and not "recovered". Recency is measured from the fold's
 * clock, not the newest row: rotating failure modes each stay
 * reportable while they keep occurring, where a "newest row must
 * carry the signal" rule would let the latest failure mode silence
 * the others; only a signal-free pass landing after the signal's
 * last sighting proves recovery.
 */
export function counterfactualPassCells(fold: CounterfactualPassFold): SignalAccum[] {
  const recentFloorMs = fold.nowMs - COUNTERFACTUAL_SIGNAL_RECENT_HOURS * 3_600_000;
  return [...fold.cells.values()]
    .filter((accum) => {
      if (accum.rows < COUNTERFACTUAL_MIN_PASSES || accum.days.size < COUNTERFACTUAL_MIN_DAYS) return false;
      if (accum.lastMs === null || accum.lastMs < recentFloorMs) return false;
      const clean = fold.newestClean;
      return clean === null || clean.atMs <= accum.lastMs;
    })
    .sort((a, b) => b.rows - a.rows || a.signal.localeCompare(b.signal));
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is <runs dir>/metrics/improve-counterfactual.jsonl (~/.ashlr-runs or $ASHLR_RUNS_DIR), written by appendCounterfactualPass in src/core/improve/counterfactual-pass-journal.ts — one {v:1, at, state, signals[], detail} row per completed runCounterfactualReplay pass (src/core/fleet/counterfactual.ts), the judge-calibration replay the daemon\'s ancillary-maintenance budget runs when foundry.counterfactual === true (roughly every twentieth tick or a pending retry, src/core/daemon/loop.ts). Each replay re-judges outcome-linked proposals with the CURRENT frontier judge — one that never saw the realized outcome — and persists a secret-scrubbed report to ~/.ashlr/fleet/calibration.json, the per-engine kappa and per-work-source accuracy counterfactual-calibration-backlog.ts folds. Until the journal existed the pass\'s whole report was discarded on return, and the two returns that never persist — calibration withheld and replay skipped — left no durable trace at all.';

const NO_CHANGE = 'If the condition was a bounded incident the later passes recovered from (the newest retained row no longer carries the signal — this feed only emits while it does), the counterfactual stage is not configured on this install (foundry.counterfactual unset — the replay never runs and silence is expected, not a failure), the daemon is stopped or dry-running (ancillary maintenance never reaches the stage and journals nothing anywhere), interrupted passes are the ancillary budget\'s own skip record rather than journal rows (a phase cancel or budget stop writes no row by design — check the tick ledger\'s counterfactual-replay verdict before reading silence as health), the runs dir moved ($ASHLR_RUNS_DIR resolving differently for the daemon process than for this read — a moved dir reads as a missing journal, a clean empty source), or repairing the cause needs an owner decision (credentials, billing, a protected gate, or the host-pinned dispatcher machinery — report no-change and name the evidence).';

function signalKindText(signal: string): string {
  const spec = PASS_SIGNAL_LABELS[signal];
  return spec === undefined
    ? `the counterfactual judge-calibration replay — it keeps recording '${signal}'`
    : `the counterfactual judge-calibration replay — ${spec.label}`;
}

function signalTitle(signal: string): string {
  const spec = PASS_SIGNAL_LABELS[signal];
  if (spec !== undefined) return spec.title.slice(0, MAX_TITLE_CHARS);
  return `Counterfactual replay keeps recording '${signal.slice(0, 60)}'`.slice(0, MAX_TITLE_CHARS);
}

function signalPrompt(accum: SignalAccum, fold: CounterfactualPassFold, repo: string): string {
  const windowDays = Math.round(COUNTERFACTUAL_WINDOW_HOURS / 24);
  const examples = accum.examples.length === 0 ? ''
    : ` Recorded detail: ${accum.examples.map((e) => `'${e}'`).join('; ')}.`;
  const coverage = [
    fold.skippedRows > 0 ? `${fold.skippedRows} malformed row(s) skipped` : '',
    fold.outOfWindow > 0 ? `${fold.outOfWindow} older row(s) aged out` : '',
  ].filter((s) => s !== '').join('; ');
  const judgeUnavailableGuidance = accum.signal === 'judge-unavailable'
    ? ' For \'judge-unavailable\' find why resolveFrontierJudgeClient (src/core/fleet/manager.ts) yields no client: check foundry.allowedBackends against the judge-allowed set, whether any engine health record is cooling down, and whether credentials for every allowed backend are absent — the same scope counterfactual-calibration-backlog.ts\'s judge-unavailable note class names. The replay itself is healthy; the judge it must call is not reachable.'
    : '';
  const sourceWithheldGuidance = accum.signal === 'source-withheld'
    ? ' For \'source-withheld\' the pass returns BEFORE persist, so calibration.json keeps only the last successful report — compare the journal\'s withheld rows against the report feed\'s staleness: narrow why readProposalSnapshot (the complete proposal-snapshot read inside runCounterfactualReplay, src/core/fleet/counterfactual.ts) reports sourceState \'degraded\' or complete:false — the same listProposalsDetailed read the report feed watches, so check the proposals store and the inbox persistence path it reads.'
    : '';
  const passErrorGuidance = accum.signal === 'pass-error'
    ? ' For \'pass-error\' the replay THREW — a contract violation since runCounterfactualReplay is contracted never to throw: the row\'s detail is the bounded error text the stage\'s catch recorded, and the tick ledger\'s ancillary lastError names the same failure. Check src/core/fleet/counterfactual.ts and the dynamic imports inside it (manager.js judge resolution, decisions-ledger.js) for what broke the never-throws contract.'
    : '';
  return [
    `Phantom's counterfactual judge-calibration replay on ${repo} keeps recording '${accum.signal}' — ${accum.rows} adverse pass row(s) carrying the signal recorded across ${accum.days.size} distinct UTC day(s) inside the ${windowDays}-day journal window, the signal still seen inside the last ${COUNTERFACTUAL_SIGNAL_RECENT_HOURS} hours with no clean pass since, so the calibration pipeline that feeds judge-weight evidence is degraded while the daemon looks healthy.`,
    '',
    `The counterfactual-replay stage of ancillary maintenance (foundry.counterfactual-gated, src/core/daemon/loop.ts) runs runCounterfactualReplay on each eligible tick: it re-judges outcome-linked proposals with the CURRENT frontier judge and persists per-engine kappa plus per-work-source accuracy to ~/.ashlr/fleet/calibration.json. Its whole CounterfactualReport used to be discarded on return, and the returns that never persist — 'calibration withheld' and 'replay skipped' — left no durable trace at all: a degraded proposal-source read starved the pipeline invisibly until the report feed's week-long staleness window fired, and persistReport swallows its own write errors so a healthy report that could not land looked identical to success. '${accum.signal}' is the writer's own classification of the report's notes; ${fold.rows} pass row(s) sit inside the window.${examples}`,
    '',
    EVIDENCE,
    '',
    coverage === '' ? '' : `Coverage: ${coverage}.`,
    `Find why ${signalKindText(accum.signal)} keeps failing: for 'judge-unavailable' check resolveFrontierJudgeClient's allowed-backend and engine-health gates; for 'source-withheld' find which leg of the complete proposal-snapshot read degraded or stayed incomplete; for 'diffs-unrecoverable' and 'authority-unrecoverable' check why outcome-linked proposals lost their diffs or merged-authority bindings (the inbox/store Proposal.diff and qualifiedMergedProposal paths in src/core/fleet/counterfactual.ts); for 'replay-error' the catch-all swallowed the real error — check the stage's console.warn and the tick ledger's ancillary lastError for the paired failure text the report cannot carry; for 'pass-error' the replay itself threw before reporting — a never-throws contract violation whose bounded error text rides the row's detail. Per-engine kappa, per-source accuracy and persisted-note classes stay owned by counterfactual-calibration-backlog, whose report this feed deliberately does not re-item; a pass that simply found no replayable proposals is a designed absence that emits no signal and still journals its tallies, and an interrupted pass ('replay skipped') writes no row by design — its evidence is the budget's own skip record. If the streak was a bounded incident that no longer reproduces, the newest retained row carries no '${accum.signal}' and this feed would not have emitted; report no-change only if the journal itself shows recovery. ${NO_CHANGE}${judgeUnavailableGuidance}${sourceWithheldGuidance}${passErrorGuidance}`,
  ].filter((line) => line !== '').join('\n');
}

function degradedItem(state: string, repo: string): CloudBacklogItem {
  const id = `counterfactual-degraded-${sha(`counterfactual-degraded:${state}`)}`;
  return {
    id,
    title: 'Counterfactual replay pass journal cannot be read'.slice(0, MAX_TITLE_CHARS),
    prompt: [
      `Phantom's counterfactual replay pass journal at metrics/improve-counterfactual.jsonl under the runs dir reads as '${state}' — the per-pass evidence the judge-calibration replay writes can no longer be folded, so a starved or failing calibration pipeline would go dark exactly as it did before the journal existed.`,
      '',
      'The journal is append-only evidence written by appendCounterfactualPass in src/core/improve/counterfactual-pass-journal.ts inside the daemon\'s counterfactual-replay ancillary stage; readLedgerTail refuses symlinks, non-regular files and unstable reads, so this state means the file is missing-readably broken — a directory at the path, a permission or custody failure, or a torn environment — not merely empty (a missing journal is a clean empty source: no replay pass has been recorded yet).',
      '',
      EVIDENCE,
      '',
      `Find why the journal cannot be read: check the runs dir resolution ($ASHLR_RUNS_DIR else ~/.ashlr-runs), the metrics/ directory, file ownership and mode (the writer opens 0600 O_APPEND|O_NOFOLLOW), and whether a foreign process replaced the file. If no counterfactual replay has ever run on this install the journal legitimately does not exist — report no-change. ${NO_CHANGE}`,
    ].join('\n'),
    area: 'judge-calibration',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

function signalItem(accum: SignalAccum, fold: CounterfactualPassFold, repo: string): CloudBacklogItem {
  return {
    id: `counterfactual-${sha(`counterfactual:${accum.signal}`)}`,
    title: signalTitle(accum.signal),
    prompt: scrubSecrets(signalPrompt(accum, fold, repo)),
    area: 'judge-calibration',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for recurring adverse signals in the counterfactual
 * replay pass journal. Total: a missing journal yields no items
 * (no replay pass has been recorded — a clean empty source), an
 * unreadable or non-file journal yields the degraded-source item
 * alone, and any read or fold failure yields no items rather than
 * throwing into discovery. There is deliberately no stall item: the
 * stage is flag-gated and cadence-gated, and interrupted passes are
 * the ancillary budget's own skip record rather than journal rows,
 * so silence is a designed absence this fold cannot distinguish
 * from a quiet fleet or a stopped daemon.
 */
export async function counterfactualPassBacklogItems(opts: CounterfactualPassItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? (() => {
      const env = process.env['ASHLR_RUNS_DIR'];
      return env !== undefined && env !== '' ? env : join(home, '.ashlr-runs');
    })();
    const journalPath = opts.journalPath ?? join(runsDir, COUNTERFACTUAL_PASS_JOURNAL_RELATIVE);
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowMs = opts.windowHours !== undefined && Number.isFinite(opts.windowHours) && opts.windowHours > 0
      ? opts.windowHours * 3_600_000
      : COUNTERFACTUAL_WINDOW_HOURS * 3_600_000;
    const tail = await readLedgerTail(journalPath, COUNTERFACTUAL_TAIL_BYTES);
    if (tail.state === 'missing') return [];
    if (tail.state !== 'read') return [degradedItem(tail.state, repo)];
    const rows: CounterfactualPassRow[] = [];
    let skippedRows = 0;
    for (const line of tail.text.split('\n')) {
      if (line.trim() === '') continue;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { skippedRows++; continue; }
      const row = projectRow(parsed);
      if (row === null) { skippedRows++; continue; }
      rows.push(row);
    }
    const fold = foldCounterfactualPasses(rows, nowMs, windowMs);
    fold.skippedRows += skippedRows;
    const cells = counterfactualPassCells(fold);
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? COUNTERFACTUAL_BACKLOG_MAX_ITEMS, COUNTERFACTUAL_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => signalItem(cell, fold, repo));
  } catch {
    return [];
  }
}
