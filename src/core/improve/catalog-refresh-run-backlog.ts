/**
 * Scheduled router-catalog refresh run journal recurring adverse
 * evidence → self-improvement backlog items.
 *
 * `phm router catalog schedule --install` (src/cli/router-catalog.ts →
 * catalogSchedule in src/core/routing/catalog-schedule.ts) installs a
 * per-user launchd agent (macOS) or systemd user timer (Linux) that
 * runs `phm router catalog refresh --json` weekly — Mondays at minute
 * 43 — and appends the command's stdout AND stderr to
 * ~/.ashlr/logs/router-catalog.jsonl under the user's home. Each run
 * leaves exactly one terminal record:
 *
 *  - a completed refresh prints one single-line
 *    router.catalog-refresh.v1 report document — the same object
 *    refreshCatalog (src/core/routing/catalog-refresh.ts) writes to
 *    <ashlr home>/router/catalog/catalog-refresh-<stamp>.json, printed
 *    bare by cmdRouterCatalog's --json path (generatedAt, dryRun,
 *    sources, additions, reappeared, unseen, deprecations,
 *    proposedRemovals, unknown, rejectedRules);
 *  - a manual run without --json prints one `Catalog dry run: …` or
 *    `Catalog applied: …` summary line instead — still a completed
 *    refresh (the artifact report was written either way) but no
 *    journaled document and no timestamp;
 *  - a run that throws inside refreshCatalog or the CLI handler —
 *    unreadable catalog file, unwritable artifact dir, a source probe
 *    escaping its bounds — prints `Catalog refresh failed: <message>`
 *    on stderr and exits 1, leaving no document and no artifact;
 *  - a run killed before the handler returns — an uncaught throw, an
 *    OOM, a launchd spawn failure — leaves stack-shaped or unclassified
 *    stderr and possibly a torn document fragment.
 *
 * Until now the journal had no reader at all: the report artifacts
 * accumulate under router/catalog/ where catalogRefreshBacklogItems
 * folds their CONTENT evidence (failing sources, unverifiable models,
 * rejected rules, stale removal proposals), and `phm router catalog
 * refresh` prints only its own report when run by hand. What nothing
 * read was the run journal itself: a weekly unit whose every run dies
 * before refreshCatalog can write its artifact produces no reports at
 * all — the content fold's 28-day window simply empties and the catalog
 * goes stale in silence — and a unit that keeps completing without
 * --json (argv drift) or starts applying (--apply drift) looks healthy
 * in the artifact series while the scheduled contract changed. This
 * feed covers the run journal's own recorded health; the sibling feed
 * keeps covering what the reports say.
 *
 * catalogRefreshRunBacklogItems carries the journal into
 * discoverBacklog, so `phm improve discover` and the scheduler's
 * autoDiscover queue it exactly like the sibling evidence sources
 * beside it.
 *
 * The journal mixes dated and undated records, so the fold is
 * anchored on record order, never invented timestamps:
 *
 *  - Report documents carry generatedAt — the only dated evidence.
 *    Documents stamped past the clock plus the sibling feeds'
 *    future-skew tolerance are corrupt or replayed and never become
 *    the anchor.
 *  - `Catalog refresh failed:` verdicts, `Catalog …` summary lines,
 *    crash clusters and torn fragments carry no timestamp. Recurrence
 *    is measured in recorded runs since the newest report — the same
 *    "consecutive recorded runs, never days" convention the sibling
 *    scheduled-unit feeds apply — with the newest report's
 *    generatedAt quoted as the honest time bound and the unit's
 *    once-weekly cadence named so a session can sanity-check the
 *    count against real weeks.
 *  - stderr is classified, never guessed: a line starting
 *    `Catalog refresh failed:` is the CLI's own err() verdict —
 *    exactly one per failed run by the handler's return-after-error
 *    contract; a cluster of three or more consecutive stack-shaped
 *    lines (`at …` frames, `node:` internals, `XxxError:`/
 *    `XxxException:` lines) is a probable crashed run's trace; a
 *    '{'-led line that fails to parse and opens with the writer's
 *    document prefix is a torn report — a run killed mid-write; every
 *    other non-record line is unverified noise counted as coverage
 *    only.
 *
 * Three evidence axes:
 *
 *  - failures: CATALOG_REFRESH_RUN_MIN_FAILURES recorded failed runs
 *    since the newest report — `Catalog refresh failed:` verdicts,
 *    crash clusters and torn fragments — runs that died before any
 *    verdict or artifact could land.
 *  - applied: CATALOG_REFRESH_RUN_APPLIED_MIN consecutive completed
 *    refreshes (report documents and `Catalog …` summary lines, the
 *    only verdicts that prove a refresh finished) whose dryRun/applied
 *    flag says the run MUTATED the catalog — the unit argv never
 *    carries --apply, so a streak means the installed schedule stopped
 *    being review-only or non-unit applies keep landing in the
 *    journal. A 'dry run'/'dryRun:true' verdict breaks the streak;
 *    runs that never completed are unmeasured for this axis and are
 *    skipped, not counted.
 *  - stale: the newest report is at least CATALOG_REFRESH_RUN_STALE_MS
 *    old while the tail still records unmeasured runs (failures,
 *    crashes, fragments, summary lines) below the recurring bars —
 *    the refresh has not landed a --json report in weeks and what
 *    little it did record was not a measurement. Pure silence (a
 *    journal that simply ends at the last report) stays silent:
 *    host-off and uninstalled schedule are indistinguishable, the
 *    same unknown-stays-unknown bar the sibling feeds apply.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through readLedgerTail's
 *    bounded no-follow tail read; lines are classified against the
 *    writer's contract — the report schema literal, the ok/failed
 *    summary line shapes, the stack-line vocabulary. Malformed
 *    records, off-contract documents, torn fragments and stray
 *    stderr count as coverage, never guessed; nothing is written and
 *    no process is inspected.
 *  - Missing or unreadable evidence yields no items. A missing,
 *    non-file or unreadable journal is the writer's normal state —
 *    the schedule is opt-in --install — and contributes nothing
 *    rather than an error.
 *  - Only the fleet's own repository inherits the items: the
 *    evidence describes this install's catalog machinery, so items
 *    emit only when the backlog target's repository name is
 *    'phantom', the same last-segment rule the sibling
 *    fleet-evidence sources apply.
 *  - Dedup is downstream. The ids are stable strings, so a refresh
 *    re-derives the same ids and appendUserBacklogItems adds only
 *    what is new; shifted tallies do not spawn twin items and a
 *    tail that recovers to reports simply stops re-adding.
 *  - Every emitted prompt keeps the evidence framing: counts are
 *    quoted only as recorded, the newest report's generatedAt is
 *    the stated time bound, the weekly cadence is named, journal
 *    strings are scrubbed/flattened/capped before they reach a
 *    prompt, and the brief names the journal, the schedule command,
 *    the refresh CLI/core modules and the sibling catalog-refresh
 *    items — with the usual no-change escape when the window has
 *    rolled forward, the schedule was retuned or removed, or the
 *    cause is owner-side or pinned ops machinery.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';

/** Items one call may emit: at most one per evidence axis. */
export const CATALOG_REFRESH_RUN_MAX_ITEMS = 3;
const CATALOG_REFRESH_RUN_ITEM_HARD_MAX = 25;
/**
 * Bounded tail of the journal. A report document is one line but
 * carries the whole catalog diff — typically tens of KiB — so 1 MiB
 * covers many weekly runs; a contract-violating larger file still
 * folds its newest records flagged as a lower bound.
 */
export const CATALOG_REFRESH_RUN_TAIL_BYTES = 1024 * 1024;
/** Recorded failed runs the tail needs before run deaths count as recurring. */
export const CATALOG_REFRESH_RUN_MIN_FAILURES = 3;
/** Consecutive completed refreshes that applied before non-review-only operation counts as recurring. */
export const CATALOG_REFRESH_RUN_APPLIED_MIN = 3;
/**
 * Age of the newest report at which a still-recording tail counts as
 * a stale refresh: the unit runs once weekly (Mondays), so fifteen
 * days means at least two scheduled weeks produced no report.
 */
export const CATALOG_REFRESH_RUN_STALE_MS = 15 * 24 * 60 * 60 * 1000;
/** Future-skew allowance on report timestamps, the sibling feeds' one-minute tolerance for same-host clock drift. */
export const CATALOG_REFRESH_RUN_FUTURE_SKEW_MS = 60_000;
/** The writer's schema literal (refreshCatalog's report in src/core/routing/catalog-refresh.ts). */
const REPORT_SCHEMA = 'router.catalog-refresh.v1';
/** The fleet's own repository label: catalog evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;

export interface CatalogRefreshRunItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Home the journal resolves under (default: os.homedir()); the unit writes <home>/.ashlr/logs/router-catalog.jsonl. */
  homeDir?: string;
  /** Journal path override (default: <homeDir>/.ashlr/logs/router-catalog.jsonl). */
  journalPath?: string;
  /** Most items one call emits (default CATALOG_REFRESH_RUN_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring report-skew and refresh staleness (default: now). */
  now?: Date;
}

/** The dated fields a journaled report contributes to the fold — the rest of the contract is validated, not carried. */
export interface CatalogRefreshRunReport {
  atMs: number;
  utcDay: string;
  /** Whether the run applied catalog mutations; the scheduled unit never does. */
  applied: boolean;
  /** Contract-shaped source rows that probed ok / read unknown. */
  sourcesOk: number;
  sourcesUnknown: number;
  /** List sizes the newest report recorded, quoted as context only. */
  unknownModels: number;
  rejectedRules: number;
  proposedRemovals: number;
}

/** Stderr recorded in the gap before an event: classified, never quoted. */
export interface CatalogRefreshRunGap {
  /** Non-record, non-failure, non-stack lines — warnings, usage text, unclassified output. */
  strayLines: number;
  /** Lines starting `Catalog refresh failed:` — the CLI's err() verdict, exactly one per failed run. */
  failureLines: number;
  /** Maximal runs of >=3 consecutive stack-shaped lines — probable crashed-run traces. */
  crashClusters: number;
}

/** One terminal record a scheduled run left: a dated report document, an undated summary line, or an abandoned (crashed mid-write) document fragment. */
export type CatalogRefreshRunEvent =
  | { kind: 'report'; gap: CatalogRefreshRunGap; report: CatalogRefreshRunReport }
  | { kind: 'ok'; gap: CatalogRefreshRunGap; applied: boolean }
  | { kind: 'abandoned'; gap: CatalogRefreshRunGap };

/** Journal coverage the prompts state: what the bounded read and record parse actually saw. */
export interface CatalogRefreshRunCoverage {
  /** Lines that looked like documents — JSON that fails the contract — plus off-contract single-line records. */
  invalidDocs: number;
  /** Non-empty lines outside records — stderr noise, counted never quoted. */
  strayLines: number;
  /** True when the bounded tail cut older bytes: counts are a lower bound. */
  truncated: boolean;
  /** The ledger read's own state when it was not 'read'. */
  sourceState: string;
}

/** The fold's measured evidence; every count is over the retained tail only. */
export interface CatalogRefreshRunEvidence {
  /** Valid report documents in the retained tail. */
  reports: number;
  /** ISO generatedAt of the newest on-contract, non-skewed report; null when none. */
  lastReportAt: string | null;
  /** Its ms anchor for staleness math; null when none. */
  lastReportMs: number | null;
  /** The report before it, for gap-span context; null when fewer than two. */
  prevReportAt: string | null;
  /** Newest report's recorded shape, quoted as context. */
  lastReport: CatalogRefreshRunReport | null;
  /** `Catalog refresh failed:` verdicts recorded after the newest report. */
  tailFailureLines: number;
  /** Crash clusters recorded after the newest report — probable crashed runs. */
  tailCrashClusters: number;
  /** Torn report fragments recorded after the newest report — crashed mid-write runs. */
  tailAbandoned: number;
  /** `Catalog …` summary lines recorded after the newest report — completed runs that landed no --json document. */
  tailOkLines: number;
  /** Of those, how many recorded an apply (`Catalog applied:`). */
  tailOkApplied: number;
  /** Other stray stderr lines recorded after the newest report — unverified, coverage only. */
  tailStrayLines: number;
  /** Definite unmeasured-run count powering the stale axis: summary lines + failures + fragments. */
  tailUnmeasured: number;
  /** Consecutive newest completed refreshes that applied catalog mutations. */
  appliedStreak: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const utcDayOf = (atMs: number): string => new Date(atMs).toISOString().slice(0, 10);

/**
 * Pure: validate one parsed single-line record against the shape
 * cmdRouterCatalog's --json success path prints — the bare
 * router.catalog-refresh.v1 report object refreshCatalog returns.
 * The eight evidence collections are checked to array presence (their
 * entry-level contract belongs to catalogRefreshBacklogItems, which
 * folds the same reports from the artifact files); source rows are
 * counted only when they carry the writer's {id, status} shape so the
 * prompt's ok/unknown tallies stay honest. Anything else is not a
 * journaled report.
 */
export function parseCatalogRefreshRunDoc(value: unknown): CatalogRefreshRunReport | null {
  if (!isRecord(value)) return null;
  if (value['schema'] !== REPORT_SCHEMA) return null;
  const generatedAt = value['generatedAt'];
  const atMs = typeof generatedAt === 'string' ? Date.parse(generatedAt) : NaN;
  if (!Number.isFinite(atMs)) return null;
  const dryRun = value['dryRun'];
  if (typeof dryRun !== 'boolean') return null;
  const arrayFields = ['sources', 'additions', 'reappeared', 'unseen', 'deprecations', 'proposedRemovals', 'unknown', 'rejectedRules'] as const;
  for (const key of arrayFields) {
    if (!Array.isArray(value[key])) return null;
  }
  let sourcesOk = 0;
  let sourcesUnknown = 0;
  for (const entry of value['sources'] as unknown[]) {
    if (!isRecord(entry)) continue;
    const status = entry['status'];
    if (status === 'ok') sourcesOk += 1;
    else if (status === 'unknown') sourcesUnknown += 1;
  }
  return {
    atMs,
    utcDay: utcDayOf(atMs),
    applied: !dryRun,
    sourcesOk,
    sourcesUnknown,
    unknownModels: (value['unknown'] as unknown[]).length,
    rejectedRules: (value['rejectedRules'] as unknown[]).length,
    proposedRemovals: (value['proposedRemovals'] as unknown[]).length,
  };
}

/** The CLI's caught-failure verdict prefix — exactly one per failed run by the handler's return-after-error contract. */
const FAILURE_LINE = /^Catalog refresh failed:/;
/** The non---json success verdicts cmdRouterCatalog prints: `Catalog dry run: …` / `Catalog applied: …`. */
const OK_LINE = /^Catalog (dry run|applied): /;
/** A torn report's opening: the writer's JSON.stringify key order puts schema first, so a mid-write kill leaves this prefix. */
const TORN_DOC_PREFIX = '{"schema":"router.catalog-refresh.v1"';
/** Stack-shaped stderr: `at …` frames, `node:` internals and `XxxError:`/`XxxException:` lines — a probable crashed run's trace. */
const STACK_LINE = /^(?:\s+at\s|node:|(?:[A-Za-z]+)?(?:Error|Exception):)/;
/** A crash cluster needs this many consecutive stack lines — one or two `at` mentions are not a trace. */
const CRASH_CLUSTER_MIN_LINES = 3;

interface MutableGap {
  strayLines: number;
  failureLines: number;
  crashClusters: number;
  /** Consecutive stack-line run in progress; >= CRASH_CLUSTER_MIN_LINES closes one cluster. */
  stackRun: number;
}

const newGap = (): MutableGap => ({ strayLines: 0, failureLines: 0, crashClusters: 0, stackRun: 0 });

/** Fold one non-record line into the open gap's classification. */
function absorbStray(gap: MutableGap, line: string): void {
  if (FAILURE_LINE.test(line)) {
    gap.failureLines += 1;
    gap.stackRun = 0;
    return;
  }
  if (STACK_LINE.test(line)) {
    gap.stackRun += 1;
    if (gap.stackRun === CRASH_CLUSTER_MIN_LINES) gap.crashClusters += 1;
    return;
  }
  gap.stackRun = 0;
  gap.strayLines += 1;
}

const gapOut = (gap: MutableGap): CatalogRefreshRunGap => ({
  strayLines: gap.strayLines,
  failureLines: gap.failureLines,
  crashClusters: gap.crashClusters,
});

/**
 * Pure: parse one router-catalog.jsonl file's text into the ordered
 * event stream plus coverage. The writer emits exactly one line per
 * invocation — the single-line report document on --json success, the
 * one summary line on non-json success, the one failure verdict on a
 * caught throw — so each non-empty line classifies on its own: a line
 * that parses as JSON and validates is a 'report' event, a
 * `Catalog dry run:`/`Catalog applied:` line is an 'ok' event, a
 * '{'-led unparseable line opening with the writer's document prefix
 * is an 'abandoned' event (a torn mid-write report — a crashed run),
 * JSON that parses but fails the contract counts as invalidDocs, and
 * everything else is stderr absorbed into the gap classification.
 */
export function parseCatalogRefreshRunJournal(text: string): {
  events: CatalogRefreshRunEvent[];
  /** Stderr accumulated after the last record — runs that never reached a verdict. */
  tailGap: CatalogRefreshRunGap;
  coverage: Omit<CatalogRefreshRunCoverage, 'truncated' | 'sourceState'>;
} {
  const events: CatalogRefreshRunEvent[] = [];
  const coverage = { invalidDocs: 0, strayLines: 0 };
  let gap = newGap();
  const closeGap = (): CatalogRefreshRunGap => {
    const out = gapOut(gap);
    gap = newGap();
    return out;
  };
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    const okMatch = OK_LINE.exec(line);
    if (okMatch !== null) {
      events.push({ kind: 'ok', gap: closeGap(), applied: okMatch[1] === 'applied' });
      continue;
    }
    if (line.startsWith('{')) {
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        if (line.startsWith(TORN_DOC_PREFIX)) {
          events.push({ kind: 'abandoned', gap: closeGap() });
        } else {
          absorbStray(gap, line);
          coverage.strayLines += 1;
        }
        continue;
      }
      const report = parseCatalogRefreshRunDoc(value);
      if (report === null) { coverage.invalidDocs += 1; continue; }
      events.push({ kind: 'report', gap: closeGap(), report });
      continue;
    }
    absorbStray(gap, line);
    coverage.strayLines += 1;
  }
  return { events, tailGap: closeGap(), coverage };
}

/**
 * Pure: fold the ordered event stream into the tail evidence. The
 * anchor is the newest report event whose generatedAt is not past
 * the clock plus the future-skew tolerance — a skewed report is
 * corrupt evidence and cannot bound the tail. Everything after that
 * anchor (or the whole stream when no report qualifies) is the
 * unmeasured tail: summary lines, abandoned fragments, and the gap
 * stderr classified between them. Skewed reports count as coverage,
 * never as the anchor.
 *
 * The applied streak scans the whole stream's completed-run events
 * (reports and summary lines — the only verdicts that prove a
 * refresh finished) newest-to-oldest: every applied verdict extends
 * it, the first dry-run verdict breaks it, and abandoned fragments
 * are skipped because a run that died mid-write measured nothing.
 */
export function foldCatalogRefreshRunEvidence(
  events: readonly CatalogRefreshRunEvent[],
  tailGap: CatalogRefreshRunGap,
  opts: { nowMs: number; skewMs?: number },
): { evidence: CatalogRefreshRunEvidence; skewedReports: number } {
  const skewMs = opts.skewMs ?? CATALOG_REFRESH_RUN_FUTURE_SKEW_MS;
  const futureCeil = opts.nowMs + skewMs;
  let lastReportIdx = -1;
  let skewedReports = 0;
  const reports: CatalogRefreshRunReport[] = [];
  for (let i = 0; i < events.length; i += 1) {
    const event = events[i]!;
    if (event.kind !== 'report') continue;
    if (event.report.atMs > futureCeil) { skewedReports += 1; continue; }
    reports.push(event.report);
    lastReportIdx = i;
  }
  const tailEvents = lastReportIdx >= 0 ? events.slice(lastReportIdx + 1) : events;
  let tailFailureLines = 0;
  let tailCrashClusters = 0;
  let tailAbandoned = 0;
  let tailOkLines = 0;
  let tailOkApplied = 0;
  let tailStrayLines = 0;
  // Only the tail events' own gaps join the count: the anchor report's
  // gap precedes it (pre-report evidence), and each tail event's gap
  // is the stderr recorded between the previous record and it — runs
  // that happened after the newest report.
  const addGap = (gap: CatalogRefreshRunGap): void => {
    tailFailureLines += gap.failureLines;
    tailCrashClusters += gap.crashClusters;
    tailStrayLines += gap.strayLines;
  };
  for (const event of tailEvents) {
    addGap(event.gap);
    if (event.kind === 'ok') {
      tailOkLines += 1;
      if (event.applied) tailOkApplied += 1;
    } else if (event.kind === 'abandoned') {
      tailAbandoned += 1;
    }
  }
  // The EOF gap sits after the final record — always inside the tail
  // region (after the newest report, or anywhere when no report
  // exists): stderr of runs that never reached a verdict.
  addGap(tailGap);
  const last = reports.length > 0 ? reports[reports.length - 1]! : null;

  // Applied streak: consecutive newest COMPLETED refreshes that
  // mutated the catalog. Only report/ok events are completed-run
  // verdicts; abandoned fragments are skipped, never counted.
  let appliedStreak = 0;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]!;
    if (event.kind === 'abandoned') continue;
    const applied = event.kind === 'report' ? event.report.applied : event.applied;
    if (!applied) break;
    appliedStreak += 1;
  }

  const tailFailures = tailFailureLines + tailCrashClusters + tailAbandoned;
  return {
    evidence: {
      reports: reports.length,
      lastReportAt: last === null ? null : new Date(last.atMs).toISOString(),
      lastReportMs: last === null ? null : last.atMs,
      prevReportAt: reports.length > 1 ? new Date(reports[reports.length - 2]!.atMs).toISOString() : null,
      lastReport: last,
      tailFailureLines,
      tailCrashClusters,
      tailAbandoned,
      tailOkLines,
      tailOkApplied,
      tailStrayLines,
      tailUnmeasured: tailOkLines + tailFailures,
      appliedStreak,
    },
    skewedReports,
  };
}

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

function coverageNote(coverage: CatalogRefreshRunCoverage, skewedReports: number): string {
  const parts: string[] = [];
  if (coverage.invalidDocs > 0) parts.push(`${coverage.invalidDocs} line(s) failed the report contract and were not counted`);
  if (coverage.strayLines > 0) parts.push(`${coverage.strayLines} non-record stderr line(s) between records`);
  if (skewedReports > 0) parts.push(`${skewedReports} report(s) stamped past the clock-skew tolerance and were not counted`);
  if (coverage.truncated) parts.push('the bounded tail cut older records, so counts are a lower bound');
  if (coverage.sourceState !== 'read') parts.push(`the journal read state was '${coverage.sourceState}'`);
  return parts.length === 0 ? '' : ` Journal coverage: ${parts.join('; ')}.`;
}

const EVIDENCE = 'The evidence is ~/.ashlr/logs/router-catalog.jsonl under the user\'s home — the stdout+stderr sink catalogSchedule (src/core/routing/catalog-schedule.ts) gives the weekly `phm router catalog refresh --json` unit (launchd ai.ashlr.phm.router-catalog / systemd phm-router-catalog.{service,timer}, Mondays at minute 43), one single-line router.catalog-refresh.v1 report document per completed run — the same object refreshCatalog (src/core/routing/catalog-refresh.ts) also writes to <ashlr home>/router/catalog/catalog-refresh-<stamp>.json — a `Catalog dry run:`/`Catalog applied:` summary line for non-json runs, `Catalog refresh failed: <message>` for caught throws, or stack-shaped stderr for runs killed before a verdict. catalogRefreshBacklogItems already folds the report artifacts\' content evidence (failing sources, unverifiable models, rejected rules, stale removal proposals); until now the run journal itself had no reader, so a schedule dying before it could write an artifact — or drifting off --json/--apply — left no folded evidence anywhere. `phm router catalog refresh --json` reproduces a run by hand.';

const NO_CHANGE = 'If the newest report is recent again, the adverse tail was a bounded burst the later runs recovered from, the schedule was retuned or uninstalled, the catalog sources or host were legitimately down and are back, the applies were the owner\'s own reviewed workflow, or the cause is owner-side or pinned ops machinery — report no-change and name the evidence.';

function ageDaysText(ev: CatalogRefreshRunEvidence, nowMs: number): string {
  if (ev.lastReportMs === null) return 'no report has ever landed in the retained tail';
  const days = Math.floor((nowMs - ev.lastReportMs) / (24 * 60 * 60 * 1000));
  return `the newest report is ${ev.lastReportAt} (${days} day(s) old)`;
}

function reportContext(ev: CatalogRefreshRunEvidence): string {
  const last = ev.lastReport;
  if (last === null) return '';
  const probed = last.sourcesOk + last.sourcesUnknown;
  const parts = [`${probed} source(s) probed (${last.sourcesOk} ok, ${last.sourcesUnknown} unknown)`];
  if (last.unknownModels > 0) parts.push(`${last.unknownModels} unverifiable model(s)`);
  if (last.rejectedRules > 0) parts.push(`${last.rejectedRules} rejected rule(s)`);
  if (last.proposedRemovals > 0) parts.push(`${last.proposedRemovals} proposed removal(s)`);
  return ` The newest report recorded ${parts.join(', ')}.`;
}

function failurePrompt(ev: CatalogRefreshRunEvidence, coverage: CatalogRefreshRunCoverage, skewed: number, nowMs: number): string {
  const parts: string[] = [];
  if (ev.tailFailureLines > 0) parts.push(`${ev.tailFailureLines} \`Catalog refresh failed:\` verdict(s) — the CLI's own failure line, exactly one per failed run`);
  if (ev.tailCrashClusters > 0) parts.push(`${ev.tailCrashClusters} crash cluster(s) — stack-shaped stderr, probable runs killed mid-refresh`);
  if (ev.tailAbandoned > 0) parts.push(`${ev.tailAbandoned} torn report fragment(s) — runs that died mid-write`);
  const others: string[] = [];
  if (ev.tailOkLines > 0) others.push(`${ev.tailOkLines} summary line(s)`);
  if (ev.tailStrayLines > 0) others.push(`${ev.tailStrayLines} other stderr line(s)`);
  const other = others.length > 0 ? ` The same tail also recorded ${others.join(' and ')}.` : '';
  return [
    `Phantom's weekly router catalog refresh keeps dying before a verdict — ${ev.tailFailureLines + ev.tailCrashClusters + ev.tailAbandoned} recorded failed run(s) since the newest report, the self-improvement work this backlog exists for.`,
    '',
    `Each count is one scheduled \`phm router catalog refresh --json\` run (Mondays, catalogSchedule) that left stderr or a torn document but no report document and no catalog-refresh-<stamp>.json artifact: ${parts.join('; ')}.${other} ${ageDaysText(ev, nowMs)}.${reportContext(ev)}${coverageNote(coverage, skewed)}`,
    '',
    EVIDENCE,
    '',
    `Find why the runs keep failing: the caught-failure exit is cmdRouterCatalog's (src/cli/router-catalog.ts) around refreshCatalog (src/core/routing/catalog-refresh.ts) — the catalog file read (src/core/run/model-catalog-data.ts via the --catalog override or the shipped default), collectCatalogSources' provider probes (src/core/routing/catalog-sources.ts — claude/codex/devin/cursor/grok --help scans, the loopback Ollama tags endpoint, optional seat discovery), the artifact dir mkdir/writeFile under <ashlr home>/router/catalog, or anything that kills the process before the handler returns (an uncaught throw prints a stack, not a \`Catalog refresh failed:\` line). Check the newest failure text in the journal tail for the named cause, whether the installed unit's environment reaches the provider CLIs an interactive shell does, and whether the catalog file moved or changed schema. Reproduce with \`phm router catalog refresh --json\`; fix what lives in this repository and report no-change with the evidence when the cause is owner-side, a missing CLI or pinned ops machinery. ${NO_CHANGE}`,
  ].join('\n');
}

function appliedPrompt(ev: CatalogRefreshRunEvidence, coverage: CatalogRefreshRunCoverage, skewed: number, nowMs: number): string {
  const appliedOk = ev.tailOkApplied;
  const okNote = ev.tailOkLines > 0
    ? ` ${ev.tailOkLines} of the tail's summary line(s) also recorded applies (${appliedOk} applied, ${ev.tailOkLines - appliedOk} dry run).`
    : '';
  return [
    `Phantom's router catalog refresh keeps mutating the catalog — ${ev.appliedStreak} consecutive completed refreshes applied instead of reporting dry-run, the self-improvement work this backlog exists for.`,
    '',
    `The installed unit argv is fixed — catalogSchedule hardcodes \`router catalog refresh --json\` with no --apply — so every scheduled report should carry dryRun:true and write only the review-only artifact pair. A streak of applied verdicts means the installed launchd plist or systemd unit was regenerated or edited to add --apply (ops-side machinery drift), or non-unit \`phm router catalog refresh --apply\` invocations keep landing in the journal. ${ageDaysText(ev, nowMs)}.${okNote}${reportContext(ev)}${coverageNote(coverage, skewed)}`,
    '',
    EVIDENCE,
    '',
    `Find where the applies come from: check the installed unit's ProgramArguments/ExecStart for an --apply flag, whether \`phm router catalog schedule\` was re-run against a changed spec, and whether the journal's applied documents carry generatedAt stamps the unit could not have produced (manual runs). --apply writes src/core/run/model-catalog-data.ts directly — catalog mutations that skip the review-only patch flow. Fix what lives in this repository only if the schedule spec itself drifted; if the installed unit or the manual applies are owner-side or pinned ops machinery — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function stalePrompt(ev: CatalogRefreshRunEvidence, coverage: CatalogRefreshRunCoverage, skewed: number, nowMs: number): string {
  const detail: string[] = [];
  if (ev.tailOkLines > 0) detail.push(`${ev.tailOkLines} summary line(s) (${ev.tailOkApplied} applied)`);
  if (ev.tailFailureLines > 0) detail.push(`${ev.tailFailureLines} \`Catalog refresh failed:\` verdict(s)`);
  if (ev.tailCrashClusters > 0) detail.push(`${ev.tailCrashClusters} crash cluster(s)`);
  if (ev.tailAbandoned > 0) detail.push(`${ev.tailAbandoned} torn fragment(s)`);
  if (ev.tailStrayLines > 0) detail.push(`${ev.tailStrayLines} other stderr line(s)`);
  return [
    `Phantom's weekly router catalog refresh has not landed a report in weeks — ${ageDaysText(ev, nowMs)}, while the journal still records unmeasured runs, the self-improvement work this backlog exists for.`,
    '',
    `The unit runs once weekly; a report older than ${Math.round(CATALOG_REFRESH_RUN_STALE_MS / (24 * 60 * 60 * 1000))} days means at least two scheduled weeks produced no --json report document. Since that report the journal recorded only: ${detail.join(', ')} — no completed --json refresh. catalogRefreshBacklogItems folds the artifact series, so the catalog's own evidence goes quiet on the same clock: the model table stops discovering new models and stops flagging unseen ones. ${ev.prevReportAt !== null ? `The report before it was ${ev.prevReportAt}.` : ''}${reportContext(ev)}${coverageNote(coverage, skewed)}`,
    '',
    EVIDENCE,
    '',
    `Find out whether the schedule still runs and why nothing lands: check the unit is still installed and enabled (\`phm router catalog schedule\` prints it; launchctl list / systemctl --user list-timers on the host), whether the host was simply off or asleep through the weekly window, whether recent runs fail below the recurring bars or complete without --json (argv drift — the summary lines prove refreshCatalog itself still works), and whether the journal path moved. If the refresh is intentionally disabled, report no-change and name the evidence — a frozen catalog is then the designed state. ${NO_CHANGE}`,
  ].join('\n');
}

function catalogRefreshRunItem(id: string, title: string, prompt: string, repo: string): CloudBacklogItem {
  return {
    id,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt,
    area: 'router-catalog',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the scheduled router-catalog refresh run
 * journal's recurring adverse evidence: run failures, non-review-only
 * applies and a stale refresh still recording unmeasured runs — each
 * read off the tail after the newest report. Total: any read or fold
 * failure yields no items rather than throwing into discovery.
 */
export async function catalogRefreshRunBacklogItems(opts: CatalogRefreshRunItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const journalPath = opts.journalPath ?? join(home, '.ashlr', 'logs', 'router-catalog.jsonl');
    const read = await readLedgerTail(journalPath, CATALOG_REFRESH_RUN_TAIL_BYTES);
    // A missing, non-file or unreadable journal is the writer's normal
    // state — the schedule is opt-in --install — and contributes nothing.
    if (read.state !== 'read') return [];
    const parsed = parseCatalogRefreshRunJournal(read.text);
    // A journal with no records and no classified stderr is pure noise —
    // nothing to fold. A records-free journal that is ALL
    // `Catalog refresh failed:`/stack stderr still folds: every run
    // died before any verdict could land.
    if (parsed.events.length === 0
      && parsed.tailGap.strayLines === 0 && parsed.tailGap.failureLines === 0 && parsed.tailGap.crashClusters === 0) return [];
    const nowMs = (opts.now ?? new Date()).getTime();
    const { evidence, skewedReports } = foldCatalogRefreshRunEvidence(parsed.events, parsed.tailGap, { nowMs });
    const coverage: CatalogRefreshRunCoverage = {
      ...parsed.coverage,
      truncated: read.truncated,
      sourceState: read.state,
    };
    const items: CloudBacklogItem[] = [];
    let emittedRecurring = false;
    const tailFailures = evidence.tailFailureLines + evidence.tailCrashClusters + evidence.tailAbandoned;
    if (tailFailures >= CATALOG_REFRESH_RUN_MIN_FAILURES) {
      items.push(catalogRefreshRunItem(
        'catalog-refresh-run-failures',
        'Weekly router catalog refresh keeps dying before a verdict',
        failurePrompt(evidence, coverage, skewedReports, nowMs),
        repo,
      ));
      emittedRecurring = true;
    }
    if (evidence.appliedStreak >= CATALOG_REFRESH_RUN_APPLIED_MIN) {
      items.push(catalogRefreshRunItem(
        'catalog-refresh-run-applied',
        'Router catalog refresh keeps mutating the catalog',
        appliedPrompt(evidence, coverage, skewedReports, nowMs),
        repo,
      ));
      emittedRecurring = true;
    }
    const stale = evidence.lastReportMs !== null
      && nowMs - evidence.lastReportMs >= CATALOG_REFRESH_RUN_STALE_MS
      && evidence.tailUnmeasured > 0;
    if (stale && !emittedRecurring) {
      items.push(catalogRefreshRunItem(
        'catalog-refresh-run-stale',
        'Weekly router catalog refresh has not reported in weeks',
        stalePrompt(evidence, coverage, skewedReports, nowMs),
        repo,
      ));
    }
    const limit = Math.max(1, Math.min(opts.limit ?? CATALOG_REFRESH_RUN_MAX_ITEMS, CATALOG_REFRESH_RUN_ITEM_HARD_MAX));
    return items.slice(0, limit);
  } catch {
    return [];
  }
}
