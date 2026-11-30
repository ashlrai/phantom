/**
 * Leader-thread undelivered-delivery evidence → self-improvement backlog items.
 *
 * The Leader thread (src/core/vision/leader-thread.ts) is the store every
 * proactive Leader→Mason message flows through: postLeaderMessage and
 * syncLeaderMemosToThread append one JSONL line per message to
 * ~/.ashlr/vision/leader/thread.jsonl (rotated at 1 MiB, newest 1,000
 * lines kept) with a Telegram delivery state the drain owns —
 * drainLeaderThread (src/core/comms/telegram-channel.ts), called from the
 * comms cycle (src/core/comms/dispatch.ts), offers pendingOutbound's
 * oldest-first queue of at most THREAD_LIMITS.outboundMax (20) pending
 * messages under THREAD_LIMITS.outboundMaxAgeMs (72 h) per pass, holds
 * what leader-line.ts's gateThreadMessage refuses (quiet hours, and a
 * question while another stands unanswered inside the 24 h question
 * hold), paces each send, and markDelivered counts attempts — 'failed'
 * at THREAD_LIMITS.deliveryAttempts (3). A message the drain can no
 * longer deliver — 'failed', or 'pending' past the offer window — is a
 * dead letter: Mason may never have seen that memo, question, update or
 * reply on his phone.
 *
 * readLeaderThreadUndelivered is the read-only projection that lists
 * exactly that set — every other read path syncs memos first (a write),
 * so the scan reads the log and the validated delivery index directly,
 * no lock, no sync, no write. Its only consumer was the unified inbox's
 * leader-delivery warn items — a report an operator had to open — so
 * recurring dead letters never became work even though each one is
 * content the Leader believed Mason received.
 * leaderThreadBacklogItems folds the set into discoverBacklog so `phm
 * improve discover` and the scheduler's autoDiscover queue the recurring
 * cells like every sibling feed.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The projection performs no lock, sync or write; this
 *    feed adds none either.
 *  - The reader's own verdicts stand. 'missing' is a verified-absent
 *    thread — a fresh install is clean, not degraded. 'unavailable'
 *    (an unreadable or malformed log or index — and the index is
 *    authoritative for delivery state, so its refusal hides the whole
 *    set) emits one source-health item, because pendingOutbound throws
 *    on the same read and the drain then delivers nothing at all.
 *    'degraded' (the log exceeded the read cap) marks every cell a
 *    stated lower bound.
 *  - Dead letters are a state, not a rate. The set is cumulative and
 *    bounded only by the store's rotation — items age out with their
 *    lines — so cells group the CURRENT undelivered set and quote each
 *    message's recorded post day; there is no event window. Recurring
 *    still means distinct: a cell emits only at
 *    LEADER_THREAD_MIN_ITEMS messages across LEADER_THREAD_MIN_DAYS
 *    distinct UTC days, so one burst or one unlucky message never
 *    queues a session.
 *  - Pending cells split by (kind, channel) — a question held behind
 *    the one-question gate and a memo the transport never reached are
 *    different bugs — while 'failed' stays one cell because exhausting
 *    retries is a transport verdict regardless of kind; its prompt
 *    quotes the kind and channel mix. The attempts split (never
 *    attempted vs attempted under the cap) is quoted because it
 *    separates queue starvation and gate holds from send-path failures.
 *  - Message text never enters a prompt — ids, kinds, channels, counts
 *    and timestamps only; every emitted string is scrubbed, flattened
 *    and capped, example ids must match the thread's own id shape, and
 *    each prompt keeps the no-change escape.
 *  - Only the fleet's own repository inherits items: the thread
 *    describes this install's comms with its owner and carries no repo
 *    column (the sibling fleet-evidence last-segment rule).
 *  - Dedup is downstream. The item id hashes the cell identity (state,
 *    kind, channel — never counts or timestamps), so a refresh
 *    re-derives the same id and appendUserBacklogItems adds only what
 *    is new; residue that outlives a merged fix keeps the id stable.
 */
import { createHash } from 'node:crypto';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import {
  LEADER_THREAD_ID_RE,
  readLeaderThreadUndelivered,
  THREAD_LIMITS,
  type LeaderThreadUndeliveredItem,
} from '../vision/leader-thread.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; cell count is bounded by (kind × channel) diversity. */
export const LEADER_THREAD_MAX_ITEMS = 8;
const LEADER_THREAD_ITEM_HARD_MAX = 25;
/**
 * Distinct undelivered messages one cell needs before it counts as
 * recurring — the fleet's RECURRING_FAILURES convention the sibling
 * feeds apply to their own tallies.
 */
export const LEADER_THREAD_MIN_ITEMS = 3;
/** Distinct UTC days those messages must span — one burst never queues a session. */
export const LEADER_THREAD_MIN_DAYS = 2;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Kind/channel strings are closed vocabularies; flatten, scrub and cap anyway. */
const MAX_FIELD_CHARS = 80;
/** Example message ids quoted per cell inside one prompt. */
const MAX_EXAMPLES = 3;
/** Distinct tallies quoted inside one prompt. */
const MAX_PROMPT_TALLIES = 4;
/** Days quoted inside one prompt's seen span. */
const MAX_PROMPT_DAYS = 4;
/** The fleet's own repository label: thread evidence is this install's comms, never another target's. */
const FLEET_REPO_NAME = 'phantom';

export interface LeaderThreadItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Undelivered-read seam (default readLeaderThreadUndelivered); tests inject a canned read. */
  readUndelivered?: typeof readLeaderThreadUndelivered;
  /** Most cell items one call emits (default LEADER_THREAD_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring ages and day bounds (default: now). */
  now?: Date;
}

export interface LeaderThreadTally {
  /** Sanitized recorded text (a kind, channel or attempt count). */
  text: string;
  count: number;
}

/** One dead-letter cell: pending messages grouped by (kind, channel), or the whole 'failed' set. */
export interface LeaderThreadCell {
  /** 'pending' cells are per (kind, channel); 'failed' is the single transport cell. */
  state: 'pending' | 'failed';
  /** Sanitized message kind; '' on the failed cell (the mix is in `kinds`). */
  kind: string;
  /** Sanitized message channel; '' on the failed cell (the mix is in `channels`). */
  channel: string;
  /** Undelivered messages in the cell. */
  items: number;
  /** Sorted distinct UTC days (YYYY-MM-DD) the messages were posted on; unparseable `at` contributes none. */
  days: string[];
  /** Messages that never recorded a send attempt (attempts === 0). */
  neverAttempted: number;
  /** Recorded attempt counts above zero, most frequent first (capped). */
  attempts: LeaderThreadTally[];
  /** Kind mix, most frequent first (capped); meaningful on the failed cell. */
  kinds: LeaderThreadTally[];
  /** Channel mix, most frequent first (capped); meaningful on the failed cell. */
  channels: LeaderThreadTally[];
  /** Up to MAX_EXAMPLES thread ids, newest post first; only LEADER_THREAD_ID_RE matches. */
  ids: string[];
  /** ISO bounds of the cell's message post times; null when none carried a usable timestamp. */
  firstSeen: string | null;
  lastSeen: string | null;
  /** ms epoch of the newest parseable post time; null when none parsed. */
  lastMs: number | null;
  /** True when the source read was degraded: counts are a lower bound. */
  lowerBound: boolean;
}

/** The repository name the fleet-evidence vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

/** Recorded text is bounded vocabulary but untrusted on disk; scrub, flatten and cap. */
function fieldText(value: string, max: number): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

function bump(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function tallyOf(map: Map<string, number>, max: number): LeaderThreadTally[] {
  return [...map.entries()]
    .map(([text, count]) => ({ text, count }))
    .sort((a, b) => b.count - a.count || a.text.localeCompare(b.text))
    .slice(0, max);
}

const isoOrNull = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

interface CellAcc {
  state: 'pending' | 'failed';
  kind: string;
  channel: string;
  items: number;
  days: Set<string>;
  neverAttempted: number;
  attempts: Map<string, number>;
  kinds: Map<string, number>;
  channels: Map<string, number>;
  seen: { id: string; atMs: number | null }[];
  firstMs: number | null;
  lastMs: number | null;
}

/**
 * Pure: fold the undelivered set into dead-letter cells. 'pending' items
 * group by (kind, channel) — each is a different way to be stuck; 'failed'
 * items form one transport cell since exhausting retries is kind-blind.
 * Every tally, day and example comes from the reader's own fields; an
 * unparseable `at` still counts the message but contributes no day and
 * no seen bound (unknown stays unknown). Sorted by items desc, then cell
 * key, for a stable order.
 */
export function foldLeaderThreadCells(
  items: readonly LeaderThreadUndeliveredItem[],
  lowerBound = false,
): LeaderThreadCell[] {
  const cells = new Map<string, CellAcc>();
  for (const item of items) {
    const state = item.telegram === 'failed' ? 'failed' : 'pending';
    const kind = fieldText(item.kind, MAX_FIELD_CHARS);
    const channel = fieldText(item.channel, MAX_FIELD_CHARS);
    const key = state === 'failed' ? 'failed' : `pending\u0000${kind}\u0000${channel}`;
    let cell = cells.get(key);
    if (cell === undefined) {
      cell = {
        state, kind: state === 'failed' ? '' : kind, channel: state === 'failed' ? '' : channel,
        items: 0, days: new Set(), neverAttempted: 0, attempts: new Map(),
        kinds: new Map(), channels: new Map(), seen: [], firstMs: null, lastMs: null,
      };
      cells.set(key, cell);
    }
    cell.items += 1;
    const atMs = Date.parse(item.at);
    const atOk = Number.isFinite(atMs);
    if (atOk) cell.days.add(new Date(atMs).toISOString().slice(0, 10));
    if (item.attempts === 0) cell.neverAttempted += 1;
    else bump(cell.attempts, String(item.attempts));
    bump(cell.kinds, kind === '' ? 'unknown' : kind);
    bump(cell.channels, channel === '' ? 'unknown' : channel);
    if (LEADER_THREAD_ID_RE.test(item.id)) cell.seen.push({ id: item.id, atMs: atOk ? atMs : null });
    if (atOk) {
      cell.firstMs = cell.firstMs === null ? atMs : Math.min(cell.firstMs, atMs);
      cell.lastMs = cell.lastMs === null ? atMs : Math.max(cell.lastMs, atMs);
    }
  }
  return [...cells.values()]
    .map((cell) => ({
      state: cell.state,
      kind: cell.kind,
      channel: cell.channel,
      items: cell.items,
      days: [...cell.days].sort(),
      neverAttempted: cell.neverAttempted,
      attempts: tallyOf(cell.attempts, MAX_PROMPT_TALLIES),
      kinds: tallyOf(cell.kinds, MAX_PROMPT_TALLIES),
      channels: tallyOf(cell.channels, MAX_PROMPT_TALLIES),
      ids: cell.seen
        .sort((a, b) => (b.atMs ?? -Infinity) - (a.atMs ?? -Infinity) || a.id.localeCompare(b.id))
        .slice(0, MAX_EXAMPLES)
        .map((s) => s.id),
      firstSeen: isoOrNull(cell.firstMs),
      lastSeen: isoOrNull(cell.lastMs),
      lastMs: cell.lastMs,
      lowerBound,
    }))
    .sort((a, b) => b.items - a.items || a.state.localeCompare(b.state) || a.kind.localeCompare(b.kind) || a.channel.localeCompare(b.channel));
}

const NO_CHANGE = 'If the store shows the drain healthy and these dead letters are residue from a since-fixed outage — the newest is old and nothing new accrued — the cause is owner-side Telegram credentials or chat configuration, or the messages were intentionally superseded, report no-change and name the evidence.';

/** The evidence pointers every cell prompt shares; the write-only-gap is named so the session can reproduce the fold. */
const EVIDENCE = 'The evidence is the Leader thread store at ~/.ashlr/vision/leader/ — thread.jsonl (one scrubbed JSONL line per message, rotated at 1 MiB keeping the newest 1,000 lines) and thread-index.json (the authoritative per-message Telegram delivery state: pending/sent/failed plus the recorded attempt count). postLeaderMessage and syncLeaderMemosToThread write with telegram \'pending\'; drainLeaderThread in the comms cycle (src/core/comms/dispatch.ts → src/core/comms/telegram-channel.ts) offers pendingOutbound\'s oldest-first queue — at most 20 pending messages under 72 h old per pass — holds what gateThreadMessage refuses (quiet hours; a question while another stands unanswered inside the 24 h question hold, src/core/comms/leader-line.ts), paces each send, and markDelivered counts attempts, flipping to \'failed\' at 3. readLeaderThreadUndelivered is the read-only scan listing exactly the dead letters: \'failed\', or \'pending\' past the offer window. `phm comms inbox --source leader-delivery --json` is the live warn list; this feed is its recurring-cell fold. Until now the inbox items were the only surface — a report an operator had to open — so a queue that kept starving or a send path that kept failing never became self-improvement work.';

function tallyText(tallies: readonly LeaderThreadTally[]): string {
  return tallies.map((t) => `'${t.text}' ×${t.count}`).join(', ');
}

function daysText(cell: LeaderThreadCell): string {
  const shown = cell.days.slice(0, MAX_PROMPT_DAYS).join(', ');
  const rest = cell.days.length > MAX_PROMPT_DAYS ? ` (+${cell.days.length - MAX_PROMPT_DAYS} more)` : '';
  return ` Posted on ${cell.days.length} distinct UTC day(s)${cell.days.length > 0 ? ` (${shown}${rest})` : ''}`;
}

function seenText(cell: LeaderThreadCell): string {
  if (cell.firstSeen === null || cell.lastSeen === null) return '';
  return cell.firstSeen === cell.lastSeen
    ? ` Recorded ${cell.firstSeen}.`
    : ` Recorded ${cell.firstSeen} through ${cell.lastSeen}.`;
}

function newestText(cell: LeaderThreadCell, nowMs: number): string {
  if (cell.lastMs === null) return '';
  const ageDays = Math.max(0, Math.floor((nowMs - cell.lastMs) / 86_400_000));
  return ` The newest dead letter was posted ${ageDays} day(s) ago — ${ageDays <= 7 ? 'the bleed may still be accruing' : 'check whether new dead letters still appear before treating this as live'}.`;
}

function boundText(cell: LeaderThreadCell): string {
  return cell.lowerBound ? ' The log exceeded the read cap, so these counts are a lower bound.' : '';
}

function idsText(cell: LeaderThreadCell): string {
  return cell.ids.length === 0 ? '' : ` Example message ids: ${cell.ids.join(', ')}.`;
}

function attemptsText(cell: LeaderThreadCell): string {
  return cell.attempts.length === 0 ? '' : ` Recorded attempt counts: ${tallyText(cell.attempts)}.`;
}

function ownSurfaceParagraph(transportFramed: boolean): string {
  return transportFramed
    ? `What this repository owns: the drain loop — its 20-per-pass cap, break-on-first-failure and pacing (src/core/comms/telegram-channel.ts), the send path itself (sendThreadMessage, the bot token and chat id resolution), the offer window and delivery index (src/core/vision/leader-thread.ts), the quiet-hours and one-question-at-a-time gate (src/core/comms/leader-line.ts), and the comms-cycle wiring that runs the drain (src/core/comms/dispatch.ts). Check, in order: whether the comms cycle or Telegram channel is enabled so the drain runs at all; whether one persistent send failure at the head of the queue starves the tail (each pass breaks on the first failure); whether gate holds stack past the window; or whether the cause is owner-side Telegram token/chat state — owner-only. ${NO_CHANGE}`
    : `What this repository owns: the offer window, delivery index and dead-letter definition (src/core/vision/leader-thread.ts), the drain loop — its 20-per-pass cap, break-on-first-failure and pacing (src/core/comms/telegram-channel.ts), the quiet-hours and one-question-at-a-time gate (src/core/comms/leader-line.ts), and the comms-cycle wiring that runs the drain (src/core/comms/dispatch.ts). Check, in order: whether the comms cycle or Telegram channel is enabled so the drain runs at all; whether a persistent send failure at the head of the queue starves the tail (each pass breaks on the first failure, which is why so many show zero attempts); whether gate holds stack past the window; or whether the cause is owner-side Telegram token/chat state — owner-only. ${NO_CHANGE}`;
}

function pendingPrompt(cell: LeaderThreadCell, nowMs: number): string {
  const attempted = cell.items - cell.neverAttempted;
  return [
    `Phantom's Leader keeps posting ${cell.kind || 'mixed-kind'} messages that can never reach Mason's Telegram — ${cell.items} message(s) on channel '${cell.channel || 'unknown'}' are dead letters: pending past the 72-hour drain window, so pendingOutbound will never offer them again.`,
    '',
    `Each is content the Leader believed Mason received — a memo summary, question, update or reply he may never have seen.${daysText(cell)}${seenText(cell)} Of the ${cell.items}, ${cell.neverAttempted} never recorded a send attempt and ${attempted} did.${attemptsText(cell)}${newestText(cell, nowMs)}${boundText(cell)}${idsText(cell)}`,
    '',
    EVIDENCE,
    '',
    ownSurfaceParagraph(false),
  ].join('\n');
}

function failedPrompt(cell: LeaderThreadCell, nowMs: number): string {
  return [
    `Phantom's Leader messages keep exhausting Telegram delivery — ${cell.items} message(s) burned through the ${THREAD_LIMITS.deliveryAttempts}-attempt cap and the drain marked them 'failed': the transport path is provably not delivering, whatever the kind or channel mix.`,
    '',
    `Kind mix: ${tallyText(cell.kinds)}. Channel mix: ${tallyText(cell.channels)}.${daysText(cell)}${seenText(cell)}${attemptsText(cell)}${newestText(cell, nowMs)}${boundText(cell)}${idsText(cell)}`,
    '',
    EVIDENCE,
    '',
    ownSurfaceParagraph(true),
  ].join('\n');
}

function cellPrompt(cell: LeaderThreadCell, nowMs: number): string {
  return cell.state === 'failed' ? failedPrompt(cell, nowMs) : pendingPrompt(cell, nowMs);
}

function cellTitle(cell: LeaderThreadCell): string {
  if (cell.state === 'failed') return `Leader messages keep exhausting Telegram delivery retries`.slice(0, MAX_TITLE_CHARS);
  const kind = cell.kind || 'mixed-kind';
  const channel = cell.channel || 'unknown';
  return `Leader ${kind} messages keep dying undelivered on ${channel}`.slice(0, MAX_TITLE_CHARS);
}

function cellId(cell: LeaderThreadCell, repo: string): string {
  const identity = cell.state === 'failed'
    ? `leader-thread:${repo}:failed`
    : `leader-thread:${repo}:pending:${cell.kind}:${cell.channel}`;
  return `leader-thread-${cell.state}-${createHash('sha256').update(identity).digest('hex').slice(0, 16)}`;
}

function cellItem(cell: LeaderThreadCell, repo: string, nowMs: number): CloudBacklogItem {
  return {
    id: cellId(cell, repo),
    title: cellTitle(cell),
    prompt: cellPrompt(cell, nowMs),
    area: 'leader-thread-delivery',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

function sourceItem(repo: string): CloudBacklogItem {
  const id = `leader-thread-source-${createHash('sha256').update(`leader-thread:${repo}:source`).digest('hex').slice(0, 16)}`;
  return {
    id,
    title: 'Leader thread delivery state is unreadable — the Telegram drain is blind'.slice(0, MAX_TITLE_CHARS),
    prompt: [
      'The Leader thread store exists but its delivery state cannot be read — ~/.ashlr/vision/leader/thread.jsonl is present while thread-index.json or the log failed validation, so readLeaderThreadUndelivered reports \'unavailable\' and returns no items. This is not an empty queue: pendingOutbound reads the same index, throws, and drainLeaderThread then delivers nothing at all — every Leader→Mason Telegram message is silently stuck and the dead-letter set itself is unverifiable.',
      '',
      EVIDENCE,
      '',
      'Check the store\'s shape and permissions (~/.ashlr/vision/leader/, directory 0700, files 0600), whether the index outgrew its 1 MiB cap or was corrupted, and whether the comms cycle\'s drain logs show the swallowed pendingOutbound error. Repair or reset the index only through the store\'s own writers — never hand-edit delivery state. If the thread store is legitimately being rebuilt, report no-change and name the evidence.',
    ].join('\n'),
    area: 'leader-thread-delivery',
    priority: 2,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the Leader thread's recurring dead-letter cells plus
 * the source-health item when the delivery state is unverifiable. Total:
 * any read or fold failure yields no items rather than throwing into
 * discovery.
 */
export async function leaderThreadBacklogItems(opts: LeaderThreadItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const nowMs = (opts.now ?? new Date()).getTime();
    const read = (opts.readUndelivered ?? readLeaderThreadUndelivered)({ now: () => nowMs });
    if (read.status === 'missing') return [];
    const items: CloudBacklogItem[] = [];
    if (read.status === 'unavailable') items.push(sourceItem(repo));
    const lowerBound = read.status === 'degraded';
    const cells = foldLeaderThreadCells(read.items, lowerBound)
      .filter((cell) => cell.items >= LEADER_THREAD_MIN_ITEMS && cell.days.length >= LEADER_THREAD_MIN_DAYS);
    const limit = Math.max(1, Math.min(opts.limit ?? LEADER_THREAD_MAX_ITEMS, LEADER_THREAD_ITEM_HARD_MAX));
    for (const cell of cells.slice(0, limit)) items.push(cellItem(cell, repo, nowMs));
    return items;
  } catch {
    return [];
  }
}
