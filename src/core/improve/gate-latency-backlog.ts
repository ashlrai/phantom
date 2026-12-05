/**
 * Local-gate ledger wall-time regressions → self-improvement backlog items.
 *
 * Every gated worker run appends one LocalGateReport — the verdict, the
 * total `seconds`, and a `seconds` duration per step (typecheck,
 * verify-changed, merge readiness when enabled, plus the outcome-
 * conditioned 'git identity' and 'budget' markers) — to
 * <runs>/metrics/local-gate.jsonl. readLocalGateEvidence folds the same
 * ledger into per-step pass/fail tallies and localGateBacklogItems turns
 * recurring step *failures* into work, but the ledger's timing half —
 * how long the gate and each of its steps actually take — had no
 * consumer at all: `phm fleet vitals` surfaces only the newest report's
 * total, so a gate that keeps getting slower never became work. For an
 * agent-native factory that is the wrong blind spot: every worker's
 * verify-changed and typecheck wait sits on the critical path to a
 * merge verdict, and a step whose median duration doubles is exactly
 * the kind of slow regression — a lost verify-changed dedupe hit-rate,
 * a typecheck cache that stopped hitting, a check that silently started
 * running on every diff — a self-improvement session should find and
 * fix.
 *
 * gateLatencyBacklogItems carries the timing half into discoverBacklog,
 * so `phm improve discover` and the scheduler's autoDiscover queue it
 * exactly like the failure fold beside it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The ledger is read through readSource's bounded
 *    no-follow tail (GATE_LATENCY_TAIL_BYTES, the same 256 KiB the
 *    evidence reader retains); nothing is written and no network is
 *    touched.
 *  - Degraded evidence yields no items. A missing ledger, an
 *    unreadable file, zero valid reports, or any unparseable row inside
 *    the retained window marks the source degraded/unknown — the same
 *    healthy-only bar the failure fold applies — so unknown stays
 *    unknown rather than becoming a guessed timing trend.
 *  - Rows count only under the writer's contract. Each line is checked
 *    against the same LocalGateReport shape parseLocalGateReport
 *    validates (pass/fail verdict, head/base SHA strings, finite
 *    non-negative total and per-step seconds, a bounded step list with
 *    boolean ok flags); a row that fails validation is skipped and
 *    degrades the source exactly as the sibling reader treats it.
 *    Reports carry no timestamp — the ledger is append-only, so the
 *    earlier/later halves are taken in ledger order.
 *  - Recurring means sustained, not noisy. The retained window splits
 *    into an earlier and a later half; a step emits only when both
 *    halves hold at least GATE_LATENCY_MIN_HALF timed observations of
 *    that step AND the later median beats the earlier median by both
 *    GATE_LATENCY_GROWTH_RATIO and GATE_LATENCY_MIN_DELTA_S — medians,
 *    not means, so one hung run cannot manufacture a trend, and the
 *    absolute delta keeps sub-second steps from ever qualifying. A
 *    step observed too rarely stays unknown, never zero.
 *  - The writer's outcome-conditioned pseudo-steps are excluded:
 *    'budget' records the report's total seconds — not a step duration
 *    — and appears only on over-budget runs, and 'git identity' appears
 *    only when the SHA lookup failed; folding either would compare a
 *    failure-selected subsample against itself. 'merge readiness'
 *    stays in: it is emitted on every run for installs that enable
 *    it, so its distribution is not outcome-selected.
 *  - The aggregate item is the fallback, not a duplicate. A
 *    whole-gate item emits only when the report-total median regresses
 *    while no single analyzed step crossed the bar — composition drift
 *    across many small slowdowns — so one regression never queues two
 *    sessions on the same evidence; step items carry the gate totals
 *    as context instead.
 *  - Dedup is downstream. Item ids embed a stable hash of the step
 *    name (or 'total'), never the measurements, so a refresh
 *    re-derives the same id and appendUserBacklogItems adds only what
 *    is new; a step that recovers simply stops re-adding.
 *  - Repo gate and prompt hygiene match the failure fold: items emit
 *    only for the fleet's own repository (the ledger rows carry no
 *    repo column and the gate is this repo's machinery), step names
 *    are scrubbed and flattened to one line, measurements are quoted
 *    only as recorded, and every prompt keeps the no-change escape.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readSource } from '../fleet/runs-parked-queue.js';
import { scrubSecrets } from '../util/scrub.js';

/** Step items one call may emit; the analyzed step set is small but unbounded in principle. */
export const GATE_LATENCY_MAX_ITEMS = 5;
const GATE_LATENCY_ITEM_HARD_MAX = 12;
/** Timed observations a step needs in EACH half before its medians mean anything. */
export const GATE_LATENCY_MIN_HALF = 6;
/** Reports needed in EACH half before the report-total median means anything. */
export const GATE_LATENCY_MIN_REPORTS_HALF = 6;
/** Later-median must be at least this multiple of the earlier median. */
export const GATE_LATENCY_GROWTH_RATIO = 1.5;
/** Later-median must also gain at least this many seconds — absolute, so fast steps never qualify. */
export const GATE_LATENCY_MIN_DELTA_S = 20;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: gate evidence carries no repo and the gate is this repo's machinery. */
const FLEET_REPO_NAME = 'phantom';
/** Ledger path named inside item prompts, relative to the runs dir — same tail the evidence reader retains. */
const GATE_LATENCY_LEDGER_RELATIVE = join('metrics', 'local-gate.jsonl');
const GATE_LATENCY_TAIL_BYTES = 256 * 1024;
/** Writer-side bounds mirrored from parseLocalGateReport in src/core/fleet/local-gate.ts. */
const MAX_REPORT_STEPS = 16;
const MAX_STEP_NAME = 64;
const GIT_SHA = /^[a-f0-9]{40}$/;
/**
 * Steps whose `seconds` is not a step duration: 'budget' echoes the
 * report total and only records on over-budget runs, 'git identity'
 * only records when the SHA lookup failed — both are outcome-selected
 * subsamples, never comparable distributions.
 */
const EXCLUDED_STEPS: ReadonlySet<string> = new Set(['budget', 'git identity']);
/** Step movers named inside the aggregate prompt before the list is summarized. */
const PROMPT_STEP_MOVER_LIMIT = 3;

export interface GateLatencyItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/local-gate.jsonl; $ASHLR_RUNS_DIR wins when set. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Most step items one call emits (default GATE_LATENCY_MAX_ITEMS, hard-capped; the aggregate item is extra). */
  limit?: number;
}

interface GateLatencyStep { name: string; seconds: number }
interface GateLatencyReport { seconds: number; steps: GateLatencyStep[] }

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

function finiteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/**
 * Structural check of one ledger row against the LocalGateReport the
 * writer emits — the same contract parseLocalGateReport enforces, minus
 * the fields this fold never reads. A row that fails is not a report.
 */
function parseGateLatencyReport(value: unknown): GateLatencyReport | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row.verdict !== 'pass' && row.verdict !== 'fail') return null;
  if (typeof row.headSha !== 'string' || (row.headSha !== '' && !GIT_SHA.test(row.headSha))) return null;
  if (typeof row.baseSha !== 'string' || (row.baseSha !== '' && !GIT_SHA.test(row.baseSha))) return null;
  if (!finiteNonNegative(row.seconds)) return null;
  if (!Array.isArray(row.steps) || row.steps.length > MAX_REPORT_STEPS) return null;
  const steps: GateLatencyStep[] = [];
  for (const entry of row.steps) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
    const step = entry as Record<string, unknown>;
    if (typeof step.name !== 'string' || step.name.length === 0 || step.name.length > MAX_STEP_NAME) return null;
    if (typeof step.ok !== 'boolean' || !finiteNonNegative(step.seconds)) return null;
    steps.push({ name: step.name, seconds: step.seconds });
  }
  return { seconds: row.seconds, steps };
}

/** Median of a non-empty sample; even counts average the two middle values. */
function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Ledger-recorded step names are bounded to 64 chars upstream; flatten and scrub anyway. */
function stepName(name: string): string {
  return scrubSecrets(name).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, MAX_STEP_NAME);
}

/** Whole seconds for prompts — the ledger records fractional seconds; the brief quotes them rounded. */
function secs(value: number): string {
  return `${Math.round(value)}s`;
}

interface StepComparison {
  name: string;
  earlierMedian: number;
  recentMedian: number;
  earlierCount: number;
  recentCount: number;
}

/**
 * Per-step medians over the earlier vs later halves of the retained
 * window, for every step observed enough on both sides to compare —
 * whether or not it crossed the regression bar. Anything thinner
 * stays unknown.
 */
function comparableSteps(reports: readonly GateLatencyReport[]): StepComparison[] {
  const half = Math.floor(reports.length / 2);
  const earlier = reports.slice(0, half);
  const recent = reports.slice(half);
  const names = new Set<string>();
  for (const report of reports) {
    for (const step of report.steps) {
      if (!EXCLUDED_STEPS.has(step.name)) names.add(step.name);
    }
  }
  const out: StepComparison[] = [];
  for (const name of names) {
    const before = earlier.flatMap((r) => r.steps.filter((s) => s.name === name).map((s) => s.seconds));
    const after = recent.flatMap((r) => r.steps.filter((s) => s.name === name).map((s) => s.seconds));
    if (before.length < GATE_LATENCY_MIN_HALF || after.length < GATE_LATENCY_MIN_HALF) continue;
    out.push({
      name,
      earlierMedian: median(before),
      recentMedian: median(after),
      earlierCount: before.length,
      recentCount: after.length,
    });
  }
  return out;
}

/** The sustained-regression bar: ratio AND absolute delta, biggest delta first. */
function regressedSteps(comparisons: readonly StepComparison[]): StepComparison[] {
  return comparisons
    .filter((c) => c.recentMedian >= c.earlierMedian * GATE_LATENCY_GROWTH_RATIO
      && c.recentMedian - c.earlierMedian >= GATE_LATENCY_MIN_DELTA_S)
    .sort((a, b) => (b.recentMedian - b.earlierMedian) - (a.recentMedian - a.earlierMedian) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** Report-total medians over the same halves; null when either side is too thin to compare. */
function totalMedians(reports: readonly GateLatencyReport[]): { earlierMedian: number; recentMedian: number; earlierCount: number; recentCount: number } | null {
  const half = Math.floor(reports.length / 2);
  const earlier = reports.slice(0, half);
  const recent = reports.slice(half);
  if (earlier.length < GATE_LATENCY_MIN_REPORTS_HALF || recent.length < GATE_LATENCY_MIN_REPORTS_HALF) return null;
  return {
    earlierMedian: median(earlier.map((r) => r.seconds)),
    recentMedian: median(recent.map((r) => r.seconds)),
    earlierCount: earlier.length,
    recentCount: recent.length,
  };
}

function gateLatencyItemId(kind: string, name: string): string {
  return `gate-latency-${createHash('sha256').update(`gate-latency:${kind}:${name}`).digest('hex').slice(0, 16)}`;
}

function stepLatencyItem(regression: StepComparison, totals: { earlierMedian: number; recentMedian: number } | null, reportCount: number, repo: string): CloudBacklogItem {
  const name = stepName(regression.name);
  const id = gateLatencyItemId('step', regression.name);
  const title = `Local gate step '${name}' keeps getting slower`.slice(0, MAX_TITLE_CHARS);
  const totalsLine = totals === null
    ? ''
    : ` Across ${reportCount} gate report(s) in the retained window the whole-gate median moved ${secs(totals.earlierMedian)} → ${secs(totals.recentMedian)}.`;
  const prompt = [
    `Phantom's local pre-merge gate ledger shows step '${name}' slowing down across gated worker runs — the self-improvement work this backlog exists for.`,
    '',
    `Over the retained window's earlier half the step's median was ${secs(regression.earlierMedian)} across ${regression.earlierCount} recorded runs; over the later half it is ${secs(regression.recentMedian)} across ${regression.recentCount} — a sustained slowdown, not one hung run.${totalsLine}`,
    '',
    `The ledger is ${GATE_LATENCY_LEDGER_RELATIVE} under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR); \`phm fleet vitals --json\` folds the same ledger. Every worker's merge verdict waits on this gate, so a step that keeps growing taxes the whole fleet. Find whether the step is doing more real work — verify-changed's check set or file-selection growing with the repo, a typecheck cache that stopped hitting, lost verify dedupe hits, a check that started running on every diff — or whether the measurement itself drifted (a slower runner, a busier host). If the growth is real, fix the cause in this repository; if the window no longer reproduces on the default branch, report no-change and name the evidence.`,
  ].join('\n');
  return {
    id,
    title,
    prompt,
    area: 'local-gate',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

function totalLatencyItem(totals: { earlierMedian: number; recentMedian: number; earlierCount: number; recentCount: number }, comparisons: readonly StepComparison[], repo: string): CloudBacklogItem {
  const id = gateLatencyItemId('total', 'total');
  const title = 'Local gate wall time keeps growing'.slice(0, MAX_TITLE_CHARS);
  const movers = comparisons
    .filter((c) => c.recentMedian > c.earlierMedian)
    .sort((a, b) => (b.recentMedian - b.earlierMedian) - (a.recentMedian - a.earlierMedian) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .slice(0, PROMPT_STEP_MOVER_LIMIT)
    .map((r) => `'${stepName(r.name)}' (${secs(r.earlierMedian)} → ${secs(r.recentMedian)})`)
    .join(', ');
  const moverLine = movers === ''
    ? 'No single timed step crossed the sustained-regression bar, so the growth is spread across steps or lives in a step too rarely recorded to compare — composition drift, not one culprit.'
    : `The largest timed-step movers are ${movers}; none individually crossed the sustained-regression bar, so the growth is spread across steps — composition drift, not one culprit.`;
  const prompt = [
    `Phantom's local pre-merge gate ledger shows the whole gate's wall time growing across gated worker runs — the self-improvement work this backlog exists for.`,
    '',
    `Over the retained window's earlier half the gate median was ${secs(totals.earlierMedian)} across ${totals.earlierCount} reports; over the later half it is ${secs(totals.recentMedian)} across ${totals.recentCount} — a sustained slowdown of the merge-critical path every worker waits on. ${moverLine}`,
    '',
    `The ledger is ${GATE_LATENCY_LEDGER_RELATIVE} under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR); \`phm fleet vitals --json\` folds the same ledger and each report carries per-step seconds. Find where the time went: break the per-step durations down across the window, check whether many steps each grew a little (repo growth adding checks everywhere, a colder cache, a busier host) or one rarely-recorded step carries it, and fix the cause in this repository. If the window no longer reproduces on the default branch, report no-change and name the evidence.`,
  ].join('\n');
  return {
    id,
    title,
    prompt,
    area: 'local-gate',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the local-gate ledger's sustained wall-time
 * regressions: one per regressed timed step (biggest delta first), plus
 * at most one whole-gate item when the total regresses without a single
 * step crossing the bar. Total: any read or fold failure yields no items
 * rather than throwing into discovery.
 */
export async function gateLatencyBacklogItems(opts: GateLatencyItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(home, '.ashlr-runs');
    const source = await readSource(join(runsDir, GATE_LATENCY_LEDGER_RELATIVE), GATE_LATENCY_TAIL_BYTES, true);
    if (source.state === 'missing') return [];
    const reports: GateLatencyReport[] = [];
    let invalidRows = 0;
    for (const line of source.text.split(/\r?\n/).filter(Boolean)) {
      let parsed: GateLatencyReport | null = null;
      try { parsed = parseGateLatencyReport(JSON.parse(line)); } catch { parsed = null; }
      if (parsed) reports.push(parsed); else invalidRows += 1;
    }
    // Healthy-only evidence bar, same as the failure fold: a partially
    // corrupt ledger is unknown, never a guessed trend.
    if (source.state !== 'healthy' || invalidRows > 0 || reports.length < GATE_LATENCY_MIN_REPORTS_HALF * 2) return [];
    const totals = totalMedians(reports);
    const comparisons = comparableSteps(reports);
    const regressions = regressedSteps(comparisons);
    const items: CloudBacklogItem[] = [];
    const limit = Math.max(1, Math.min(opts.limit ?? GATE_LATENCY_MAX_ITEMS, GATE_LATENCY_ITEM_HARD_MAX));
    for (const regression of regressions) {
      if (items.length >= limit) break;
      items.push(stepLatencyItem(regression, totals, reports.length, repo));
    }
    // The aggregate item is the fallback: it fires only when the whole
    // gate regressed and no step item already carries that evidence.
    if (items.length === 0 && totals !== null
      && totals.recentMedian >= totals.earlierMedian * GATE_LATENCY_GROWTH_RATIO
      && totals.recentMedian - totals.earlierMedian >= GATE_LATENCY_MIN_DELTA_S) {
      items.push(totalLatencyItem(totals, comparisons, repo));
    }
    return items;
  } catch {
    return [];
  }
}
