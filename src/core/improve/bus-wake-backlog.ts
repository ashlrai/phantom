/**
 * Agent bus wake queue → self-improvement backlog items.
 *
 * Every wake-enabled agent-bus send appends one durable routing-only
 * hint to <runs root>/bus/wake-queue.jsonl — {kind:'bus.send', id,
 * from, to, at} — through enqueueBusWake
 * (src/core/fleet/bus-wake-queue.ts), reached from the bus-wake hook
 * (src/core/fleet/bus-wake.ts) and the unified bus's channel publish
 * (src/core/fleet/channel-bus-publish.ts). The queue is a bounded hint
 * buffer, not an archive: readers observe only the last
 * BUS_HOPLOG_READ_BYTES, the writer deduplicates by message id, and
 * compaction keeps complete rows only when the file overflows its
 * byte cap. Consumers recheck normal admission — a hint is a nudge,
 * never authority.
 *
 * Until now the queue's only readers were point-in-time surfaces —
 * the `agents bus status` wake probe (state/hints/truncated/skipped),
 * `agents bus unified` hint pages and their per-page skipped count,
 * `agents bus group read`, `work mine` and the fleet MCP work reads —
 * current queue state, never a trend. Two degraded states never
 * became work:
 *
 *  - Unreadable. readBusWakes runs the same custody chain the writer
 *    enforces — owner-owned real directories, the bus/ child exactly
 *    0700, a singly-linked owner-owned file with no group/other bits,
 *    pinned inodes rechecked after the read — and answers
 *    'unreadable' on any failure. Every consumer is then blind at
 *    once: status reports the probe degraded, unified hint resolution
 *    falls through, group reads lose their hint page, while sends keep
 *    enqueueing hints nobody can resolve. The queue's own evidence —
 *    not the bus itself — is what broke.
 *  - Damaged rows. `tail()` counts every line the observed window held
 *    that failed JSON parsing or the row contract — a torn tail row
 *    (the file not ending in a newline, the signature of a writer
 *    killed mid-append), an off-contract writer, or post-hoc
 *    corruption. The only sanctioned writer validates strictly before
 *    appending, so a skipped row is proven damage; each one is a wake
 *    hint every consumer's evidence silently dropped, and every
 *    `matched` count is a stated lower bound. Damaged rows have no
 *    timestamps, so recurrence is proven by count inside the retained
 *    window, not by days — the cell emits at
 *    BUS_WAKE_MIN_DAMAGED_ROWS, the same bar the sibling corrupt-row
 *    folds apply, so a lone torn write stays an incident the prompt's
 *    no-change escape covers.
 *
 * busWakeBacklogItems carries both into discoverBacklog, so
 * `phm improve discover` and the scheduler's autoDiscover queue them
 * like the sibling fleet-evidence sources.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. One readBusWakes call through its public bounded API;
 *    the fold writes nothing, takes no lock of its own, and touches no
 *    process or network. A verified-missing queue (the bus never ran
 *    here, or wake hints were never requested) yields no items —
 *    unknown stays unknown, never a guessed tally.
 *  - Degraded-without-proof stays silent on volume. `matched`,
 *    `truncated` and the retained `wakes` are coverage context quoted
 *    in prompts; a busy or compacted queue is designed behavior, not
 *    a cell — per-pair send volume is the hoplog fold's evidence
 *    (bus-hop-backlog.ts), not this queue's.
 *  - Fleet machinery only. The wake queue describes this install's
 *    agent bus and carries no repository column, and the fix —
 *    custody, the append contract, compaction — lives in this
 *    repository's bus machinery, so items emit only when the backlog
 *    target's repository name is 'phantom', the same last-segment
 *    rule the sibling machinery feeds apply.
 *  - Dedup is downstream. The unreadable id is fixed and the damaged
 *    id hashes only the cell kind — never counts or timestamps — so a
 *    refresh re-derives the same ids and appendUserBacklogItems adds
 *    only what is new; damage that ages out of the retained window
 *    simply stops re-adding.
 *  - Every emitted prompt keeps the evidence framing: counts are
 *    quoted only as the read recorded them, the read bounds are
 *    stated, and the brief names the store, the writer, the custody
 *    contract and the consumer surfaces with the usual no-change
 *    escape.
 */
import { createHash } from 'node:crypto';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readBusWakes } from '../fleet/bus-wake-queue.js';

/** Items one call may emit; the cell space is two queue-health signals. */
export const BUS_WAKE_BACKLOG_MAX_ITEMS = 2;
const BUS_WAKE_ITEM_HARD_MAX = 8;
/**
 * Damaged rows the observed tail must hold before the damaged cell
 * fires — the same corrupt-row bar the bottleneck and job-cost folds
 * apply. A lone torn tail is the documented one-off torn write; three
 * or more skipped rows inside the retained window means repeated
 * corruption or an off-contract writer.
 */
export const BUS_WAKE_MIN_DAMAGED_ROWS = 3;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: the wake queue is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';

/** The readBusWakes result shape, named for option and fold signatures. */
export type BusWakeRead = ReturnType<typeof readBusWakes>;

export interface BusWakeItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /**
   * Runs-root override — the parent of `bus/` that holds
   * wake-queue.jsonl (default: readBusWakes resolves
   * ASHLR_RUNS_DIR or ~/.ashlr-runs itself).
   */
  runsRoot?: string;
  /** Wake-queue read override (default: one readBusWakes call on `runsRoot`). */
  readWakes?: () => BusWakeRead;
  /** Most items one call emits (default BUS_WAKE_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
}

// ---------------------------------------------------------------------------
// Fold (pure — no I/O)
// ---------------------------------------------------------------------------

export type BusWakeCell =
  | { kind: 'unreadable' }
  | { kind: 'damaged'; skipped: number; matched: number; truncated: boolean };

/**
 * Fold one wake-queue read into its adverse cells. Pure — the caller
 * supplies the read. 'missing' is a verified-absent queue and 'ok'
 * below the damage bar is clean evidence; neither emits. Counts the
 * read could not verify arrive as null and are never coerced.
 */
export function foldBusWakeCells(read: BusWakeRead): BusWakeCell[] {
  if (read.state === 'unreadable') return [{ kind: 'unreadable' }];
  if (read.state === 'ok' && read.skipped !== null && read.skipped >= BUS_WAKE_MIN_DAMAGED_ROWS) {
    return [{
      kind: 'damaged',
      skipped: read.skipped,
      matched: read.matched ?? 0,
      truncated: read.truncated === true,
    }];
  }
  return [];
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is bus/wake-queue.jsonl under the runs root (~/.ashlr-runs or $ASHLR_RUNS_DIR): one JSON line per accepted wake-enabled bus send — {kind:\'bus.send\', id, from, to, at} — appended by enqueueBusWake (src/core/fleet/bus-wake-queue.ts) through the bus-wake hook (src/core/fleet/bus-wake.ts) and channel-bus-publish, deduplicated by message id, compacted to the observable tail on overflow, and read back only through readBusWakes — the same bounded custody-checked tail read `agents bus status`, `agents bus unified` hint pages, `agents bus group read` and `work mine` run. Hints carry no consumer-side consumption marker: a row lives until it ages out of the retained window.';

const NO_CHANGE = 'If the queue has rolled forward — the custody break was repaired, the damaged rows aged out of the retained window or were compacted away, or the damage was a one-off torn write — the newest read holds fewer than the emit bar of the firing signal, report no-change and name the evidence.';

function unreadablePrompt(): string {
  return [
    'Phantom\'s agent bus wake queue fails its custody and stability checks, so every wake-hint consumer reads nothing — the self-improvement work this backlog exists for.',
    '',
    'readBusWakes returned state \'unreadable\' for bus/wake-queue.jsonl under the runs root: a symlink, nonregular file, permissive or foreign-owned storage, an unstable read, or a directory identity the pinned-inode checks refuse. matched, truncated and skipped are all unknown — no count is claimed.',
    '',
    EVIDENCE,
    '',
    'Until the queue reads cleanly, `agents bus status` reports the wake probe degraded, `agents bus unified` hint resolution falls through, group reads lose their hint page and `work mine` sees no hints — while sends keep enqueueing wake hints nobody can resolve, so the queue silently accumulates dead evidence. Find what broke custody (a writer creating bus/ or the file with loose modes, a symlink swap, a same-owner directory rename the pinned-inode checks refuse) and restore the contract enqueueBusWake enforces: owner-owned real directories, bus/ exactly 0700, a singly-linked owner-owned file with no group/other permission bits. If the queue was deliberately removed and wake hints are simply unused, report no-change and name the evidence. ' + NO_CHANGE,
  ].join('\n');
}

function damagedPrompt(cell: Extract<BusWakeCell, { kind: 'damaged' }>): string {
  const coverage = cell.truncated
    ? ` The tail is itself a lower bound: ${cell.matched} validated wake hint(s) were matched inside the observed window and older rows or matched hints sit beyond what the read returned.`
    : ` The observed window held ${cell.matched} validated wake hint(s).`;
  return [
    `Phantom's agent bus wake queue tail holds ${cell.skipped} damaged row(s) — lines the bounded read could not parse or validate — the self-improvement work this backlog exists for.`,
    '',
    `Every line in bus/wake-queue.jsonl should be one enqueueBusWake append — {kind:'bus.send', id, from, to, at} — because the only sanctioned writer validates strictly before writing. A skipped row is therefore proven damage: a torn tail left by a writer killed mid-append, an off-contract writer, or post-hoc corruption.${coverage} Each damaged row is a wake hint every consumer's evidence silently dropped.`,
    '',
    EVIDENCE,
    '',
    'Find the damage source: check for writers appending to the queue outside enqueueBusWake (the file is mode-0600 under a 0700 bus/ directory, so suspect the same-owner machinery first), processes killed mid-append leaving torn tails, and whether compaction is keeping malformed complete lines inside the retained window longer than intended. If the damage was a one-off torn write the queue has since rolled past — the newest read counts fewer than the emit bar of skipped rows — report no-change and name the evidence. ' + NO_CHANGE,
  ].join('\n');
}

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

function toItem(cell: BusWakeCell, repo: string): CloudBacklogItem {
  if (cell.kind === 'unreadable') {
    return {
      id: 'buswake-queue-unreadable',
      title: 'Agent bus wake queue is unreadable'.slice(0, MAX_TITLE_CHARS),
      prompt: unreadablePrompt(),
      area: 'agent-bus',
      priority: 3,
      ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
    };
  }
  return {
    id: `buswake-damaged-${sha('buswake:damaged')}`,
    title: `Agent bus wake queue tail holds ${cell.skipped} damaged row(s)`.slice(0, MAX_TITLE_CHARS),
    prompt: damagedPrompt(cell),
    area: 'agent-bus',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the bus wake queue's degraded states. Total:
 * another repository, a failed read or any internal error yields no
 * items rather than throwing into discovery.
 */
export async function busWakeBacklogItems(opts: BusWakeItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const read = opts.readWakes !== undefined
      ? opts.readWakes()
      : readBusWakes({ root: opts.runsRoot });
    const cells = foldBusWakeCells(read);
    const limit = Math.max(1, Math.min(opts.limit ?? BUS_WAKE_BACKLOG_MAX_ITEMS, BUS_WAKE_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => toItem(cell, repo));
  } catch {
    return [];
  }
}
