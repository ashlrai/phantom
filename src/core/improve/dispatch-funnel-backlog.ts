/**
 * dispatchFunnelBacklogItems — fold the daemon tick ledger's per-tick
 * dispatch-funnel accounting into the improvement backlog.
 *
 * Why this exists: every live tick persists a `proposalProduction`
 * summary (selected/claimed/dispatched/skipped/errors/proposalsCreated/
 * noProposalDispatches plus the top bounded reasons explaining dispatch,
 * skip and error outcomes) and, on targeted drain ticks, a `drain`
 * summary (visible lane work, selected count, capped/stalled flags) on
 * each entry of the `ticks` history daemon.json keeps, capped at 100.
 * Until now the only readers were `phm daemon status`/`phm fleet status`
 * renderers that show the LAST tick's fields — so a dispatch path that
 * keeps erroring outside per-item handling, a skip or production reason
 * that keeps recurring tick after tick ('local-fleet-daily-cap',
 * 'queue-lease-lost', 'engine-failed: ...', 'unassigned', ...), and a
 * drain lane that keeps stalling or hitting its cap with visible work
 * were invisible as patterns. tick-pass-backlog folds the sibling pass
 * summaries (autoMerge/remoteHandoff/direction); this feed folds the
 * dispatch funnel beside it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. daemon.json is read through readSource's bounded
 *    no-follow whole-file read (4 MiB — many times the realistic size
 *    of 100 metadata-only ticks); nothing is written and no network is
 *    touched. Only ticks[].ts, ticks[].proposalProduction and
 *    ticks[].drain are consumed — spend, phase, backlog and dispatch
 *    trace fields never reach a prompt. A missing file (no daemon has
 *    run here) yields no items; an unreadable, oversized or
 *    unparseable file, or a `ticks` value that is not an array, yields
 *    no items — unknown stays unknown, never a guessed tally.
 *  - Recency-windowed and recurring. Only ticks whose `ts` parses
 *    inside DISPATCH_FUNNEL_WINDOW_MS of the clock count, and a cell
 *    emits only after DISPATCH_FUNNEL_RECURRING distinct in-window
 *    ticks recorded it — the fleet's RECURRING_FAILURES convention the
 *    sibling feeds apply, so one bad tick never queues a session.
 *    Ticks stamped dryRun:true — `phm daemon start --dry-run`
 *    simulations that persist with simulated funnel summaries — are
 *    excluded before any tally: a manual plan check is not fleet
 *    cadence evidence.
 *  - Recorded evidence only. A counter emits a cell only when the
 *    writer actually recorded a positive value; absent summary objects
 *    and absent fields are unknown-or-clean, never zero-evidence. The
 *    proposalProduction summary is omitted by its writer when the tick
 *    selected, claimed, settled and proposed nothing, so presence
 *    already means the dispatch pass did something.
 *  - Success vocabulary stays out. The recorded reason 'dispatched'
 *    (and 'proposal-created'/'task-error' defensively — the latter is
 *    carried by the errors cell instead) describes the healthy path or
 *    duplicates another cell, so it never emits; every other recurring
 *    reason is quoted verbatim, scrubbed and capped, and the prompt
 *    says only that the daemon recorded it — the session judges
 *    whether the cause is friction, designed backpressure or an
 *    owner-intended hold.
 *  - Fleet machinery only. The daemon, its dispatch funnel and this
 *    state file are this install's own code, so items emit only when
 *    the backlog target's repository name is 'phantom', the same
 *    last-segment rule the sibling daemon-state feeds apply.
 *  - Dedup is downstream. The item id embeds a stable hash of the cell
 *    kind and discriminator (never the counts, reasons or timestamps),
 *    so a refresh re-derives the same id and appendUserBacklogItems
 *    adds only what is new; a recovered funnel simply stops re-adding.
 *  - Every emitted prompt keeps the evidence framing: counters are
 *    quoted only as recorded, reason samples are scrubbed, flattened
 *    to one line and capped, and the brief names the writers, the
 *    consumers and the usual no-change escape.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readSource } from '../fleet/runs-parked-queue.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; the cell space is bounded by the reason vocabulary's recurrence, not by tick count. */
export const DISPATCH_FUNNEL_MAX_ITEMS = 8;
const DISPATCH_FUNNEL_ITEM_HARD_MAX = 25;
/**
 * Ticks inside the retained window a cell needs before it counts as
 * recurring — the same absolute-evidence bar TICK_PASS_RECURRING and
 * the fleet's RECURRING_FAILURES convention apply.
 */
export const DISPATCH_FUNNEL_RECURRING = 3;
/** Evidence window: the daemon ticks far more often than this, so it covers the whole retained history of a live install. */
export const DISPATCH_FUNNEL_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** daemon.json is metadata-only state; 4 MiB is many times the realistic size (100 ticks × bounded ledgers). */
const DISPATCH_FUNNEL_MAX_STATE_BYTES = 4 * 1024 * 1024;
/** The writer caps ticks at 100; the fold re-caps defensively. */
const DISPATCH_FUNNEL_MAX_TICKS = 200;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Recorded reason strings quoted inside prompts and used as cell keys, after a defensive re-scrub. */
const MAX_REASON_CHARS = 160;
const MAX_REASON_KEY_CHARS = 120;
const MAX_REASON_SAMPLES = 3;
/** reasons[] entries consumed per tick — the writer already caps at 8; the fold re-caps defensively. */
const MAX_REASONS_PER_TICK = 16;
/** Future-skew allowance on tick timestamps, same convention the sibling feeds apply. */
const DISPATCH_FUNNEL_FUTURE_SKEW_MS = 60_000;
/** The fleet's own repository label: daemon evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** State-file path named inside item prompts, relative to the ASHLR root. */
const DAEMON_STATE_RELATIVE = 'daemon.json';

/**
 * Recorded reasons[] keys that never emit a cell:
 *  - 'dispatched' is the healthy path (a dispatched item with no
 *    production record and no recorded reason);
 *  - 'proposal-created' is the success production outcome — the writer
 *    never emits it today (a proposal-created production falls through
 *    to skipReason/reason/'dispatched'), excluded defensively;
 *  - 'task-error' duplicates the dispatch-errors cell, which reads the
 *    authoritative errors counter and still fires when 'task-error' is
 *    pushed out of a tick's top-8 reasons list.
 */
const SUPPRESSED_REASON_KEYS: ReadonlySet<string> = new Set(['dispatched', 'proposal-created', 'task-error']);

export interface DispatchFunnelItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** ASHLR root override for the state file (default: ~/.ashlr, daemonStatePath()'s own resolution — ASHLR_HOME does not relocate daemon.json). */
  rootDir?: string;
  /** Most items one call emits (default DISPATCH_FUNNEL_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the evidence window (default: now). */
  now?: Date;
}

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

/** ASHLR root the daemon state file lives under: explicit override, else ~/.ashlr — daemonStatePath()'s own resolution (ASHLR_HOME is NOT consulted for daemon.json). */
function ashlrRoot(rootDir: string | undefined): string {
  if (rootDir !== undefined && rootDir.trim() !== '') return rootDir;
  return join(homedir(), '.ashlr');
}

/** Ledger-recorded text is unbounded; scrub secrets, flatten to one line and cap. */
function fieldText(value: string, max: number): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A recorded counter: a finite non-negative number; anything else is absent evidence. */
function counter(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * The cell discriminator for a recorded reason: the class prefix before
 * the first ':' — the writer's own convention (productionReason renders
 * '<outcome>: <detail>' and the dispatch path prefix-splits assigned
 * reasons the same way), so 'engine-failed: exit 1' and
 * 'engine-failed: timeout' group under 'engine-failed' while bare
 * skip-reason tokens group under themselves. Scrubbed, flattened and
 * capped; an empty result keys as 'unknown'.
 */
function reasonKeyOf(reason: string): string {
  const flat = fieldText(reason, MAX_REASON_CHARS);
  const prefix = flat.split(':', 1)[0] ?? '';
  const key = fieldText(prefix === '' ? 'unknown' : prefix, MAX_REASON_KEY_CHARS);
  return key === '' ? 'unknown' : key;
}

// ---------------------------------------------------------------------------
// Tolerant fold of daemon.json's ticks[] dispatch-funnel summaries
// ---------------------------------------------------------------------------

export interface DispatchFunnelCell {
  kind: 'dispatch-errors' | 'reason' | 'drain-stalled' | 'drain-capped';
  /** Cell discriminator: the normalized reason key or the drain mode. */
  mode?: string;
  /** In-window ticks that recorded this cell's evidence. */
  ticks: number;
  /** Summed recorded count across those ticks (errors, reason counts, or 1 per flagged tick). */
  total: number;
  /** Last recorded per-tick context value (drain lane limit, dispatch error count); null when never recorded. */
  context: number | null;
  /** Summed recorded context across hit ticks (drain visible work); null when never recorded. */
  contextTotal: number | null;
  /** Largest single-tick recorded count (reason and dispatch-errors cells); null when never recorded. */
  peak: number | null;
  /** Up to MAX_REASON_SAMPLES scrubbed full reason strings, first-seen order (reason cells). */
  reasons: string[];
  /** ISO timestamps bounding the cell's in-window observations. */
  firstSeen: string;
  lastSeen: string;
}

export interface DispatchFunnelFold {
  /** In-window ticks the fold consumed. */
  ticks: number;
  /** Ticks dropped for a missing/unparseable/out-of-window timestamp. */
  skippedTicks: number;
  /** In-window ticks excluded as dry-run simulations (the writer stamps dryRun on them). */
  dryRunTicks: number;
  /** Ticks carrying a parseable proposalProduction summary. */
  productionObserved: number;
  /** Ticks carrying a parseable drain summary. */
  drainObserved: number;
  cells: DispatchFunnelCell[];
}

interface CellKey { kind: DispatchFunnelCell['kind']; mode?: string }

function cellKeyOf(cell: DispatchFunnelCell): string {
  return `${cell.kind}${cell.mode ?? ''}`;
}

/**
 * Fold persisted daemon ticks into dispatch-funnel cells. Pure: `rows`
 * is the already-parsed `ticks` array (or any equivalent row list);
 * rows that cannot be placed inside [now-window, now+skew] are counted
 * under skippedTicks, never guessed into the window.
 */
export function foldDispatchFunnel(rows: readonly unknown[], now: Date = new Date(), windowMs: number = DISPATCH_FUNNEL_WINDOW_MS): DispatchFunnelFold {
  const nowMs = now.getTime();
  const windowStartMs = nowMs - windowMs;
  const windowEndMs = nowMs + DISPATCH_FUNNEL_FUTURE_SKEW_MS;
  const fold: DispatchFunnelFold = {
    ticks: 0, skippedTicks: 0, dryRunTicks: 0, productionObserved: 0, drainObserved: 0, cells: [],
  };
  const byKey = new Map<string, DispatchFunnelCell>();

  const cellFor = (key: CellKey, ts: string): DispatchFunnelCell => {
    const mapKey = `${key.kind}${key.mode ?? ''}`;
    let cell = byKey.get(mapKey);
    if (cell === undefined) {
      cell = {
        kind: key.kind, ...(key.mode !== undefined ? { mode: key.mode } : {}),
        ticks: 0, total: 0, context: null, contextTotal: null, peak: null, reasons: [], firstSeen: ts, lastSeen: ts,
      };
      byKey.set(mapKey, cell);
    }
    cell.ticks += 1;
    cell.lastSeen = ts;
    return cell;
  };

  for (const raw of rows.slice(-DISPATCH_FUNNEL_MAX_TICKS)) {
    if (!isRecord(raw) || typeof raw['ts'] !== 'string') { fold.skippedTicks += 1; continue; }
    const tsMs = Date.parse(raw['ts']);
    if (!Number.isFinite(tsMs) || tsMs < windowStartMs || tsMs > windowEndMs) { fold.skippedTicks += 1; continue; }
    // A --dry-run tick persists with dryRun:true and simulated funnel
    // summaries; a manual plan check is not fleet cadence evidence.
    if (raw['dryRun'] === true) { fold.dryRunTicks += 1; continue; }
    const ts = raw['ts'];
    fold.ticks += 1;

    const production = raw['proposalProduction'];
    if (isRecord(production)) {
      fold.productionObserved += 1;
      const errors = counter(production['errors']);
      if (errors !== null && errors > 0) {
        const cell = cellFor({ kind: 'dispatch-errors' }, ts);
        cell.total += errors;
        cell.context = errors;
        cell.peak = cell.peak === null || errors > cell.peak ? errors : cell.peak;
      }
      const reasons = production['reasons'];
      if (Array.isArray(reasons)) {
        for (const entry of reasons.slice(0, MAX_REASONS_PER_TICK)) {
          if (!isRecord(entry)) continue;
          const reason = entry['reason'];
          const count = counter(entry['count']);
          if (typeof reason !== 'string' || reason === '' || count === null || count <= 0) continue;
          const key = reasonKeyOf(reason);
          if (SUPPRESSED_REASON_KEYS.has(key)) continue;
          const cell = cellFor({ kind: 'reason', mode: key }, ts);
          cell.total += count;
          cell.peak = cell.peak === null || count > cell.peak ? count : cell.peak;
          const sample = fieldText(reason, MAX_REASON_CHARS);
          if (cell.reasons.length < MAX_REASON_SAMPLES && !cell.reasons.includes(sample)) {
            cell.reasons.push(sample);
          }
        }
      }
    }

    const drain = raw['drain'];
    if (isRecord(drain)) {
      fold.drainObserved += 1;
      const mode = typeof drain['mode'] === 'string' && drain['mode'] !== ''
        ? fieldText(drain['mode'], MAX_REASON_KEY_CHARS)
        : 'unknown';
      const available = counter(drain['available']);
      const limit = counter(drain['limit']);
      // stalled and capped are independent recorded flags — a tick can
      // carry both (e.g. a zero effective lane cap), so each gets its
      // own cell rather than one shadowing the other.
      for (const kind of ['drain-stalled', 'drain-capped'] as const) {
        if (drain[kind === 'drain-stalled' ? 'stalled' : 'capped'] !== true) continue;
        const cell = cellFor({ kind, mode }, ts);
        cell.total += 1;
        if (available !== null) cell.contextTotal = (cell.contextTotal ?? 0) + available;
        if (limit !== null) cell.context = limit;
      }
    }
  }

  fold.cells = [...byKey.values()]
    .sort((a, b) => b.ticks - a.ticks || cellKeyOf(a).localeCompare(cellKeyOf(b)));
  return fold;
}

// ---------------------------------------------------------------------------
// Backlog items
// ---------------------------------------------------------------------------

interface BacklogCandidate {
  item: CloudBacklogItem;
  /** Recorded tick count — the sort key, never part of the item. */
  ticks: number;
}

const REPRO = 'Reproduce the fold by reading daemon.json under ~/.ashlr directly, keeping ticks[] entries whose ts parses inside the window, then tallying the recorded fields: proposalProduction.errors positive counters (dispatch tasks that rejected outside per-item handling), proposalProduction.reasons[] entries grouped by their class prefix before the first \':\' with the success keys dispatched/proposal-created/task-error suppressed, and drain.stalled / drain.capped flags grouped by drain.mode with drain.available context. The writers are proposalProductionSummary and drainSummary in src/core/daemon/loop.ts (which omit empty summaries and compute capped/stalled), recordTick (the ticks[] persistence funnel), and the concurrent dispatch planner that assigns skipReason/production outcomes the reasons[] list tallies.';

const NO_CHANGE = 'If the window has rolled forward, the counters were a transient burst the fleet recovered from, the recorded reasons name designed backpressure or an owner-intended hold (daily budget or spend caps, quota walls, kill switch, a deliberate pause, shadow-observation dispatches running by configuration), the cause is owner-side or pinned ops machinery (credentials, billing, host resources, the installed schedules, the Security-reviewed files under contrib/mac and ~/.ashlr-runs/bin), or this checkout is not the fleet repository the state file describes — report no-change and name the evidence.';

function cellTitle(cell: DispatchFunnelCell): string {
  switch (cell.kind) {
    case 'dispatch-errors':
      return `Daemon dispatch keeps erroring outside per-item handling`.slice(0, MAX_TITLE_CHARS);
    case 'reason':
      return `Daemon dispatch keeps recording '${cell.mode ?? 'unknown'}'`.slice(0, MAX_TITLE_CHARS);
    case 'drain-stalled':
      return `Daemon '${cell.mode ?? 'unknown'}' drain keeps stalling with visible work`.slice(0, MAX_TITLE_CHARS);
    case 'drain-capped':
      return `Daemon '${cell.mode ?? 'unknown'}' drain keeps exceeding its lane cap`.slice(0, MAX_TITLE_CHARS);
  }
}

function cellPrompt(cell: DispatchFunnelCell, fold: DispatchFunnelFold): string {
  const window = `${cell.firstSeen} → ${cell.lastSeen}`;
  const observed = fold.ticks;
  const observedNote = (summary: string, observedCount: number): string =>
    `Window: ${window}. The ${summary} was recorded on ${observedCount} in-window tick(s); an absent summary means the pass selected, claimed and settled nothing, never a zero tally.`;
  let body: string;
  switch (cell.kind) {
    case 'dispatch-errors':
      body = [
        `Phantom's daemon state recorded ${cell.total} dispatch task error(s) across ${cell.ticks} of ${observed} in-window tick(s)${cell.peak !== null ? ` — up to ${cell.peak} in a single tick` : ''}. The errors counter counts dispatch tasks that rejected OUTSIDE normal per-item handling: the settled outcome never reached the skip/production accounting, so whatever the task threw was not classified into a reason. Recurring unhandled rejections mean the concurrent dispatch path has a failure mode the per-item machinery does not absorb — the fleet loses those items silently each time it recurs.`,
        '',
        observedNote('proposalProduction summary', fold.productionObserved),
      ].join('\n');
      break;
    case 'reason': {
      const reasons = cell.reasons.length === 0
        ? 'none recorded'
        : cell.reasons.map((r) => `- ${r}`).join('\n');
      body = [
        `Phantom's daemon state recorded the dispatch reason '${cell.mode ?? 'unknown'}' on ${cell.ticks} of ${observed} in-window tick(s) — ${cell.total} item outcome(s) in total${cell.peak !== null ? `, up to ${cell.peak} in a single tick` : ''}. The proposalProduction reasons list tallies the top bounded routing, skip, production and error reasons each tick recorded; reasons sharing a '<class>: <detail>' prefix group under the class. Recurring identical reasons mean the same dispatch friction — a capacity bound, a lease or quota refusal, a production outcome, an assignment gap — keeps resolving the same way tick after tick instead of being a one-off.`,
        '',
        observedNote('proposalProduction summary', fold.productionObserved),
        '',
        'Recorded reason samples (scrubbed, first-seen order):',
        reasons,
      ].join('\n');
      break;
    }
    case 'drain-stalled':
      body = [
        `Phantom's daemon state recorded the '${cell.mode ?? 'unknown'}' drain lane stalling on ${cell.ticks} of ${observed} in-window tick(s)${cell.contextTotal !== null ? ` — ${cell.contextTotal} visible lane item(s) across those ticks selected nothing` : ''}${cell.context !== null ? ` against a recorded lane cap context of ${cell.context}` : ''}. stalled means the lane had visible work before cooldown/pending/claim gates but the tick selected none of it (fairness deferrals are recorded separately and do not set the flag). A recurring stall means the targeted drain lane — today the diagnostic-reslices repair lane — persistently fails to pick up work it can see: the repair pipeline's reslice backlog sits while the lane reports healthy.`,
        '',
        observedNote('drain summary', fold.drainObserved),
      ].join('\n');
      break;
    case 'drain-capped': {
      body = [
        `Phantom's daemon state recorded the '${cell.mode ?? 'unknown'}' drain lane hitting its effective cap on ${cell.ticks} of ${observed} in-window tick(s)${cell.contextTotal !== null ? ` — ${cell.contextTotal} visible lane item(s) across those ticks` : ''}${cell.context !== null ? ` against a recorded lane cap of ${cell.context}` : ''}. capped means visible lane work exceeded what the tick's effective lane limit would select, so the lane's backlog is growing faster than its per-tick allowance drains it. A recurring cap means the targeted drain lane is chronically oversubscribed — either its cap needs revisiting or upstream producers are feeding it faster than it can work.`,
        '',
        observedNote('drain summary', fold.drainObserved),
      ].join('\n');
      break;
    }
  }
  return [
    body,
    '',
    `The ledger is ${DAEMON_STATE_RELATIVE} under ~/.ashlr; ticks[] is capped at 100 entries. \`phm daemon status --json\` and \`phm fleet status\` render only the LAST tick's proposalProduction/drain fields, so recurrence is invisible there. Ticks carrying dryRun:true are --dry-run simulations and are excluded before any tally${fold.dryRunTicks > 0 ? ` — ${fold.dryRunTicks} in-window simulation tick(s) were dropped` : ''}. ${REPRO} Find why the recorded funnel keeps producing this verdict and fix the cause in this repository — an unhandled dispatch rejection path, a skip or production reason that should resolve differently, or a drain lane that keeps starving or oversubscribing. ${NO_CHANGE}`,
  ].join('\n');
}

function cellItem(cell: DispatchFunnelCell, fold: DispatchFunnelFold, repo: string): BacklogCandidate {
  const idKey = cell.mode !== undefined ? `${cell.kind}:${cell.mode}` : cell.kind;
  const id = `dispatch-funnel-${createHash('sha256').update(idKey).digest('hex').slice(0, 16)}`;
  return {
    item: {
      id,
      title: cellTitle(cell),
      prompt: cellPrompt(cell, fold),
      area: 'daemon-tick',
      priority: 3,
      ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
    },
    ticks: cell.ticks,
  };
}

/**
 * Backlog items for the daemon tick ledger's recurring dispatch-funnel
 * outcomes — unhandled dispatch errors, recurring skip/production
 * reasons and stalled or capped drain lanes — worst-recorded first.
 * Total: any read or fold failure yields no items rather than throwing
 * into discovery.
 */
export async function dispatchFunnelBacklogItems(opts: DispatchFunnelItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const statePath = join(ashlrRoot(opts.rootDir), DAEMON_STATE_RELATIVE);
    const read = await readSource(statePath, DISPATCH_FUNNEL_MAX_STATE_BYTES, false);
    if (read.state !== 'healthy') return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(read.text);
    } catch {
      return [];
    }
    if (!isRecord(parsed)) return [];
    const ticks = parsed['ticks'];
    if (!Array.isArray(ticks)) return [];
    const fold = foldDispatchFunnel(ticks, opts.now ?? new Date());

    const candidates: BacklogCandidate[] = [];
    for (const cell of fold.cells) {
      if (cell.ticks < DISPATCH_FUNNEL_RECURRING) continue;
      candidates.push(cellItem(cell, fold, repo));
    }
    candidates.sort((a, b) => b.ticks - a.ticks || a.item.id.localeCompare(b.item.id));
    const limit = Math.max(1, Math.min(opts.limit ?? DISPATCH_FUNNEL_MAX_ITEMS, DISPATCH_FUNNEL_ITEM_HARD_MAX));
    return candidates.slice(0, limit).map((c) => c.item);
  } catch {
    return [];
  }
}
