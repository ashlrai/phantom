/**
 * counterfactual-pass-journal.ts — per-pass journal of the daemon's
 * counterfactual judge-calibration replay.
 *
 * Inside the ancillary-maintenance budget of the daemon's producer
 * maintenance (src/core/daemon/loop.ts, gated on
 * foundry.counterfactual === true and a roughly every-twentieth-tick
 * cadence with a pending-retry flag) each eligible pass calls
 * runCounterfactualReplay (src/core/fleet/counterfactual.ts): it
 * re-judges outcome-linked proposals with the CURRENT frontier judge —
 * a judge that never saw the realized outcome — and persists a
 * secret-scrubbed CounterfactualReport to ~/.ashlr/fleet/
 * calibration.json, the per-engine kappa and per-work-source accuracy
 * counterfactual-calibration-backlog.ts folds into discoverBacklog.
 *
 * Until this journal the pass's whole CounterfactualReport was
 * discarded on return — the daemon consumed nothing from it. Two
 * degraded classes left NO durable trace at all, because they return
 * before persist:
 *
 *  - 'calibration withheld: proposal source is degraded or
 *    incomplete' — every replay withheld while the complete
 *    proposal-snapshot read stays degraded. calibration.json keeps
 *    whatever the last successful persist wrote, so the report feed
 *    sees only staleness a week later while proposal persistence is
 *    unhealthy NOW.
 *  - 'replay skipped: <ancillary-budget|phase-cancelled>' — an
 *    interrupted pass. It is deliberately NOT journaled here: the
 *    ancillary budget's own onSkip record (tick phase + audit) is
 *    already its evidence, the same convention every sibling pass
 *    journal keeps for passes that measured nothing durable.
 *
 * And one degraded class persisted but was invisible per-pass:
 * persistReport swallows its own write errors, so a pass that
 * generated a healthy report but could not land it on disk looked
 * identical to success until the report feed's staleness window
 * fired.
 *
 * appendCounterfactualPass writes one bounded
 * {v:1, at, state, signals[], detail} row per completed replay to
 * <runsDir>/metrics/improve-counterfactual.jsonl — healthy and quiet
 * passes included, so the journal doubles as the pass's heartbeat —
 * and counterfactual-pass-backlog.ts folds the recurring adverse
 * signals into discoverBacklog. The report artifact's own cells
 * (per-engine kappa, per-source accuracy, persisted-note classes,
 * staleness) stay owned by counterfactual-calibration-backlog.ts;
 * this journal adds the pass-level evidence that artifact cannot
 * carry.
 *
 * Signal vocabulary (classified here, once, against the report's own
 * note strings — the only place that parses them; the strings are
 * counterfactual.ts's fixed emptyReport/interrupted vocabulary, the
 * same contract the report feed's noteClass mirrors):
 *  - 'judge-unavailable'      — 'no frontier judge client available':
 *                                resolveFrontierJudgeClient yielded no
 *                                client, so nothing could be re-judged.
 *  - 'diffs-unrecoverable'    — 'diffs unrecoverable': outcome-linked
 *                                traces exist but every candidate
 *                                proposal lacked a recoverable diff.
 *  - 'authority-unrecoverable'— 'authority missing or
 *                                unrecoverable': qualified merged
 *                                outcomes whose proposal authority
 *                                could not be recovered.
 *  - 'replay-error'           — 'unexpected error': the replay's
 *                                catch-all fired (it never throws by
 *                                contract, so this note IS its error
 *                                channel).
 *  - 'source-withheld'        — 'calibration withheld': the proposal
 *                                source read degraded or incomplete,
 *                                so the pass persisted NOTHING — the
 *                                case the report feed is structurally
 *                                blind to until staleness.
 *  - 'pass-error'             — the replay THREW before reporting (a
 *                                contract violation —
 *                                runCounterfactualReplay is contracted
 *                                never to throw,
 *                                so this row means the contract broke
 *                                or the module failed to load):
 *                                appendCounterfactualPassError, state
 *                                'error', detail is the bounded error
 *                                text. The report's own 'unexpected
 *                                error' note stays 'replay-error' —
 *                                a reported failure, not a thrown one.
 *
 * Quiet notes emit no signal: 'no judged proposals with a recorded
 * outcome found', 'sample cap <= 0' and the skipped-trace count are
 * designed absences or informational tallies on an otherwise healthy
 * report.
 *
 * Honesty rules: the row records only what the pass reported —
 * signals derive from the report's own notes, and detail prints the
 * measured tallies verbatim (replayed/agreements/disagreements plus
 * the judge-engine and work-source cell counts and the note count; a
 * tally a partial report does not carry stays unprinted — unknown is
 * never a zero). No proposal id, engine name, work-source label or
 * note text ever reaches the journal: those are per-proposal or
 * free-text fields the persisted report already scrubs, and the pass
 * row is pass-level evidence only. The append is synchronous,
 * bounded and throws on fs failure; the daemon caller treats it as
 * best-effort so a journal problem never stalls the pass it records.
 */
import { appendFileSync, closeSync, constants as fsConstants, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import type { CounterfactualReport } from '../fleet/counterfactual.js';
import { scrubSecrets } from '../util/scrub.js';

/** Journal path relative to the runs dir: metrics/improve-counterfactual.jsonl. */
export const COUNTERFACTUAL_PASS_JOURNAL_RELATIVE = join('metrics', 'improve-counterfactual.jsonl');
/** Signal keys kept per row; the vocabulary is five report-note keys plus 'pass-error'. */
export const COUNTERFACTUAL_PASS_MAX_SIGNALS = 6;
/** Per-signal character bound; signal keys are module constants. */
const MAX_SIGNAL_CHARS = 96;
/** Detail bound after scrubbing — a compact tally line, never a payload. */
export const COUNTERFACTUAL_PASS_MAX_DETAIL_CHARS = 400;
/** Detail parts kept per row; the tally vocabulary is bounded by the report shape. */
const MAX_DETAIL_PARTS = 8;

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

/**
 * The runs dir pass journals live under: $ASHLR_RUNS_DIR when set and
 * non-empty (an empty value is unset, never a cwd-relative path), else
 * ~/.ashlr-runs — the same resolution the sibling feeds apply.
 */
export function counterfactualRunsDir(): string {
  const env = process.env['ASHLR_RUNS_DIR'];
  return env !== undefined && env !== '' ? env : join(homedir(), '.ashlr-runs');
}

/** Absolute journal path for a runs dir (default: counterfactualRunsDir()). */
export function counterfactualPassJournalPath(runsDir?: string): string {
  return join(runsDir ?? counterfactualRunsDir(), COUNTERFACTUAL_PASS_JOURNAL_RELATIVE);
}

/**
 * Classify one completed replay's notes into bounded adverse signals.
 * Substring matching mirrors the report feed's noteClass: the writer's
 * note strings are fixed contract text, and a note that only resembles
 * a failure class never signals. 'replay skipped:' marks an
 * interrupted pass — it is returned as the 'interrupted' sentinel so
 * the caller writes no row (the budget's own skip record is the
 * evidence).
 */
function classifyPass(report: CounterfactualReport): { interrupted: boolean; signals: string[] } {
  const notes = Array.isArray(report.notes) ? report.notes : [];
  if (notes.some((note) => typeof note === 'string' && note.startsWith('replay skipped:'))) {
    return { interrupted: true, signals: [] };
  }
  const signals: string[] = [];
  const has = (needle: string): boolean => notes.some((note) => typeof note === 'string' && note.includes(needle));
  if (has('no frontier judge client')) signals.push('judge-unavailable');
  if (has('diffs unrecoverable')) signals.push('diffs-unrecoverable');
  if (has('authority missing or unrecoverable')) signals.push('authority-unrecoverable');
  if (has('unexpected error')) signals.push('replay-error');
  if (has('calibration withheld')) signals.push('source-withheld');
  return { interrupted: false, signals: signals.slice(0, COUNTERFACTUAL_PASS_MAX_SIGNALS).map((s) => s.slice(0, MAX_SIGNAL_CHARS)) };
}

const isObj = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Compact recorded-tally suffix shared by every pass row's detail.
 * Every printed field is a value the pass actually measured: the
 * report's counters are real numbers on a completed pass, the cell
 * counts derive from the report's own maps, and the note count is the
 * notes array's length — a field a partial report does not carry
 * stays unprinted, unknown is never a zero. No per-proposal or
 * per-source identity ever reaches detail.
 */
function tallyDetail(report: CounterfactualReport): string {
  const judges = isObj(report.kappaByJudge) ? Object.keys(report.kappaByJudge).length : undefined;
  const sources = isObj(report.calibrationBySource) ? Object.keys(report.calibrationBySource).length : undefined;
  const parts: Array<readonly [string, number | undefined]> = [
    ['replayed', typeof report.replayed === 'number' ? report.replayed : undefined],
    ['agreements', typeof report.agreements === 'number' ? report.agreements : undefined],
    ['disagreements', typeof report.disagreements === 'number' ? report.disagreements : undefined],
    ['judges', judges],
    ['sources', sources],
    ['notes', Array.isArray(report.notes) ? report.notes.length : undefined],
  ];
  return parts
    .filter(([, value]) => value !== undefined)
    .slice(0, MAX_DETAIL_PARTS)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
}

/** One journaled pass row — the contract counterfactual-pass-backlog.ts validates. */
export interface CounterfactualPassJournalRow {
  v: 1;
  at: string;
  /** Pass outcome; 'degraded' marks a pass that recorded adverse signals, 'error' a pass that threw before reporting. */
  state: 'ok' | 'degraded' | 'error';
  /** Adverse signal keys; empty on a healthy or designed-quiet pass. */
  signals: string[];
  /** Scrubbed compact summary; '' when the pass carried no detail. */
  detail: string;
}

function appendCounterfactualRow(
  row: CounterfactualPassJournalRow,
  opts: { now?: Date; runsDir?: string; journalPath?: string },
): void {
  const path = opts.journalPath ?? counterfactualPassJournalPath(opts.runsDir);
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | NO_FOLLOW, 0o600);
  try {
    appendFileSync(fd, `${JSON.stringify(row)}\n`, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * Append one row for a completed counterfactual replay
 * (runCounterfactualReplay). Every completed pass journals a row —
 * healthy replays, designed-quiet empties and degraded returns
 * included, so the journal doubles as the pass's heartbeat and a
 * starved or failing calibration pipeline stops looking identical to
 * a healthy quiet window. A report whose only story is an interrupted
 * run ('replay skipped: ...') writes NO row: the ancillary budget's
 * own skip record already carries that evidence. `opts.now` stamps
 * the row; the report's own generatedAt is not re-read.
 */
export function appendCounterfactualPass(
  report: CounterfactualReport,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  // A non-report return is itself the contract violation — journal it
  // as pass-error rather than let classifyPass throw (the caller's
  // best-effort catch would swallow it into silence) or write a false
  // 'ok' heartbeat for a pass that measured nothing.
  if (report === null || typeof report !== 'object' || Array.isArray(report)) {
    appendCounterfactualPassError('counterfactual replay returned no report', opts);
    return;
  }
  const { interrupted, signals } = classifyPass(report);
  if (interrupted) return;
  const detail = scrubSecrets(tallyDetail(report));
  appendCounterfactualRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: signals.length === 0 ? 'ok' : 'degraded',
    signals,
    detail: detail === '' ? '' : detail.slice(0, COUNTERFACTUAL_PASS_MAX_DETAIL_CHARS),
  }, opts);
}

/**
 * Append one row for a pass that threw before reporting — the daemon
 * stage's catch path (a contract violation inside
 * runCounterfactualReplay, which is contracted never to throw, or a
 * module-load failure). `detail` is the caller's scrubbed error text;
 * the pass never measured anything, so the row carries no tallies —
 * unknown is never zeroed.
 */
export function appendCounterfactualPassError(
  detail: string,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  appendCounterfactualRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: 'error',
    signals: ['pass-error'],
    detail: scrubSecrets(detail).slice(0, COUNTERFACTUAL_PASS_MAX_DETAIL_CHARS),
  }, opts);
}
