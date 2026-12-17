/**
 * ci-baseline-pass-journal.ts — per-pass journal of `phm ci baseline`
 * analyses.
 *
 * `phm ci baseline` (src/cli/ci-baseline.ts over
 * analyzeCiBaseline in src/core/fleet/ci-baseline.ts) is the repository's
 * CI baseline analyzer: it groups fresh check failures on open PRs and
 * master into shared-baseline / probable-flake / pr-caused classes,
 * projects the deterministic repairShadow advisory, and on opt-in
 * flags enqueues master-fix briefs or applies verified update-branch
 * calls. Until now every run's verdict lived only in the process's
 * stdout: the {groups, freshness, master, updates} report, the
 * repairShadow candidates and the queued/applied tallies were printed
 * once and forgotten. An agent or steward that ran the analyzer saw
 * the same shared-baseline group block PRs on Monday, and on Friday a
 * different session re-derived the same finding from scratch — or
 * never ran it at all, because nothing recorded that the evidence
 * existed. The repair shadow's whole purpose is offline
 * repair-routing evaluation, yet no evaluation surface could ever
 * ask "has this projected candidate been seen before, and did the
 * predicted repair land?" because the projection evaporated with the
 * process.
 *
 * appendCiBaselinePass closes it the way the sibling pass journals
 * do: EVERY completed analysis appends one bounded
 * {v:1, at, repo, state, signals[], detail, groups, sharedBaseline,
 * masterFail, prsUnknown, masterKnown, degradedReads, queued, applied} row to
 * <runsDir>/metrics/improve-ci-baseline.jsonl — the runs-dir journal
 * layout every sibling feed reads (default $ASHLR_RUNS_DIR else
 * ~/.ashlr-runs, the discoveryRunsDir resolution). Healthy passes
 * write rows too (signals: []): the journal is the analysis's
 * durable memory, and ci-baseline-pass-backlog.ts folds both the
 * recurring adverse signals and the per-signal recovery evidence
 * into discoverBacklog.
 *
 * Unlike the scheduled sibling passes there is no heartbeat
 * expectation: `phm ci baseline` runs on demand, so silence is a
 * designed absence — nobody is obliged to analyze on a cadence, and
 * the feed never emits a stall item.
 *
 * Signal vocabulary (classified here, once, against the pass's own
 * report — the only place that reads it):
 *  - 'pass-error'     — the analysis threw before reporting (the
 *                       CLI's catch path); every tally stays null —
 *                       unknown, never zeroed.
 *  - 'evidence-degraded' — the report's degradedReads tallies are
 *                       nonzero: workflow-runs lists, job logs, the
 *                       master ref or failure logs the analyzer could
 *                       not read well enough to prove a verdict, so
 *                       freshness and master rest on missing proof.
 *                       Emitted before the group/shadow cells — a dark
 *                       sensor invalidates every verdict they name.
 *  - 'master-unproven'   — report.master.known is false: master
 *                       evidence could not prove the tip's checks, so
 *                       every shared-baseline verdict rests on an
 *                       unproven master (in-flight or cancelled runs
 *                       included — recurrence decides).
 *  - 'prs-unverified'    — every recorded freshness entry reads
 *                       'unknown' (and at least one exists): no open
 *                       PR's check evidence reached the grouping —
 *                       the structural dark-sensor signature a renamed
 *                       or disabled workflow leaves even when every
 *                       read succeeds.
 *  - 'bg-<slug>'      — one per shared-baseline failure group whose
 *                       master verdict is not 'pass', slugged from
 *                       the group's testId. Recurring means the SAME
 *                       failure keeps classifying as a shared
 *                       baseline across analyses on distinct days —
 *                       master breakage blocking PRs that no queued
 *                       or applied fix has cleared. Groups already
 *                       verified passing on master ('pass') emit no
 *                       signal: their fix landed and the group is
 *                       residual evidence awaiting update-branch.
 *  - 'shadow-<class>' — one per distinct repairShadow candidate
 *                       repairClass. Recurring means the shadow kept
 *                       projecting the same predicted repair across
 *                       analyses — the drift it describes is still
 *                       live and no repair has landed.
 *  - 'pr-evidence-blind' — the analyzer's open-PR list read failed
 *                       outright: report.errors carries 'open PRs
 *                       unreadable' or 'invalid PR list', either of
 *                       which leaves prs empty, so the pass recorded
 *                       ZERO open-PR evidence — freshness, groups,
 *                       probable-flake and pr-caused classifications
 *                       are all absent rather than clean, and every
 *                       PR-side tally reads empty while the report
 *                       still completes. 'PR list capped at 100' is a
 *                       designed bound on partial evidence, never
 *                       this signal. Recurring means the analyzer keeps
 *                       running blind on the PR side — gh auth, an API
 *                       shape change or a payload drift — exactly the
 *                       failure the tallies cannot show.
 *
 * Designed absences emit NO signal: a report with zero groups, only
 * probable-flake / pr-caused / unknown classifications, or an empty
 * repairShadow is a healthy analysis — the tallies still journal so
 * the row records what the pass saw. --queue/--apply counts are
 * null when the flag was not passed (not requested is not zero);
 * a requested pass that queued or applied nothing records a real 0.
 *
 * Honesty rules: the row records only what the pass measured —
 * signals derive from the report's own classifications, never from
 * parsing brief or excerpt text; detail is the pass's own counts
 * plus up to two example testIds formatted compactly (scrubbed,
 * bounded); repo is the owner/name the analyzer was asked for, so
 * the feed can attribute rows to the repository they describe. The
 * append is synchronous, bounded and throws on fs failure; the CLI
 * caller treats it as best-effort so a journal problem never breaks
 * the analysis it records.
 */
import { appendFileSync, closeSync, constants as fsConstants, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { scrubSecrets } from '../util/scrub.js';

/** Journal path relative to the runs dir: metrics/improve-ci-baseline.jsonl. */
export const CI_BASELINE_PASS_JOURNAL_RELATIVE = join('metrics', 'improve-ci-baseline.jsonl');
/** Signal keys kept per row; the classifier's vocabulary is bounded by the caps below. */
export const CI_BASELINE_PASS_MAX_SIGNALS = 12;
/** Per-signal character bound; signal keys are module constants plus bounded slugs. */
const MAX_SIGNAL_CHARS = 80;
/** Shared-baseline group signals kept per row (of up to MAX_SIGNALS total). */
export const CI_BASELINE_PASS_MAX_GROUP_SIGNALS = 5;
/** Repair-shadow class signals kept per row. */
export const CI_BASELINE_PASS_MAX_SHADOW_SIGNALS = 3;
/** Example testIds quoted inside the detail line. */
const MAX_DETAIL_EXAMPLES = 2;
/** Per-example character bound after scrubbing. */
const MAX_EXAMPLE_CHARS = 100;
/** Detail bound after scrubbing — a compact tally line, never a payload. */
export const CI_BASELINE_PASS_MAX_DETAIL_CHARS = 400;
/** testId slug bound inside a bg- signal key. */
const MAX_SLUG_CHARS = 48;
/**
 * Writer signal key for analyses whose open-PR list read failed outright —
 * every PR-side tally is empty by blindness, not by health. Exported so the
 * backlog feed names the same key the writer records.
 */
export const CI_BASELINE_PR_EVIDENCE_BLIND = 'pr-evidence-blind';
/**
 * The analyzer error strings (analyzeCiBaseline's report.errors) that leave
 * prs empty — zero open-PR evidence. 'PR list capped at 100' is deliberately
 * absent: the pass still analyzed the first page, so evidence is partial,
 * never blind.
 */
const PR_BLIND_ERRORS: ReadonlySet<string> = new Set(['open PRs unreadable', 'invalid PR list']);

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

/**
 * The runs dir pass journals live under: $ASHLR_RUNS_DIR when set and
 * non-empty (an empty value is unset, never a cwd-relative path), else
 * ~/.ashlr-runs — the same resolution the sibling feeds apply.
 */
export function ciBaselineRunsDir(): string {
  const env = process.env['ASHLR_RUNS_DIR'];
  return env !== undefined && env !== '' ? env : join(homedir(), '.ashlr-runs');
}

/** Absolute journal path for a runs dir (default: ciBaselineRunsDir()). */
export function ciBaselinePassJournalPath(runsDir?: string): string {
  return join(runsDir ?? ciBaselineRunsDir(), CI_BASELINE_PASS_JOURNAL_RELATIVE);
}

/** The report slices the journal reads — satisfied structurally by analyzeCiBaseline's return. */
export interface CiBaselinePassReport {
  groups: readonly {
    testId: string;
    classification: string;
    master: string;
    unaffectedPrs?: readonly number[];
    prs?: readonly number[];
  }[];
  freshness: readonly { state?: string }[];
  master: { known: boolean };
  /**
   * The analyzer's own error strings — analyzeCiBaseline's report.errors.
   * 'open PRs unreadable' and 'invalid PR list' are the two that leave
   * the pass with zero open-PR evidence (prs stays empty, so every
   * PR-side tally reads empty while the report still completes);
   * 'PR list capped at 100' records a designed bound on partial
   * evidence, not blindness. Optional so structural callers that never
   * saw the field keep compiling; absent reads as no recorded errors.
   */
  errors?: readonly string[];
  /** Degraded evidence-read tallies; absent on reports predating the field or from foreign analyzers — unreported stays unknown, never zeroed. */
  degradedReads?: {
    runsLists?: number;
    jobLogs?: number;
    masterRef?: number;
    failureLogs?: number;
  } | null;
}

/**
 * What one completed analysis reports to the journal: the analyzer's
 * report plus the repair-shadow projection computed from it and the
 * opt-in action tallies. queued/applied stay null when their flag was
 * not passed — the pass did not measure them, and unknown is never
 * zeroed.
 */
export interface CiBaselinePassInput {
  /** Repository analyzed, owner/name as passed to the analyzer. */
  repo: string;
  report: CiBaselinePassReport;
  /** The repairShadow projection for the same report (projectCiRepairShadow's output shape). */
  repairShadow?: { candidates: readonly { repairClass: string }[] } | null;
  /** Job ids enqueueBaselineFixes appended; null when --queue was not passed. */
  queued?: readonly string[] | number | null;
  /** applyBaselineUpdates results; null when --apply was not passed. */
  applied?: readonly unknown[] | number | null;
}

/** One journaled pass row — the contract ci-baseline-pass-backlog.ts validates. */
export interface CiBaselinePassJournalRow {
  v: 1;
  at: string;
  /** Repository the analysis described, owner/name verbatim. */
  repo: string;
  /** Pass outcome; 'error' marks a pass that threw before reporting. */
  state: 'ok' | 'degraded' | 'error';
  /** Adverse signal keys; empty on a fully clean analysis. */
  signals: string[];
  /** Scrubbed compact summary; '' when the pass carried no detail. */
  detail: string;
  /** Failure groups the report carried; null on error rows. */
  groups: number | null;
  /** Groups classified shared-baseline; null on error rows. */
  sharedBaseline: number | null;
  /** Shared-baseline groups still failing on master; null on error rows. */
  masterFail: number | null;
  /** PR freshness entries that read unknown; null on error rows. */
  prsUnknown: number | null;
  /** 1 when master evidence proved the tip's checks, 0 when it could not, null on error rows. */
  masterKnown: number | null;
  /** Degraded evidence reads the analyzer tallied; null when unreported or on error rows. */
  degradedReads: number | null;
  /** Master-fix briefs enqueued this pass; null when --queue was not passed or on error rows. */
  queued: number | null;
  /** update-branch applications attempted this pass; null when --apply was not passed or on error rows. */
  applied: number | null;
}

/** A count input: finite numbers pass through, arrays count their length, anything else stays unknown. */
function countOf(raw: readonly unknown[] | number | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  return Array.isArray(raw) ? raw.length : null;
}

/** Runtime object guard — report slices are typed but a foreign caller's payload is not trusted. */
const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object';

/** Lowercase slug for a signal key: bounded, signal-safe characters only. */
export function ciBaselineSignalSlug(testId: string): string {
  const slug = testId.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, MAX_SLUG_CHARS);
  return slug === '' ? 'unknown' : slug;
}

const DEGRADED_READ_KEYS = ['runsLists', 'jobLogs', 'masterRef', 'failureLogs'] as const;
type DegradedReadKey = (typeof DEGRADED_READ_KEYS)[number];

/**
 * The report's degraded-read counters restricted to finite non-negative
 * numbers, or null when the report carried none — an absent or foreign
 * degradedReads block is unreported, never a fabricated zero.
 */
function degradedReadsCounts(raw: CiBaselinePassReport['degradedReads']): Partial<Record<DegradedReadKey, number>> | null {
  if (!isRecord(raw)) return null;
  const out: Partial<Record<DegradedReadKey, number>> = {};
  for (const key of DEGRADED_READ_KEYS) {
    const value = raw[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) out[key] = value;
  }
  return Object.keys(out).length === 0 ? null : out;
}

/** Total degraded evidence reads across the recorded counters; null when unreported. */
function degradedReadsTotal(counts: Partial<Record<DegradedReadKey, number>> | null): number | null {
  if (counts === null) return null;
  return DEGRADED_READ_KEYS.reduce((total, key) => total + (counts[key] ?? 0), 0);
}

/**
 * Adverse signal keys for one completed pass, classified once from the
 * report's own group classifications and the shadow's repair classes.
 * Shared-baseline groups whose master verdict is 'pass' are excluded —
 * their fix already landed and the residual group awaits update-branch,
 * not a new repair.
 */
export function ciBaselinePassSignals(input: CiBaselinePassInput): string[] {
  const signals: string[] = [];
  const seen = new Set<string>();
  const signal = (key: string): boolean => {
    if (signals.length >= CI_BASELINE_PASS_MAX_SIGNALS || seen.has(key)) return false;
    seen.add(key);
    signals.push(key.slice(0, MAX_SIGNAL_CHARS));
    return true;
  };
  // PR-side blindness outranks every group signal: when the open-PR list
  // read fails the pass holds zero PR evidence, so no PR-observation group
  // can form and every PR-side tally reads empty while the report still
  // completes — the failure the tallies cannot show. Master-side bg-
  // groups (master-observed failures) remain real evidence and still
  // signal below.
  if (Array.isArray(input.report.errors)
    && input.report.errors.some((entry) => typeof entry === 'string' && PR_BLIND_ERRORS.has(entry))) {
    signal(CI_BASELINE_PR_EVIDENCE_BLIND);
  }
  // Pass-level evidence cells first: a degraded read set or an
  // unproven verdict invalidates every group and shadow cell below, so
  // they take precedence inside the signal cap.
  const degradedTotal = degradedReadsTotal(degradedReadsCounts(input.report.degradedReads));
  if (degradedTotal !== null && degradedTotal > 0) signal('evidence-degraded');
  if (input.report.master?.known === false) signal('master-unproven');
  const freshnessAll = Array.isArray(input.report.freshness) ? input.report.freshness : [];
  if (freshnessAll.length > 0 && freshnessAll.every((f) => isRecord(f) && f['state'] === 'unknown')) signal('prs-unverified');
  let groupSignals = 0;
  const groups = Array.isArray(input.report.groups) ? input.report.groups : [];
  for (const group of groups) {
    if (groupSignals >= CI_BASELINE_PASS_MAX_GROUP_SIGNALS) break;
    if (!isRecord(group)) continue;
    if (group['classification'] !== 'shared-baseline' || group['master'] === 'pass') continue;
    const testId = group['testId'];
    if (typeof testId !== 'string' || testId === '') continue;
    if (signal(`bg-${ciBaselineSignalSlug(testId)}`)) groupSignals++;
  }
  let shadowSignals = 0;
  const candidates = Array.isArray(input.repairShadow?.candidates) ? input.repairShadow.candidates : [];
  for (const candidate of candidates) {
    if (shadowSignals >= CI_BASELINE_PASS_MAX_SHADOW_SIGNALS) break;
    const repairClass = candidate !== null && typeof candidate === 'object' ? (candidate as { repairClass?: unknown }).repairClass : undefined;
    if (typeof repairClass !== 'string' || repairClass === '') continue;
    if (signal(`shadow-${repairClass}`)) shadowSignals++;
  }
  return signals;
}

/** Compact recorded-tally suffix for the detail line, with up to two example group testIds. */
function tallyDetail(input: CiBaselinePassInput): string {
  const groups = Array.isArray(input.report.groups) ? input.report.groups : [];
  const freshness = Array.isArray(input.report.freshness) ? input.report.freshness : [];
  const shared = groups.filter((g) => isRecord(g) && g['classification'] === 'shared-baseline');
  const masterFail = shared.filter((g) => g['master'] === 'fail').length;
  const prsUnknown = freshness.filter((f) => isRecord(f) && f['state'] === 'unknown').length;
  const degraded = degradedReadsCounts(input.report.degradedReads);
  const degradedTotal = degradedReadsTotal(degraded);
  const examples = shared
    .filter((g) => g['master'] !== 'pass' && typeof g['testId'] === 'string' && g['testId'] !== '')
    .slice(0, MAX_DETAIL_EXAMPLES)
    .map((g) => (g['testId'] as string).slice(0, MAX_EXAMPLE_CHARS));
  const parts = [
    `groups=${groups.length}`,
    `shared=${shared.length}`,
    `masterFail=${masterFail}`,
    `prsUnknown=${prsUnknown}`,
    `masterKnown=${input.report.master?.known === true ? 1 : input.report.master?.known === false ? 0 : '?'}`,
    `degReads=${degradedTotal ?? '?'}`,
    `queued=${countOf(input.queued) ?? '?'}`,
    `applied=${countOf(input.applied) ?? '?'}`,
  ];
  if (degraded !== null) {
    if ((degraded['runsLists'] ?? 0) > 0) parts.push(`degRuns=${degraded['runsLists']}`);
    if ((degraded['jobLogs'] ?? 0) > 0) parts.push(`degLogs=${degraded['jobLogs']}`);
    if ((degraded['failureLogs'] ?? 0) > 0) parts.push(`degParse=${degraded['failureLogs']}`);
    if ((degraded['masterRef'] ?? 0) > 0) parts.push(`degRef=${degraded['masterRef']}`);
  }
  if (examples.length > 0) parts.push(`top=${examples.join('|')}`);
  return parts.join(' ');
}

function stateFor(signals: readonly string[]): 'ok' | 'degraded' {
  return signals.length === 0 ? 'ok' : 'degraded';
}

function appendCiBaselineRow(
  row: CiBaselinePassJournalRow,
  opts: { now?: Date; runsDir?: string; journalPath?: string },
): void {
  const path = opts.journalPath ?? ciBaselinePassJournalPath(opts.runsDir);
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | NO_FOLLOW, 0o600);
  try {
    appendFileSync(fd, `${JSON.stringify(row)}\n`, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * Append one row for a completed `phm ci baseline` analysis. A report
 * with no adverse findings journals an 'ok' row — the tallies still
 * record what the pass saw, so the journal is the analysis's durable
 * memory rather than only an alarm log.
 */
export function appendCiBaselinePass(
  input: CiBaselinePassInput,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  const signals = ciBaselinePassSignals(input);
  const groupList = Array.isArray(input.report.groups) ? input.report.groups.filter(isRecord) : null;
  const freshness = Array.isArray(input.report.freshness) ? input.report.freshness.filter(isRecord) : null;
  const sharedList = groupList === null ? [] : groupList.filter((g) => g['classification'] === 'shared-baseline');
  appendCiBaselineRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    repo: scrubSecrets(input.repo).slice(0, 200),
    state: stateFor(signals),
    signals,
    detail: scrubSecrets(tallyDetail(input)).slice(0, CI_BASELINE_PASS_MAX_DETAIL_CHARS),
    groups: groupList === null ? null : groupList.length,
    sharedBaseline: groupList === null ? null : sharedList.length,
    masterFail: groupList === null ? null : sharedList.filter((g) => g['master'] === 'fail').length,
    prsUnknown: freshness === null ? null
      : freshness.filter((f) => f['state'] === 'unknown').length,
    masterKnown: input.report.master?.known === true ? 1 : input.report.master?.known === false ? 0 : null,
    degradedReads: degradedReadsTotal(degradedReadsCounts(input.report.degradedReads)),
    queued: countOf(input.queued),
    applied: countOf(input.applied),
  }, opts);
}

/**
 * Append one row for a pass that threw before reporting — the CLI's
 * catch path. `detail` is the caller's scrubbed error text; `repo` is
 * the repository the analysis targeted; every tally stays null:
 * the pass never measured anything, and unknown is never zeroed.
 */
export function appendCiBaselinePassError(
  repo: string,
  detail: string,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  appendCiBaselineRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    repo: scrubSecrets(repo).slice(0, 200),
    state: 'error',
    signals: ['pass-error'],
    detail: scrubSecrets(detail).slice(0, CI_BASELINE_PASS_MAX_DETAIL_CHARS),
    groups: null,
    sharedBaseline: null,
    masterFail: null,
    prsUnknown: null,
    masterKnown: null,
    degradedReads: null,
    queued: null,
    applied: null,
  }, opts);
}
