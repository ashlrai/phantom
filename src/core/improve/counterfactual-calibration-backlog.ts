/**
 * Counterfactual judge-calibration report → self-improvement backlog
 * items.
 *
 * M187's counterfactual replay (src/core/fleet/counterfactual.ts) is the
 * fleet's judge-drift measurement: runCounterfactualReplay takes the
 * judged proposals that already have a realized outcome, re-judges each
 * recoverable diff with the CURRENT frontier judge — a judge that never
 * saw the outcome — and persists a secret-scrubbed CounterfactualReport
 * to ~/.ashlr/fleet/calibration.json: per-original-judge-engine Cohen's
 * kappa and per-work-source accuracy against realized outcomes, plus
 * plain-language notes for the runs that could not replay anything.
 * The daemon schedules it inside runAncillaryMaintenance
 * (src/core/daemon/loop.ts) on a low cadence — roughly every twentieth
 * tick at a producer-maintenance pass, retried when the ancillary
 * budget skips it — whenever foundry.counterfactual === true, a flag
 * the standing-authority overlay forces on for fleet installs.
 *
 * Until now the report's only reader was the test suite:
 * `phm fleet judge-health` (src/core/fleet/judge-calibration.ts)
 * recomputes kappa live from the judge-trace ledger but never opens
 * this file, and no CLI or console surface projects it — the replay is
 * the "build-only counterfactual replay nothing schedules" the fleet
 * docs name precisely because a judge whose fresh verdicts keep
 * disagreeing with realized outcomes never became work. The persisted
 * measurement — exactly the drift signal the replay exists to produce —
 * reached nobody.
 *
 * counterfactualCalibrationBacklogItems carries the report into
 * discoverBacklog: degraded per-engine kappa and per-source accuracy
 * cells, the enabled-but-never-persisted and unreadable-report states,
 * a stale-report signal, and the recorded replay-failure notes each
 * become one item.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. ~/.ashlr/fleet/calibration.json is read once through a
 *    bounded readFileSync (byte ceiling, JSON.parse, shape validation
 *    against the CounterfactualReport contract); nothing is written and
 *    no network is touched. A missing file is a clean empty source; an
 *    unreadable, oversized, unparseable or shape-drifted file yields no
 *    report cells — and, while the flag is on, one 'unreadable' item
 *    that says exactly that.
 *  - The report is a snapshot, not a journal: generatedAt is its
 *    evidence timestamp. Report cells fold only from a report stamped
 *    inside CALIBRATION_WINDOW_MS of the clock with the sibling feeds'
 *    one-minute future-skew ceiling — an older report is stale evidence
 *    (the 'stale' signal covers the enabled case) and a future-dated
 *    one is corrupt. Because the writer overwrites the file on every
 *    replay, the latest report IS the recurrence filter: a transient
 *    bad run is replaced by the next healthy one while a persistently
 *    degraded judge keeps every report degraded.
 *  - Degradation bars mirror judge-health's own vocabulary: a judge
 *    engine cell needs CALIBRATION_MIN_SAMPLES replayed proposals and
 *    kappa below CALIBRATION_KAPPA_POOR (0.20, the 'poor agreement'
 *    flag judge-health raises); a work-source cell needs the same
 *    sample floor with accuracy below one half — the fresh judge
 *    agreeing with realized outcomes less often than not. Cells below
 *    the floors emit nothing: a rate over a handful of replays cannot
 *    separate drift from luck.
 *  - Replay-failure notes are classified, never quoted: the persisted
 *    notes are the writer's own plain-language strings ('no frontier
 *    judge client available', 'diffs unrecoverable', 'proposal
 *    authority missing or unrecoverable', 'unexpected error'), mapped
 *    to fixed classes so prompts describe the failure in the fold's
 *    words. Quiet notes — no outcome-linked traces yet, a non-positive
 *    sample cap, the skipped-trace count — are designed states and
 *    never count.
 *  - Fleet machinery only: the report describes this install's judge
 *    pipeline and carries no repo column, so items emit only when the
 *    backlog target's repository name is 'phantom', the same
 *    last-segment rule the sibling feeds apply. Dedup is downstream:
 *    item ids hash the engine/source identity — never counts, kappas
 *    or timestamps — so a refresh re-derives the same id while the
 *    cell stays degraded and a recovered report simply stops
 *    re-adding.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import { loadConfigReadOnly } from '../config.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; cells are per judge engine / work source plus a handful of machinery states. */
export const COUNTERFACTUAL_BACKLOG_MAX_ITEMS = 8;
const COUNTERFACTUAL_ITEM_HARD_MAX = 25;
/**
 * Evidence window: the sibling feeds' seven-day convention, applied to
 * the report's generatedAt. The replay cadence is low (roughly every
 * twentieth tick at a producer-maintenance pass), so a report older
 * than this means the job has not completed a persistable run in a
 * week — stale, not merely quiet.
 */
export const COUNTERFACTUAL_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Future-skew ceiling on generatedAt, the sibling feeds' one-minute
 * tolerance for same-host clock drift: a report stamped further ahead
 * than the evaluation time is corrupt evidence and folds as unreadable.
 */
export const COUNTERFACTUAL_FUTURE_SKEW_MS = 60_000;
/** Replayed proposals a calibration cell needs before a rate means anything. */
export const COUNTERFACTUAL_MIN_SAMPLES = 3;
/**
 * Cohen's kappa below which judge-health itself flags 'poor agreement
 * with reality' — the same bar this feed applies to per-engine cells.
 */
export const COUNTERFACTUAL_KAPPA_POOR = 0.2;
/** Work-source accuracy below which the fresh judge agrees with realized outcomes less often than not. */
export const COUNTERFACTUAL_SOURCE_ACCURACY_POOR = 0.5;
/** Per-file byte ceiling; the report is a bounded sample (cap ≤ 100) of scrubbed rows. */
const COUNTERFACTUAL_MAX_FILE_BYTES = 8 * 1024 * 1024;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Report-recorded strings are unbounded text; flatten, scrub and cap before use. */
const FIELD_MAX = 96;
/** The fleet's own repository label: calibration evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';

export interface CounterfactualCalibrationItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Report path override (default: ~/.ashlr/fleet/calibration.json — calibrationReportPath() in counterfactual.ts). */
  reportPath?: string;
  /** Evidence window in ms (default COUNTERFACTUAL_WINDOW_MS). */
  windowMs?: number;
  /** Most items one call emits (default COUNTERFACTUAL_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window and skew checks, ms epoch (default: now). */
  now?: number;
}

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

/** Report-recorded strings are untrusted text; flatten, scrub and cap before use. */
function fieldText(value: string | null | undefined, max = FIELD_MAX): string {
  if (value === null || value === undefined) return '';
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

const isNum = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const isObj = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

// ---------------------------------------------------------------------------
// Report shape — validated against the CounterfactualReport contract
// ---------------------------------------------------------------------------

interface ReportJudge {
  /** Original judge engine the kappa cell is attributed to. */
  engine: string;
  sampleSize: number;
  agreements: number | null;
  agreementRate: number;
  kappa: number | null;
}

interface ReportSource {
  /** Work-source attribution (engineModel ?? origin ?? 'unknown'). */
  source: string;
  sampleSize: number;
  agreements: number | null;
  accuracy: number;
}

interface CalibrationReport {
  generatedAtMs: number;
  replayed: number;
  agreements: number;
  disagreements: number;
  judges: ReportJudge[];
  sources: ReportSource[];
  notes: string[];
}

/**
 * Parse one persisted report. Returns null on any shape drift — the
 * caller treats that exactly like an unreadable file: no report cells,
 * and the enabled 'unreadable' item when the flag is on. details rows
 * are never consumed (the aggregate cells carry every signal) and are
 * deliberately not validated.
 */
function parseReport(value: unknown): CalibrationReport | null {
  if (!isObj(value)) return null;
  const generatedAt = value['generatedAt'];
  if (typeof generatedAt !== 'string') return null;
  const generatedAtMs = Date.parse(generatedAt);
  if (Number.isNaN(generatedAtMs)) return null;
  const replayed = value['replayed'];
  const agreements = value['agreements'];
  const disagreements = value['disagreements'];
  if (!isNum(replayed) || !isNum(agreements) || !isNum(disagreements)) return null;
  const kappaByJudge = value['kappaByJudge'];
  const calibrationBySource = value['calibrationBySource'];
  const notes = value['notes'];
  if (!isObj(kappaByJudge) || !isObj(calibrationBySource)) return null;
  if (!Array.isArray(notes)) return null;

  const judges: ReportJudge[] = [];
  for (const [key, entry] of Object.entries(kappaByJudge)) {
    if (!isObj(entry)) return null;
    const sampleSize = entry['sampleSize'];
    const agreementRate = entry['agreementRate'];
    const kappa = entry['kappa'];
    if (!isNum(sampleSize) || !isNum(agreementRate)) return null;
    if (kappa !== null && !isNum(kappa)) return null;
    const engine = typeof entry['judgeEngine'] === 'string' && entry['judgeEngine'] !== ''
      ? entry['judgeEngine']
      : key;
    judges.push({
      engine,
      sampleSize,
      agreements: isNum(entry['agreements']) ? entry['agreements'] : null,
      agreementRate,
      kappa: kappa === null ? null : kappa,
    });
  }

  const sources: ReportSource[] = [];
  for (const [key, entry] of Object.entries(calibrationBySource)) {
    if (!isObj(entry)) return null;
    const sampleSize = entry['sampleSize'];
    const accuracy = entry['accuracy'];
    if (!isNum(sampleSize) || !isNum(accuracy)) return null;
    const source = typeof entry['workSource'] === 'string' && entry['workSource'] !== ''
      ? entry['workSource']
      : key;
    sources.push({
      source,
      sampleSize,
      agreements: isNum(entry['agreements']) ? entry['agreements'] : null,
      accuracy,
    });
  }

  return {
    generatedAtMs,
    replayed,
    agreements,
    disagreements,
    judges,
    sources,
    notes: notes.filter((note): note is string => typeof note === 'string'),
  };
}

type ReportRead =
  | { state: 'missing' }
  | { state: 'unreadable' }
  | { state: 'ok'; report: CalibrationReport };

/** Bounded read of the persisted report; every failure collapses to 'unreadable'. */
function readCalibrationReport(path: string): ReportRead {
  try {
    if (!existsSync(path)) return { state: 'missing' };
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > COUNTERFACTUAL_MAX_FILE_BYTES) return { state: 'unreadable' };
    const report = parseReport(JSON.parse(readFileSync(path, 'utf8')));
    return report === null ? { state: 'unreadable' } : { state: 'ok', report };
  } catch {
    return { state: 'unreadable' };
  }
}

// ---------------------------------------------------------------------------
// Replay-failure note classes — the writer's plain-language notes mapped to
// fixed kinds; prompts describe the class, never quote the note.
// ---------------------------------------------------------------------------

type NoteClass = 'judge-unavailable' | 'diffs-unrecoverable' | 'authority-unrecoverable' | 'replay-error';

/**
 * Classify one persisted note. Only the emptyReport failure strings map
 * to classes; the quiet notes (no outcome-linked traces yet, a
 * non-positive sample cap, the skipped-trace count) and the never-
 * persisted withheld/interrupted strings classify to null.
 */
function noteClass(note: string): NoteClass | null {
  if (note.includes('no frontier judge client')) return 'judge-unavailable';
  if (note.includes('diffs unrecoverable')) return 'diffs-unrecoverable';
  if (note.includes('authority missing or unrecoverable')) return 'authority-unrecoverable';
  if (note.includes('unexpected error')) return 'replay-error';
  return null;
}

// ---------------------------------------------------------------------------
// Signals — one per emitted cell
// ---------------------------------------------------------------------------

type SignalKind =
  | 'flag-on-no-report'
  | 'report-unreadable'
  | 'report-stale'
  | 'judge-degraded'
  | 'source-degraded'
  | 'replay-note';

interface Signal {
  kind: SignalKind;
  /** Identity hashed into the item id for per-entity cells; '' for fixed machinery states. */
  identity: string;
  title: string;
  prompt: string;
}

const EVIDENCE = 'The evidence is ~/.ashlr/fleet/calibration.json (calibrationReportPath in src/core/fleet/counterfactual.ts): runCounterfactualReplay re-judges outcome-linked proposals with the current frontier judge and persists per-judge-engine kappa plus per-work-source accuracy, secret-scrubbed. The daemon schedules it inside runAncillaryMaintenance (src/core/daemon/loop.ts) when foundry.counterfactual === true — a flag the standing-authority overlay forces on for fleet installs — on a low cadence of roughly every twentieth tick at a producer-maintenance pass. Until this feed, no reader consumed the file: `phm fleet judge-health --json` (src/core/fleet/judge-calibration.ts) recomputes kappa live from ~/.ashlr/judge-traces/ but never opens the report, and the replay module is the report\'s only writer.';

const NO_CHANGE = 'If the report has refreshed to a healthy verdict (the file is overwritten on every replay, so the latest generatedAt and cells are the current state), the flag was turned off, the window has rolled forward past the recorded evidence, the degraded cells trace to a since-retired judge engine or work source, or the only missing piece is owner-side — report no-change and name the evidence.';

function tallyText(report: CalibrationReport): string {
  return `The latest report (generated ${new Date(report.generatedAtMs).toISOString()}) replayed ${report.replayed} proposal(s): ${report.agreements} agreement(s), ${report.disagreements} disagreement(s).`;
}

function flagOnNoReportSignal(): Signal {
  return {
    kind: 'flag-on-no-report',
    identity: '',
    title: 'Counterfactual replay is enabled but has never persisted a calibration report',
    prompt: [
      'Phantom\'s counterfactual replay flag is on but ~/.ashlr/fleet/calibration.json does not exist — the judge-drift measurement the replay exists to produce has never landed.',
      '',
      'foundry.counterfactual === true is set in the Phantom config (the standing-authority overlay forces it on for fleet installs), yet a bounded read found no report file. runCounterfactualReplay (src/core/fleet/counterfactual.ts) persists on every completed run — including its empty reports — except two paths that return before persist: a degraded or incomplete proposal source ("calibration withheld") and an interrupted run. The daemon schedules it inside runAncillaryMaintenance (src/core/daemon/loop.ts) on a low cadence gated on the same flag. So the missing file means either ancillary maintenance has never reached a persistable replay (daemon off, metered budget spent, proposalOnly/dry-run activation, cadence not yet due) or every attempted run withheld on degraded proposal authority — the second is itself the signal that proposal persistence is unhealthy.',
      '',
      'What is in scope: whether the daemon is running and reaching runAncillaryMaintenance, whether foundry.counterfactualSampleCap or the ancillary budget is starving the stage (state.counterfactualReplayPending retries budget skips), whether listProposalsDetailed\'s complete-snapshot read is degraded often enough to withhold every report, or whether the flag should be off if the fleet intentionally runs without judge calibration. Check src/core/fleet/counterfactual.ts, the scheduling block in src/core/daemon/loop.ts and the proposal source in src/core/inbox/store.ts.',
      '',
      EVIDENCE,
      '',
      NO_CHANGE,
    ].join('\n'),
  };
}

function reportUnreadableSignal(): Signal {
  return {
    kind: 'report-unreadable',
    identity: '',
    title: 'Counterfactual calibration report exists but cannot be read as a report',
    prompt: [
      '~/.ashlr/fleet/calibration.json exists but does not parse as a CounterfactualReport — the writer and every reader disagree on shape, or the file is corrupt.',
      '',
      'The file is present and within the byte ceiling, yet JSON.parse failed or the parsed value failed the report contract (generatedAt timestamp, replayed/agreements/disagreements counts, the kappaByJudge and calibrationBySource maps, the notes array). runCounterfactualReplay (src/core/fleet/counterfactual.ts) is the only writer and JSON.stringify\'s the report whole, so a shape mismatch means either the file was truncated mid-write, hand-edited, written by a different/older build, or the fold\'s validation drifted from the writer\'s. While foundry.counterfactual === true the next replay overwrites it — a still-broken file after a refresh means the writer itself is producing unreadable output or the read path (permissions, size) is wrong.',
      '',
      'What is in scope: reproduce by reading the file directly and comparing its keys to the CounterfactualReport interface in src/core/fleet/counterfactual.ts; check whether persistReport\'s writeFileSync can truncate (it writes synchronously, non-atomically — a crash mid-write leaves partial JSON), whether the file predates a shape change, and whether the fold\'s parser in src/core/improve/counterfactual-calibration-backlog.ts is stricter than the writer\'s contract. If a fresh replay has already overwritten it with a valid report — report no-change and name the evidence.',
      '',
      EVIDENCE,
      '',
      NO_CHANGE,
    ].join('\n'),
  };
}

function reportStaleSignal(report: CalibrationReport, ageDays: number): Signal {
  return {
    kind: 'report-stale',
    identity: '',
    title: `Counterfactual calibration report is ${ageDays} day(s) old — replay has not refreshed it`,
    prompt: [
      `~/.ashlr/fleet/calibration.json was last generated ${ageDays} day(s) ago while foundry.counterfactual === true — the replay has not completed a persistable run since.`,
      '',
      tallyText(report),
      '',
      'The daemon schedules runCounterfactualReplay (src/core/fleet/counterfactual.ts) inside runAncillaryMaintenance (src/core/daemon/loop.ts) on a low cadence — roughly every twentieth tick at a producer-maintenance pass — and sets state.counterfactualReplayPending when the ancillary budget skips it so the next pass retries. A report this old means either the daemon has not run ancillary maintenance (daemon down, meteredUsdExhaustedForMaintenance, proposalOnlyActivation, dry-run), every attempt is being budget-skipped without the pending flag surviving, or every run returns before persist (degraded proposal source withholds without writing; interrupted runs do not persist either).',
      '',
      'What is in scope: check the daemon\'s last ticks and producer-maintenance cadence, whether counterfactualReplayPending is set in daemon state, whether the ancillary budget\'s deadline keeps skipping the stage, and whether proposal-source degradation is withholding every report. If the fleet was intentionally dormant for the whole window — report no-change and name the evidence.',
      '',
      EVIDENCE,
      '',
      NO_CHANGE,
    ].join('\n'),
  };
}

function judgeDegradedSignal(report: CalibrationReport, cell: ReportJudge): Signal {
  const engine = fieldText(cell.engine) || 'unknown';
  const display = engine.length > 80 ? `${engine.slice(0, 79)}…` : engine;
  const agreementsText = cell.agreements === null ? '' : ` (${cell.agreements} agreement(s))`;
  return {
    kind: 'judge-degraded',
    identity: `judge-engine:${cell.engine}`,
    title: `Counterfactual calibration: judge engine '${display}' disagrees with realized outcomes`,
    prompt: [
      `Phantom's counterfactual replay measured judge engine '${engine}' at Cohen's kappa ${cell.kappa === null ? 'unknown' : cell.kappa.toFixed(2)} against realized outcomes — below the 0.20 'poor agreement' bar judge-health itself raises — over ${cell.sampleSize} replayed proposal(s)${agreementsText} (agreement rate ${Math.round(cell.agreementRate * 100)}%).`,
      '',
      tallyText(report),
      '',
      `kappaByJudge groups the replay by the ORIGINAL judge engine: for each proposal that engine judged, the current frontier judge re-judged the diff blind to the outcome and the fresh verdict's intent bucket (merge|review|reject) was compared with the realized outcome's (merged→merge, reverted/followed-up→review, rejected→reject). A kappa under 0.20 means the fresh judge's verdicts on this engine's decision set agree with reality no better than chance-corrected noise — either this engine's proposals were miscalibrated when judged, or the engine label conflates models whose calibration differs.`,
      '',
      'What is in scope: reproduce with `phm fleet judge-health --json` (live kappa over the judge-trace ledger — a different measurement on purpose) and by reading the report\'s kappaByJudge cell directly; check whether the engine is still resolving verdicts through resolveFrontierJudgeClient (src/core/fleet/manager.ts), whether its rubric/verdict mapping drifted, whether judgeEngine labels should split per model, or whether the realized outcomes themselves are mislabeled (the outcome writers in src/core/inbox/store.ts and the post-merge observation path). If the engine was retired or the window rolled forward to healthy cells — report no-change and name the evidence.',
      '',
      EVIDENCE,
      '',
      NO_CHANGE,
    ].join('\n'),
  };
}

function sourceDegradedSignal(report: CalibrationReport, cell: ReportSource): Signal {
  const source = fieldText(cell.source) || 'unknown';
  const display = source.length > 80 ? `${source.slice(0, 79)}…` : source;
  const agreementsText = cell.agreements === null ? '' : ` (${cell.agreements} agreement(s))`;
  return {
    kind: 'source-degraded',
    identity: `work-source:${cell.source}`,
    title: `Counterfactual calibration: work source '${display}' keeps surprising the frontier judge`,
    prompt: [
      `Phantom's counterfactual replay measured work source '${source}' at ${Math.round(cell.accuracy * 100)}% agreement between the current frontier judge's fresh verdicts and realized outcomes — below one half — over ${cell.sampleSize} replayed proposal(s)${agreementsText}.`,
      '',
      tallyText(report),
      '',
      `calibrationBySource groups the same replays by the producing work source (engineModel ?? origin ?? 'unknown', resolved in resolveWorkSource). Accuracy is the share of that source's diffs whose realized outcome matched the fresh judge's intent bucket — below one half means the frontier judge systematically disagrees with what this source's work actually became: merged work the judge would have rejected, or rejected/reverted work the judge would have shipped.`,
      '',
      'What is in scope: identify which producer the source label maps to (proposal.engineModel/origin in src/core/inbox/store.ts, the decisions-ledger engine/model fallback in src/core/fleet/decisions-ledger.ts), check whether that engine\'s prompt, tier routing or diff quality drifted, whether the outcome labels for its proposals are trustworthy, or whether the source should be re-weighted in routing. If the source stopped producing or the latest report shows healthy accuracy — report no-change and name the evidence.',
      '',
      EVIDENCE,
      '',
      NO_CHANGE,
    ].join('\n'),
  };
}

const NOTE_TEXT: Record<NoteClass, { title: string; detail: string; scope: string }> = {
  'judge-unavailable': {
    title: 'Counterfactual replay cannot run — no frontier judge client resolves',
    detail: 'The latest persisted replay reported that no frontier judge client was available, so it could not re-judge anything — runCounterfactualReplay returns its empty report with this note whenever resolveFrontierJudgeClient (src/core/fleet/manager.ts) yields no client for the daemon\'s config.',
    scope: 'Check why resolveFrontierJudgeClient returns null for the live config — foundry.allowedBackends/judgeAllowedBackends membership, engine health and credential resolution in src/core/fleet/manager.ts — and whether judgeProposal\'s own call sites hit the same gap (a judge that cannot resolve also cannot gate auto-merge). If the client resolved on the next replay and the report now carries real cells — report no-change and name the evidence.',
  },
  'diffs-unrecoverable': {
    title: 'Counterfactual replay is starved — outcome-linked proposals have no recoverable diff',
    detail: 'The latest persisted replay found outcome-linked judge traces but every candidate proposal lacked a recoverable diff, so nothing could be re-judged — the report notes outcomes present but diffs unrecoverable.',
    scope: 'Trace where proposal diffs are persisted and read (src/core/inbox/store.ts listProposalsDetailed, the Proposal.diff field the replay consumes in src/core/fleet/counterfactual.ts): whether diffs are dropped, truncated or stored under a shape the replay no longer reads, and whether judge traces link to proposals whose diffs were never retained. If proposals now carry recoverable diffs and the report replayed real cells — report no-change and name the evidence.',
  },
  'authority-unrecoverable': {
    title: 'Counterfactual replay is starved — merged-proposal authority is missing or unrecoverable',
    detail: 'The latest persisted replay found qualified merged outcomes whose proposal authority could not be recovered (qualifiedMergedProposal returned nothing), so merged traces were dropped before re-judging — the report notes merged proposal authority missing or unrecoverable.',
    scope: 'qualifiedMergedProposal (src/core/fleet/judge-trace.ts) binds a merged outcome to its proposal through the complete proposal snapshot and the merge-evidence window; check whether merged proposals are being evicted, redacted or written without the fields the binder requires in src/core/inbox/store.ts, and whether post-merge credit release timing makes authority unrecoverable by replay time. If merged authority now resolves and the report replayed real cells — report no-change and name the evidence.',
  },
  'replay-error': {
    title: 'Counterfactual replay ended in an unexpected error',
    detail: 'The latest persisted replay caught an unexpected error and persisted its empty report — runCounterfactualReplay never throws by contract, so this note means an internal failure path fired.',
    scope: 'The catch-all in src/core/fleet/counterfactual.ts swallows the error without recording it — reproduce by running the replay path against the live stores (or reading daemon logs around the ancillary stage for the warn line), and check the trace read, proposal snapshot, judge client resolution and per-proposal judgeProposal calls for the throwing input. If the next replay persisted a healthy report — report no-change and name the evidence.',
  },
};

function replayNoteSignal(report: CalibrationReport, cls: NoteClass): Signal {
  const meta = NOTE_TEXT[cls];
  return {
    kind: 'replay-note',
    identity: `note:${cls}`,
    title: meta.title,
    prompt: [
      `Phantom's counterfactual replay is failing to produce calibration: ${meta.detail}`,
      '',
      tallyText(report),
      '',
      meta.scope,
      '',
      EVIDENCE,
      '',
      NO_CHANGE,
    ].join('\n'),
  };
}

// ---------------------------------------------------------------------------
// Public fold
// ---------------------------------------------------------------------------

/**
 * Backlog items for the counterfactual calibration report on `repo`.
 * Total: another repository, a missing report, a degraded read or any
 * fold failure yields no items rather than throwing into discovery.
 */
export async function counterfactualCalibrationBacklogItems(
  opts: CounterfactualCalibrationItemsOptions,
): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const nowMs = opts.now ?? Date.now();
    const windowMs = opts.windowMs ?? COUNTERFACTUAL_WINDOW_MS;
    const reportPath = opts.reportPath
      ?? join(homedir(), '.ashlr', 'fleet', 'calibration.json');
    const read = readCalibrationReport(reportPath);

    // The flag read is isolated: a config failure must not suppress report
    // folding, and an unreadable config can never prove the flag is on.
    let counterfactualEnabled = false;
    try {
      counterfactualEnabled = (loadConfigReadOnly().foundry as Record<string, unknown> | undefined)?.['counterfactual'] === true;
    } catch {
      counterfactualEnabled = false;
    }

    const signals: Signal[] = [];
    if (read.state === 'missing') {
      if (counterfactualEnabled) signals.push(flagOnNoReportSignal());
    } else if (read.state === 'unreadable') {
      if (counterfactualEnabled) signals.push(reportUnreadableSignal());
    } else {
      const report = read.report;
      const ageMs = nowMs - report.generatedAtMs;
      const fresh = ageMs <= windowMs && report.generatedAtMs <= nowMs + COUNTERFACTUAL_FUTURE_SKEW_MS;
      if (counterfactualEnabled && ageMs > windowMs) {
        // Stale enabled report: the machinery state is the signal; the old
        // cells are stale evidence and do not fold.
        signals.push(reportStaleSignal(report, Math.max(1, Math.floor(ageMs / 86_400_000))));
      } else if (fresh) {
        const judges = [...report.judges]
          .filter((cell) => cell.sampleSize >= COUNTERFACTUAL_MIN_SAMPLES
            && cell.kappa !== null && cell.kappa < COUNTERFACTUAL_KAPPA_POOR)
          .sort((a, b) => b.sampleSize - a.sampleSize || a.engine.localeCompare(b.engine));
        for (const cell of judges) signals.push(judgeDegradedSignal(report, cell));
        const sources = [...report.sources]
          .filter((cell) => cell.sampleSize >= COUNTERFACTUAL_MIN_SAMPLES
            && cell.accuracy < COUNTERFACTUAL_SOURCE_ACCURACY_POOR)
          .sort((a, b) => b.sampleSize - a.sampleSize || a.source.localeCompare(b.source));
        for (const cell of sources) signals.push(sourceDegradedSignal(report, cell));
        const noteClasses = [...new Set(report.notes.map(noteClass).filter((cls): cls is NoteClass => cls !== null))];
        for (const cls of noteClasses) signals.push(replayNoteSignal(report, cls));
      }
      // A future-dated report (generatedAt past the skew ceiling) is corrupt
      // evidence: no cells fold. With the flag on it still counts as
      // unreadable-shaped — handled below via the same signal.
      if (!fresh && counterfactualEnabled && report.generatedAtMs > nowMs + COUNTERFACTUAL_FUTURE_SKEW_MS) {
        signals.push(reportUnreadableSignal());
      }
    }

    const limit = Math.max(1, Math.min(opts.limit ?? COUNTERFACTUAL_BACKLOG_MAX_ITEMS, COUNTERFACTUAL_ITEM_HARD_MAX));
    return signals.slice(0, limit).map((signal) => ({
      id: signal.identity === ''
        ? `counterfactual-${signal.kind}`
        : `counterfactual-${signal.kind}-${sha(signal.identity)}`,
      title: signal.title.slice(0, MAX_TITLE_CHARS),
      prompt: signal.prompt,
      area: 'judge-calibration',
      priority: 3,
      ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
    }));
  } catch {
    return [];
  }
}
