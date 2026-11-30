/**
 * MASON-INBOX channel-ack owed set → self-improvement backlog items.
 *
 * Every MASON-INBOX.md entry that carries a `[src:<channel> id:…]`
 * marker owes its channel one short acknowledgement ("Got it: …").
 * Two writers keep that promise:
 *
 *  - `acknowledgeInboxEntries` (src/core/fleet/inbox-ack.ts) — called by
 *    the planner brief (src/core/fleet/planner-brief.ts) and by
 *    `phm fleet inbox-acks --flush` — plans one ack per unseen entry,
 *    sends it through the channel's sender (desktop/phone/page → the
 *    bus inbox, telegram → the Leader thread, email → the reply-eml
 *    outbox when configured), and appends `{entryId, status}` to
 *    queue/inbox-acks.jsonl. Entries with no channel are recorded
 *    'skipped' ('legacy entry has no channel'); entries on a channel
 *    with no sender are recorded 'skipped' ('channel has no sender').
 *  - A dated leader reply in MASON-OUTBOX.md or PLAN-LOG.md counts as
 *    the ack without a ledger row (`phm fleet inbox-acks` shows it as
 *    'acked' with `ackedBy: plan-log …`).
 *
 * `readInboxAcks` (src/core/fleet/inbox-acks-read.ts) is the one shared
 * read behind `phm fleet inbox-acks` and the unified inbox's
 * 'inbox-acks' source: it folds the newest entries of the bounded
 * MASON-INBOX.md tail against the ack ledger and both reply journals
 * into per-entry states — 'acked', 'skipped', 'pending', 'no-channel'.
 *
 * The gap this feed closes: a send that THROWS is swallowed.
 * `acknowledgeInboxEntries` runs `try { await send(ack) } catch {
 * continue }` and records nothing — no failure row, no attempt count,
 * no journal anywhere. The ack ledger only ever holds 'acked' and
 * 'skipped' decisions, so a channel whose sender keeps failing
 * (bus inbox append throwing 'bus unavailable', the Leader-thread post
 * failing, the reply-eml outbox write failing) produces entries that
 * stay 'pending' forever with zero recorded evidence — the only trace
 * is the owed set itself never shrinking. Until now the only surface
 * was `phm fleet inbox-acks`, a report an operator had to open; a
 * reply path that kept failing never became self-improvement work.
 * inboxAcksBacklogItems carries the owed set into discoverBacklog.
 *
 * Cells (adverse only — 'acked' and 'skipped' are designed outcomes and
 * never emit):
 *
 *  - 'pending' per channel: entries with a channel, no acked/skipped
 *    ledger row and no answering reply, whose own timestamp is at least
 *    INBOX_ACKS_STALE_MS old. The self-tick 'inbox-acks' step and every
 *    planner brief pass retry pending acks, so an entry still pending
 *    two days later means sends are not landing — the silent
 *    catch-continue failure path above. Grouped by channel because the
 *    sender (and therefore the failing transport) is per-channel.
 *  - 'no-channel': entries with no `[src:]` channel marker that are at
 *    least INBOX_ACKS_STALE_MS old and still carry no skipped ledger
 *    row — `acknowledgeInboxEntries` records 'skipped' for exactly
 *    these on every pass that sees them, so one this old means the ack
 *    pass is not reaching it at all (the pass not running is covered
 *    by the self-tick health folds; this cell is the entry-level
 *    residue that remains when passes run but never classify the
 *    entry).
 *
 * A cell emits only at the fleet's recurring bar — INBOX_ACKS_MIN_ITEMS
 * stale entries across INBOX_ACKS_MIN_DAYS distinct UTC days (the
 * entry's own timestamp date, never the read date) — so one burst or a
 * single stuck entry never queues a session.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The whole fold runs on one `readInboxAcks` call — the
 *    same bounded, never-throwing read the CLI and unified inbox
 *    share (256 KiB MASON-INBOX tail, the ack ledger, bounded reply
 *    journals). Nothing is written and no lock, process or network is
 *    touched. A missing inbox is a verified-empty window and yields no
 *    items; an unreadable inbox or ack ledger yields the source-health
 *    item instead — when the ledger cannot be read every entry
 *    misclassifies as pending/no-channel, so cells are suppressed and
 *    only the blindness is reported.
 *  - Entry timestamps come from `inboxEntryMs` on the row's own raw
 *    entry (ISO channel line or legacy `## … ET` heading); an
 *    unparseable stamp can neither prove staleness nor supply a day,
 *    so the row never joins a cell and is counted as unstamped —
 *    unknown stays unknown, never aged by guesswork.
 *  - Degraded reply journals make 'pending' an UPPER bound (an
 *    answering reply may sit in the unread part), and a truncated
 *    inbox tail or a page cut by the entry limit makes every count a
 *    LOWER bound — both are quoted in the prompt, never silently
 *    resolved.
 *  - Recipient handles, entry text and reason strings are never
 *    quoted: entryIds must match the marker's own id alphabet to be
 *    named, channel/reason text is scrubbed, flattened and capped.
 *  - Only the fleet's own repository inherits items: the inbox
 *    describes this install's comms with its owner and carries no repo
 *    column (the sibling fleet-evidence last-segment rule).
 *  - Dedup is downstream. The item id hashes the cell identity (state,
 *    channel — never counts or timestamps), so a refresh re-derives
 *    the same id and appendUserBacklogItems adds only what is new.
 */
import { createHash } from 'node:crypto';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { inboxEntryMs } from '../fleet/inbox-ack-match.js';
import {
  INBOX_ACKS_LIMIT_MAX,
  readInboxAcks,
  type InboxAckReportRow,
  type InboxAcksRead,
} from '../fleet/inbox-acks-read.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; cell count is bounded by channel diversity plus the no-channel cell. */
export const INBOX_ACKS_MAX_ITEMS = 8;
const INBOX_ACKS_ITEM_HARD_MAX = 25;
/**
 * Owed acks younger than this are inside the normal retry cadence — the
 * self-tick 'inbox-acks' step, the planner brief pass and `--flush` all
 * re-attempt pending sends, and hosts sleep (fleet-awake exists because
 * they do), so two days is the bound past which "not sent yet" stops
 * being patience and starts being failure.
 */
export const INBOX_ACKS_STALE_MS = 48 * 3_600_000;
/** Stale entries one cell needs before it counts as recurring — the fleet's RECURRING_FAILURES convention. */
export const INBOX_ACKS_MIN_ITEMS = 3;
/** Distinct UTC days those entries must span — one burst never queues a session. */
export const INBOX_ACKS_MIN_DAYS = 2;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Channel/reason strings are bounded vocabulary but untrusted on disk; flatten, scrub and cap anyway. */
const MAX_FIELD_CHARS = 80;
/** Example entry ids quoted per cell inside one prompt. */
const MAX_EXAMPLES = 3;
/** Days quoted inside one prompt's seen span. */
const MAX_PROMPT_DAYS = 4;
/** The fleet's own repository label: inbox evidence is this install's comms, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** The `[src:… id:…]` marker's own id alphabet (inboxAckEntry) — anything else is never quoted. */
const ENTRY_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;

export interface InboxAcksItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding leader/MASON-INBOX.md and queue/inbox-acks.jsonl; default $ASHLR_RUNS_DIR else ~/.ashlr-runs (the reader's own resolution). */
  runsDir?: string;
  /** Read seam (default readInboxAcks); tests inject a canned read. */
  readAcks?: (opts: { runsDir?: string; limit?: number }) => Promise<InboxAcksRead>;
  /** Clock anchoring staleness and day bounds (default: now). */
  now?: Date;
  /** Most cell items one call emits (default INBOX_ACKS_MAX_ITEMS, hard-capped). */
  limit?: number;
}

export interface InboxAckTally {
  /** Sanitized recorded text (a channel, reason or 'unknown'). */
  text: string;
  count: number;
}

/** One stuck-ack cell: stale pending entries per channel, or the whole aged no-channel set. */
export interface InboxAckCell {
  /** 'pending' cells are per channel; 'no-channel' is the single unclassified set. */
  state: 'pending' | 'no-channel';
  /** Sanitized entry channel; '' on the no-channel cell. */
  channel: string;
  /** Stale un-acked entries in the cell. */
  items: number;
  /** Sorted distinct UTC days (YYYY-MM-DD) the entries were posted on. */
  days: string[];
  /** Reason mix, most frequent first (capped); meaningful on the no-channel cell. */
  reasons: InboxAckTally[];
  /** Up to MAX_EXAMPLES entry ids, newest entry first; only ENTRY_ID_RE matches. */
  ids: string[];
  /** ISO bounds of the cell's entry times; null when none carried a usable timestamp. */
  firstSeen: string | null;
  lastSeen: string | null;
  /** ms epoch of the newest parseable entry time; null when none parsed. */
  lastMs: number | null;
  /** True when the inbox tail/page bound cut the window: counts are a lower bound. */
  lowerBound: boolean;
  /** True on pending cells when reply journals were degraded: pending may overcount. */
  pendingUpperBound: boolean;
}

export interface InboxAckFoldResult {
  cells: InboxAckCell[];
  /** Pending/no-channel rows whose entry timestamp could not be parsed — never aged, never counted. */
  unstamped: number;
}

/** The repository name the fleet-evidence vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

/** Recorded text is bounded vocabulary but untrusted on disk; scrub, flatten and cap. */
function fieldText(value: string | null | undefined, max: number): string {
  return scrubSecrets(value ?? '').replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

function bump(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function tallyOf(map: Map<string, number>, max: number): InboxAckTally[] {
  return [...map.entries()]
    .map(([text, count]) => ({ text, count }))
    .sort((a, b) => b.count - a.count || a.text.localeCompare(b.text))
    .slice(0, max);
}

const isoOrNull = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

interface CellAcc {
  state: 'pending' | 'no-channel';
  channel: string;
  items: number;
  days: Set<string>;
  reasons: Map<string, number>;
  seen: { id: string; atMs: number }[];
  firstMs: number | null;
  lastMs: number | null;
}

/**
 * Pure: fold the ack-state read's rows into stale-ack cells. Only
 * 'pending' and 'no-channel' rows whose own entry timestamp is at least
 * `staleMs` old are evidence — younger rows are inside the retry
 * cadence, 'acked'/'skipped' are designed outcomes, and an unparseable
 * stamp can prove neither age nor day so it is counted unstamped and
 * left out. `lowerBound`/`pendingUpperBound` are the read's own
 * coverage flags carried onto every cell verbatim.
 */
export function foldInboxAckCells(
  rows: readonly InboxAckReportRow[],
  opts: { nowMs: number; staleMs?: number; lowerBound?: boolean; pendingUpperBound?: boolean },
): InboxAckFoldResult {
  const staleMs = opts.staleMs ?? INBOX_ACKS_STALE_MS;
  const lowerBound = opts.lowerBound === true;
  const pendingUpperBound = opts.pendingUpperBound === true;
  const cells = new Map<string, CellAcc>();
  let unstamped = 0;
  for (const row of rows) {
    if (row.state !== 'pending' && row.state !== 'no-channel') continue;
    const atMs = inboxEntryMs(row.raw);
    if (!Number.isFinite(atMs)) { unstamped += 1; continue; }
    if (atMs > opts.nowMs - staleMs) continue;
    const channel = row.state === 'pending' ? fieldText(row.channel, MAX_FIELD_CHARS) : '';
    const key = row.state === 'pending' ? `pending\u0000${channel}` : 'no-channel';
    let cell = cells.get(key);
    if (cell === undefined) {
      cell = {
        state: row.state, channel, items: 0, days: new Set(), reasons: new Map(),
        seen: [], firstMs: null, lastMs: null,
      };
      cells.set(key, cell);
    }
    cell.items += 1;
    cell.days.add(new Date(atMs).toISOString().slice(0, 10));
    bump(cell.reasons, fieldText(row.reason, MAX_FIELD_CHARS) || 'unknown');
    if (ENTRY_ID_RE.test(row.entryId)) cell.seen.push({ id: row.entryId, atMs });
    cell.firstMs = cell.firstMs === null ? atMs : Math.min(cell.firstMs, atMs);
    cell.lastMs = cell.lastMs === null ? atMs : Math.max(cell.lastMs, atMs);
  }
  return {
    unstamped,
    cells: [...cells.values()]
      .map((cell) => ({
        state: cell.state,
        channel: cell.channel,
        items: cell.items,
        days: [...cell.days].sort(),
        reasons: tallyOf(cell.reasons, 4),
        ids: cell.seen
          .sort((a, b) => b.atMs - a.atMs || a.id.localeCompare(b.id))
          .slice(0, MAX_EXAMPLES)
          .map((s) => s.id),
        firstSeen: isoOrNull(cell.firstMs),
        lastSeen: isoOrNull(cell.lastMs),
        lastMs: cell.lastMs,
        lowerBound,
        pendingUpperBound: cell.state === 'pending' && pendingUpperBound,
      }))
      .sort((a, b) => b.items - a.items || a.state.localeCompare(b.state) || a.channel.localeCompare(b.channel)),
  };
}

const NO_CHANGE = 'If the owed set is residue from a since-fixed outage — the newest stale entry is old and nothing new accrued — the sends were intentionally disabled (comms paused, kill switch, owner approvals missing), the channels have no configured senders by design, or the cause is owner-side transport state (bus inbox availability, Telegram credentials, the email-drop outbox config, PLAN-LOG reply coverage) — report no-change and name the evidence.';

/** The evidence pointers every cell prompt shares; the silent-failure gap is named so the session can reproduce the fold. */
const EVIDENCE = 'The evidence is the MASON-INBOX ack read (src/core/fleet/inbox-acks-read.ts, readInboxAcks — the one implementation `phm fleet inbox-acks` and the unified inbox\'s \'inbox-acks\' source share): the newest entries of the 256 KiB MASON-INBOX.md tail under the runs root (<runs>/leader/MASON-INBOX.md — $ASHLR_RUNS_DIR when set, else ~/.ashlr-runs), each classified acked | skipped | pending | no-channel against queue/inbox-acks.jsonl (the ack ledger — {entryId, status, reason} rows, acked/skipped only, no timestamps, no failure rows) and the MASON-OUTBOX.md + PLAN-LOG.md reply journals. acknowledgeInboxEntries (src/core/fleet/inbox-ack.ts) is the sender: the planner brief (src/core/fleet/planner-brief.ts) and `phm fleet inbox-acks --flush` call it, it plans one ack per unseen channel-marked entry, sends through the channel\'s sender — desktop/phone/page via appendBusInbox, telegram via postLeaderMessage, email via the reply-eml outbox when the email-drop config is ok — and appends {entryId, status} only on success or a designed skip. A send that throws hits `catch { continue }`: no row, no count, nothing — the entry simply stays \'pending\' in this read forever, which is the only trace a failing send path leaves. The self-tick \'inbox-acks\' step (src/core/fleet/self-tick.ts, wired in src/cli/fleet-self-tick.ts) re-runs the flush on the host timer. Until now the owed set was a point-in-time report an operator had to open — never a trend — so a reply path that kept failing never became work.';

function tallyText(tallies: readonly InboxAckTally[]): string {
  return tallies.map((t) => `'${t.text}' ×${t.count}`).join(', ');
}

function daysText(cell: InboxAckCell): string {
  const shown = cell.days.slice(0, MAX_PROMPT_DAYS).join(', ');
  const rest = cell.days.length > MAX_PROMPT_DAYS ? ` (+${cell.days.length - MAX_PROMPT_DAYS} more)` : '';
  return ` Posted on ${cell.days.length} distinct UTC day(s)${cell.days.length > 0 ? ` (${shown}${rest})` : ''}`;
}

function seenText(cell: InboxAckCell): string {
  if (cell.firstSeen === null || cell.lastSeen === null) return '';
  return cell.firstSeen === cell.lastSeen
    ? ` Recorded ${cell.firstSeen}.`
    : ` Recorded ${cell.firstSeen} through ${cell.lastSeen}.`;
}

function newestText(cell: InboxAckCell, nowMs: number): string {
  if (cell.lastMs === null) return '';
  const ageDays = Math.max(0, Math.floor((nowMs - cell.lastMs) / 86_400_000));
  return ` The newest stuck entry was posted ${ageDays} day(s) ago — ${ageDays <= 7 ? 'the bleed may still be accruing' : 'check whether new stuck entries still appear before treating this as live'}.`;
}

function boundText(cell: InboxAckCell, unstamped: number): string {
  const parts: string[] = [];
  if (cell.lowerBound) parts.push(' The inbox tail or entry page bound cut the window, so these counts are a lower bound.');
  if (cell.pendingUpperBound) parts.push(' The reply journals were partially unreadable, so pending may overcount — an answering reply could sit in the unread part; verify each entry before acting.');
  if (unstamped > 0) parts.push(` ${unstamped} further pending/no-channel row(s) carried an unparseable timestamp and were never aged — unknown, not counted.`);
  return parts.join('');
}

function idsText(cell: InboxAckCell): string {
  return cell.ids.length === 0 ? '' : ` Example entry ids: ${cell.ids.join(', ')}.`;
}

function reasonsText(cell: InboxAckCell): string {
  return cell.reasons.length === 0 ? '' : ` Recorded reasons: ${tallyText(cell.reasons)}.`;
}

function ownSurfaceParagraph(): string {
  return 'What this repository owns: the ack planner and sender map (src/core/fleet/inbox-ack.ts — planInboxAcks, defaultSenders, the catch-continue send loop), the channel transports themselves (appendBusInbox for desktop/phone/page, postLeaderMessage for telegram, the email-drop reply-eml outbox), the owed-set read (src/core/fleet/inbox-acks-read.ts), the planner-brief call site (src/core/fleet/planner-brief.ts) and the self-tick \'inbox-acks\' step (src/core/fleet/self-tick.ts, src/cli/fleet-self-tick.ts). Check, in order: whether the self-tick pass and planner briefs are running at all (queue/self-tick.jsonl health is folded elsewhere); whether one channel\'s sender throws every pass — postBusAck throws \'bus unavailable\' when appendBusInbox refuses, postLeaderMessage fails with the thread store, the email sender exists only when the drop config reads ok; whether comms is paused or kill-switched (those gates are designed holds, not failures); or whether the cause is owner-side transport state — owner-only. A \'no-channel\' cell instead means entries arrive without the [src:…] marker or bypass the planner brief\'s entry list, so the skip path never sees them. ' + NO_CHANGE;
}

function pendingPrompt(cell: InboxAckCell, nowMs: number, unstamped: number): string {
  const channel = cell.channel || 'unknown';
  return [
    `Phantom's MASON-INBOX acknowledgements keep failing to send on channel '${channel}' — ${cell.items} entr${cell.items === 1 ? 'y is' : 'ies are'} owed a channel ack, none recorded 'acked' or 'skipped', and no leader reply answered them, with each entry at least ${Math.round(INBOX_ACKS_STALE_MS / 86_400_000)} days old.`,
    '',
    `Every planner brief pass and every self-tick 'inbox-acks' flush re-attempts pending acks, and a failed send records NOTHING — the catch-continue path appends no row — so entries this old mean the '${channel}' sender has been throwing (or never being reached) across days, not merely lagging.${daysText(cell)}${seenText(cell)}${reasonsText(cell)}${newestText(cell, nowMs)}${boundText(cell, unstamped)}${idsText(cell)}`,
    '',
    EVIDENCE,
    '',
    ownSurfaceParagraph(),
  ].join('\n');
}

function noChannelPrompt(cell: InboxAckCell, nowMs: number, unstamped: number): string {
  return [
    `Phantom's MASON-INBOX holds entries that can never be channel-acknowledged and were never classified — ${cell.items} entr${cell.items === 1 ? 'y is' : 'ies are'} at least ${Math.round(INBOX_ACKS_STALE_MS / 86_400_000)} days old with no [src:…] channel marker and no 'skipped' ledger row.`,
    '',
    `acknowledgeInboxEntries records 'skipped' ('legacy entry has no channel') for exactly these entries on every pass that sees them, so one this old means the ack pass is not reaching it — the entry bypassed the planner brief's entry list, or the passes that should classify it are not running.${daysText(cell)}${seenText(cell)}${reasonsText(cell)}${newestText(cell, nowMs)}${boundText(cell, unstamped)}${idsText(cell)}`,
    '',
    EVIDENCE,
    '',
    ownSurfaceParagraph(),
  ].join('\n');
}

function cellPrompt(cell: InboxAckCell, nowMs: number, unstamped: number): string {
  return cell.state === 'pending' ? pendingPrompt(cell, nowMs, unstamped) : noChannelPrompt(cell, nowMs, unstamped);
}

function cellTitle(cell: InboxAckCell): string {
  if (cell.state === 'no-channel') return 'Mason inbox entries sit un-ackable — the ack pass never classifies them'.slice(0, MAX_TITLE_CHARS);
  const channel = cell.channel || 'unknown';
  return `Mason inbox acks keep failing to send on ${channel}`.slice(0, MAX_TITLE_CHARS);
}

function cellId(cell: InboxAckCell, repo: string): string {
  const identity = cell.state === 'pending'
    ? `inbox-acks:${repo}:pending:${cell.channel}`
    : `inbox-acks:${repo}:no-channel`;
  return `inbox-acks-${cell.state}-${createHash('sha256').update(identity).digest('hex').slice(0, 16)}`;
}

function cellItem(cell: InboxAckCell, repo: string, nowMs: number, unstamped: number): CloudBacklogItem {
  return {
    id: cellId(cell, repo),
    title: cellTitle(cell),
    prompt: cellPrompt(cell, nowMs, unstamped),
    area: 'inbox-acks',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

function sourceItem(repo: string, missing: string[]): CloudBacklogItem {
  const id = `inbox-acks-source-${createHash('sha256').update(`inbox-acks:${repo}:source`).digest('hex').slice(0, 16)}`;
  return {
    id,
    title: 'Mason inbox ack state is unreadable — the owed-ack set is blind'.slice(0, MAX_TITLE_CHARS),
    prompt: [
      `The MASON-INBOX ack read cannot verify its stores — ${missing.join(' and ')} unreadable — so readInboxAcks reports 'unavailable' and no per-entry ack state can be computed. This is not an empty owed set: acknowledgeInboxEntries reads the same ack ledger before recording, so while queue/inbox-acks.jsonl is unreadable every ack attempt throws inside its own guard and records nothing — pending acknowledgements may be silently accumulating with no ledger row to prove it.`,
      '',
      EVIDENCE,
      '',
      'Check the stores\' shape and permissions (<runs>/leader/MASON-INBOX.md and <runs>/queue/inbox-acks.jsonl, private 0600/0700 under the runs root), whether the ledger outgrew a bound or was corrupted, and whether `phm fleet inbox-acks --json` reproduces the same unavailable state. Repair or reset the ledger only through the writers\' own paths — never hand-edit ack state. If the stores are legitimately being rebuilt, report no-change and name the evidence.',
    ].join('\n'),
    area: 'inbox-acks',
    priority: 2,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the MASON-INBOX owed-ack set's recurring stale cells
 * plus the source-health item when the ack state itself is unverifiable.
 * Total: any read or fold failure yields no items rather than throwing
 * into discovery.
 */
export async function inboxAcksBacklogItems(opts: InboxAcksItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const nowMs = (opts.now ?? new Date()).getTime();
    const read = await (opts.readAcks ?? readInboxAcks)({ runsDir: opts.runsDir, limit: INBOX_ACKS_LIMIT_MAX });
    if (read.inbox === 'missing') return [];
    const missing: string[] = [];
    if (read.inbox === 'unavailable') missing.push('MASON-INBOX.md');
    if (read.ledger === 'unavailable') missing.push('the ack ledger');
    if (missing.length > 0) return [sourceItem(repo, missing)];
    const lowerBound = read.tailTruncated === true || (read.omitted ?? 0) > 0;
    const { cells, unstamped } = foldInboxAckCells(read.entries, {
      nowMs,
      lowerBound,
      pendingUpperBound: read.replies === 'degraded',
    });
    const items: CloudBacklogItem[] = [];
    const limit = Math.max(1, Math.min(opts.limit ?? INBOX_ACKS_MAX_ITEMS, INBOX_ACKS_ITEM_HARD_MAX));
    for (const cell of cells) {
      if (items.length >= limit) break;
      if (cell.items < INBOX_ACKS_MIN_ITEMS || cell.days.length < INBOX_ACKS_MIN_DAYS) continue;
      items.push(cellItem(cell, repo, nowMs, unstamped));
    }
    return items;
  } catch {
    return [];
  }
}
