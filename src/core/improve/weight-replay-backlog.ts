/**
 * weight-replay-sync journal → self-improvement backlog items.
 *
 * `phm fleet router-weights` (src/cli/fleet-router-weights.ts over
 * src/core/router/weight-proposals.ts) computes advisory per-
 * (work_class, lane) weight proposals from the bounded jobs-ledger
 * outcome fold, and the daemon's `weight-replay-sync` off-tick job
 * (src/core/router/weight-replay-sync.ts, launched every twentieth
 * tick inside the foundry.selfImprove block of runReflectionMaintenance
 * in src/core/daemon/loop.ts — resident non-dry-run ticks only) folds
 * the same outcome read into a router-eval.v1 dataset, replays the
 * learned weight table, the recorded tune-weights journal table and
 * the complete builtin policy suite (logged, strict-pool, cheapest,
 * hold-all) through evaluateRouterPolicy, and
 * appends one `router.weight-replay.v1` row to
 * `<runs>/metrics/router-weight-replay.jsonl`, deduplicated by an
 * evidence_sha content hash. `phm fleet router-weights` surfaces the
 * newest row as `latest_replay`.
 *
 * Until now the journal's only reader was that advisory CLI report —
 * a human had to run it and read it, so the counterfactual verdict
 * never became work. And the verdict carries a structural gap worth
 * naming: live folds never emit counterfactual `arms`
 * (src/core/eval/router-dataset.ts), so resolveOne
 * (src/core/eval/router-eval.ts) resolves every decision the learned
 * table changes as 'unobserved' — the merge-rate, cost, token and
 * wall-time metric reports cover only the decisions the table left
 * alone (plus any frozen counterfactuals, of which live evidence has
 * none). The comparison is in-sample by construction — the weights
 * were computed from the same window they are scored on — an upper
 * bound on fit, never held-out proof.
 *
 * weightReplayBacklogItems carries the journal into discoverBacklog:
 *
 *  - divergence-unverifiable (ungated — recorded evidence, not
 *    pipeline health): the newest in-window row shows the learned
 *    table rerouting at least WEIGHT_REPLAY_MIN_DIVERGENT recorded
 *    decisions, all of them 'unobserved', covering at least
 *    WEIGHT_REPLAY_MIN_DIVERGENT_SHARE of the folded dataset, over a
 *    non-neutral weight table. One newest row is the whole verdict —
 *    each row already replays the full dataset — so no recurrence bar
 *    applies; the prompt quotes how many retained in-window rows
 *    cross the same bar as context.
 *  - control-breach (ungated — recorded evidence, not pipeline
 *    health): the newest in-window row's hold-all slice — the eval
 *    harness's designed negative control, which holds every decision
 *    and must therefore observe nothing — reports a nonzero observed
 *    count. That is the integrity tripwire weight-replay-sync.ts
 *    documents: an observed hold-all outcome means
 *    evaluateRouterPolicy's change detection or the HOLD_ALL policy
 *    itself broke, and every other slice's verdicts on that row are
 *    suspect. Rows predating the builtin-suite fields carry no
 *    hold-all slice and never emit; a null or absent slice stays
 *    unknown, never a guessed breach.
 *  - baseline-drift (ungated — recorded evidence, not pipeline
 *    health): the newest in-window row's logged slice — the
 *    recorded-choice baseline every other slice's verdict is read
 *    against — reports a nonzero changed, unobserved or rejected
 *    count. Those fields are designed zeros: loggedPolicy replays
 *    each job's recorded chosen arm verbatim, an unchanged decision
 *    resolves recorded/held/pending and never reaches the
 *    counterfactual arms lookup, and a parsed dataset already
 *    guarantees chosen sits inside candidates — so a nonzero means
 *    the replay machinery drifted (duplicate dataset ids collapsing
 *    the chosen map, decide() reading a field it must not,
 *    slimPolicy mislabeling a sibling slice, resolveOne's change
 *    detection) and every sibling slice's verdict on the row is
 *    suspect — the positive mirror of the hold-all tripwire. logged
 *    is a required slice, so an absent one never reaches this fold;
 *    null coverage fields stay unknown and never fire.
 *  - pipeline health (foundry.selfImprove === true only): an
 *    unreadable or non-file journal (the sync's dedup read gets the
 *    same state and returns 'ledger-blocked', so nothing has appended
 *    since), an armed fleet whose jobs ledger reads but which has no
 *    replay row at all, a journal whose retained lines all fail
 *    parseWeightReplayRow, and a newest row stamped beyond the
 *    one-minute future-skew ceiling each emit one item.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through the same bounded
 *    newest-bytes tail the sync's dedup and the report share
 *    (WEIGHT_REPLAY_TAIL_BYTES); the jobs-ledger probe for the
 *    missing-row cell is a small bounded tail read — state only, no
 *    fold. Nothing is written and no network is touched. A missing,
 *    unreadable or non-file journal is a state, never a throw.
 *  - Rows are evidence, not a journal stream to tally: parseWeightReplayRow
 *    is the same validator the report's reader applies; lines failing
 *    JSON.parse or row validation count as invalid and are named, row
 *    fields the validator does not check (proposals, ledger, sources)
 *    are read tolerantly — absent stays absent, never a guessed zero.
 *    Cell folding uses only rows stamped inside WEIGHT_REPLAY_WINDOW_MS
 *    of the clock with the one-minute future-skew ceiling; older rows
 *    are stale evidence and future-dated ones are corrupt. A truncated
 *    tail and a hit line cap are stated as recorded floors.
 *  - Materiality is the feed's own bar: the divergence cell emits only
 *    at the count-and-share floors above — below them the reroute
 *    count is inside the fold's noise and not worth a session.
 *  - Fleet machinery only: the journal describes this install's
 *    routing machinery and carries no repo column, so items emit only
 *    when the backlog target's repository name is 'phantom' — the same
 *    last-segment rule the sibling fleet-evidence sources apply.
 *  - Dedup is downstream: every cell's id is fixed
 *    (`weight-replay-<kind>`), so a refresh re-asserts the same item
 *    while the state holds and a recovered journal or a
 *    sub-bar divergence simply stops re-adding.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import { loadConfigReadOnly } from '../config.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { formatEvalMinutes, formatEvalPct, formatEvalUsd, type MetricReport } from '../eval/router-eval.js';
import { readLedgerTail, ROUTER_OUTCOME_LEDGER_RELATIVE, type LedgerTailRead } from '../router/outcomes.js';
import {
  parseWeightReplayRow,
  WEIGHT_REPLAY_JOURNAL_RELATIVE,
  WEIGHT_REPLAY_TAIL_BYTES,
  type WeightReplayPolicySlice,
  type WeightReplayRow,
} from '../router/weight-replay-sync.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; cells are per machinery state plus one fleet verdict. */
export const WEIGHT_REPLAY_BACKLOG_MAX_ITEMS = 6;
const WEIGHT_REPLAY_ITEM_HARD_MAX = 25;
/**
 * Evidence window on each row's `at`, the sibling feeds' seven-day
 * convention. The sync appends at most one row per pass and dedups by
 * content, so a live fleet's job churn lands a fresh row every
 * twentieth tick; a dormant fleet's newest row simply ages out —
 * stale evidence, not a defect (dedup means no appends is expected
 * when nothing changed).
 */
export const WEIGHT_REPLAY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Future-skew ceiling on a row's `at`, the sibling feeds' one-minute
 * tolerance for same-host clock drift: a row stamped further ahead
 * than the evaluation time is corrupt evidence.
 */
export const WEIGHT_REPLAY_FUTURE_SKEW_MS = 60_000;
/**
 * Unobserved changed decisions the divergence cell needs before the
 * reroute count means anything — the sibling feeds' >=8 materiality
 * bar for fleet-level counts.
 */
export const WEIGHT_REPLAY_MIN_DIVERGENT = 8;
/**
 * Share of the folded dataset those unverifiable reroutes must cover —
 * on a large fleet eight flips can be noise, so the count bar alone is
 * not enough.
 */
export const WEIGHT_REPLAY_MIN_DIVERGENT_SHARE = 0.02;
/** Journal lines one call may parse, newest kept; the byte tail already bounds the file. */
const WEIGHT_REPLAY_MAX_SCAN_LINES = 4096;
/**
 * Byte bound for the jobs-ledger state probe behind the missing-row
 * cell — the sync's own read is the heavy bounded fold; the tail state
 * is identical at any bound, so a small read answers "did the outcome
 * fold have evidence" without paying for it.
 */
const JOBS_STATE_PROBE_BYTES = 64 * 1024;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Weight-table entries quoted in the divergence prompt, newest-neutrality order preserved. */
const MAX_TABLE_EXAMPLES = 3;
/** The fleet's own repository label: replay evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';

export interface WeightReplayItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/router-weight-replay.jsonl; $ASHLR_RUNS_DIR wins when absolute, else ~/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Evidence window in ms (default WEIGHT_REPLAY_WINDOW_MS). */
  windowMs?: number;
  /** Most items one call emits (default WEIGHT_REPLAY_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window and skew checks, ms epoch (default: now). */
  now?: number;
  /** Journal tail read override (tests); defaults to the bounded readLedgerTail on the journal path. */
  journalRead?: () => Promise<LedgerTailRead>;
  /** foundry.selfImprove override (tests); defaults to the standing config read. */
  selfImprove?: boolean;
}

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;

const num = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

/** Report-recorded strings are untrusted text; flatten, scrub and cap before use. */
function fieldText(value: unknown, max = 96): string {
  if (typeof value !== 'string') return '';
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

// ---------------------------------------------------------------------------
// Journal read — the same bounded tail the sync's dedup and the report share
// ---------------------------------------------------------------------------

interface ReplayScan {
  /** Tail read state; 'read' carries the parsed rows. */
  state: LedgerTailRead['state'];
  /** True when the retained byte tail dropped older bytes — row counts are then a floor. */
  truncated: boolean;
  /** Valid rows in file (append) order within the retained tail. */
  rows: WeightReplayRow[];
  /** Non-blank retained lines that failed JSON.parse or row validation. */
  invalidLines: number;
  /** True when the line cap dropped older lines — row counts are then a floor. */
  lineCapHit: boolean;
}

function scanJournalTail(read: LedgerTailRead): ReplayScan {
  if (read.state !== 'read') {
    return { state: read.state, truncated: false, rows: [], invalidLines: 0, lineCapHit: false };
  }
  const lines = read.text.split('\n');
  const lineCapHit = lines.length > WEIGHT_REPLAY_MAX_SCAN_LINES;
  const examined = lineCapHit ? lines.slice(-WEIGHT_REPLAY_MAX_SCAN_LINES) : lines;
  const rows: WeightReplayRow[] = [];
  let invalidLines = 0;
  for (const line of examined) {
    if (!line.trim()) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      invalidLines += 1;
      continue;
    }
    const row = parseWeightReplayRow(value);
    if (row === null) {
      invalidLines += 1;
      continue;
    }
    rows.push(row);
  }
  return { state: 'read', truncated: read.truncated, rows, invalidLines, lineCapHit };
}

// ---------------------------------------------------------------------------
// Tolerant row reads — parseWeightReplayRow validates schema/at/sha/dataset/
// policies but not proposals, ledger, sources or coverage field types
// ---------------------------------------------------------------------------

interface CoverageReading {
  jobs: number | null;
  changed: number | null;
  rejected: number | null;
  observed: number | null;
  unobserved: number | null;
  held: number | null;
  pending: number | null;
  resolved: number | null;
}

function coverageOf(slice: WeightReplayPolicySlice | undefined): CoverageReading {
  const cov = asRecord(slice?.coverage);
  return {
    jobs: num(cov?.['jobs']),
    changed: num(cov?.['changed']),
    rejected: num(cov?.['rejected']),
    observed: num(cov?.['observed']),
    unobserved: num(cov?.['unobserved']),
    held: num(cov?.['held']),
    pending: num(cov?.['pending']),
    resolved: num(cov?.['resolved']),
  };
}

interface TableEntryReading {
  workClass: string;
  lane: string;
  weight: number;
}

/** Weight-table rows the replay actually scored; entries failing shape checks are skipped, never guessed. */
function weightTableOf(row: WeightReplayRow): TableEntryReading[] {
  const raw = row as unknown as Record<string, unknown>;
  const proposals = asRecord(raw['proposals']);
  const table = proposals?.['weight_table'];
  if (!Array.isArray(table)) return [];
  const out: TableEntryReading[] = [];
  for (const entry of table) {
    const e = asRecord(entry);
    const weight = num(e?.['weight']);
    if (e === undefined || weight === null) continue;
    out.push({
      workClass: fieldText(e['work_class'], 48),
      lane: fieldText(e['lane'], 48),
      weight,
    });
  }
  return out;
}

/** True only when the replayed table provably prefers some pair off neutral — an absent or all-0.5 table cannot explain divergence. */
function tableIsNonNeutral(table: readonly TableEntryReading[]): boolean {
  return table.length > 0 && table.some((e) => e.weight !== 0.5);
}

/** The divergence bar, shared by the cell check and the in-window context count. */
function crossesDivergenceBar(row: WeightReplayRow): boolean {
  const cov = coverageOf(row.policies.weights);
  if (cov.jobs === null || cov.jobs <= 0) return false;
  if (cov.unobserved === null || cov.unobserved < WEIGHT_REPLAY_MIN_DIVERGENT) return false;
  if (cov.unobserved / cov.jobs < WEIGHT_REPLAY_MIN_DIVERGENT_SHARE) return false;
  return tableIsNonNeutral(weightTableOf(row));
}

// ---------------------------------------------------------------------------
// Prompt evidence text
// ---------------------------------------------------------------------------

function metricText(metric: MetricReport | undefined, fmt: (n: number) => string): string {
  if (metric === undefined) return 'unknown';
  const value = num(metric.value);
  if (value === null) return 'unknown';
  const n = num(metric.n);
  return `${fmt(value)}${n !== null ? `(n=${Math.round(n)})` : ''}`;
}

const fmtRate = (n: number): string => formatEvalPct(n);
const fmtUsd = (n: number): string => formatEvalUsd(n);
const fmtTokens = (n: number): string => Math.round(n).toLocaleString('en-US');
const fmtWall = (n: number): string => formatEvalMinutes(n);

function policyMetricsText(slice: WeightReplayPolicySlice | undefined): string {
  if (slice === undefined) return 'unknown';
  return [
    `mergeRate ${metricText(slice.mergeRate, fmtRate)}`,
    `cost/merge ${metricText(slice.costPerMergedPrUsd, fmtUsd)}`,
    `tokens/merge ${metricText(slice.tokensPerMergedPr, fmtTokens)}`,
    `wall ${metricText(slice.wallTimeMsMean, fmtWall)}`,
  ].join(', ');
}

/** Degraded side-ledger joins the row recorded — states other than read/healthy, plus truncated sources. */
function joinHealthText(row: WeightReplayRow): string {
  const raw = row as unknown as Record<string, unknown>;
  const parts: string[] = [];
  const sources = asRecord(raw['sources']);
  if (sources !== undefined) {
    const degraded = Object.entries(sources)
      .filter(([, state]) => typeof state === 'string' && state !== 'read' && state !== 'healthy')
      .map(([name, state]) => `${name}=${String(state)}`)
      .slice(0, 8);
    if (degraded.length > 0) parts.push(`degraded joins: ${degraded.join(', ')}`);
  }
  const truncated = raw['truncated_sources'];
  if (Array.isArray(truncated)) {
    const names = truncated.filter((t): t is string => typeof t === 'string').slice(0, 8);
    if (names.length > 0) parts.push(`truncated sources: ${names.join(', ')}`);
  }
  const ledger = asRecord(raw['ledger']);
  if (ledger !== undefined) {
    const state = fieldText(ledger['state'], 24);
    const cut = ledger['truncated'] === true ? ', truncated tail' : '';
    if (state !== '') parts.push(`jobs ledger ${state}${cut}`);
  }
  return parts.length === 0 ? '' : ` Join health: ${parts.join('; ')}.`;
}

const EVIDENCE = 'The evidence is <runs>/metrics/router-weight-replay.jsonl — one router.weight-replay.v1 row per changed evidence window, appended by syncWeightReplay (src/core/router/weight-replay-sync.ts) as the \'weight-replay-sync\' off-tick job every twentieth tick inside the foundry.selfImprove block of runReflectionMaintenance (src/core/daemon/loop.ts), resident non-dry-run ticks only. Each pass folds readRouterOutcomes (src/core/router/outcomes.ts) — the same bounded metrics/jobs.jsonl plus side-ledger projection `phm eval dataset` and `phm fleet router-weights` share — into a router-eval.v1 dataset, replays the learned weight table (proposeRouterWeights\'s proposed_weight map through weightsRouterPolicy), the recorded tune-weights journal table (the newest router.weights.v1 multipliers readTuneWeightTable folds, rescaled to eval weights) and the complete builtin policy suite — `logged` (the recorded-choice baseline), `strict-pool` (the counterfactual pool-faithful routing verdict), `cheapest` (the counterfactual cost-greedy verdict) and `hold-all` (the harness\'s negative control) — through evaluateRouterPolicy (src/core/eval/router-eval.ts), and dedups appends by evidence_sha. `phm fleet router-weights --json` surfaces the newest row as latest_replay; the rows are in-sample evidence — the weights were computed from the same window they are scored on, an upper bound on fit, never held-out proof.';

const NO_CHANGE = 'If the journal has since recorded a sub-bar or fully-observed verdict, the weight table was tightened or the weight consumer wired, the divergence traces to work-class misclassification or lane placement already fixed, or the only missing piece is owner-side (foundry.selfImprove deliberately off, a pinned ops revision, the KILL switch, host sleep) — report no-change and name the evidence.';

// ---------------------------------------------------------------------------
// Signals — one per emitted cell
// ---------------------------------------------------------------------------

type SignalKind =
  | 'journal-unreadable'
  | 'journal-missing'
  | 'journal-corrupt'
  | 'journal-future-dated'
  | 'divergence-unverifiable'
  | 'control-breach'
  | 'baseline-drift';

interface Signal {
  kind: SignalKind;
  title: string;
  prompt: string;
}

function journalPathText(runsDir: string): string {
  return join(runsDir, WEIGHT_REPLAY_JOURNAL_RELATIVE);
}

function journalUnreadableSignal(state: string, path: string): Signal {
  return {
    kind: 'journal-unreadable',
    title: `Weight-replay journal is ${state} — learned-weight replays cannot record`,
    prompt: [
      `foundry.selfImprove === true but the weight-replay journal at ${path} reads '${state}' — not a readable regular file.`,
      '',
      `syncWeightReplay (src/core/router/weight-replay-sync.ts) gates every append on a readable journal tail: readLedgerTail refuses final-component symlinks and non-files, and any state besides 'read'/'missing' returns 'ledger-blocked' — content-hash dedup is unverifiable, so no router.weight-replay.v1 row has appended since the journal broke, and \`phm fleet router-weights\`' latest_replay reads the same dead tail.`,
      '',
      'What is in scope: check the journal path under the runs dir (~/.ashlr-runs or $ASHLR_RUNS_DIR — metrics/router-weight-replay.jsonl) for permissions, ownership, a symlink, or a non-file squatter; the writer is appendLedgerLine (O_NOFOLLOW|O_APPEND, mode 0600). If the journal reads clean now — report no-change and name the evidence.',
      '',
      EVIDENCE,
      '',
      NO_CHANGE,
    ].join('\n'),
  };
}

function journalMissingSignal(path: string, jobsState: string, journalExistsEmpty: boolean): Signal {
  const existence = journalExistsEmpty
    ? `exists at ${path} but holds no parseable router.weight-replay.v1 row`
    : `does not exist at ${path}`;
  return {
    kind: 'journal-missing',
    title: 'Self-improvement is on but no weight-replay row has ever been recorded',
    prompt: [
      `foundry.selfImprove === true and the jobs ledger's bounded tail reads '${jobsState}', yet the weight-replay journal ${existence} — the weight-replay-sync off-tick job has never completed an append.`,
      '',
      `The daemon launches syncWeightReplay as the 'weight-replay-sync' off-tick job every twentieth tick inside the selfImprove block (src/core/daemon/loop.ts), only on resident non-dry-run ticks (offTickMaintenance). Each pass requires readRouterOutcomes state 'read' — anything else returns 'unavailable' — then builds the row and appends unless the newest row's evidence_sha already matches. A missing journal with a readable jobs ledger means either the daemon has not run (off, metered budget spent, proposalOnly/dry-run activation), every pass returned unavailable/error/skipped, or foundry.selfImprove only recently flipped on.`,
      '',
      'What is in scope: check the daemon\'s recent ticks and the off-tick phase log for weight-replay-sync (its 120s deadline is TICK_PHASE_WEIGHT_REPLAY_SYNC_MS in tick-phases.ts), whether foundry.selfImprove was only recently enabled, and whether the pass is dying before the append — the launcher discards the pass result, so syncWeightReplay\'s own state fields (ledgerState, journalState, appended) are the first thing to reproduce by calling it directly. If the fleet was intentionally dormant for the whole window or the flag just flipped — report no-change and name the evidence.',
      '',
      EVIDENCE,
      '',
      NO_CHANGE,
    ].join('\n'),
  };
}

function journalCorruptSignal(invalidLines: number, path: string): Signal {
  return {
    kind: 'journal-corrupt',
    title: `Weight-replay journal holds ${invalidLines} line(s) no reader validates and no valid row`,
    prompt: [
      `The weight-replay journal at ${path} reads as a regular file, but every one of its ${invalidLines} non-blank retained line(s) fails JSON.parse or parseWeightReplayRow — torn appends, hand edits, or rows written by a different or older contract.`,
      '',
      `appendLedgerLine writes each router.weight-replay.v1 row as one complete JSON line, so a parse failure means either a crash mid-append left a partial line, the file was written by something other than syncWeightReplay, or the row shape drifted from what parseWeightReplayRow (src/core/router/weight-replay-sync.ts) validates — schema, a parseable 'at', a non-empty evidence_sha, a sane dataset count/hash and the required policy slices (weights, logged; tune_weights, strict_pool, cheapest and hold_all validated when the row carries them) with their metric reports. While foundry.selfImprove === true the next changed-evidence pass appends a fresh valid row, but the corrupt prefix keeps failing validation for every reader — including the dedup scan, which only trusts the newest parseable row.`,
      '',
      'What is in scope: read the first failing line directly and compare its keys to the WeightReplayRow interface; check whether a torn write or foreign process touched the file (the runs dir is host-local state); check whether the writer\'s shape drifted from the validator in a recent change. If a fresh pass has already appended a valid row and the corrupt lines are old history — report no-change and name the evidence.',
      '',
      EVIDENCE,
      '',
      NO_CHANGE,
    ].join('\n'),
  };
}

function journalFutureDatedSignal(atIso: string): Signal {
  return {
    kind: 'journal-future-dated',
    title: 'Newest weight-replay row is stamped in the future — clock or writer corruption',
    prompt: [
      `The newest parseable router.weight-replay.v1 row in the weight-replay journal is stamped ${atIso} — beyond the one-minute future-skew ceiling — so its 'at' cannot be trusted as evidence time.`,
      '',
      `syncWeightReplay stamps each row's 'at' from its own clock at append time (new Date(nowMs).toISOString()), and this feed excludes future-dated rows from every cell fold — the newest in-window verdict may sit one row older. A row this far ahead means either the host clock jumped forward after the write, the file was synced from another machine whose clock disagrees, or the row was hand-edited.`,
      '',
      'What is in scope: check the host clock against real time, whether the journal was restored or synced from another machine, and whether the row\'s other fields still validate (they do — parseWeightReplayRow accepts any parseable timestamp). If the newest row now sits inside the skew ceiling — report no-change and name the evidence.',
      '',
      EVIDENCE,
      '',
      NO_CHANGE,
    ].join('\n'),
  };
}

function divergenceUnverifiableSignal(
  row: WeightReplayRow,
  ctx: { inWindowRows: number; inWindowCrossing: number; floors: string },
): Signal {
  const raw = row as unknown as Record<string, unknown>;
  const cov = coverageOf(row.policies.weights);
  const loggedCov = coverageOf(row.policies.logged);
  const table = weightTableOf(row);
  const nonNeutral = table.filter((e) => e.weight !== 0.5);
  const pct = cov.jobs !== null && cov.jobs > 0 && cov.changed !== null
    ? ` (${formatEvalPct(cov.changed / cov.jobs)} of the dataset)`
    : '';
  const examples = nonNeutral.slice(0, MAX_TABLE_EXAMPLES)
    .map((e) => `${e.workClass === '' ? '?' : e.workClass}/${e.lane === '' ? '?' : e.lane}=${e.weight}`)
    .join(', ');
  const proposals = asRecord(raw['proposals']);
  const pGroups = num(proposals?.['groups']);
  const pProposed = num(proposals?.['proposed']);
  const pRefused = num(proposals?.['refused']);
  const pKnown = num(proposals?.['known_outcomes']);
  const pUnknown = num(proposals?.['unknown_outcomes']);
  const pUnclassified = num(proposals?.['unclassified_outcomes']);
  const dataset = asRecord(raw['dataset']);
  const unattributed = num(dataset?.['unattributed']);
  const evidenceSha = fieldText(row.evidence_sha, 16);
  return {
    kind: 'divergence-unverifiable',
    title: `Learned router weights would reroute ${cov.unobserved ?? 'unknown'} recorded jobs — every reroute unobserved`,
    prompt: [
      `Phantom's learned router-weight table would reroute ${cov.unobserved ?? 'unknown'} of ${cov.jobs ?? 'unknown'} recorded jobs${pct} — and every one of those reroutes replays 'unobserved', so the fleet's counterfactual check cannot say whether the learned weights beat the logged baseline.`,
      '',
      `The newest in-window router.weight-replay.v1 row (at ${row.at}, evidence_sha ${evidenceSha}…) folded ${cov.jobs ?? 'unknown'} jobs and replayed its policy slices — the learned table, the recorded tune-weights journal table when the journal read, and the logged baseline — through evaluateRouterPolicy. Learned-table coverage: changed=${cov.changed ?? 'unknown'} unobserved=${cov.unobserved ?? 'unknown'} observed=${cov.observed ?? 'unknown'} resolved=${cov.resolved ?? 'unknown'} held=${cov.held ?? 'unknown'} pending=${cov.pending ?? 'unknown'} rejected=${cov.rejected ?? 'unknown'}. Logged-baseline coverage: changed=${loggedCov.changed ?? 'unknown'} unobserved=${loggedCov.unobserved ?? 'unknown'} observed=${loggedCov.observed ?? 'unknown'} resolved=${loggedCov.resolved ?? 'unknown'}.`,
      `Metric reports over each policy's observed subset — learned: ${policyMetricsText(row.policies.weights)}; logged: ${policyMetricsText(row.policies.logged)}. The subsets differ: the learned table's reports cover only the decisions it left unchanged (recorded outcomes) because changed decisions carry no counterfactual arms on live folds, while logged replays every recorded choice — the rates are recorded figures, not a like-for-like policy verdict.`,
      `Proposals behind the table: ${pProposed ?? 'unknown'} proposed / ${pRefused ?? 'unknown'} refused of ${pGroups ?? 'unknown'} groups over ${pKnown ?? 'unknown'} known / ${pUnknown ?? 'unknown'} unknown / ${pUnclassified ?? 'unknown'} unclassified outcomes; weight_table ${table.length} entr${table.length === 1 ? 'y' : 'ies'} (${nonNeutral.length} non-neutral${examples === '' ? '' : `, e.g. ${examples}`}); dataset unattributed=${unattributed ?? 'unknown'}.${joinHealthText(row)} ${ctx.inWindowCrossing} of ${ctx.inWindowRows} retained in-window rows cross the same bar${ctx.floors}.`,
      '',
      `Reproduce read-only with \`phm fleet router-weights --json\` (latest_replay) or \`phm eval router --policy weights --weights <the report's proposals JSON>\` over \`phm eval dataset\` output; the journal itself is ${journalPathText('<runs>')}.`,
      '',
      `The gap is evidence, not math: resolveOne (src/core/eval/router-eval.ts) marks a changed decision 'unobserved' when the job carries no frozen arms entry, and foldRouterEvalDataset (src/core/eval/router-dataset.ts) never emits arms — so a table that disagrees with recorded routing is scored only on the decisions it left alone. Find which side owns it: whether proposeRouterWeights' evidence floors (the fold's known-outcome minimum and 0.1 shift cap in src/core/router/weight-proposals.ts) justify rerouting this many jobs or the table is overfit to the window it was scored on; whether outcome capture can record counterfactual arms for dispatched jobs — the arms mechanism the eval contract already understands — so replays become verifiable instead of in-sample; or whether the divergence traces to work-class misclassification, lane placement, or a cause already fixed — ${NO_CHANGE}`,
      '',
      EVIDENCE,
    ].join('\n'),
  };
}

/**
 * The hold-all negative-control tripwire: the slice replays a policy
 * that holds every decision, so its coverage.observed — recorded plus
 * counterfactual resolutions — must stay 0. A nonzero count means the
 * eval harness resolved an outcome for a decision the control never
 * dispatched: change detection or the HOLD_ALL policy broke, and the
 * row's other slices are suspect. An absent or null slice (rows
 * predating the builtin-suite fields) reads unknown and never fires.
 */
function holdAllBreached(row: WeightReplayRow): boolean {
  const observed = coverageOf(row.policies.hold_all ?? undefined).observed;
  return observed !== null && observed > 0;
}

function controlBreachSignal(row: WeightReplayRow): Signal {
  const cov = coverageOf(row.policies.hold_all ?? undefined);
  const evidenceSha = fieldText(row.evidence_sha, 16);
  return {
    kind: 'control-breach',
    title: `Weight-replay negative control observed ${cov.observed ?? 'unknown'} outcome(s) — eval harness integrity in doubt`,
    prompt: [
      `The newest in-window router.weight-replay.v1 row (at ${row.at}, evidence_sha ${evidenceSha}…) records its hold-all policy slice with observed=${cov.observed ?? 'unknown'} — the negative control that holds every decision and must observe nothing.`,
      '',
      `hold-all replays HOLD_ALL (src/core/eval/router-eval.ts): every job's replayed arm is a hold, so no decision can resolve 'recorded' or 'counterfactual' — coverage.observed counts exactly those two resolutions and must stay 0 while changed counts the reroutes and unobserved/held carry the rest (this row: jobs=${cov.jobs ?? 'unknown'} changed=${cov.changed ?? 'unknown'} unobserved=${cov.unobserved ?? 'unknown'} held=${cov.held ?? 'unknown'} pending=${cov.pending ?? 'unknown'} resolved=${cov.resolved ?? 'unknown'}). A nonzero observed means either the policy stopped holding — decide() returning an arm — or evaluateRouterPolicy/resolveOne's change detection started marking held replays as observed outcomes; either way the row's other slices (weights, logged, tune_weights, strict_pool, cheapest) were scored by the same broken machinery and their verdicts cannot be trusted.`,
      '',
      `Reproduce read-only: the newest row is ${journalPathText('<runs>')}; re-run the same fold with \`phm eval router --policy hold-all\` over \`phm eval dataset\` output and compare its coverage.observed — or inspect HOLD_ALL and resolveOne in src/core/eval/router-eval.ts and the slimPolicy wiring in src/core/router/weight-replay-sync.ts for what changed. If a fresh row now records observed=0 the breach was transient and this item is stale — report no-change and name the evidence.`,
      '',
      EVIDENCE,
      '',
      NO_CHANGE,
    ].join('\n'),
  };
}

/**
 * The logged-baseline tripwire: the slice replays each job's recorded
 * `chosen` arm verbatim (loggedPolicy binds the dataset's own chosen
 * column at construction), so on a well-formed dataset its coverage
 * must read changed=0, unobserved=0, rejected=0 — nothing the baseline
 * replays can differ from the record, resolve counterfactually, or pick
 * an arm the parsed candidates exclude. A nonzero count means the
 * replay machinery drifted and every sibling slice's verdict on the
 * row is suspect — the positive mirror of the hold-all tripwire.
 * logged is a required slice (parseWeightReplayRow refuses rows
 * without it), so an absent one never reaches this fold; null
 * coverage fields read unknown and never fire.
 */
function baselineDrifted(row: WeightReplayRow): boolean {
  const cov = coverageOf(row.policies.logged);
  return (cov.changed !== null && cov.changed > 0)
    || (cov.unobserved !== null && cov.unobserved > 0)
    || (cov.rejected !== null && cov.rejected > 0);
}

function baselineDriftSignal(row: WeightReplayRow): Signal {
  const cov = coverageOf(row.policies.logged);
  const drift = [
    cov.changed !== null && cov.changed > 0 ? `changed=${cov.changed}` : null,
    cov.unobserved !== null && cov.unobserved > 0 ? `unobserved=${cov.unobserved}` : null,
    cov.rejected !== null && cov.rejected > 0 ? `rejected=${cov.rejected}` : null,
  ].filter((part): part is string => part !== null).join(', ');
  const evidenceSha = fieldText(row.evidence_sha, 16);
  return {
    kind: 'baseline-drift',
    title: `Weight-replay logged baseline drifted (${drift}) — sibling slice verdicts are suspect`,
    prompt: [
      `The newest in-window router.weight-replay.v1 row (at ${row.at}, evidence_sha ${evidenceSha}…) records its logged baseline slice with ${drift} — the recorded-choice replay that must reproduce the logged history verbatim.`,
      '',
      `logged replays loggedPolicy (src/core/eval/router-eval.ts): each job's decide() returns its recorded chosen arm bound at construction, so coverage.changed, coverage.unobserved and coverage.rejected are designed zeros — an unchanged decision resolves recorded/held/pending and never reaches the counterfactual arms lookup, and the dataset parser already guarantees a string chosen sits inside candidates (this row: jobs=${cov.jobs ?? 'unknown'} changed=${cov.changed ?? 'unknown'} unobserved=${cov.unobserved ?? 'unknown'} rejected=${cov.rejected ?? 'unknown'} observed=${cov.observed ?? 'unknown'} resolved=${cov.resolved ?? 'unknown'}). A nonzero count means the machinery drifted: duplicate job ids in the folded dataset collapsing loggedPolicy's chosen map onto another row's arm, decide() reading a field the policy view must not carry, slimPolicy (src/core/router/weight-replay-sync.ts) stamping a sibling slice's report as logged, or resolveOne's change detection — and because weights, tune_weights, strict_pool and cheapest are all scored against this same baseline, their divergence and metric verdicts on this row cannot be trusted.`,
      '',
      `Reproduce read-only: the newest row is ${journalPathText('<runs>')}; re-run the fold with \`phm eval router --policy logged\` over \`phm eval dataset\` output and compare its coverage — or inspect loggedPolicy, resolveOne and the slimPolicy wiring for what changed. If a fresh row now records the designed zeros the drift was transient and this item is stale — report no-change and name the evidence.`,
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
 * Backlog items for the weight-replay journal on `repo`.
 * Total: another repository, an unreadable journal, a failed read or any
 * fold failure yields no items rather than throwing into discovery.
 */
export async function weightReplayBacklogItems(
  opts: WeightReplayItemsOptions,
): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const nowMs = opts.now ?? Date.now();
    const windowMs = opts.windowMs ?? WEIGHT_REPLAY_WINDOW_MS;
    const home = opts.homeDir ?? homedir();
    // Same precedence the sibling jobs-ledger feeds apply: explicit dir,
    // then an absolute ASHLR_RUNS_DIR, then ~/.ashlr-runs — a relative or
    // empty env value is no dir at all, never the process cwd.
    const envRuns = process.env['ASHLR_RUNS_DIR'];
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns.startsWith('/') ? envRuns : join(home, '.ashlr-runs'));
    const journalPath = journalPathText(runsDir);

    const journal: LedgerTailRead = opts.journalRead !== undefined
      ? await opts.journalRead()
      : await readLedgerTail(journalPath, WEIGHT_REPLAY_TAIL_BYTES);
    const scan = scanJournalTail(journal);

    // The flag read is isolated: a config failure must not suppress cell
    // folding, and an unreadable config can never prove the flag is on.
    let selfImproveEnabled = opts.selfImprove;
    if (selfImproveEnabled === undefined) {
      selfImproveEnabled = false;
      try {
        selfImproveEnabled = (loadConfigReadOnly().foundry as Record<string, unknown> | undefined)?.['selfImprove'] === true;
      } catch {
        selfImproveEnabled = false;
      }
    }

    const signals: Signal[] = [];

    // Pipeline-health cells — the journal is the self-improvement
    // pipeline's own evidence, so these emit only while the flag is on.
    if (selfImproveEnabled) {
      if (scan.state === 'unreadable' || scan.state === 'not-file') {
        signals.push(journalUnreadableSignal(scan.state, journalPath));
      } else if (scan.state === 'read' && scan.rows.length === 0 && scan.invalidLines > 0) {
        signals.push(journalCorruptSignal(scan.invalidLines, journalPath));
      } else if (scan.state === 'missing' || (scan.state === 'read' && scan.rows.length === 0)) {
        // 'missing' or an empty/blank journal: armed machinery that has
        // never recorded — but only a defect when the outcome fold had
        // evidence to replay. The jobs probe is a small bounded tail
        // read; its state is identical at any byte bound.
        const jobsPath = join(runsDir, ROUTER_OUTCOME_LEDGER_RELATIVE);
        const jobsRead = await readLedgerTail(jobsPath, JOBS_STATE_PROBE_BYTES);
        if (jobsRead.state === 'read') {
          signals.push(journalMissingSignal(journalPath, jobsRead.state, scan.state === 'read'));
        }
      }
      if (scan.state === 'read' && scan.rows.length > 0) {
        const newest = scan.rows[scan.rows.length - 1]!;
        const newestMs = Date.parse(newest.at);
        if (Number.isFinite(newestMs) && newestMs > nowMs + WEIGHT_REPLAY_FUTURE_SKEW_MS) {
          signals.push(journalFutureDatedSignal(newest.at));
        }
      }
    }

    // Evidence cell — the newest in-window row's divergence verdict,
    // gated on evidence freshness rather than the flag: a dormant
    // pipeline's last verdict is still recorded evidence until it ages
    // out of the window. A future-dated tail row is corrupt evidence —
    // the health cell names it — and must not mask an older valid
    // verdict, so the candidate is the newest row inside the skew
    // ceiling, not simply the last line.
    if (scan.state === 'read' && scan.rows.length > 0) {
      let newest: WeightReplayRow | null = null;
      for (let i = scan.rows.length - 1; i >= 0; i -= 1) {
        const ms = Date.parse(scan.rows[i]!.at);
        if (Number.isFinite(ms) && ms <= nowMs + WEIGHT_REPLAY_FUTURE_SKEW_MS) {
          newest = scan.rows[i]!;
          break;
        }
      }
      if (newest !== null) {
        const newestMs = Date.parse(newest.at);
        if (newestMs >= nowMs - windowMs) {
          const inWindow = scan.rows.filter((row) => {
            const ms = Date.parse(row.at);
            return Number.isFinite(ms) && ms >= nowMs - windowMs && ms <= nowMs + WEIGHT_REPLAY_FUTURE_SKEW_MS;
          });
          const floors = `${scan.truncated || scan.lineCapHit ? ' — retained-tail counts are a recorded floor' : ''}`;
          if (crossesDivergenceBar(newest)) {
            signals.push(divergenceUnverifiableSignal(newest, {
              inWindowRows: inWindow.length,
              inWindowCrossing: inWindow.filter(crossesDivergenceBar).length,
              floors,
            }));
          }
          if (holdAllBreached(newest)) {
            signals.push(controlBreachSignal(newest));
          }
          if (baselineDrifted(newest)) {
            signals.push(baselineDriftSignal(newest));
          }
        }
      }
    }

    const limit = Math.max(1, Math.min(opts.limit ?? WEIGHT_REPLAY_BACKLOG_MAX_ITEMS, WEIGHT_REPLAY_ITEM_HARD_MAX));
    return signals.slice(0, limit).map((signal) => ({
      id: `weight-replay-${signal.kind}`,
      title: signal.title.slice(0, MAX_TITLE_CHARS),
      prompt: signal.prompt,
      area: 'weight-replay',
      priority: 3,
      ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
    }));
  } catch {
    return [];
  }
}
