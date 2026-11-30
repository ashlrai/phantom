/**
 * Order-notice ledger skipped deliveries → self-improvement backlog items.
 *
 * `ashlr fleet order-notices` — run inside the fleet self-tick's
 * order-notices step (src/cli/fleet-self-tick.ts →
 * src/cli/fleet-order-notices.ts) — tells Mason when a merged job served
 * one of his orders and when every job of an order is still queued on a
 * held lane. planOrderMergeNotices and planOrderBlockedNotices
 * (src/core/fleet/order-merge-notice.ts, order-blocked-notice.ts) turn
 * the order trace into notices routed to the order source's channel
 * plus any alsoChannels, and sendOrderMergeNotices appends one row per
 * terminal outcome to queue/order-notices.jsonl under the fleet runs
 * directory (~/.ashlr-runs or $ASHLR_RUNS_DIR):
 *
 *   {key, status:'sent'|'skipped', channel, at, reason?}
 *
 * key is `${entryId}:${jobId}[:${channel}]` for merge notices and
 * `${entryId}:blocked:${digest}[:${channel}]` for blocked ones — the
 * dedupe identity. A 'sent' row means a configured sender
 * (defaultSenders: email, desktop, phone, page, telegram) accepted the
 * notice; a 'skipped' row means no sender exists for that channel
 * (reason 'channel has no sender') — and because the ledger records the
 * key either way, a skipped notice is NEVER retried: Mason permanently
 * loses that order's merge or blocked notification on that channel. A
 * send that throws writes no row at all and is retried next pass, so
 * the ledger's skipped rows are the only permanent-loss evidence it
 * carries.
 *
 * Until now the ledger's only reader was the writer's own dedupe scan
 * (readOrderNoticeLedger, called inside sendOrderMergeNotices and by
 * the CLI before planning): a point-in-time "have we already recorded
 * this key" check that never folds a recurrence. The self-tick record
 * sees only that the order-notices step exited 0 — 'sent X, skipped Y,
 * failed Z' is a normal outcome — so a fleet whose orders keep arriving
 * on channels with no wired sender looked like isolated skips, never a
 * pattern, never work: every affected order's owner notification was
 * silently dropped forever while the machinery reported success.
 * orderNoticeBacklogItems carries the ledger into discoverBacklog, so
 * `phm improve discover` and the scheduler's autoDiscover queue it
 * exactly like the stuck-job, stray-stop and sibling feeds beside it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The ledger is read once through readLedgerTail's
 *    bounded no-follow tail; nothing is written and no lock, process
 *    or network is touched. A missing or unreadable file yields no
 *    items — a fresh install whose order-notices step never fired is
 *    clean, not degraded.
 *  - Rows count only under the writer's contract: status inside the
 *    writer's closed {sent, skipped} vocabulary, channel matching the
 *    [a-z0-9._-]{1,32} label orderSourceRoute and the inbox also-tag
 *    parser admit, a bounded non-empty key string, a parseable `at`,
 *    and reason as the bounded string the writer records on skipped
 *    rows (absent tolerated — it is quoted only when present). Only
 *    'skipped' rows are evidence: 'sent' rows are the healthy path and
 *    never form cells; send failures write no row and are invisible to
 *    any read-side fold. Malformed lines and off-contract rows are
 *    skipped, never guessed.
 *  - Recurring means recorded across days. A channel cell emits only
 *    when its in-window skipped rows reach ORDER_NOTICE_RECURRING
 *    across ORDER_NOTICE_MIN_DAYS distinct UTC days — one busy day of
 *    skipped notices is a burst the fleet may recover from (a sender
 *    wired mid-day, an order source retired), while skips spanning
 *    days mean orders keep arriving on a channel nothing can deliver
 *    to. The window is anchored on the clock and rows outside it —
 *    or stamped in the future — never count.
 *  - The notice keys embed source entry ids — external message
 *    identifiers (chat ids, message ids) that are not this
 *    repository's to surface. Prompts therefore quote the channel,
 *    the recorded counts, the recorded reasons and the seen window
 *    only — never keys, entry ids or notice text.
 *  - The order-notice path is this install's machinery: the senders,
 *    ledger and planners are Phantom's own code under src/core/fleet.
 *    Items therefore emit only when the backlog target's repository
 *    name is 'phantom', the same last-segment rule the sibling
 *    fleet-evidence sources apply; self-improvement pointed at
 *    another repository never inherits this install's comms evidence
 *    it cannot attribute.
 *  - Truncation is stated, never hidden. When the ledger's bounded
 *    tail cut older rows, the cell's counts are a lower bound and the
 *    prompt says so (the fleet-controller feed's convention).
 *  - Dedup is downstream. The item id hashes the cell identity
 *    (channel — never the counts, reasons or timestamps), so a
 *    refresh re-derives the same id and appendUserBacklogItems adds
 *    only what is new; a channel that recovers simply stops
 *    re-adding.
 *  - Every emitted prompt keeps the evidence framing: counts are
 *    quoted only as recorded, channel and reason strings are scrubbed,
 *    flattened and capped, and the brief carries the usual no-change
 *    escape.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { parseLedgerTs } from '../metrics/loop.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; channel cells are bounded by channel diversity. */
export const ORDER_NOTICE_MAX_ITEMS = 8;
const ORDER_NOTICE_ITEM_HARD_MAX = 25;
/**
 * Skipped notices one channel cell needs inside the window before it
 * counts as recurring — the fleet's RECURRING_FAILURES convention the
 * sibling feeds apply to their own tallies.
 */
export const ORDER_NOTICE_RECURRING = 3;
/**
 * Distinct UTC days a channel's skipped rows must span before the cell
 * counts as recurring — a same-day burst is a transient the fleet may
 * recover from, skips across days are a standing coverage gap.
 */
export const ORDER_NOTICE_MIN_DAYS = 2;
/** Evidence window: one week of order notices gives recurring patterns room without letting stale skips linger. */
export const ORDER_NOTICE_WINDOW_HOURS = 168;
/** Bounded tail for the notice ledger; a row is ~120 bytes so this covers thousands of notices. */
const ORDER_NOTICES_TAIL_BYTES = 512 * 1024;
/** Ledger file name under <runsDir>/queue/ — the writer's own path's basename. */
const ORDER_NOTICES_FILE = 'order-notices.jsonl';
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Channel labels are already bounded by the writer's own [a-z0-9._-]{1,32} route grammar; flatten, scrub and cap anyway. */
const MAX_CHANNEL_CHARS = 40;
/** Reason strings are ledger-recorded text; flatten, scrub and cap before use. */
const MAX_REASON_CHARS = 120;
/** Distinct reason tallies quoted inside one prompt. */
const MAX_PROMPT_REASONS = 4;
/** The writer's own channel grammar — orderSourceRoute and the inbox also-tag parser admit nothing wider. */
const CHANNEL_PATTERN = /^[a-z0-9._-]{1,32}$/;
/** The writer's key is `${entryId}:${jobId}[:${channel}]` or the blocked-digest variant — bounded well under this. */
const MAX_KEY_CHARS = 256;
/** The fleet's own repository label: notice evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';

export interface OrderNoticeItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding queue/order-notices.jsonl; $ASHLR_RUNS_DIR wins when set. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Evidence window in hours (default ORDER_NOTICE_WINDOW_HOURS). */
  windowHours?: number;
  /** Most items one call emits (default ORDER_NOTICE_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/** One validated skipped notice: the channel it targeted and when (epoch ms). */
export interface OrderNoticeSkip {
  channel: string;
  atMs: number;
  /** The writer's recorded reason, already scrubbed/capped; null when the row carried none. */
  reason: string | null;
}

/** One channel cell: skipped notices the ledger recorded plus the detail the prompt quotes. */
export interface OrderNoticeCell {
  /** Sanitized channel label. */
  channel: string;
  /** Skipped notices recorded inside the window. */
  count: number;
  /** Distinct UTC days the skips span inside the window. */
  days: number;
  /** Recorded reasons, most frequent first (capped at MAX_PROMPT_REASONS). */
  reasons: { text: string; count: number }[];
  /** ISO bounds of the cell's recorded skips; null when none carried a usable timestamp. */
  firstSeen: string | null;
  lastSeen: string | null;
  /** True when the source ledger's bounded tail cut older rows: counts are a lower bound. */
  lowerBound: boolean;
}

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

/** Ledger-recorded text is unbounded; scrub secrets, flatten to one line and cap. */
function fieldText(value: string, max: number): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

const inWindow = (atMs: number, cutoffMs: number, nowMs: number): boolean =>
  atMs >= cutoffMs && atMs <= nowMs;

const utcDay = (atMs: number): string => new Date(atMs).toISOString().slice(0, 10);

/**
 * Pure: the skipped-notice rows of an order-notices.jsonl tail. Only
 * status:'skipped' rows whose channel, key, timestamp and optional
 * reason validate against the writer's contract and whose `at` lands
 * inside the window count; 'sent' rows are the healthy path, and every
 * other line — malformed JSON, foreign shapes, untimestamped or
 * future-stamped rows — is skipped, never guessed.
 */
export function parseOrderNoticeSkips(text: string, cutoffMs: number, nowMs: number): OrderNoticeSkip[] {
  const out: OrderNoticeSkip[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let row: unknown;
    try { row = JSON.parse(line); } catch { continue; }
    if (row === null || typeof row !== 'object' || Array.isArray(row)) continue;
    const r = row as Record<string, unknown>;
    if (r['status'] !== 'skipped') continue;
    const channel = r['channel'];
    if (typeof channel !== 'string' || !CHANNEL_PATTERN.test(channel)) continue;
    const key = r['key'];
    if (typeof key !== 'string' || key.length === 0 || key.length > MAX_KEY_CHARS || /[\r\n\t]/.test(key)) continue;
    const atMs = parseLedgerTs(r['at']);
    if (atMs === null || !inWindow(atMs, cutoffMs, nowMs)) continue;
    const reason = r['reason'];
    out.push({
      channel,
      atMs,
      reason: typeof reason === 'string' && reason.trim() !== '' ? fieldText(reason, MAX_REASON_CHARS) : null,
    });
  }
  return out;
}

/**
 * Pure: fold validated skips into per-channel cells. The recurring bar
 * needs both ORDER_NOTICE_RECURRING rows and ORDER_NOTICE_MIN_DAYS
 * distinct UTC days, so a same-day burst — however large — never forms
 * a cell; skips that keep landing on different days are the standing
 * coverage gap this feed exists to surface.
 */
export function foldOrderNoticeCells(
  skips: readonly OrderNoticeSkip[],
  lowerBound = false,
): OrderNoticeCell[] {
  const cells = new Map<string, {
    channel: string;
    count: number;
    days: Set<string>;
    reasons: Map<string, number>;
    firstMs: number | null;
    lastMs: number | null;
  }>();
  for (const skip of skips) {
    let cell = cells.get(skip.channel);
    if (cell === undefined) {
      cell = { channel: skip.channel, count: 0, days: new Set(), reasons: new Map(), firstMs: null, lastMs: null };
      cells.set(skip.channel, cell);
    }
    cell.count += 1;
    cell.days.add(utcDay(skip.atMs));
    if (skip.reason !== null) cell.reasons.set(skip.reason, (cell.reasons.get(skip.reason) ?? 0) + 1);
    cell.firstMs = cell.firstMs === null ? skip.atMs : Math.min(cell.firstMs, skip.atMs);
    cell.lastMs = cell.lastMs === null ? skip.atMs : Math.max(cell.lastMs, skip.atMs);
  }
  return [...cells.values()]
    .filter((cell) => cell.count >= ORDER_NOTICE_RECURRING && cell.days.size >= ORDER_NOTICE_MIN_DAYS)
    .map((cell) => ({
      channel: cell.channel,
      count: cell.count,
      days: cell.days.size,
      reasons: [...cell.reasons.entries()]
        .map(([text, count]) => ({ text, count }))
        .sort((a, b) => b.count - a.count || a.text.localeCompare(b.text))
        .slice(0, MAX_PROMPT_REASONS),
      firstSeen: cell.firstMs === null ? null : new Date(cell.firstMs).toISOString(),
      lastSeen: cell.lastMs === null ? null : new Date(cell.lastMs).toISOString(),
      lowerBound,
    }))
    .sort((a, b) => b.count - a.count || a.channel.localeCompare(b.channel));
}

const NO_CHANGE = 'If the window has rolled forward, the skips were a one-off burst — orders on that channel stopped arriving, a sender was wired mid-window, or the order source was retired — or the cause is owner-only (which channels should carry order notices is the owner\'s routing decision) — report no-change and name the evidence.';

/** The evidence pointers every prompt shares; the write-only-ledger gap is named so the session can reproduce the fold. */
const EVIDENCE = 'The evidence is queue/order-notices.jsonl under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR) — the order-notices step\'s own dedupe-and-send ledger, one bounded tail read — written by sendOrderMergeNotices in src/core/fleet/order-merge-notice.ts for both merge notices (planOrderMergeNotices) and held-lane blocked notices (planOrderBlockedNotices in order-blocked-notice.ts), which share the same senders, ledger and lock. `phm fleet order-notices --json` is the live planner view; this ledger is its terminal-outcome history. Until this feed, the file\'s only reader was the writer\'s own dedupe scan.';

function reasonsText(cell: OrderNoticeCell): string {
  return cell.reasons.length === 0
    ? ''
    : ` Recorded reasons: ${cell.reasons.map((r) => `'${r.text}' ×${r.count}`).join(', ')}.`;
}

function seenText(cell: OrderNoticeCell): string {
  if (cell.firstSeen === null || cell.lastSeen === null) return '';
  return cell.firstSeen === cell.lastSeen
    ? ` Recorded ${cell.firstSeen}.`
    : ` Recorded ${cell.firstSeen} through ${cell.lastSeen}.`;
}

function boundText(cell: OrderNoticeCell): string {
  return cell.lowerBound ? ' The ledger tail was truncated, so these counts are a lower bound.' : '';
}

function orderNoticePrompt(cell: OrderNoticeCell): string {
  const channel = fieldText(cell.channel, MAX_CHANNEL_CHARS) || 'unknown';
  return [
    `Phantom's order notices keep skipping channel '${channel}' — ${cell.count} skipped notice(s) across ${cell.days} distinct day(s) inside the window, the self-improvement work this backlog exists for.`,
    '',
    `The order-notices step's ledger recorded status 'skipped' for this channel: orders keep arriving whose merge or held-lane blocked notifications route to '${channel}', but sendOrderMergeNotices found no sender for it (defaultSenders wires email, desktop, phone, page and telegram only) — and because the ledger records the notice key either way, every skipped notice is terminal: Mason was never told, and the notice is never retried.${reasonsText(cell)}${seenText(cell)}${boundText(cell)}`,
    '',
    EVIDENCE,
    '',
    `This repository owns the whole path: the sender table and ledger write in src/core/fleet/order-merge-notice.ts, the channel routing in orderSourceRoute and the inbox parsers (src/core/fleet/mason-inbox.ts), the notice planners, and the order trace itself. What to fix is a coverage decision made visible: either wire a sender for '${channel}' (a channel orders legitimately arrive on), tighten the routing so notices only target channels a sender exists for, or — if '${channel}' is a retired or typo'd source — stop letting orders route notices to it. Sends that throw write no row and retry on the next pass, so this ledger shows only terminal skips, never transient failures.`,
    '',
    `Find which orders produced the skips — join the order trace (order-trace.ts) and the inbox entries for the channel — and whether the gap is a missing sender, a mis-routed alsoChannels entry, or a dead source. Fix what lives here; if the cause is owner-only (which channels should carry order notices) — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function orderNoticeItem(cell: OrderNoticeCell, repo: string): CloudBacklogItem {
  const channel = fieldText(cell.channel, MAX_CHANNEL_CHARS) || 'unknown';
  const id = `fleet-order-notice-${createHash('sha256').update(`order-notice:${channel}`).digest('hex').slice(0, 16)}`;
  return {
    id,
    title: `Order notices keep skipping channel '${channel}'`.slice(0, MAX_TITLE_CHARS),
    prompt: orderNoticePrompt(cell),
    area: 'order-notices',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the order-notice ledger's recurring per-channel
 * skip cells. Total: any read or fold failure yields no items rather
 * than throwing into discovery.
 */
export async function orderNoticeBacklogItems(opts: OrderNoticeItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    // Same precedence the writer's own readers apply: explicit dir, then
    // a non-empty ASHLR_RUNS_DIR, then ~/.ashlr-runs.
    const envRuns = process.env['ASHLR_RUNS_DIR']?.trim();
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns !== '' ? envRuns : join(home, '.ashlr-runs'));
    const nowMs = (opts.now ?? new Date()).getTime();
    const cutoffMs = nowMs - (opts.windowHours ?? ORDER_NOTICE_WINDOW_HOURS) * 3_600_000;
    const tail = await readLedgerTail(join(runsDir, 'queue', ORDER_NOTICES_FILE), ORDER_NOTICES_TAIL_BYTES);
    if (tail.state !== 'read') return [];
    const skips = parseOrderNoticeSkips(tail.text, cutoffMs, nowMs);
    if (skips.length === 0) return [];
    const cells = foldOrderNoticeCells(skips, tail.truncated === true);
    const limit = Math.max(1, Math.min(opts.limit ?? ORDER_NOTICE_MAX_ITEMS, ORDER_NOTICE_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => orderNoticeItem(cell, repo));
  } catch {
    return [];
  }
}
