/**
 * Outside-PR outcome-scan coverage → self-improvement backlog items.
 *
 * Sibling of the seven outside-pr-*-backlog feeds on the same journal,
 * one level up: those folds read the fleet.outside-pr-outcome.v1 and
 * fleet.outside-pr-closed.v1 ROWS — merges and closures — and quote the
 * newest fleet.outside-pr-scan.v1 receipt only inside prompts for cells
 * that already cleared their bars. The scan receipt is the sync's own
 * coverage report (src/core/fleet/outside-outcome-sync.ts appends one
 * per pass that got a real gh read): sourceState 'healthy'/'degraded',
 * the standing revert ledger's read state, and per-repo read health.
 * Until now no fold read the receipts themselves, so the evidence
 * plane's own health was invisible to the loop in both directions:
 *
 *  - DEGRADED COVERAGE. A pass whose repo discovery degraded, whose
 *    per-repo `gh pr list` read failed, or whose revert ledger read
 *    'unreadable' still appends its receipt — but every verdict it
 *    produces is 'unknown' or partial, and 'unknown' never counts
 *    toward any sibling bar. Coverage that keeps degrading therefore
 *    produces no sibling cells at all: the community-outcome evidence
 *    goes quiet rather than wrong, and nothing ever names the cause.
 *  - STALLED SYNC. The receipt is written only when the pass got a real
 *    gh read — an absent gh ('missing') writes nothing by design, an
 *    unreadable journal tail skips the whole pass, and a stopped
 *    improve tick writes nothing — so a dead evidence plane looks
 *    identical to a healthy one with no outside merges.
 *
 * outsidePrScanBacklogItems carries both into discoverBacklog, so
 * `phm improve discover` and the scheduler's autoDiscover queue them
 * exactly like the sibling feeds. Items emit only for the fleet's own
 * repository (the same last-segment 'phantom' gate the agent-level and
 * held-outcome siblings apply): the fix — gh auth and repo discovery
 * on the scheduler host, the revert-ledger reader, the merged-list
 * fetch cap, the sync's journal gates — lives in this repository's
 * machinery, never in an outside repo.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read through readLedgerTail's bounded
 *    no-follow tail read (8 MiB, the same cap the sibling feeds use)
 *    and parsed by parseOutsidePrOutcomeJournal; nothing is written
 *    and no network is touched. A missing journal folds as empty — no
 *    sync has recorded outcomes yet, a clean empty source, not a
 *    guess; an unreadable or non-file journal yields no items.
 *  - 'unknown' never counts. revertLedger 'missing' is a genuine empty
 *    evidence set on a fresh install — only 'unreadable' (every
 *    verdict forced 'unknown') is adverse. sourceState 'missing' is
 *    tolerated by the parser but never written by the sync; treated
 *    as adverse coverage when encountered.
 *  - Recurring means recorded. A degraded kind emits only when at
 *    least OUTSIDE_PR_SCAN_RECURRING retained receipts carry it AND
 *    the newest receipt still does — a single bad pass is a blip the
 *    next hourly receipt can clear, while a condition that keeps
 *    repeating across the retained tail (the parser keeps the newest
 *    OUTSIDE_PR_SCAN_RETAINED) is sustained evidence. A repo's
 *    hitLimit cell applies the same bar per repository.
 *  - Stale means silent past the cadence. The sync writes one receipt
 *    per hourly improve tick (CLOUD_IMPROVE_EVERY_MS), so the newest
 *    receipt is never more than a few hours old while the plane is
 *    alive; OUTSIDE_PR_SCAN_STALE_HOURS sits well past that bound.
 *    A stale journal short-circuits the degraded kinds — receipts
 *    that stopped arriving are history the stall item quotes as
 *    context, not current coverage — and, like the sibling cadence
 *    feed, the stale item emits only when self-improvement is enabled
 *    and no unattended hold is active (the deliberate-silence gates
 *    mirror the scheduler's own). Future-dated or unparseable receipt
 *    stamps can never prove a stall.
 *  - Coverage is stated, not implied. A truncated tail or ignored
 *    lines make every receipt count a recorded floor ("at least"),
 *    matching the sibling feeds' lower-bound rule, and the newest
 *    receipt's own source/revert-ledger/repo flags are quoted so a
 *    degraded read never implies more than it saw.
 *  - Dedup is downstream. Item ids hash the signal kind (and repo for
 *    hit-limit cells) — never counts or timestamps — so a refresh
 *    re-derives the same id while the condition holds and a recovered
 *    plane simply stops re-adding.
 *  - Every emitted prompt keeps the evidence framing: counts are
 *    quoted only as recorded, repo names are bounded, and the brief
 *    names the journal, the sync, the commands and the machinery with
 *    the usual no-change escape.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import {
  outsidePrOutcomeJournalPath,
  parseOutsidePrOutcomeJournal,
  type OutsidePrJournalParse,
  type OutsidePrScanJournalRow,
} from '../fleet/outside-pr-outcome-ledger.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';
import { selfImproveEnabledGate, unattendedHoldGate } from './discovery-cadence-backlog.js';

/** Signals one call may emit; the space is two global kinds plus bounded per-repo hit-limit cells. */
export const OUTSIDE_PR_SCAN_MAX_ITEMS = 8;
const OUTSIDE_PR_SCAN_ITEM_HARD_MAX = 16;
/**
 * Adverse receipts one condition needs inside the retained tail before
 * it counts as recurring — the fleet's RECURRING_FAILURES convention
 * the sibling feeds apply to their own tallies, applied to hourly
 * coverage receipts here.
 */
export const OUTSIDE_PR_SCAN_RECURRING = 3;
/**
 * Staleness bound in hours: the sync writes one receipt per hourly
 * improve tick, so the newest healthy receipt is never more than a
 * few hours old; six missed passes is well past blips and jitter.
 */
export const OUTSIDE_PR_SCAN_STALE_HOURS = 6;
/** Journal tail cap — the same 8 MiB bound the sibling feeds' dedup reads apply. */
const OUTSIDE_PR_SCAN_JOURNAL_MAX_BYTES = 8 * 1024 * 1024;
/** Repo hit-limit cells one call may emit; the scan lists at most MAX_REPOS (10) upstream. */
const OUTSIDE_PR_SCAN_MAX_REPO_CELLS = 6;
/** Repos quoted per prompt from the newest receipt's partial reads. */
const MAX_PARTIAL_REPOS = 8;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: coverage evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

// ---------------------------------------------------------------------------
// Fold — pure: retained scan receipts → emittable coverage signals
// ---------------------------------------------------------------------------

export type OutsidePrScanSignalKind = 'stale' | 'source-degraded' | 'revert-ledger-unreadable' | 'repo-hit-limit';

/**
 * One emittable coverage signal. `receipts` is the retained tail length
 * the fold evaluated; `adverse` counts the receipts carrying the
 * condition for the degraded kinds (0 for 'stale', whose evidence is
 * `ageMs`); `repo` is set only for 'repo-hit-limit'. The newest*
 * fields quote the newest retained receipt so prompts state current
 * coverage rather than implying it.
 */
export interface OutsidePrScanSignal {
  kind: OutsidePrScanSignalKind;
  /** Retained scan receipts evaluated (the parser's bounded tail). */
  receipts: number;
  /** ISO `at` of the newest retained receipt. */
  newestAt: string;
  /** Degraded kinds: receipts carrying the condition. Stale: 0. */
  adverse: number;
  /** Newest receipt's age in ms when its stamp parses — the stale kind's evidence, freshness context elsewhere. */
  ageMs: number | null;
  /** repo-hit-limit only: the repo whose merged-list reads keep hitting the cap. */
  repo: string | null;
  /** Newest receipt's sourceState — quoted so "degraded" never implies healthy siblings. */
  newestSourceState: OutsidePrScanJournalRow['sourceState'];
  /** Newest receipt's revertLedger state. */
  newestRevertLedger: OutsidePrScanJournalRow['revertLedger'];
  /** Newest receipt's degraded/hitLimit repo names, bounded — the currently partial reads. */
  newestPartialRepos: string[];
}

/**
 * Pure: fold the retained scan receipts into emittable coverage
 * signals. Receipts are the parser's append-ordered tail (oldest to
 * newest), already `throughMs`-filtered by the caller. A stale newest
 * receipt short-circuits every degraded kind — the stall item owns a
 * plane that stopped being measured, and the last receipts' states
 * ride its prompt as context. Otherwise each degraded kind emits only
 * at the recurring bar with the newest receipt still adverse, and each
 * repo hit-limit cell applies the same bar per repository.
 */
export function foldOutsidePrScanSignals(
  scans: readonly OutsidePrScanJournalRow[],
  opts: { nowMs: number; staleHours?: number },
): OutsidePrScanSignal[] {
  if (scans.length === 0) return [];
  const staleMs = (opts.staleHours ?? OUTSIDE_PR_SCAN_STALE_HOURS) * 3_600_000;
  const newest = scans[scans.length - 1]!;
  const newestAtMs = Date.parse(newest.at);
  const ageMs = Number.isFinite(newestAtMs) ? opts.nowMs - newestAtMs : null;
  const newestPartialRepos = newest.repos
    .filter((repo) => repo.state === 'degraded' || repo.hitLimit)
    .map((repo) => repo.repo)
    .slice(0, MAX_PARTIAL_REPOS);
  const context = {
    receipts: scans.length,
    newestAt: newest.at,
    newestSourceState: newest.sourceState,
    newestRevertLedger: newest.revertLedger,
    newestPartialRepos,
  };
  // A receipt that stopped arriving is a stalled plane; degraded
  // receipts inside it are history the stall item quotes, not current
  // coverage. Unparseable or future-dated stamps can never prove a stall.
  if (ageMs !== null && ageMs > staleMs) {
    return [{ kind: 'stale', adverse: 0, ageMs, repo: null, ...context }];
  }
  let sourceAdverse = 0;
  let ledgerAdverse = 0;
  const hitCounts = new Map<string, number>();
  for (const row of scans) {
    if (row.sourceState !== 'healthy') sourceAdverse += 1;
    if (row.revertLedger === 'unreadable') ledgerAdverse += 1;
    for (const repo of row.repos) {
      if (repo.hitLimit) hitCounts.set(repo.repo, (hitCounts.get(repo.repo) ?? 0) + 1);
    }
  }
  const signals: OutsidePrScanSignal[] = [];
  if (sourceAdverse >= OUTSIDE_PR_SCAN_RECURRING && newest.sourceState !== 'healthy') {
    signals.push({ kind: 'source-degraded', adverse: sourceAdverse, ageMs, repo: null, ...context });
  }
  if (ledgerAdverse >= OUTSIDE_PR_SCAN_RECURRING && newest.revertLedger === 'unreadable') {
    signals.push({ kind: 'revert-ledger-unreadable', adverse: ledgerAdverse, ageMs, repo: null, ...context });
  }
  const newestHitRepos = new Set(newest.repos.filter((repo) => repo.hitLimit).map((repo) => repo.repo));
  const hitCells = [...hitCounts.entries()]
    .filter(([repo, count]) => count >= OUTSIDE_PR_SCAN_RECURRING && newestHitRepos.has(repo))
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, OUTSIDE_PR_SCAN_MAX_REPO_CELLS);
  for (const [repo, count] of hitCells) {
    signals.push({ kind: 'repo-hit-limit', adverse: count, ageMs, repo, ...context });
  }
  return signals;
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is the append-only journal metrics/outside-pr-outcomes.jsonl under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR; contract src/core/fleet/outside-pr-outcome-ledger.ts), whose fleet.outside-pr-scan.v1 receipts syncOutsidePrOutcomes (src/core/fleet/outside-outcome-sync.ts) appends once per cloud-scheduler improve tick — hourly, CLOUD_IMPROVE_EVERY_MS in src/core/cloud/cloud-api.ts — from listOutsidePrOutcomes (src/core/fleet/outside-pr-outcomes.ts). `phm fleet outside-outcomes --json` prints the same live read.';

const NO_CHANGE = 'If the condition was a bounded incident the later receipts recovered from, the scheduler\'s improve job or gh access is intentionally held or uninstalled, the runs dir moved ($ASHLR_RUNS_DIR resolving differently for the scheduler process than for this read), gh is deliberately absent on this host, or the cause is owner-side or pinned ops machinery — report no-change and name the evidence.';

function ageText(ageMs: number): string {
  const hours = ageMs / 3_600_000;
  if (hours >= 48) return `${(hours / 24).toFixed(1)} day(s)`;
  return `${hours.toFixed(1)} hour(s)`;
}

function partialReposText(signal: OutsidePrScanSignal): string {
  if (signal.newestPartialRepos.length === 0) return '';
  return ` The newest receipt's partial reads: ${signal.newestPartialRepos.join(', ')}.`;
}

function coverageNote(signal: OutsidePrScanSignal, partial: boolean): string[] {
  const notes: string[] = [];
  if (signal.newestSourceState !== 'healthy') notes.push(`the newest receipt reports sourceState '${signal.newestSourceState}'`);
  if (signal.newestRevertLedger !== 'read') notes.push(`the newest receipt reports revertLedger '${signal.newestRevertLedger}'`);
  if (partial) notes.push('the journal tail was truncated or carried ignored lines, so every receipt count above is a recorded floor, not a total');
  return notes.length === 0 ? [] : [`Coverage: ${notes.join('; ')}.`];
}

function stalePrompt(signal: OutsidePrScanSignal, repo: string, staleHours: number, partial: boolean): string {
  const lines = [
    `Phantom's outside-PR outcome evidence has gone quiet for ${repo}: the newest coverage receipt in metrics/outside-pr-outcomes.jsonl is ${signal.ageMs === null ? 'unknown' : ageText(signal.ageMs)} old (${signal.newestAt}), past the ${staleHours}-hour staleness bound — while this evaluation is itself running inside a discovery pass, so the scheduler's improve job reached discovery yet no scan receipt has been journaled since.`,
    '',
    `syncOutsidePrOutcomes appends one fleet.outside-pr-scan.v1 receipt per pass that got a real gh read — 'healthy' or 'degraded' coverage alike — BEFORE autoDiscover runs, so a live plane receipts every hourly tick. ${signal.receipts} retained receipt(s) were read; the newest recorded sourceState '${signal.newestSourceState}', revertLedger '${signal.newestRevertLedger}'${partialReposText(signal)}`,
    '',
    'A missing receipt means one of three recorded silences: gh absent on the scheduler host (sourceState \'missing\' writes nothing by design), the journal tail read failing so the sync skips its whole pass, or the improve tick itself not running — in which case this evaluation came from a manual `phm improve discover`. Check `gh --version` and `gh auth status` on the scheduler host (never print token values), that $ASHLR_RUNS_DIR resolves to the same runs dir for the scheduler process, that metrics/ is writable, and the cloud scheduler\'s improve-job log for syncOutsidePrOutcomes failures; `phm fleet outside-outcomes --json` prints the same live sourceState. Run the affected suite. ' + NO_CHANGE,
    '',
    EVIDENCE,
  ];
  const coverage = coverageNote(signal, partial);
  if (coverage.length > 0) lines.push('', ...coverage);
  return lines.join('\n');
}

function sourcePrompt(signal: OutsidePrScanSignal, repo: string, partial: boolean): string {
  const lead = partial
    ? `Phantom's outside-PR outcome sync keeps reporting degraded coverage for ${repo} — at least ${signal.adverse} of the ${signal.receipts} retained fleet.outside-pr-scan.v1 receipts report sourceState '${signal.newestSourceState}' (a truncated tail can only hide receipts, so the true count may be higher), the self-improvement work this backlog exists for.`
    : `Phantom's outside-PR outcome sync keeps reporting degraded coverage for ${repo} — ${signal.adverse} of the ${signal.receipts} retained fleet.outside-pr-scan.v1 receipts report sourceState '${signal.newestSourceState}', the self-improvement work this backlog exists for.`;
  const lines = [
    lead,
    '',
    `A scan receipt's sourceState is 'degraded' when the pass's repo discovery degraded or at least one fleet repo's \`gh pr list --state merged\` read failed — while it stands, that repo's outside-merge evidence is partial or absent and every sibling outside-PR fold's counts are recorded floors. The newest receipt still reports '${signal.newestSourceState}' with revertLedger '${signal.newestRevertLedger}'.${partialReposText(signal)}`,
    '',
    'Find which read keeps failing: `phm fleet outside-outcomes --json` prints the same per-repo state live — a repo stuck \'degraded\' names the failing `gh pr list` (auth, rate limit, a renamed or archived repo still in discovery, or MAX_REPOS truncation), while a degraded discovery points at the fleet-repo enumeration itself. The machinery is this repository\'s: src/core/fleet/outside-pr-outcomes.ts (the reads), src/core/fleet/outside-outcome-sync.ts (the pass and its journal gates) and the gh environment on the scheduler host. Run the affected suite. ' + NO_CHANGE,
    '',
    EVIDENCE,
  ];
  const coverage = coverageNote(signal, partial);
  if (coverage.length > 0) lines.push('', ...coverage);
  return lines.join('\n');
}

function ledgerPrompt(signal: OutsidePrScanSignal, repo: string, partial: boolean): string {
  const lead = partial
    ? `Phantom's outside-PR outcome sync keeps reporting an unreadable revert ledger for ${repo} — at least ${signal.adverse} of the ${signal.receipts} retained fleet.outside-pr-scan.v1 receipts carry revertLedger 'unreadable' (a truncated tail can only hide receipts, so the true count may be higher), the self-improvement work this backlog exists for.`
    : `Phantom's outside-PR outcome sync keeps reporting an unreadable revert ledger for ${repo} — ${signal.adverse} of the ${signal.receipts} retained fleet.outside-pr-scan.v1 receipts carry revertLedger 'unreadable', the self-improvement work this backlog exists for.`;
  const lines = [
    lead,
    '',
    `While the ledger reads 'unreadable' every merged outside PR's revert verdict is 'unknown' — and 'unknown' never counts toward any sibling bar, so the revert-keyed feeds (per-repo, per-agent and the held-clean denominators) go quiet rather than wrong. 'missing' is a genuine empty evidence set on a fresh install and is NOT this signal; only 'unreadable' — the ledger file present but unparseable — forces every verdict unknown. The newest receipt still reports revertLedger 'unreadable' with sourceState '${signal.newestSourceState}'.`,
    '',
    'Find why readRevertOutcomeRecords (src/core/improve/revert-ledger.ts) cannot read the standing revert ledger on the scheduler host: the journal path it resolves, a corrupted or partially-written improve/revert-outcomes.jsonl, file permissions, or a schema the reader rejects wholesale. `phm fleet outside-outcomes --json` prints the same revertLedger state live. Run the affected suite. ' + NO_CHANGE,
    '',
    EVIDENCE,
  ];
  const coverage = coverageNote(signal, partial);
  if (coverage.length > 0) lines.push('', ...coverage);
  return lines.join('\n');
}

function hitLimitPrompt(signal: OutsidePrScanSignal, partial: boolean): string {
  const cellRepo = signal.repo ?? '';
  const lead = partial
    ? `Phantom's outside-PR outcome reads on ${cellRepo} keep hitting gh's merged-list cap — at least ${signal.adverse} of the ${signal.receipts} retained fleet.outside-pr-scan.v1 receipts flag hitLimit for this repo (a truncated tail can only hide receipts, so the true count may be higher), the self-improvement work this backlog exists for.`
    : `Phantom's outside-PR outcome reads on ${cellRepo} keep hitting gh's merged-list cap — ${signal.adverse} of the ${signal.receipts} retained fleet.outside-pr-scan.v1 receipts flag hitLimit for this repo, the self-improvement work this backlog exists for.`;
  const lines = [
    lead,
    '',
    `hitLimit means \`gh pr list --state merged --limit <cap>\` returned the full cap, so merged PRs beyond it are never seen — if ${cellRepo} merges more than the cap inside the outcome window, its outside-merge evidence is systematically incomplete and every sibling fold reads a floor, not a total. The cap is MAX_MERGED_PER_REPO/the per-pass limit in src/core/fleet/outside-pr-outcomes.ts; a repo whose window volume legitimately stays under the cap flags hitLimit harmlessly — weigh the repo's merge rate before changing it. The newest receipt still flags it with sourceState '${signal.newestSourceState}'.`,
    '',
    'Check whether the repo\'s in-window merge volume actually exceeds the cap (`phm fleet outside-outcomes --json` prints per-repo listed/prs), then raise the bound or paginate the merged-list read in src/core/fleet/outside-pr-outcomes.ts if the blind spot is real. Run the affected suite. ' + NO_CHANGE,
    '',
    EVIDENCE,
  ];
  const coverage = coverageNote(signal, partial);
  if (coverage.length > 0) lines.push('', ...coverage);
  return lines.join('\n');
}

function scanItem(signal: OutsidePrScanSignal, repo: string, staleHours: number, partial: boolean): CloudBacklogItem {
  const titles: Record<OutsidePrScanSignalKind, string> = {
    'stale': 'Outside-PR outcome scan journal has gone stale',
    'source-degraded': 'Outside-PR outcome reads keep reporting degraded coverage',
    'revert-ledger-unreadable': 'Outside-PR revert verdicts keep reading unknown',
    'repo-hit-limit': `Outside-PR outcome reads keep hitting the merge cap on ${signal.repo ?? 'a repo'}`,
  };
  const prompts: Record<OutsidePrScanSignalKind, string> = {
    'stale': stalePrompt(signal, repo, staleHours, partial),
    'source-degraded': sourcePrompt(signal, repo, partial),
    'revert-ledger-unreadable': ledgerPrompt(signal, repo, partial),
    'repo-hit-limit': hitLimitPrompt(signal, partial),
  };
  const idKey = signal.kind === 'repo-hit-limit' ? `repo-hit-limit:${signal.repo ?? ''}` : signal.kind;
  return {
    id: `outside-pr-scan-${sha(`outside-pr-scan:${idKey}`)}`,
    title: titles[signal.kind].slice(0, MAX_TITLE_CHARS),
    prompt: scrubSecrets(prompts[signal.kind]),
    area: 'outside-prs',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

export interface OutsidePrScanBacklogOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/outside-pr-outcomes.jsonl; $ASHLR_RUNS_DIR wins when set. */
  runsDir?: string;
  /** Journal path override; default <runsDir>/metrics/outside-pr-outcomes.jsonl. */
  journalPath?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Staleness bound in hours (default OUTSIDE_PR_SCAN_STALE_HOURS). */
  staleHours?: number;
  /** Most items one call emits (default OUTSIDE_PR_SCAN_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring receipt ages (default: now). */
  now?: Date;
  /** Self-improvement enabled gate for the stale item (default: the shared scheduler gate). */
  enabled?: () => boolean;
  /** Unattended-hold gate for the stale item (default: the shared scheduler gate). */
  held?: () => boolean | Promise<boolean>;
}

/**
 * Backlog items for degraded or stalled outside-PR outcome coverage.
 * Total: a missing journal, an unreadable journal, an empty scan tail,
 * or any read or fold failure yields no items rather than throwing
 * into discovery, and items emit only for the fleet's own repository
 * since the coverage machinery — the sync, the gh reads, the revert
 * ledger, the fetch caps — lives in this repository.
 */
export async function outsidePrScanBacklogItems(opts: OutsidePrScanBacklogOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    // Same precedence the sync applies: explicit dir, then a non-empty
    // ASHLR_RUNS_DIR, then ~/.ashlr-runs.
    const envRuns = process.env['ASHLR_RUNS_DIR']?.trim();
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns !== '' ? envRuns : join(home, '.ashlr-runs'));
    const journalPath = opts.journalPath ?? outsidePrOutcomeJournalPath(runsDir);
    const staleHours = opts.staleHours !== undefined && Number.isFinite(opts.staleHours) && opts.staleHours > 0
      ? opts.staleHours
      : OUTSIDE_PR_SCAN_STALE_HOURS;
    const nowMs = (opts.now ?? new Date()).getTime();
    const tail = await readLedgerTail(journalPath, OUTSIDE_PR_SCAN_JOURNAL_MAX_BYTES);
    if (tail.state !== 'read' && tail.state !== 'missing') return [];
    const parsed: OutsidePrJournalParse = tail.state === 'read'
      ? parseOutsidePrOutcomeJournal(tail.text, nowMs)
      : { verdicts: new Map(), outcomes: [], closures: [], scan: null, scans: [], ignored: 0 };
    // No retained receipt means no coverage evidence at all — a clean
    // empty source, never a guessed stall or degradation.
    if (parsed.scans.length === 0) return [];
    const signals = foldOutsidePrScanSignals(parsed.scans, { nowMs, staleHours });
    if (signals.length === 0) return [];
    const partial = tail.state === 'read' && (tail.truncated || parsed.ignored > 0);
    // The stale item is the only gated signal: deliberate silence
    // (self-improvement off, kill switch or pause holding the whole
    // improve job — the sync runs inside it) is expected, not a stall.
    // Degraded coverage is recorded evidence and needs no gate.
    if (signals[0]!.kind === 'stale') {
      const enabled = opts.enabled ?? selfImproveEnabledGate;
      if (!enabled()) return [];
      const held = opts.held ?? unattendedHoldGate;
      if (await held()) return [];
    }
    const limit = Math.max(1, Math.min(opts.limit ?? OUTSIDE_PR_SCAN_MAX_ITEMS, OUTSIDE_PR_SCAN_ITEM_HARD_MAX));
    return signals.slice(0, limit).map((signal) => scanItem(signal, repo, staleHours, partial));
  } catch {
    return [];
  }
}
