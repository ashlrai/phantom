/**
 * judge-playbook-pass-journal.ts — per-pass journal of the daemon's
 * ACE judge playbook producer.
 *
 * The daemon's `judge-playbook-sync` off-tick job
 * (src/core/daemon/loop.ts) runs syncJudgePlaybookLessons
 * (src/core/fleet/judge-playbook-sync.ts) on the self-improvement
 * cadence — every twentieth maintenance tick while selfImprove is
 * armed, launched only while foundry.acePlaybook is enabled — which
 * folds the judge-trace ledger's qualified verdict↔outcome record
 * into durable 'judge' playbook lessons: the only scheduled producer
 * feeding the channel manager.ts renders into every judgeProposal
 * prompt under the same flag (addDelta('judge', ...) appeared only in
 * tests before it — the state the vision-playbook backlog feed
 * records as 'judge-starved'). Its result — {state, traces, engines,
 * resolved, lessons, written, curated} — was returned to the tick
 * wrapper and reduced to the ok/skipped/degraded verdict the tick
 * ledger keeps: a pass whose bounded trace read came back
 * untrustworthy ('degraded' — unsafe directory, unreadable or
 * conflicting day-file, invalid partition, a bound it could not prove
 * complete) wrote no lessons AND left judge-backlog reading the same
 * degraded source as empty, so both judge evidence feeds went blind
 * together while the phase recorded only a generic degraded bit — and
 * a pass that threw before reporting (a module load or deadline
 * failure inside the tick wrapper) left only the tick ledger's error
 * bit, while a reported 'error' carried no failure text at all (the
 * sync's catch discarded it).
 *
 * JudgePlaybookSyncResult now carries the bounded error text and this
 * journal records every completed pass: appendJudgePlaybookPass
 * writes one bounded {v:1, at, state, signals[], detail} row per pass
 * to <runsDir>/metrics/improve-judge-playbook-sync.jsonl — healthy
 * passes included, so the journal doubles as the pass's heartbeat —
 * and appendJudgePlaybookPassError journals a pass that threw before
 * reporting. judge-playbook-pass-backlog.ts folds the recurring
 * adverse signals into discoverBacklog.
 *
 * Signal vocabulary (classified here, once, against the sync's own
 * result fields — the only place that parses them):
 *  - 'pass-error'          — the pass reported state:'error' (the
 *                            bounded trace read, the fold or a writer
 *                            threw inside the sync — the bounded
 *                            result.error text rides detail) or threw
 *                            before reporting
 *                            (appendJudgePlaybookPassError): tallies
 *                            stay inside detail only — unknown,
 *                            never zeroed.
 *  - 'src-traces-degraded' — the pass reported state:'degraded': the
 *                            bounded readJudgeTracesDetailed read was
 *                            untrustworthy, so the fold wrote no
 *                            lessons this pass AND judge-backlog's
 *                            read of the same source yields nothing —
 *                            the judge evidence pipeline is dark on
 *                            both consumers at once, the same call the
 *                            sibling journals make for a primary
 *                            source that cannot be read.
 *
 * Designed absences emit NO signal: state:'disabled' (the acePlaybook
 * gate closed between the tick's launch check and the sync's fresh
 * config read — a transient race, not a failure), state:'missing' (no
 * judge-trace directory exists — recordJudgeTrace writes inside
 * judgeProposal for every recorded verdict and is NOT acePlaybook-
 * gated, so a missing ledger means no judged proposal has ever
 * completed on this install: a quiet fleet legitimately has none,
 * unlike jobs.jsonl which every dispatch writes — the same call the
 * sibling journals make for a channel that may legitimately have no
 * evidence yet), a 'read' pass whose tallies sit below the lesson
 * bars (the recurring-evidence bars are the mechanism working — one
 * unlucky verdict never becomes permanent judge guidance), and a
 * pass over a fleet with self-improvement off or acePlaybook off —
 * the job simply does not launch, which is expected silence, not
 * evidence. An aborted pass is never journaled: the daemon caller
 * returns before the append.
 *
 * Honesty rules: the row records only what the pass reported —
 * signals derive from the result's own fields, detail is the pass's
 * own tallies formatted compactly (scrubbed, bounded), and nothing is
 * inferred. Only state:'read' carries measured tallies: every other
 * state is the sync's zero-filled emptyResult, whose zeroes are
 * untrusted and never printed as measured — the detail line names the
 * state alone. The append is synchronous, bounded and throws on fs
 * failure; the daemon caller treats it as best-effort so a journal
 * problem never stalls the pass it records.
 */
import { appendFileSync, closeSync, constants as fsConstants, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { scrubSecrets } from '../util/scrub.js';
import type { JudgePlaybookSyncResult } from '../fleet/judge-playbook-sync.js';

/** Journal path relative to the runs dir: metrics/improve-judge-playbook-sync.jsonl. */
export const JUDGE_PLAYBOOK_PASS_JOURNAL_RELATIVE = join('metrics', 'improve-judge-playbook-sync.jsonl');
/** Signal keys kept per row; the vocabulary is bounded by the two pass-level keys. */
export const JUDGE_PLAYBOOK_PASS_MAX_SIGNALS = 4;
/** Per-signal character bound; signal keys are module constants. */
const MAX_SIGNAL_CHARS = 96;
/** Detail bound after scrubbing — a compact tally line, never a payload. */
export const JUDGE_PLAYBOOK_PASS_MAX_DETAIL_CHARS = 400;
/** Error text kept inside an error row's detail before the shared scrub/bound. */
const MAX_ERROR_DETAIL_CHARS = 200;

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

/**
 * The runs dir pass journals live under: $ASHLR_RUNS_DIR when set and
 * non-empty (an empty value is unset, never a cwd-relative path), else
 * ~/.ashlr-runs — the same resolution the sibling feeds apply.
 */
export function judgePlaybookRunsDir(): string {
  const env = process.env['ASHLR_RUNS_DIR'];
  return env !== undefined && env !== '' ? env : join(homedir(), '.ashlr-runs');
}

/** Absolute journal path for a runs dir (default: judgePlaybookRunsDir()). */
export function judgePlaybookPassJournalPath(runsDir?: string): string {
  return join(runsDir ?? judgePlaybookRunsDir(), JUDGE_PLAYBOOK_PASS_JOURNAL_RELATIVE);
}

/**
 * Classify one completed pass into bounded adverse signals. Pass-level
 * failure leads, then the trace-ledger cell — the only evidence source
 * the fold reads — so the same pass always yields the same row.
 */
function classifyPass(result: JudgePlaybookSyncResult): string[] {
  const signals: string[] = [];
  const seen = new Set<string>();
  const signal = (key: string): void => {
    if (signals.length >= JUDGE_PLAYBOOK_PASS_MAX_SIGNALS || seen.has(key)) return;
    seen.add(key);
    signals.push(key.slice(0, MAX_SIGNAL_CHARS));
  };
  if (result.state === 'error') {
    signal('pass-error');
  } else if (result.state === 'degraded') {
    // 'degraded' is the sync's collapse of every untrustworthy bounded
    // read — unsafe directory, unreadable or conflicting day-file,
    // invalid partition name, a file/row/byte bound it could not prove
    // complete. The fold writes no lessons from it, and judge-backlog
    // reads the same source degraded, so the signal names the dark
    // channel both consumers share.
    signal('src-traces-degraded');
  }
  return signals;
}

/**
 * Compact recorded-tally suffix shared by every pass row's detail.
 * Only 'read' measured anything — every other state is the sync's
 * zero-filled emptyResult, whose zeroes are untrusted and never print
 * as measured; the state name alone is the honest detail.
 */
function tallyDetail(result: JudgePlaybookSyncResult): string {
  if (result.state !== 'read') return `state=${result.state}`;
  const parts: Array<readonly [string, number | string | boolean]> = [
    ['state', result.state],
    ['traces', result.traces],
    ['engines', result.engines],
    ['resolved', result.resolved],
    ['lessons', result.lessons],
    ['written', result.written],
    ['curated', result.curated],
  ];
  return parts.map(([key, value]) => `${key}=${value}`).join(' ');
}

/** One journaled pass row — the contract judge-playbook-pass-backlog.ts validates. */
export interface JudgePlaybookPassJournalRow {
  v: 1;
  at: string;
  /** Pass outcome; 'error' marks a pass that reported or threw a failure. */
  state: 'ok' | 'degraded' | 'error';
  /** Adverse signal keys; empty on a fully healthy or designed-absence pass. */
  signals: string[];
  /** Scrubbed compact summary; '' when the pass carried no detail. */
  detail: string;
}

function stateFor(result: JudgePlaybookSyncResult, signals: readonly string[]): 'ok' | 'degraded' | 'error' {
  if (result.state === 'error') return 'error';
  return signals.length === 0 ? 'ok' : 'degraded';
}

function appendJudgePlaybookRow(
  row: JudgePlaybookPassJournalRow,
  opts: { now?: Date; runsDir?: string; journalPath?: string },
): void {
  const path = opts.journalPath ?? judgePlaybookPassJournalPath(opts.runsDir);
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | NO_FOLLOW, 0o600);
  try {
    appendFileSync(fd, `${JSON.stringify(row)}\n`, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * Append one row for a completed judge-playbook pass
 * (syncJudgePlaybookLessons). A pass over an acePlaybook-armed fleet
 * with a healthy complete trace read journals a clean heartbeat row —
 * the row records what the pass saw and a designed absence (the flag
 * closing mid-tick, a fleet that has never recorded a judge verdict)
 * is not adverse evidence.
 */
export function appendJudgePlaybookPass(
  result: JudgePlaybookSyncResult,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  const signals = classifyPass(result);
  // A reported 'error' measured nothing trustworthy — the bounded
  // error text the sync carried is the detail, never the zeroed
  // tallies.
  const detail = result.state === 'error'
    ? [`error=${(result.error ?? 'judge-playbook sync failed').slice(0, MAX_ERROR_DETAIL_CHARS)}`]
    : [tallyDetail(result)];
  appendJudgePlaybookRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: stateFor(result, signals),
    signals,
    detail: scrubSecrets(detail.filter((part) => part !== '').join('; ')).slice(0, JUDGE_PLAYBOOK_PASS_MAX_DETAIL_CHARS),
  }, opts);
}

/**
 * Append one row for a pass that threw before reporting — the daemon
 * job's catch path (a module load or deadline failure inside the tick
 * wrapper). `detail` is the caller's scrubbed error text; the pass
 * never measured anything, so the row carries no tallies — unknown is
 * never zeroed.
 */
export function appendJudgePlaybookPassError(
  detail: string,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  appendJudgePlaybookRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: 'error',
    signals: ['pass-error'],
    detail: scrubSecrets(detail).slice(0, JUDGE_PLAYBOOK_PASS_MAX_DETAIL_CHARS),
  }, opts);
}
