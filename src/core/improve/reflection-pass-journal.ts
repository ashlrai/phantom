/**
 * reflection-pass-journal.ts — per-pass journal of the daemon's
 * reflection cycle.
 *
 * The daemon's `reflection` job (src/core/daemon/loop.ts) runs
 * runReflectionCycle (src/core/learn/reflect.ts) every twentieth
 * maintenance tick while foundry.selfImprove is armed — the
 * self-improvement write-back itself: buildReflection scores the org's
 * bounded swarm history into a ReflectionReport, saveReport persists the
 * snapshot the NEXT cycle diffs against, distillAndPersist turns
 * recurring successful patterns into genome playbook entries, and
 * deriveTuning -> recordHypotheses converts the report's recurring
 * failures into OPEN harness hypotheses. Its whole
 * ReflectionCycleResult — {report, reportPath, playbooks, tuning} — was
 * returned to the tick wrapper and dropped after a coarse failure
 * check: a pass whose swarm-history read failed silently into an empty
 * corpus, whose playbook distillation threw and left the default empty
 * result, whose genome appends partially refused, or whose tuning
 * derivation threw looked identical to a healthy cycle over a quiet
 * window — the tick ledger kept only the ok/degraded verdict, and a
 * pass that threw before reporting (a module load or contract failure —
 * runReflectionCycle is contracted never to throw) left only the tick
 * ledger's error bit. reflection-report-backlog.ts reads the persisted
 * snapshots, but it cannot see a cycle that failed before saveReport or
 * a report that persisted while its write-back stages failed.
 *
 * appendReflectionPass closes it the way the sibling pass journals do:
 * EVERY completed armed pass appends one bounded {v:1, at, state,
 * signals[], detail} row to <runsDir>/metrics/improve-reflection.jsonl
 * — healthy passes included, so the journal doubles as the pass's
 * heartbeat — and appendReflectionPassError journals a pass that threw
 * before reporting. reflection-pass-backlog.ts folds the recurring
 * adverse signals into discoverBacklog.
 *
 * Signal vocabulary (classified here, once, against the cycle's own
 * result fields — the only place that parses them):
 *  - 'pass-error'               — the pass threw before reporting
 *                                 (appendReflectionPassError): the
 *                                 dynamic import or a contract
 *                                 violation inside the cycle — the
 *                                 bounded error text rides detail.
 *  - 'report-not-persisted'     — result.reportPath is null under an
 *                                 armed pass: saveReport threw, so no
 *                                 snapshot landed and the next cycle
 *                                 has no prior to delta against.
 *  - 'playbook-distill-failed'  — result.playbooks.didPersist is false:
 *                                 distillAndPersist threw and the
 *                                 cycle kept its default empty result,
 *                                 so no recovery playbook reached the
 *                                 genome hub this pass (the real
 *                                 distillation outcome is unknown —
 *                                 never journaled as zero).
 *  - 'playbook-persist-partial' — distillation completed but fewer
 *                                 genome entries persisted than
 *                                 playbooks distilled: some
 *                                 appendHubEntry calls threw, so part
 *                                 of the recovered knowledge never
 *                                 landed.
 *  - 'tuning-failed'            — result.tuning is undefined: the
 *                                 deriveTuning/recordHypotheses stage
 *                                 threw, so this report's recurring
 *                                 failures never became OPEN harness
 *                                 hypotheses (absent means unknown —
 *                                 the tallies stay out of detail).
 *  - 'empty-report'             — result.report.swarmsAnalyzed is 0:
 *                                 the report measured zero swarm runs.
 *                                 buildReflection catches a failed
 *                                 swarm-history read into the same
 *                                 empty list a genuinely quiet fleet
 *                                 produces, so the pass cannot tell
 *                                 "no swarm jobs in the window" from
 *                                 "the history read is dark" — and on
 *                                 zero input every downstream
 *                                 write-back (delta, playbooks,
 *                                 tuning) is vacuous (the
 *                                 learn-propose 'empty-fold' and
 *                                 weight-replay 'empty-dataset'
 *                                 precedent).
 *
 * Designed absences emit NO signal: an aborted pass (the daemon caller
 * does not journal aborted passes at all), a pass whose selfImprove
 * check flipped off mid-cycle (the caller returns before journaling —
 * the cycle persisted nothing by design, expected silence), a first
 * snapshot's null delta.previousAt (no prior exists yet — designed),
 * zero playbooks distilled over too few successful swarms to meet the
 * distiller's support floor (a legitimate "no recurring pattern"
 * verdict — the tallies carry the counts), and a pass over a fleet
 * with self-improvement off — the job simply does not launch.
 *
 * Honesty rules: the row records only what the pass reported —
 * signals derive from the result's own fields, detail is the pass's
 * own tallies formatted compactly (scrubbed, bounded), and nothing is
 * inferred. Stage tallies the cycle discarded are never printed as
 * measured: a failed distillation journals no playbook counts, a
 * failed tuning stage journals no suggestion/hypothesis counts.
 * The append is synchronous, bounded and throws on fs failure; the
 * daemon caller treats it as best-effort so a journal problem never
 * stalls the pass it records.
 */
import { appendFileSync, closeSync, constants as fsConstants, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { scrubSecrets } from '../util/scrub.js';
import type { ReflectionCycleResult } from '../learn/reflect.js';

/** Journal path relative to the runs dir: metrics/improve-reflection.jsonl. */
export const REFLECTION_PASS_JOURNAL_RELATIVE = join('metrics', 'improve-reflection.jsonl');
/** Signal keys kept per row; the vocabulary is bounded by the six stage/verdict keys. */
export const REFLECTION_PASS_MAX_SIGNALS = 8;
/** Per-signal character bound; signal keys are module constants. */
const MAX_SIGNAL_CHARS = 96;
/** Detail bound after scrubbing — a compact tally line, never a payload. */
export const REFLECTION_PASS_MAX_DETAIL_CHARS = 400;
/** Tally parts kept per detail line. */
const MAX_DETAIL_PARTS = 12;
/** Error text kept inside an error row's detail before the shared scrub/bound. */
const MAX_ERROR_DETAIL_CHARS = 200;

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

/**
 * The runs dir pass journals live under: $ASHLR_RUNS_DIR when set and
 * non-empty (an empty value is unset, never a cwd-relative path), else
 * ~/.ashlr-runs — the same resolution the sibling feeds apply.
 */
export function reflectionRunsDir(): string {
  const env = process.env['ASHLR_RUNS_DIR'];
  return env !== undefined && env !== '' ? env : join(homedir(), '.ashlr-runs');
}

/** Absolute journal path for a runs dir (default: reflectionRunsDir()). */
export function reflectionPassJournalPath(runsDir?: string): string {
  return join(runsDir ?? reflectionRunsDir(), REFLECTION_PASS_JOURNAL_RELATIVE);
}

/**
 * Classify one completed armed pass into bounded adverse signals. The
 * write-back stage signals lead in pipeline order — report persist,
 * playbook distillation, playbook persist, tuning — then the
 * empty-report verdict last, matching the sibling journals' rule that
 * a starved-input verdict is only meaningful once the pass's own
 * stages have been named.
 */
function classifyPass(result: ReflectionCycleResult): string[] {
  const signals: string[] = [];
  const seen = new Set<string>();
  const signal = (key: string): void => {
    if (signals.length >= REFLECTION_PASS_MAX_SIGNALS || seen.has(key)) return;
    seen.add(key);
    signals.push(key.slice(0, MAX_SIGNAL_CHARS));
  };
  if (result.reportPath === null) signal('report-not-persisted');
  if (result.playbooks.didPersist !== true) {
    signal('playbook-distill-failed');
  } else if (result.playbooks.persisted.length < result.playbooks.playbooks.length) {
    signal('playbook-persist-partial');
  }
  if (result.tuning === undefined) signal('tuning-failed');
  if (result.report.swarmsAnalyzed === 0) signal('empty-report');
  return signals;
}

/** Compact recorded-tally suffix shared by every pass row's detail. */
function tallyDetail(result: ReflectionCycleResult): string {
  const { report, playbooks, tuning } = result;
  const parts: Array<readonly [string, number | string | boolean | null | undefined]> = [
    ['swarms', report.swarmsAnalyzed],
    ['done', report.swarmsDone],
    ['failed', report.swarmsFailed],
    ['rate', report.successRate.toFixed(2)],
    ['cost', report.totalCostUsd.toFixed(2)],
    // A failed distillation discarded the real playbook outcome — the
    // default empty result's zero counts are untrusted, so the detail
    // marks them unreported rather than printing measured zeros.
    ['pb', playbooks.didPersist === true
      ? `${playbooks.playbooks.length}/${playbooks.persisted.length}`
      : 'unreported'],
    ['report', result.reportPath === null ? 'failed' : 'persisted'],
    // tuning === undefined means the stage threw — its counts are
    // unknown, never zeroed, so both parts stay out of the detail.
    ['tuneSug', tuning?.suggestions],
    ['tuneHyp', tuning?.hypothesesAccepted.length],
  ];
  return parts
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .slice(0, MAX_DETAIL_PARTS)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
}

/** One journaled pass row — the contract reflection-pass-backlog.ts validates. */
export interface ReflectionPassJournalRow {
  v: 1;
  at: string;
  /** Pass outcome; 'error' marks a pass that threw before reporting. */
  state: 'ok' | 'degraded' | 'error';
  /** Adverse signal keys; empty on a fully healthy pass. */
  signals: string[];
  /** Scrubbed compact summary; '' when the pass carried no detail. */
  detail: string;
}

function stateFor(signals: readonly string[]): 'ok' | 'degraded' {
  return signals.length === 0 ? 'ok' : 'degraded';
}

function appendReflectionRow(
  row: ReflectionPassJournalRow,
  opts: { now?: Date; runsDir?: string; journalPath?: string },
): void {
  const path = opts.journalPath ?? reflectionPassJournalPath(opts.runsDir);
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | NO_FOLLOW, 0o600);
  try {
    appendFileSync(fd, `${JSON.stringify(row)}\n`, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * Append one row for a completed reflection pass
 * (runReflectionCycle). The daemon caller journals only passes whose
 * selfImprove check still holds — a cycle that persisted nothing by
 * design writes no row. A healthy armed pass journals a clean
 * heartbeat row; each write-back stage failure lands as its own
 * signal so a dead learn pipeline stops looking identical to a quiet
 * week.
 */
export function appendReflectionPass(
  result: ReflectionCycleResult,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  const signals = classifyPass(result);
  appendReflectionRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: stateFor(signals),
    signals,
    detail: scrubSecrets(tallyDetail(result)).slice(0, REFLECTION_PASS_MAX_DETAIL_CHARS),
  }, opts);
}

/**
 * Append one row for a pass that threw before reporting — the daemon
 * job's catch path (a module load or contract failure inside the tick
 * wrapper; runReflectionCycle is contracted never to throw). `detail`
 * is the caller's scrubbed error text; the pass never measured
 * anything, so the row carries no tallies — unknown is never zeroed.
 */
export function appendReflectionPassError(
  detail: string,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  appendReflectionRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: 'error',
    signals: ['pass-error'],
    detail: scrubSecrets(detail.slice(0, MAX_ERROR_DETAIL_CHARS)).slice(0, REFLECTION_PASS_MAX_DETAIL_CHARS),
  }, opts);
}
