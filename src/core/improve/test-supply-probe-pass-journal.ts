/**
 * test-supply-probe-pass-journal.ts — per-pass journal of the daemon's
 * regression-test supply probe.
 *
 * The daemon's `test-supply-probe` off-tick job (src/core/daemon/loop.ts)
 * runs the supply gate's dry-run half on the self-improvement cadence —
 * every twentieth maintenance tick while selfImprove is armed — in a
 * child process: runTestSupplyProbe
 * (src/core/driver/test-supply-probe.ts) scans the fleet checkout through
 * the same inventoryTestCases `phm fleet test-supply --emit-*` uses,
 * reads router-queue.md through the gate's own 1 MiB contract and folds
 * both through the pure planTestSupply, reporting what the reviewed gate
 * WOULD mint without writing a queue line. The job self-throttles to one
 * scan per TEST_SUPPLY_PROBE_MIN_INTERVAL_MS against this journal's own
 * rows, so most cadence passes journal a 'fresh' heartbeat without
 * spawning the scan.
 *
 * Before this journal the probe's whole result — scan tallies, plan
 * tallies, queue read state — was printed to the tick wrapper and
 * dropped except for the ok/skipped/degraded verdict, and a probe that
 * threw left only the tick ledger's error bit. appendTestSupplyProbePass
 * now writes one bounded {v:1, at, state, scanned, signals[], detail,
 * supply?} row per completed pass to
 * <runsDir>/metrics/improve-test-supply-probe.jsonl — healthy, fresh and
 * designed-absence rows included, so the journal doubles as the pass's
 * heartbeat AND the throttle's memory — and appendTestSupplyProbePassError
 * journals a pass that threw before reporting.
 * test-supply-probe-pass-backlog.ts folds the recurring adverse signals
 * into discoverBacklog; test-supply-backlog.ts reads the newest supply
 * block to quote measured evidence in the starvation item.
 *
 * Signal vocabulary (classified here, once, against the result's own
 * fields — the only place that parses them):
 *  - 'pass-error'                    — the pass reported state:'error'
 *                                      (bounded result.error rides
 *                                      detail) or threw before
 *                                      reporting (appendTestSupplyProbePassError).
 *  - 'src-queue-<state>'             — the scan landed but the queue
 *                                      read refused: 'missing' |
 *                                      'unreadable' | 'not-file' |
 *                                      'too-large'. The plan — the
 *                                      probe's whole point — could not
 *                                      run, so the supply measurement
 *                                      is dark even though the checkout
 *                                      scan succeeded.
 *  - 'scan-truncated'                — the inventory hit its file or
 *                                      byte budget: the plan ran on
 *                                      partial coverage, so its tallies
 *                                      are a lower bound, not the
 *                                      checkout's full supply.
 *  - 'src-candidates-<state>'        — the agent-derived candidates
 *                                      journal (metrics/test-supply-
 *                                      candidates.jsonl) refused the
 *                                      bounded read: 'unreadable' |
 *                                      'not-file' | 'too-large'. Agent
 *                                      supply the probe cannot see
 *                                      makes every plan tally a
 *                                      todo-only lower bound. 'absent'
 *                                      is designed — most installs
 *                                      have no agent-derived supply.
 *  - 'apply-busy'                    — an apply-armed pass found the
 *                                      shared research-digest queue
 *                                      lock held by another writer, so
 *                                      it persisted nothing.
 *  - 'apply-failed'                  — an apply-armed pass threw while
 *                                      persisting the minted lines
 *                                      (queue vanished or unwritable
 *                                      mid-pass, plan or write error).
 *
 * Designed absences emit NO signal: state:'missing' (no fleet checkout
 * on this install — nothing to measure), state:'fresh' (the throttle —
 * a scan landed inside the interval, expected silence between daily
 * scans), and a clean 'probed' pass. The supply block carries counts
 * only — never titles, paths or queue text — so rows stay small and
 * safe to journal.
 *
 * Honesty rules: the row records only what the pass reported — signals
 * derive from the result's own fields, detail is the pass's own tallies
 * formatted compactly (scrubbed, bounded), and supply fields are
 * re-validated to non-negative safe integers before they persist, so a
 * malformed child result cannot journal invented counts. The append is
 * synchronous, bounded and throws on fs failure; the daemon caller
 * treats it as best-effort so a journal problem never stalls the pass
 * it records.
 */
import { appendFileSync, closeSync, constants as fsConstants, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';
import {
  type TestSupplyApplyState,
  type TestSupplyProbeQueueState,
  type TestSupplyProbeResult,
  type TestSupplyProbeSupply,
} from '../driver/test-supply-probe.js';

/** Journal path relative to the runs dir: metrics/improve-test-supply-probe.jsonl. */
export const TEST_SUPPLY_PROBE_PASS_JOURNAL_RELATIVE = join('metrics', 'improve-test-supply-probe.jsonl');
/** Signal keys kept per row; the vocabulary is bounded by the three classifiers. */
export const TEST_SUPPLY_PROBE_PASS_MAX_SIGNALS = 8;
/** Per-signal character bound; signal keys are module constants plus bounded state names. */
const MAX_SIGNAL_CHARS = 96;
/** Detail bound after scrubbing — a compact tally line, never a payload. */
export const TEST_SUPPLY_PROBE_PASS_MAX_DETAIL_CHARS = 400;
/** Tally parts kept per detail line — sized so every supplyDetail part survives. */
const MAX_DETAIL_PARTS = 24;
/** Error text kept inside an error row's detail before the shared scrub/bound. */
const MAX_ERROR_DETAIL_CHARS = 200;
/** Bounded tail read for the throttle's latest-scan lookup and every backlog fold. */
export const TEST_SUPPLY_PROBE_PASS_TAIL_BYTES = 512 * 1024;
/**
 * Minimum time between checkout scans — the daemon's cadence passes
 * (~every 100 minutes) self-throttle against this journal's newest
 * scanned row, so the ~7s synchronous parse runs about once a day while
 * every pass still journals a 'fresh' heartbeat. Lives here rather than
 * in the driver probe so the daemon parent never imports the driver
 * cluster: the probe itself runs only in the spawned child. Matches the
 * scorecard-snapshot precedent: daily resolution is enough for a supply
 * measurement without re-parsing the suite each cadence.
 */
export const TEST_SUPPLY_PROBE_MIN_INTERVAL_MS = 24 * 60 * 60 * 1000;

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

const QUEUE_STATES: ReadonlySet<string> = new Set(['read', 'missing', 'unreadable', 'not-file', 'too-large']);
/** Queue states that signal on a landed scan — 'read' is the only clean verdict. */
const ADVERSE_QUEUE_STATES: ReadonlySet<string> = new Set(['missing', 'unreadable', 'not-file', 'too-large']);

/** Candidates-journal read states the writer's supply block may carry. */
const CANDIDATES_STATES: ReadonlySet<string> = new Set(['absent', 'read', 'unreadable', 'not-file', 'too-large']);
/** Journal states that signal on a landed scan — 'absent' and 'read' are clean. */
const ADVERSE_CANDIDATES_STATES: ReadonlySet<string> = new Set(['unreadable', 'not-file', 'too-large']);

/** Apply-half outcomes the writer's supply block may carry (armed passes only). */
const APPLY_STATES: ReadonlySet<string> = new Set(['applied', 'empty', 'busy', 'failed']);
/** Apply outcomes that signal on an armed pass — 'applied' and 'empty' are clean. */
const ADVERSE_APPLY_STATES: ReadonlySet<string> = new Set(['busy', 'failed']);

/**
 * The runs dir pass journals live under: $ASHLR_RUNS_DIR when set and
 * non-empty (an empty value is unset, never a cwd-relative path), else
 * ~/.ashlr-runs — the same resolution the sibling feeds apply.
 */
export function testSupplyProbeRunsDir(): string {
  const env = process.env['ASHLR_RUNS_DIR'];
  return env !== undefined && env !== '' ? env : join(homedir(), '.ashlr-runs');
}

/** Absolute journal path for a runs dir (default: testSupplyProbeRunsDir()). */
export function testSupplyProbePassJournalPath(runsDir?: string): string {
  return join(runsDir ?? testSupplyProbeRunsDir(), TEST_SUPPLY_PROBE_PASS_JOURNAL_RELATIVE);
}

// ---------------------------------------------------------------------------
// Supply block — the measured tallies a scanned pass carries
// ---------------------------------------------------------------------------

const SUPPLY_COUNT_FIELDS = [
  'filesScanned', 'filesSkipped', 'cases', 'todos', 'todoFiles',
  'batches', 'withheldBelowMinimum', 'withheldAlreadyQueued',
  'droppedAlreadyKnown', 'droppedFileBusy', 'droppedInvalidInput', 'queueIds',
  'journalCandidates', 'journalIgnored',
  'journalDroppedAlreadyKnown', 'journalDroppedInvalidInput', 'journalDroppedFileBusy',
  'applied',
] as const;

function countField(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * Structural validation of one supply block against the writer's
 * contract: the five scan tallies and two truncation flags are required,
 * queueState is a known verdict, and the seven plan tallies are optional
 * non-negative safe integers (absent when the queue was not read).
 * Returns a clean copy — never the caller's object — or null for a
 * malformed block so damaged evidence cannot masquerade as a measurement.
 */
export function projectTestSupplyProbeSupply(value: unknown): TestSupplyProbeSupply | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const filesScanned = countField(record, 'filesScanned');
  const filesSkipped = countField(record, 'filesSkipped');
  const cases = countField(record, 'cases');
  const todos = countField(record, 'todos');
  const todoFiles = countField(record, 'todoFiles');
  if (filesScanned === undefined || filesSkipped === undefined || cases === undefined
      || todos === undefined || todoFiles === undefined) return null;
  if (typeof record['truncatedFiles'] !== 'boolean' || typeof record['truncatedBytes'] !== 'boolean') return null;
  const queueState = record['queueState'];
  if (typeof queueState !== 'string' || !QUEUE_STATES.has(queueState)) return null;
  // journalState is optional (rows journaled before the field existed
  // lack it) but when present it must be a known verdict — a garbage
  // value means the block did not come from the writer's contract.
  const journalState = record['journalState'];
  if (journalState !== undefined
      && (typeof journalState !== 'string' || !CANDIDATES_STATES.has(journalState))) return null;
  // applyState is optional (unarmed passes and rows journaled before the
  // field existed lack it) but when present it must be a known outcome —
  // a garbage value means the block did not come from the writer's
  // contract. `applied` rides SUPPLY_COUNT_FIELDS as an optional count.
  const applyState = record['applyState'];
  if (applyState !== undefined
      && (typeof applyState !== 'string' || !APPLY_STATES.has(applyState))) return null;
  const supply: TestSupplyProbeSupply = {
    filesScanned,
    filesSkipped,
    cases,
    todos,
    todoFiles,
    truncatedFiles: record['truncatedFiles'],
    truncatedBytes: record['truncatedBytes'],
    queueState: queueState as TestSupplyProbeQueueState,
    ...(journalState !== undefined
      ? { journalState: journalState as TestSupplyProbeSupply['journalState'] }
      : {}),
    ...(applyState !== undefined
      ? { applyState: applyState as TestSupplyApplyState }
      : {}),
  };
  const extras: Record<string, number> = {};
  for (const key of SUPPLY_COUNT_FIELDS.slice(5)) {
    const count = countField(record, key);
    if (count !== undefined) extras[key] = count;
  }
  return Object.assign(supply, extras);
}

// ---------------------------------------------------------------------------
// Row contract — one persisted pass row
// ---------------------------------------------------------------------------

/** One journaled pass row — the contract test-supply-probe-pass-backlog.ts validates. */
export interface TestSupplyProbePassJournalRow {
  v: 1;
  at: string;
  /** Pass outcome; 'error' marks a pass that reported or threw a failure. */
  state: 'ok' | 'degraded' | 'error';
  /** Whether the checkout scan ran this pass (supply present iff true). */
  scanned: boolean;
  /** Adverse signal keys; empty on a fully healthy or designed-absence pass. */
  signals: string[];
  /** Scrubbed compact summary; '' when the pass carried no detail. */
  detail: string;
  /** The measured tallies — present only on scanned passes, counts only. */
  supply?: TestSupplyProbeSupply;
}

/**
 * Classify one completed pass into bounded adverse signals. Pass-level
 * failure leads; then the queue cell (only meaningful once the scan
 * landed — a 'missing'/'fresh'/'error' pass carries no supply to judge);
 * then the truncation verdict last.
 */
function classifyPass(result: TestSupplyProbeResult): string[] {
  const signals: string[] = [];
  const seen = new Set<string>();
  const signal = (key: string): void => {
    if (signals.length >= TEST_SUPPLY_PROBE_PASS_MAX_SIGNALS || seen.has(key)) return;
    seen.add(key);
    signals.push(key.slice(0, MAX_SIGNAL_CHARS));
  };
  if (result.state === 'error') {
    signal('pass-error');
    return signals;
  }
  const supply = result.supply;
  if (supply !== null) {
    if (ADVERSE_QUEUE_STATES.has(supply.queueState)) signal(`src-queue-${supply.queueState}`);
    if (supply.journalState !== undefined && ADVERSE_CANDIDATES_STATES.has(supply.journalState)) {
      signal(`src-candidates-${supply.journalState}`);
    }
    if (supply.applyState !== undefined && ADVERSE_APPLY_STATES.has(supply.applyState)) {
      signal(`apply-${supply.applyState}`);
    }
    if (supply.truncatedFiles || supply.truncatedBytes) signal('scan-truncated');
  }
  return signals;
}

/** Compact recorded-tally suffix shared by every scanned pass row's detail. */
function supplyDetail(supply: TestSupplyProbeSupply): string {
  const parts: Array<readonly [string, number | string | boolean | undefined]> = [
    ['files', supply.filesScanned],
    ['skip', supply.filesSkipped],
    ['cases', supply.cases],
    ['todos', supply.todos],
    ['todoFiles', supply.todoFiles],
    ['queue', supply.queueState],
    ['batches', supply.batches],
    ['wMin', supply.withheldBelowMinimum],
    ['wQueued', supply.withheldAlreadyQueued],
    ['dKnown', supply.droppedAlreadyKnown],
    ['dBusy', supply.droppedFileBusy],
    ['dInv', supply.droppedInvalidInput],
    ['qIds', supply.queueIds],
    ['jState', supply.journalState],
    ['jCand', supply.journalCandidates],
    ['jIgn', supply.journalIgnored],
    ['jDKnown', supply.journalDroppedAlreadyKnown],
    ['jDInv', supply.journalDroppedInvalidInput],
    ['jDBusy', supply.journalDroppedFileBusy],
    ['aState', supply.applyState],
    ['applied', supply.applied],
    ['tFiles', supply.truncatedFiles ? 1 : 0],
    ['tBytes', supply.truncatedBytes ? 1 : 0],
  ];
  return parts
    .filter(([, value]) => value !== undefined)
    .slice(0, MAX_DETAIL_PARTS)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
}

function detailFor(result: TestSupplyProbeResult): string {
  if (result.state === 'error') {
    return `error=${(result.error ?? 'test-supply probe failed').slice(0, MAX_ERROR_DETAIL_CHARS)}`;
  }
  if (result.supply !== null) return supplyDetail(result.supply);
  return result.state === 'missing' ? 'checkout-missing' : result.state;
}

function stateFor(result: TestSupplyProbeResult, signals: readonly string[]): 'ok' | 'degraded' | 'error' {
  if (result.state === 'error') return 'error';
  return signals.length === 0 ? 'ok' : 'degraded';
}

function appendTestSupplyProbeRow(
  row: TestSupplyProbePassJournalRow,
  opts: { now?: Date; runsDir?: string; journalPath?: string },
): void {
  const path = opts.journalPath ?? testSupplyProbePassJournalPath(opts.runsDir);
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | NO_FOLLOW, 0o600);
  try {
    appendFileSync(fd, `${JSON.stringify(row)}\n`, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * Append one row for a completed probe pass. A pass over an install with
 * the fleet checkout present and a readable queue journals a clean
 * heartbeat row carrying the measured supply block — the row records
 * what the pass saw and a designed absence ('fresh' throttle, 'missing'
 * checkout) is not adverse evidence.
 */
export function appendTestSupplyProbePass(
  result: TestSupplyProbeResult,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  const signals = classifyPass(result);
  const supply = projectTestSupplyProbeSupply(result.supply);
  const row: TestSupplyProbePassJournalRow = {
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: stateFor(result, signals),
    scanned: supply !== null,
    signals,
    detail: scrubSecrets(detailFor(result)).slice(0, TEST_SUPPLY_PROBE_PASS_MAX_DETAIL_CHARS),
    ...(supply !== null ? { supply } : {}),
  };
  appendTestSupplyProbeRow(row, opts);
}

/**
 * Append one row for a pass that threw before reporting — the daemon
 * job's catch path (a spawn failure, an unparseable child result, a
 * module load or deadline failure inside the tick wrapper). `detail` is
 * the caller's error text; the pass never measured anything, so the row
 * carries no tallies — unknown is never zeroed.
 */
export function appendTestSupplyProbePassError(
  detail: string,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  appendTestSupplyProbeRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: 'error',
    scanned: false,
    signals: ['pass-error'],
    detail: scrubSecrets(detail).slice(0, TEST_SUPPLY_PROBE_PASS_MAX_DETAIL_CHARS),
  }, opts);
}

/** The newest journaled pass that actually scanned, with its validated supply block. */
async function latestScannedPass(
  journalPath?: string,
  opts: { runsDir?: string } = {},
): Promise<{ at: string; atMs: number; supply: TestSupplyProbeSupply } | null> {
  const path = journalPath ?? testSupplyProbePassJournalPath(opts.runsDir);
  const tail = await readLedgerTail(path, TEST_SUPPLY_PROBE_PASS_TAIL_BYTES);
  if (tail.state !== 'read') return null;
  let newest: { at: string; atMs: number; supply: TestSupplyProbeSupply } | null = null;
  for (const line of tail.text.split('\n')) {
    if (!line.includes('"supply"')) continue;
    let parsed: unknown;
    try { parsed = JSON.parse(line); } catch { continue; }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue;
    const row = parsed as Record<string, unknown>;
    if (row['v'] !== 1 || typeof row['at'] !== 'string') continue;
    const supply = projectTestSupplyProbeSupply(row['supply']);
    if (supply === null) continue;
    const atMs = Date.parse(row['at']);
    if (!Number.isFinite(atMs)) continue;
    if (newest === null || atMs > newest.atMs) newest = { at: row['at'], atMs, supply };
  }
  return newest;
}

/**
 * The throttle's memory: the newest journaled pass that actually scanned
 * (a row carrying a validated supply block), as epoch ms — or null when
 * the journal is absent, unreadable or holds no scanned row yet. The
 * daemon job compares this against its minimum interval to decide
 * whether this cadence pass spawns the scan or journals 'fresh'.
 */
export async function latestTestSupplyProbeScanMs(
  journalPath?: string,
  opts: { runsDir?: string } = {},
): Promise<number | null> {
  return (await latestScannedPass(journalPath, opts))?.atMs ?? null;
}

/**
 * The newest measured supply block the probe journaled — the starvation
 * feed's evidence upgrade: instead of "the gate was never run", the
 * item can quote the scheduled probe's own last reading (files scanned,
 * cases found, todo candidates, the plan's tallies, the queue read
 * state). Returns null when no scanned row exists; callers treat that
 * as unknown, never zero.
 */
export async function latestTestSupplyProbeSupply(
  journalPath?: string,
  opts: { runsDir?: string } = {},
): Promise<{ at: string; supply: TestSupplyProbeSupply } | null> {
  const pass = await latestScannedPass(journalPath, opts);
  return pass === null ? null : { at: pass.at, supply: pass.supply };
}
