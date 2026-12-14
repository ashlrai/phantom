/**
 * Post-merge stability pass journal → self-improvement backlog items.
 *
 * WHY THIS FEED. observePostMergeStability
 * (src/core/fleet/post-merge-stability-observer.ts) is the daemon's
 * stable-window witness producer: inside the regression-sentinel
 * block of ancillary maintenance (foundry.regressionSentinel-gated,
 * src/core/daemon/loop.ts) each pass that ends in a fresh green
 * observation scans the monitored repo's applied proposals for merges
 * old enough to certify, inspects up to one merge window per pass,
 * and writes the survivors as signed stable-window witnesses +
 * cohorts — the positive evidence post-merge-credit.ts requires as
 * release witness #4 before it frees a proposal's credit hold. Until
 * post-merge-stability-pass-journal.ts its whole
 * PostMergeStabilityObservationResult was consumed for one field
 * (candidateAfter, the monitoring-cursor advance) and dropped: a
 * degraded source base, a starved inspection backlog or a failed
 * witness write looked identical to a healthy pass that simply found
 * nothing to certify. Three degraded states never became work:
 *
 *  - sourceComplete:false covers the observer's early validation
 *    return (a green observation failing the observer's stricter
 *    freshness/authority/isolation checks — the mismatch means the
 *    pass certifies nothing, forever), degraded or incomplete
 *    proposals/adverse/stability stores, a failed final re-read and
 *    an internal catch. Credit release fails closed on missing
 *    witness #4 while every surface looks healthy.
 *  - candidateLimitReached:true means more inspectable candidates
 *    survived the evidence filters than the one-inspection-per-pass
 *    bound allows — the witness pipeline drains slower than merges
 *    accumulate, silently.
 *  - writeFailed:true means recordStableWindowWitnesses reported
 *    cohort write failures — proven-stable merges left no durable
 *    witness, so the same candidates are re-inspected every pass
 *    while the credit they should release never does.
 *
 * appendPostMergeStabilityPass now writes one bounded
 * {v:1, at, state, signals[], detail} row per completed observation
 * to <runsDir>/metrics/improve-post-merge-stability.jsonl — healthy
 * passes included, so the journal doubles as the pass's heartbeat —
 * and postMergeStabilityPassBacklogItems folds that journal into
 * discoverBacklog.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through readLedgerTail's
 *    bounded no-follow tail; nothing is written and no network is
 *    touched. A missing journal is a clean empty source — the writer
 *    creates it lazily on the first observed pass; an unreadable or
 *    non-file one yields the degraded-source item alone rather than
 *    folding partial evidence.
 *  - Rows count only under the writer's contract: v:1, a parseable
 *    `at`, a known state, a signals array of bounded non-empty
 *    strings, and bounded detail. Malformed lines are counted, never
 *    guessed; rows outside the window contribute nothing to signal
 *    cells.
 *  - Recurring means recorded across days AND still current: a
 *    signal cell emits only at POST_MERGE_STABILITY_MIN_PASSES
 *    adverse rows inside the window AND
 *    POST_MERGE_STABILITY_MIN_DAYS distinct UTC days, only while the
 *    signal's last sighting sits inside the
 *    POST_MERGE_STABILITY_SIGNAL_RECENT_HOURS recency bound, and only
 *    while no signal-free pass has landed after that sighting — a
 *    condition the observer has since recovered from never queues a
 *    session, and rotating failure modes each stay reportable while
 *    they keep occurring.
 *  - Outcome evidence stays with its owners: the adverse/inconclusive
 *    tallies a pass records are derivative counts of evidence other
 *    journals already carry — postmerge-backlog.ts folds recurring
 *    adverse post-merge outcomes by lane/tier/model/repo and
 *    credit-release-backlog.ts folds the consumer-side store-health
 *    verdicts — so this feed items only pass-health signals and
 *    never re-items outcome evidence.
 *  - NO STALL ITEM, deliberately: the observer runs only inside a
 *    regression-sentinel pass that produced a fresh green
 *    observation — three designed silences this fold cannot see
 *    (the sentinel flag lives in fleet config the backlog does not
 *    read, the cursor rotates one enrolled repo per pass so a
 *    healthy install can go days between observations on a quiet
 *    fleet, and a stopped daemon journals nothing anywhere). Silence
 *    is a designed absence here, the same call the sibling pass
 *    feeds make for their gated jobs; the degraded journal and
 *    recurring-signal cells are the whole feed.
 *  - Fleet machinery only: the journal describes this install's runs
 *    dir and its merge-stability pipeline — items emit only when the
 *    backlog target's repository name is 'phantom', the same
 *    last-segment rule the sibling feeds apply. Dedup is downstream:
 *    the item id hashes the signal key, never the counts or
 *    timestamps, so a refresh re-derives the same id and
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
  POST_MERGE_STABILITY_PASS_JOURNAL_RELATIVE,
  POST_MERGE_STABILITY_PASS_MAX_DETAIL_CHARS,
  POST_MERGE_STABILITY_PASS_MAX_SIGNALS,
} from './post-merge-stability-pass-journal.js';

/** Items one call may emit; the signal space is bounded by the writer's vocabulary. */
export const POST_MERGE_STABILITY_BACKLOG_MAX_ITEMS = 8;
const POST_MERGE_STABILITY_ITEM_HARD_MAX = 16;
/** A signal cell emits only at this many adverse rows inside the window... */
export const POST_MERGE_STABILITY_MIN_PASSES = 3;
/** ...across at least this many distinct UTC days. */
export const POST_MERGE_STABILITY_MIN_DAYS = 2;
/** Evidence window: the sibling fleet-evidence convention. */
export const POST_MERGE_STABILITY_WINDOW_HOURS = 168;
/**
 * A signal cell's last adverse row must sit inside this recency bound
 * to emit — "still occurring recently", not merely recurring somewhere
 * in the window. The observer runs at most once per sentinel pass and
 * only on a fresh green observation, so observations can be days
 * apart on a quiet fleet; three days of silence already means many
 * missed green rotations or a recovered condition.
 */
export const POST_MERGE_STABILITY_SIGNAL_RECENT_HOURS = 72;
/** Bounded tail read; one row per observed pass keeps months inside this. */
const POST_MERGE_STABILITY_TAIL_BYTES = 512 * 1024;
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
const POST_MERGE_STABILITY_FUTURE_SKEW_MS = 60_000;

const PASS_STATES: ReadonlySet<string> = new Set(['ok', 'degraded']);

/** Human-facing names for the pass-level signal keys, used across titles and prompts. */
const PASS_SIGNAL_LABELS: Record<string, { label: string; title: string }> = {
  'write-failed': {
    label: 'the pass keeps reporting writeFailed — recordStableWindowWitnesses failed to durably record stable-window cohorts, so merges the observer proved stable produced no release witness and are re-inspected every pass while the credit they should release never does',
    title: 'Post-merge stability witness writes keep failing',
  },
  'candidate-limit': {
    label: 'the pass keeps hitting candidateLimitReached — more inspectable stable-window candidates survive the evidence filters than the one-inspection-per-pass bound allows, so the witness pipeline drains slower than merges accumulate',
    title: 'Post-merge stability observation backlog outgrows the per-pass bound',
  },
  'source-incomplete': {
    label: 'the pass keeps reporting sourceComplete:false — it could not fully account for its evidence base: a green observation failing the observer\'s stricter freshness/authority/isolation checks (the pass certifies nothing), degraded or incomplete proposals/adverse/stability stores, a failed final re-read, or an internal fault',
    title: 'Post-merge stability observation keeps losing its evidence base',
  },
};

export interface PostMergeStabilityPassItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/improve-post-merge-stability.jsonl; $ASHLR_RUNS_DIR wins when set and non-empty, else <home>/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Journal override (default: join(runsDir, 'metrics', 'improve-post-merge-stability.jsonl')). */
  journalPath?: string;
  /** Evidence window in hours (default POST_MERGE_STABILITY_WINDOW_HOURS). */
  windowHours?: number;
  /** Most items one call emits (default POST_MERGE_STABILITY_BACKLOG_MAX_ITEMS, hard-capped). */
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
export interface PostMergeStabilityPassRow {
  atMs: number;
  state: 'ok' | 'degraded';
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
function projectRow(value: unknown): PostMergeStabilityPassRow | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row['v'] !== 1) return null;
  if (typeof row['at'] !== 'string') return null;
  const atMs = Date.parse(row['at']);
  if (!Number.isFinite(atMs)) return null;
  const state = row['state'];
  if (typeof state !== 'string' || !PASS_STATES.has(state)) return null;
  const signalsRaw = row['signals'];
  if (!Array.isArray(signalsRaw) || signalsRaw.length > POST_MERGE_STABILITY_PASS_MAX_SIGNALS) return null;
  const signals: string[] = [];
  for (const entry of signalsRaw) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > MAX_SIGNAL_CHARS) return null;
    signals.push(entry);
  }
  const detailRaw = row['detail'];
  if (detailRaw !== undefined && (typeof detailRaw !== 'string' || detailRaw.length > POST_MERGE_STABILITY_PASS_MAX_DETAIL_CHARS)) return null;
  return {
    atMs,
    state: state as PostMergeStabilityPassRow['state'],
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

export interface PostMergeStabilityPassFold {
  /** Per-signal accumulators for in-window rows. */
  cells: Map<string, SignalAccum>;
  /** Newest retained row by timestamp — the journal's last word on whether the pass is alive and how it ended. */
  newest: PostMergeStabilityPassRow | null;
  /** Newest signal-free ('ok') row — a clean pass newer than a signal's last sighting is recovery evidence. */
  newestClean: PostMergeStabilityPassRow | null;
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
export function foldPostMergeStabilityPasses(
  rows: readonly PostMergeStabilityPassRow[],
  nowMs: number,
  windowMs: number,
): PostMergeStabilityPassFold {
  const fold: PostMergeStabilityPassFold = { cells: new Map(), newest: null, newestClean: null, nowMs, rows: 0, skippedRows: 0, outOfWindow: 0 };
  const windowStartMs = nowMs - windowMs;
  const windowEndMs = nowMs + POST_MERGE_STABILITY_FUTURE_SKEW_MS;
  // Newest retained row by timestamp — the journal's last word on
  // whether the pass is alive and how it ended. The writer appends
  // chronologically so file order normally agrees, but a skewed stamp
  // must not make an older pass look newer: max `at` wins, with later
  // file position breaking ties. Rows stamped past now+skew are
  // corrupt or replayed evidence — they can neither prove a pass
  // alive nor mark a recovery, so they never become the newest.
  let newest: PostMergeStabilityPassRow | null = null;
  let newestClean: PostMergeStabilityPassRow | null = null;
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
export function postMergeStabilityPassCells(fold: PostMergeStabilityPassFold): SignalAccum[] {
  const recentFloorMs = fold.nowMs - POST_MERGE_STABILITY_SIGNAL_RECENT_HOURS * 3_600_000;
  return [...fold.cells.values()]
    .filter((accum) => {
      if (accum.rows < POST_MERGE_STABILITY_MIN_PASSES || accum.days.size < POST_MERGE_STABILITY_MIN_DAYS) return false;
      if (accum.lastMs === null || accum.lastMs < recentFloorMs) return false;
      const clean = fold.newestClean;
      return clean === null || clean.atMs <= accum.lastMs;
    })
    .sort((a, b) => b.rows - a.rows || a.signal.localeCompare(b.signal));
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is <runs dir>/metrics/improve-post-merge-stability.jsonl (~/.ashlr-runs or $ASHLR_RUNS_DIR), written by appendPostMergeStabilityPass in src/core/improve/post-merge-stability-pass-journal.ts — one {v:1, at, state, signals[], detail} row per completed observePostMergeStability pass (src/core/fleet/post-merge-stability-observer.ts), the stable-window witness producer the regression-sentinel block of the daemon\'s ancillary maintenance (foundry.regressionSentinel-gated, src/core/daemon/loop.ts) runs for the monitored repo on each pass that ends in a fresh green observation. The observer scans the repo\'s applied proposals for merges old enough to certify, inspects at most one merge window per pass, and writes survivors as signed stable-window witnesses + cohorts through recordStableWindowWitnesses — the positive evidence post-merge-credit.ts requires as release witness #4. Until the journal existed the result\'s whole outcome tally was dropped except for the monitoring-cursor advance: a degraded source base, a starved inspection backlog or a failed witness write looked identical to a healthy pass that found nothing to certify.';

const NO_CHANGE = 'If the condition was a bounded incident the later passes recovered from (the newest retained row no longer carries the signal — this feed only emits while it does), the regression sentinel is not configured on this install (foundry.regressionSentinel unset — the observer never runs and silence is expected, not a failure), the sentinel is rotating through repos whose detection is red or inconclusive (no fresh green observation means no observation pass and no row — designed absence), the runs dir moved ($ASHLR_RUNS_DIR resolving differently for the daemon process than for this read — a moved dir reads as a missing journal, a clean empty source), the daemon is stopped or dry-running (ancillary maintenance never reaches the sentinel block and journals nothing anywhere), or repairing the cause needs an owner decision (credentials, billing, a protected gate, or the host-pinned dispatcher machinery — report no-change and name the evidence).';

function signalKindText(signal: string): string {
  const spec = PASS_SIGNAL_LABELS[signal];
  return spec === undefined
    ? `the post-merge stability observation — it keeps recording '${signal}'`
    : `the post-merge stability observation — ${spec.label}`;
}

function signalTitle(signal: string): string {
  const spec = PASS_SIGNAL_LABELS[signal];
  if (spec !== undefined) return spec.title.slice(0, MAX_TITLE_CHARS);
  return `Post-merge stability observation keeps recording '${signal.slice(0, 60)}'`.slice(0, MAX_TITLE_CHARS);
}

function signalPrompt(accum: SignalAccum, fold: PostMergeStabilityPassFold, repo: string): string {
  const windowDays = Math.round(POST_MERGE_STABILITY_WINDOW_HOURS / 24);
  const examples = accum.examples.length === 0 ? ''
    : ` Recorded detail: ${accum.examples.map((e) => `'${e}'`).join('; ')}.`;
  const coverage = [
    fold.skippedRows > 0 ? `${fold.skippedRows} malformed row(s) skipped` : '',
    fold.outOfWindow > 0 ? `${fold.outOfWindow} older row(s) aged out` : '',
  ].filter((s) => s !== '').join('; ');
  const writeFailedGuidance = accum.signal === 'write-failed'
    ? ' For \'write-failed\' find why recordStableWindowWitnesses (src/core/fleet/post-merge-stability-producer.ts) failed: check the signed stability store writes it attempted (src/core/fleet/post-merge-stability.ts — custody, permissions, chain integrity), whether cohortsFailed stayed nonzero across passes, and whether the same candidates reappear in later rows\' attempted counts — a candidate inspected, proven stable and never witnessed is re-inspected every pass, which is the starvation signature. The fix is the store write path, not the observer.'
    : '';
  const candidateLimitGuidance = accum.signal === 'candidate-limit'
    ? ' For \'candidate-limit\' check the inspectable backlog vs the bound: MAX_INSPECTIONS_PER_TICK is 1 (src/core/fleet/post-merge-stability-observer.ts), selectSuccessorsWithWrap rotates through the monitoring cursor\'s stabilityCandidatesAfter so each pass drains the oldest candidate first — count how many applied proposals in the monitored repo have remoteHandoff merges older than the 7-day stable window (the inspectable set) versus how many rows per day the journal records; a growing gap means either the bound or the sentinel cadence needs raising, or merges are arriving faster than one inspection per green observation can certify.'
    : '';
  const sourceIncompleteGuidance = accum.signal === 'source-incomplete'
    ? ' For \'source-incomplete\' the observer sets sourceComplete:false on every degraded return and the result cannot name which leg failed — narrow it from the row\'s detail tallies: attempted=0 with no other tallies means the early validation return fired (the green observation detectRegression produced failed the observer\'s stricter freshness — 10-minute max age — authority/isolation/manifest checks in freshGreenObservation, src/core/fleet/post-merge-stability-observer.ts; find why the two green-observation contracts disagree), nonzero attempted with inconclusive tallies and no stable means the proposals/adverse/stability store reads degraded (the same requireComplete reads credit-release-backlog.ts watches), and inconclusive jumping after inspections began means the final re-read caught a concurrent write. An internal catch also lands here — check the sentinel block\'s console.warn and the tick ledger\'s ancillary lastError for a paired failure.'
    : '';
  return [
    `Phantom's post-merge stability observation on ${repo} keeps recording '${accum.signal}' — ${accum.rows} adverse pass row(s) carrying the signal recorded across ${accum.days.size} distinct UTC day(s) inside the ${windowDays}-day journal window, the signal still seen inside the last ${POST_MERGE_STABILITY_SIGNAL_RECENT_HOURS} hours with no clean pass since, so the stable-window witness pipeline that feeds post-merge credit release is degraded while the daemon looks healthy.`,
    '',
    `The regression-sentinel block of ancillary maintenance (foundry.regressionSentinel-gated, src/core/daemon/loop.ts) runs observePostMergeStability for the monitored repo on each pass that ends in a fresh green observation: it scans applied proposals for merges old enough to certify, inspects at most one merge window per pass, and writes survivors as signed stable-window witnesses + cohorts — release witness #4 for post-merge-credit.ts. Its whole PostMergeStabilityObservationResult used to be dropped except for the monitoring-cursor advance: sourceComplete:false, candidateLimitReached and writeFailed never reached any surface, so a starved or failing witness pipeline looked identical to a healthy pass over a quiet window. '${accum.signal}' is the writer's own classification of those results; ${fold.rows} pass row(s) sit inside the window.${examples}`,
    '',
    EVIDENCE,
    '',
    coverage === '' ? '' : `Coverage: ${coverage}.`,
    `Find why ${signalKindText(accum.signal)} keeps failing: for 'write-failed' check recordStableWindowWitnesses' cohort writes against the signed stability store; for 'candidate-limit' compare the inspectable candidate backlog against the one-inspection-per-pass bound and the sentinel's repo rotation cadence; for 'source-incomplete' determine which leg of the observer's evidence base failed — the green-observation validation mismatch, a degraded proposals/adverse/stability store read, the final re-read, or an internal fault — using the row's attempted/inconclusive tallies and the sentinel block's own logging. Adverse and inconclusive outcome tallies stay owned by postmerge-backlog and credit-release-backlog, whose journals this feed deliberately does not re-item; a pass that simply found nothing eligible to certify is a designed absence that emits no signal and still journals its tallies. If the streak was a bounded incident that no longer reproduces, the newest retained row carries no '${accum.signal}' and this feed would not have emitted; report no-change only if the journal itself shows recovery. ${NO_CHANGE}${writeFailedGuidance}${candidateLimitGuidance}${sourceIncompleteGuidance}`,
  ].filter((line) => line !== '').join('\n');
}

function degradedItem(state: string, repo: string): CloudBacklogItem {
  const id = `post-merge-stability-degraded-${sha(`post-merge-stability-degraded:${state}`)}`;
  return {
    id,
    title: 'Post-merge stability pass journal cannot be read'.slice(0, MAX_TITLE_CHARS),
    prompt: [
      `Phantom's post-merge stability pass journal at metrics/improve-post-merge-stability.jsonl under the runs dir reads as '${state}' — the per-pass evidence the stable-window witness producer writes can no longer be folded, so a starved or failing witness pipeline would go dark exactly as it did before the journal existed.`,
      '',
      'The journal is append-only evidence written by appendPostMergeStabilityPass in src/core/improve/post-merge-stability-pass-journal.ts inside the daemon\'s regression-sentinel ancillary block; readLedgerTail refuses symlinks, non-regular files and unstable reads, so this state means the file is missing-readably broken — a directory at the path, a permission or custody failure, or a torn environment — not merely empty (a missing journal is a clean empty source: no observation pass has been recorded yet).',
      '',
      EVIDENCE,
      '',
      `Find why the journal cannot be read: check the runs dir resolution ($ASHLR_RUNS_DIR else ~/.ashlr-runs), the metrics/ directory, file ownership and mode (the writer opens 0600 O_APPEND|O_NOFOLLOW), and whether a foreign process replaced the file. If no post-merge stability observation has ever run on this install the journal legitimately does not exist — report no-change. ${NO_CHANGE}`,
    ].join('\n'),
    area: 'post-merge-stability',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

function signalItem(accum: SignalAccum, fold: PostMergeStabilityPassFold, repo: string): CloudBacklogItem {
  return {
    id: `post-merge-stability-${sha(`post-merge-stability:${accum.signal}`)}`,
    title: signalTitle(accum.signal),
    prompt: scrubSecrets(signalPrompt(accum, fold, repo)),
    area: 'post-merge-stability',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for recurring adverse signals in the post-merge
 * stability pass journal. Total: a missing journal yields no items
 * (no observation pass has been recorded — a clean empty source), an
 * unreadable or non-file journal yields the degraded-source item
 * alone, and any read or fold failure yields no items rather than
 * throwing into discovery. There is deliberately no stall item: the
 * observer runs only inside a regression-sentinel pass that produced
 * a fresh green observation, so silence is a designed absence this
 * fold cannot distinguish from a quiet fleet or a stopped daemon.
 */
export async function postMergeStabilityPassBacklogItems(opts: PostMergeStabilityPassItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? (() => {
      const env = process.env['ASHLR_RUNS_DIR'];
      return env !== undefined && env !== '' ? env : join(home, '.ashlr-runs');
    })();
    const journalPath = opts.journalPath ?? join(runsDir, POST_MERGE_STABILITY_PASS_JOURNAL_RELATIVE);
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowMs = opts.windowHours !== undefined && Number.isFinite(opts.windowHours) && opts.windowHours > 0
      ? opts.windowHours * 3_600_000
      : POST_MERGE_STABILITY_WINDOW_HOURS * 3_600_000;
    const tail = await readLedgerTail(journalPath, POST_MERGE_STABILITY_TAIL_BYTES);
    if (tail.state === 'missing') return [];
    if (tail.state !== 'read') return [degradedItem(tail.state, repo)];
    const rows: PostMergeStabilityPassRow[] = [];
    let skippedRows = 0;
    for (const line of tail.text.split('\n')) {
      if (line.trim() === '') continue;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { skippedRows++; continue; }
      const row = projectRow(parsed);
      if (row === null) { skippedRows++; continue; }
      rows.push(row);
    }
    const fold = foldPostMergeStabilityPasses(rows, nowMs, windowMs);
    fold.skippedRows += skippedRows;
    const cells = postMergeStabilityPassCells(fold);
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? POST_MERGE_STABILITY_BACKLOG_MAX_ITEMS, POST_MERGE_STABILITY_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => signalItem(cell, fold, repo));
  } catch {
    return [];
  }
}
