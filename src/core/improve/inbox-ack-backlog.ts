/**
 * Leader-inbox ack pipeline → self-improvement backlog items.
 *
 * MASON-INBOX.md under the runs root's leader directory is where the
 * fleet's sources drop messages for the planner; every planner brief
 * build (buildPlannerBrief in src/core/fleet/planner-brief.ts) ends by
 * calling acknowledgeInboxEntries (src/core/fleet/inbox-ack.ts), which
 * records one {entryId, status, reason?} row per entry into
 * queue/inbox-acks.jsonl — 'acked' once a channel sender or a bus post
 * confirms, 'skipped' when the entry can never carry an ack automatedly
 * ('legacy entry has no channel' for unmarked entries, 'channel has no
 * sender' for a [src:] channel with no registered sender). A sender
 * that throws records nothing, so the entry stays 'pending' and is
 * retried on the next pass — pending is transient by design, never
 * evidence on its own.
 *
 * readInboxAcks (src/core/fleet/inbox-acks-read.ts) already folds the
 * bounded MASON-INBOX.md tail, the ack ledger and both leader reply
 * journals into per-entry states — 'acked' | 'skipped' | 'pending' |
 * 'no-channel' — the same read `phm fleet inbox-acks` prints and the
 * unified inbox's inbox-acks source projects. Until now that read had
 * no recurrence fold: a channel whose entries kept skipping for want
 * of a sender, or entries that stayed pending across many ack passes
 * because a sender kept throwing or the pass kept failing, looked
 * identical to a quiet week — point-in-time states, never a trend.
 * inboxAckBacklogItems carries the read into discoverBacklog so
 * `phm improve discover` and the scheduler's autoDiscover queue the
 * recurring non-acks like the sibling fleet-evidence sources.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. readInboxAcks performs its own bounded tail reads
 *    (256 KiB of MASON-INBOX.md, the ack ledger, 200 KiB reply
 *    journals); nothing is written and no send or lock is taken. A
 *    missing or unreadable inbox yields no items; a verified-absent
 *    inbox is a clean empty source.
 *  - Only permanent or stuck non-acks are evidence. 'acked' rows and
 *    young 'pending' rows never count — a still-in-flight ack is not
 *    yet a dead letter. 'pending' counts only once the entry is older
 *    than INBOX_ACK_STUCK_MS, meaning many ack passes have had the
 *    chance to record it.
 *  - Windowed on the entry. Each row's instant comes from
 *    inboxEntryMs over the entry's own heading; rows whose stamp does
 *    not parse or sits past the evaluation-time skew cannot prove they
 *    are inside the window and are skipped, never guessed.
 *  - Recurring means recorded across entries and days: a cell emits
 *    only at INBOX_ACK_MIN_ENTRIES distinct entries across
 *    INBOX_ACK_MIN_DAYS distinct UTC days inside the window, so one
 *    burst of unmarked entries and one bad day never queue a session.
 *  - The evidence carries no repository dimension — it describes this
 *    install's ack machinery. Items therefore emit only when the
 *    backlog target's repository name is 'phantom', the same
 *    last-segment rule the sibling fleet-evidence sources apply.
 *  - Entry text is message content and channel tags are source
 *    labels: neither is ever quoted into an id, title or prompt. The
 *    item id hashes the cell identity (kind plus the closed channel
 *    token when one exists — never counts, timestamps or text), so a
 *    refresh re-derives the same id and a recovered cell simply stops
 *    re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { inboxEntryMs } from '../fleet/inbox-ack-match.js';
import { INBOX_ACKS_LIMIT_MAX, readInboxAcks, type InboxAckReportRow } from '../fleet/inbox-acks-read.js';

/** Items one call may emit; cells are bounded by kind x channel diversity. */
export const INBOX_ACK_MAX_ITEMS = 10;
const INBOX_ACK_ITEM_HARD_MAX = 25;
/** A cell emits only at this many distinct adverse entries inside the window... */
export const INBOX_ACK_MIN_ENTRIES = 3;
/** ...across at least this many distinct UTC days. */
export const INBOX_ACK_MIN_DAYS = 2;
/** Evidence window: the sibling fleet-evidence convention. */
export const INBOX_ACK_WINDOW_HOURS = 168;
/**
 * A 'pending' entry older than this has survived many planner-brief ack
 * passes — the pass runs inside every brief build, so a day of pending
 * means the send, the lock or the ledger kept failing, not that the
 * ack is merely in flight.
 */
export const INBOX_ACK_STUCK_MS = 24 * 60 * 60 * 1000;
/** Future-skew ceiling on entry stamps — the sibling feeds' one-minute tolerance. */
const INBOX_ACK_FUTURE_SKEW_MS = 60_000;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: ack evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';

export type InboxAckCellKind = 'no-channel' | 'no-sender' | 'stuck';

/** One adverse entry inside a cell: its instant and nothing else — text is never carried. */
export interface InboxAckEntryHit {
  atMs: number;
}

/** One (kind, channel) cell: the recurring non-ack identity. */
export interface InboxAckCell {
  kind: InboxAckCellKind;
  /** The entry's [src:] channel token when it carried one; null for the no-channel kind. */
  channel: string | null;
  /** Distinct adverse entries folded into the cell. */
  entries: number;
  /** Distinct UTC days the entries fall on. */
  days: number;
  /** ISO bounds of the cell's entries; null when none carried a usable stamp. */
  firstSeen: string | null;
  lastSeen: string | null;
  /** True when the bounded reads cut older evidence: counts are a lower bound. */
  lowerBound: boolean;
}

export interface InboxAckItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding leader/MASON-INBOX.md and queue/inbox-acks.jsonl; $ASHLR_RUNS_DIR wins when set, else <home>/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Evidence window in hours (default INBOX_ACK_WINDOW_HOURS). */
  windowHours?: number;
  /** 'Pending' entries count as stuck only when older than this many ms (default INBOX_ACK_STUCK_MS). */
  stuckMs?: number;
  /** Most items one call emits (default INBOX_ACK_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window and the stuck bar (default: now). */
  now?: Date;
}

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

/**
 * Pure: class the adverse kind one report row contributes, or null when
 * the row is delivered or still legitimately in flight. 'no-channel'
 * covers both shapes of missing route — the 'no-channel' state and a
 * ledger 'skipped' whose reason is the missing channel — because both
 * mean the entry carries no [src:] marker an ack could return on.
 * 'no-sender' is a wired channel with no registered sender. 'stuck' is
 * a pending entry older than the stuck bar.
 */
export function classifyInboxAckRow(
  row: Pick<InboxAckReportRow, 'state' | 'channel' | 'reason'>,
  entryMs: number,
  nowMs: number,
  stuckMs: number,
): { kind: InboxAckCellKind; channel: string | null } | null {
  if (row.channel === null) {
    // Unmarked entries can never carry an automated ack; 'no-channel'
    // and the ledger's 'legacy entry has no channel' skip are the same
    // missing route, never evidence of a broken sender.
    return row.state === 'no-channel' || row.state === 'skipped' ? { kind: 'no-channel', channel: null } : null;
  }
  if (row.state === 'skipped') return { kind: 'no-sender', channel: row.channel };
  if (row.state === 'pending' && nowMs - entryMs > stuckMs) return { kind: 'stuck', channel: row.channel };
  return null;
}

/**
 * Pure: fold classified hits into per-(kind, channel) cells. `lowerBound`
 * marks every cell when the bounded reads cut older evidence — the
 * inbox tail window, the 200-entry page or the reply journals' own
 * truncation — so counts read as floors, never totals.
 */
export function foldInboxAckCells(hits: readonly { kind: InboxAckCellKind; channel: string | null; atMs: number }[], lowerBound = false): InboxAckCell[] {
  const cells = new Map<string, {
    kind: InboxAckCellKind;
    channel: string | null;
    entries: number;
    days: Set<string>;
    firstMs: number | null;
    lastMs: number | null;
  }>();
  for (const hit of hits) {
    const key = `${hit.kind}:${hit.channel ?? ''}`;
    let cell = cells.get(key);
    if (cell === undefined) {
      cell = { kind: hit.kind, channel: hit.channel, entries: 0, days: new Set(), firstMs: null, lastMs: null };
      cells.set(key, cell);
    }
    cell.entries += 1;
    cell.days.add(new Date(hit.atMs).toISOString().slice(0, 10));
    cell.firstMs = cell.firstMs === null ? hit.atMs : Math.min(cell.firstMs, hit.atMs);
    cell.lastMs = cell.lastMs === null ? hit.atMs : Math.max(cell.lastMs, hit.atMs);
  }
  return [...cells.values()]
    .map((cell) => ({
      kind: cell.kind,
      channel: cell.channel,
      entries: cell.entries,
      days: cell.days.size,
      firstSeen: cell.firstMs === null ? null : new Date(cell.firstMs).toISOString(),
      lastSeen: cell.lastMs === null ? null : new Date(cell.lastMs).toISOString(),
      lowerBound,
    }))
    .sort((a, b) => b.entries - a.entries || b.days - a.days
      || a.kind.localeCompare(b.kind) || (a.channel ?? '').localeCompare(b.channel ?? ''));
}

const NO_CHANGE = 'If the window has rolled forward, the entries were a transient ack-pass outage that has since recovered, the skips are the designed handling for sources that never wired a channel or sender (then the recurring cause lives upstream in whatever mints the entries — name it), or the cause is owner-only — the senders\' credentials, the owner-side reply journals, or pinned ops machinery — report no-change and name the evidence.';

/** The evidence pointers every prompt shares; the read and its writers are named so the session can reproduce the fold. */
const EVIDENCE = 'The evidence is the ack-state read `phm fleet inbox-acks` prints: readInboxAcks in src/core/fleet/inbox-acks-read.ts folds the bounded tail of leader/MASON-INBOX.md under the runs root ($ASHLR_RUNS_DIR when absolute, else ~/.ashlr-runs — this fold resolves the dir itself and treats an empty env value as unset rather than reading a cwd-relative path the way the reader\'s ?? fallback technically would), the queue/inbox-acks.jsonl ack ledger, and the MASON-OUTBOX.md/PLAN-LOG.md reply journals into per-entry states. Entries open with a [src:channel id:...] marker or a legacy `## <date> ET` heading; acknowledgeInboxEntries in src/core/fleet/inbox-ack.ts runs inside every buildPlannerBrief pass (src/core/fleet/planner-brief.ts) and records acked/skipped per entry — a throwing sender records nothing and the entry stays pending for the next pass. Until this feed the read had no recurrence fold: `phm fleet inbox-acks` and the unified inbox\'s inbox-acks source show point-in-time states, never a trend.';

/** What this repository owns on the ack path, stated once for every cell. */
const OWNERSHIP = 'The whole path is this repository\'s own: acknowledgeInboxEntries, planInboxAcks, inboxAckEntry and the sender registry live in src/core/fleet/inbox-ack.ts (senders post through appendBusInbox, postLeaderMessage and the email-drop reply outbox), the entry/channel line contract is src/core/fleet/inbox-channel-line.ts, the state fold is src/core/fleet/inbox-acks-read.ts, and the pass that drives it is buildPlannerBrief in src/core/fleet/planner-brief.ts. What this repository does not own is the entry producers themselves — whatever appends to MASON-INBOX.md upstream of the [src:] marker convention — real transport credentials (Phantom Secrets handles), or any external service a sender reaches.';

const KIND_TEXT: Record<InboxAckCellKind, { meaning: string; hunt: string; title: string; verb: string }> = {
  'no-channel': {
    meaning: 'entries keep landing with no [src:channel] marker, so no automated ack can ever return to a source — they report \'no-channel\' (or the ledger\'s \'legacy entry has no channel\' skip) forever, answered only if the leader happens to reply in PLAN-LOG',
    hunt: 'whether the entry producers should stamp the [src:] channel convention (src/core/fleet/inbox-channel-line.ts owns the line shapes), whether the ack read should count a dated PLAN-LOG reply as the ack for unmarked entries the way it already does for marked ones, or whether unmarked entries should stop being ack-eligible at all',
    title: 'inbox entries with no ack channel',
    verb: 'keep landing unrouteable',
  },
  'no-sender': {
    meaning: 'entries tagged with a [src:] channel keep recording \'skipped\' because no sender is registered for that channel — the ack text is minted but has no transport, so the source never learns the fleet received the message',
    hunt: 'whether a sender should be registered for this channel in defaultSenders (src/core/fleet/inbox-ack.ts — desktop/phone/page post the bus ack, telegram posts a leader message, email writes the reply-eml outbox), whether the channel belongs in the sender vocabulary at all, or whether entries on it should carry a different route',
    title: 'channel has no ack sender',
    verb: 'keep skipping for want of a sender',
  },
  'stuck': {
    meaning: 'entries with a wired channel and a registered sender keep sitting \'pending\' past the stuck bar — every ack pass had the chance to record them, so a sender keeps throwing (the pass swallows the error and retries next tick), the writer lock keeps resolving contended, or the ack pass itself is not running',
    hunt: 'which sender keeps throwing for this channel (appendBusInbox\'s store state, postLeaderMessage\'s thread, the email outbox\'s config read), whether the inbox-acks writer lock under queue/ is wedged, and whether buildPlannerBrief passes are completing far enough to reach acknowledgeInboxEntries',
    title: 'acked entries stuck pending',
    verb: 'keep sitting unacked past the stuck bar',
  },
};

function seenText(cell: InboxAckCell): string {
  if (cell.firstSeen === null || cell.lastSeen === null) return '';
  return cell.firstSeen === cell.lastSeen
    ? ` Recorded ${cell.firstSeen}.`
    : ` Recorded ${cell.firstSeen} through ${cell.lastSeen}.`;
}

function boundText(cell: InboxAckCell): string {
  return cell.lowerBound ? ' The bounded inbox tail, entry page or reply journals cut older evidence, so these counts are a lower bound.' : '';
}

function inboxAckPrompt(cell: InboxAckCell, coverage: string): string {
  const cls = KIND_TEXT[cell.kind];
  const channelText = cell.channel === null ? '' : ` on the '${cell.channel}' channel`;
  return [
    `Phantom's leader-inbox ack pipeline keeps recording non-acks${channelText} — ${cell.entries} distinct adverse entr${cell.entries === 1 ? 'y' : 'ies'} across ${cell.days} separate UTC day(s) inside the window.`,
    '',
    `Every recorded row is an inbox entry the ack path cannot resolve: ${cls.meaning}.${seenText(cell)}${boundText(cell)}`,
    '',
    EVIDENCE,
    '',
    `Coverage this pass: ${coverage}.`,
    '',
    OWNERSHIP,
    '',
    `Find whether the recurring non-ack is a machinery gap this repository can close — ${cls.hunt}. Fix what lives here; if the cause is the designed plan-log answer path for unlabelled sources, correct policy doing its job, owner-side credential or reply-journal state, or pinned ops machinery — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function inboxAckItem(cell: InboxAckCell, repo: string, coverage: string): CloudBacklogItem {
  const id = `fleet-inbox-ack-${createHash('sha256').update(`inbox-ack:${cell.kind}:${cell.channel ?? ''}`).digest('hex').slice(0, 16)}`;
  const cls = KIND_TEXT[cell.kind];
  const title = `${cls.title}${cell.channel === null ? '' : ` (${cell.channel})`}`.slice(0, MAX_TITLE_CHARS);
  return {
    id,
    title,
    prompt: inboxAckPrompt(cell, coverage),
    area: 'inbox-acks',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the leader-inbox ack read's recurring non-ack
 * cells. Total: any read or fold failure yields no items rather than
 * throwing into discovery.
 */
export async function inboxAckBacklogItems(opts: InboxAckItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    // Same precedence the sibling fleet-evidence feeds apply: explicit
    // dir, then a non-empty ASHLR_RUNS_DIR, then ~/.ashlr-runs — an
    // empty env value is no dir at all, never the process cwd.
    const envRuns = process.env['ASHLR_RUNS_DIR']?.trim();
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns !== '' ? envRuns : join(home, '.ashlr-runs'));
    const nowMs = (opts.now ?? new Date()).getTime();
    const cutoffMs = nowMs - (opts.windowHours ?? INBOX_ACK_WINDOW_HOURS) * 3_600_000;
    const stuckMs = opts.stuckMs ?? INBOX_ACK_STUCK_MS;
    const read = await readInboxAcks({ runsDir, limit: INBOX_ACKS_LIMIT_MAX });
    if (read.inbox !== 'healthy') return [];
    const hits: { kind: InboxAckCellKind; channel: string | null; atMs: number }[] = [];
    let acked = 0;
    let pendingYoung = 0;
    let undated = 0;
    for (const row of read.entries) {
      const atMs = inboxEntryMs(row.raw);
      if (!Number.isFinite(atMs)) { undated += 1; continue; }
      if (atMs > nowMs + INBOX_ACK_FUTURE_SKEW_MS || atMs < cutoffMs) continue;
      const cls = classifyInboxAckRow(row, atMs, nowMs, stuckMs);
      if (cls === null) {
        if (row.state === 'acked') acked += 1;
        else if (row.state === 'pending') pendingYoung += 1;
        continue;
      }
      hits.push({ ...cls, atMs });
    }
    if (hits.length === 0) return [];
    const lowerBound = read.tailTruncated === true || read.omitted !== null && read.omitted > 0 || read.replies === 'degraded';
    const cells = foldInboxAckCells(hits, lowerBound)
      .filter((cell) => cell.entries >= INBOX_ACK_MIN_ENTRIES && cell.days >= INBOX_ACK_MIN_DAYS);
    if (cells.length === 0) return [];
    const coverage = [
      `${read.matched ?? 'unknown'} entr${read.matched === 1 ? 'y' : 'ies'} in the bounded tail${read.omitted !== null && read.omitted > 0 ? `, ${read.omitted} beyond the shown page` : ''}`,
      `${acked} acked, ${pendingYoung} pending inside the window${undated > 0 ? `, ${undated} undated` : ''}`,
      `ack ledger ${read.ledger}${read.malformedLedgerRows > 0 ? ` (${read.malformedLedgerRows} malformed row(s))` : ''}, reply journals ${read.replies}`,
    ].join('; ');
    const limit = Math.max(1, Math.min(opts.limit ?? INBOX_ACK_MAX_ITEMS, INBOX_ACK_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => inboxAckItem(cell, repo, coverage));
  } catch {
    return [];
  }
}
