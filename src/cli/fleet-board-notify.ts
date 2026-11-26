/** `ashlr fleet board-notify` — the board → source-thread notifier for the
 * Nov12 22:29/22:30 ET orders. One pass: snapshot the work board, diff it
 * against the previous snapshot, plan the ASSIGNED / BLOCKED / VERIFIED
 * notices that carry their required evidence, and reply in the thread the
 * request came from through the existing senders. RUNNING and RECEIVED
 * never post; the sent ledger keeps every delivered `(itemId, state)`
 * entry once-only and every distinct meaningful delta once-only, plan
 * drops and failed sends are journaled to `attempts.jsonl` beside it,
 * and the first pass only baselines the snapshot so history
 * is never replayed into threads. `--dry-run` prints the plan and writes
 * or sends nothing; the ~/.ashlr/KILL switch halts sends the same way it
 * halts every other outward channel. Labels grant no authority. */
import { createHash } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import { ashlrHome } from '../core/cloud/store.js';
import { loadAgentNetworkConfig, slackThreadRef, slackTopicForChannel, parseSlackThreadRef,
  isSlackChannelId, isSlackTeamId, isSlackTs } from '../core/agents/slack-network.js';
import { listWorkBoard } from '../core/comms/work-board.js';
import { collectBusWorkItemEvidence } from '../core/comms/work-item-bus-evidence.js';
import { validateBusEnvelope } from '../core/fleet/bus-envelope.js';
import { appendBusInbox } from '../core/fleet/bus-inbox.js';
import { postBusReply } from '../core/fleet/bus-reply-post.js';
import { CHANNEL_BUS_TTL_MS } from '../core/fleet/channel-bus-publish.js';
import { appendBoardNotifyAttempts, boardNotifyAttemptRows, boardNotifyDir, boardNotifyLedgerPath,
  diffBoard, missingNoticeEvidence, planNotifications, readBoardNotifySent, readBoardNotifySnapshotResult, sendNotifications,
  snapshotAfterSend, snapshotBoard, writeBoardNotifySnapshot,
  type BoardNotice, type BoardNotifySender, type BoardNotifySenders } from '../core/fleet/work-board-notify.js';
import { killSwitchOn } from '../core/sandbox/policy.js';
import { scrubSecrets } from '../core/util/scrub.js';

const usage = 'Usage: ashlr fleet board-notify [--root <absolute>] [--state-dir <absolute>] [--limit <1..100>] [--dry-run] [--json]\n'
  + 'Diffs the work board against the last snapshot and replies in each item\'s source thread: ASSIGNED <id> — owner,\n'
  + 'BLOCKED <id> — dependency, VERIFIED <id> — PR/head/test artifact. RUNNING and RECEIVED are never posted.\n'
  + 'First live pass only records the baseline snapshot; --dry-run prints the plan without sending or writing.';

/** Deterministic reply identity: a repeated pass for the same
 * (itemId, state, delta) posts the same envelope id, so bus dedupe —
 * not luck — is what makes a retry once-only, while a new meaningful
 * delta earns a new id. */
function noticeReplyId(notice: BoardNotice): string {
  const digest = createHash('sha256').update(`${notice.itemId}|${notice.state}|${notice.delta}`).digest('hex').slice(0, 24);
  return `board-notify-${digest}`;
}

/** Bus-source items get an in-thread bus reply through the existing
 * `postBusReply` sender; the durable post (or its dedupe) is the receipt. */
function busReplySender(root: string): BoardNotifySender {
  return notice => {
    const replyId = noticeReplyId(notice);
    const result = postBusReply(notice.itemId, replyId,
      { kind: 'work-board-notify', state: notice.state, text: notice.text }, { root });
    return result.outcome === 'posted' || result.outcome === 'duplicate'
      ? { status: result.outcome === 'posted' ? 'sent' : 'duplicate', receipt: `bus-reply:${replyId}` }
      : { status: 'refused', reason: result.outcome };
  };
}

interface SlackThread { teamId: string; channelId: string; threadTs: string }

/** Both thread-ref grammars on master: `slack:<team>:<channel>:<rootTs>`
 * (slack-network) and `<team>/<channel>/<threadTs>` (slack-bus-ingress). */
function parseBoardThreadRef(ref: string | null): SlackThread | null {
  if (ref === null) return null;
  const parsed = parseSlackThreadRef(ref);
  if (parsed) return { teamId: parsed.teamId, channelId: parsed.channelId, threadTs: parsed.rootTs };
  const parts = ref.split('/');
  if (parts.length === 3 && isSlackTeamId(parts[0]) && isSlackChannelId(parts[1]) && isSlackTs(parts[2])) {
    return { teamId: parts[0]!, channelId: parts[1]!, threadTs: parts[2]! };
  }
  return null;
}

/** Slack-source items reply into the source thread through the existing
 * reviewed outbound path: a `kind: 'note'` envelope addressed to the
 * topic mapped to the source channel, carrying the `slack:` thread ref,
 * is posted to that Slack thread by the slack bridge's deliver drain
 * (`deliverSlackEnvelope` inside `phm channels slack run`). The durable
 * bus append is the send receipt; without a configured `[slack]` map the
 * sender is absent and the notice stays pending. */
function slackNoteSender(root: string, readConfig: () => ReturnType<typeof loadAgentNetworkConfig>): BoardNotifySender | undefined {
  const parsed = readConfig();
  if (parsed.state !== 'ok' || parsed.slack === undefined || parsed.slack === 'invalid') return undefined;
  const config = parsed.slack;
  return notice => {
    const ref = parseBoardThreadRef(notice.sourceThread);
    if (!ref || ref.teamId !== config.teamId) return { status: 'refused', reason: 'thread-ref-unusable' };
    const topic = slackTopicForChannel(config, ref.channelId);
    if (topic === undefined) return { status: 'refused', reason: 'unmapped-channel' };
    const checked = validateBusEnvelope({
      id: `slack-${noticeReplyId(notice)}`, from: 'work-board-notify', to: topic, priority: 'P2',
      ttl: CHANNEL_BUS_TTL_MS, channel: 'slack', channel_ref: notice.sourceThread!,
      sender: { agent_id: 'work-board-notify', vendor: 'phantom', human: false, team: true },
      external: false, origin_bridge: 'work-board-notify',
      body: { kind: 'note', text: notice.text, thread: slackThreadRef(ref.teamId, ref.channelId, ref.threadTs), inReplyTo: notice.itemId },
    });
    if (!checked.ok) return { status: 'refused', reason: 'invalid-envelope' };
    const post = appendBusInbox(checked.value, { root });
    return post.status === 'posted' || post.status === 'duplicate'
      ? { status: post.status === 'posted' ? 'sent' : 'duplicate', receipt: `bus-note:${post.id}` }
      : { status: 'refused', reason: `bus-${post.status}` };
  };
}

/** What a durable sender receipt proves. Never `slack-delivered`: this command
 * has no Slack transport receipt to read. */
interface NoticeDelivery {
  evidence: 'bus-reply-posted' | 'slack-bus-note-enqueued' | 'sender-receipt';
  transport: 'bus-durable' | 'unconfirmed';
  duplicate: boolean;
}

function deliveryFor(channel: string, injected: boolean, duplicate: boolean): NoticeDelivery {
  if (injected) return { evidence: 'sender-receipt', transport: 'unconfirmed', duplicate };
  return channel === 'slack'
    ? { evidence: 'slack-bus-note-enqueued', transport: 'unconfirmed', duplicate }
    : { evidence: 'bus-reply-posted', transport: 'bus-durable', duplicate };
}

function reportField(value: string, length: number): string {
  return scrubSecrets(value).replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').slice(0, length);
}

function describeResult(status: string, d: NoticeDelivery | undefined): string {
  if (!d) return status;
  if (status !== 'sent' && status !== 'duplicate') {
    return `${status}: sender evidence ${d.evidence}, transport ${d.transport}; notification receipt unrecorded, pending retry`;
  }
  const dup = d.duplicate ? ' (already recorded)' : '';
  if (d.evidence === 'bus-reply-posted') return `posted to bus${dup}`;
  if (d.evidence === 'slack-bus-note-enqueued') return `queued for slack drain, transport delivery unconfirmed${dup}`;
  return `receipt recorded, transport delivery unconfirmed${dup}`;
}

export interface BoardNotifyDeps {
  /** Channel senders; the default wires the real bus reply and the slack
   * drain note when `~/.ashlr/agent-network.toml` maps the channel. */
  senders?: BoardNotifySenders;
  readConfig?: () => ReturnType<typeof loadAgentNetworkConfig>;
  now?: () => number;
  killed?: boolean;
}

export async function cmdFleetBoardNotify(args: string[], deps: BoardNotifyDeps = {}): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) { console.log(usage); return 0; }
  let root: string | undefined, stateDir: string | undefined, limit: number | undefined;
  let dryRun = false, json = false;
  for (let i = 0; i < args.length; i++) {
    const key = args[i]!;
    if (key === '--dry-run' && !dryRun) { dryRun = true; continue; }
    if (key === '--json' && !json) { json = true; continue; }
    if (key !== '--root' && key !== '--state-dir' && key !== '--limit') { console.error(usage); return 2; }
    const value = args[++i];
    if (!value || value.startsWith('--')) { console.error(usage); return 2; }
    if (key === '--root' && root === undefined) root = value;
    else if (key === '--state-dir' && stateDir === undefined) stateDir = value;
    else if (key === '--limit' && limit === undefined && /^\d+(?![\s\S])/.test(value)
      && Number(value) >= 1 && Number(value) <= 100) limit = Number(value);
    else { console.error(usage); return 2; }
  }
  if ((root !== undefined && (!isAbsolute(root) || root.includes('\0')))
    || (stateDir !== undefined && (!isAbsolute(stateDir) || stateDir.includes('\0')))) {
    console.error(usage);
    return 2;
  }
  const busRoot = root ?? join(ashlrHome(), 'fleet');
  const dir = stateDir ?? boardNotifyDir();
  const now = (deps.now ?? Date.now)();
  const ledgerPath = boardNotifyLedgerPath(dir);
  const board = listWorkBoard({ root: busRoot, now, limit });
  const coverage = board.inbox === 'unavailable' ? undefined : {
    truncated: board.truncated, inspected: board.items.length, complete: !board.truncated,
  };
  const emit = (report: { status: string; lines: string[]; [field: string]: unknown }, code = 0): number => {
    if (coverage) report.coverage = coverage;
    if (coverage?.truncated) {
      report.lines.push('board-notify: scan truncated; unseen work may remain (pending covers inspected work only)');
      if (!dryRun && report.status !== 'halted' && code === 0) {
        report.reason = 'scan-incomplete';
        code = 1;
      }
    }
    if (json) console.log(JSON.stringify(report));
    else for (const line of report.lines) console.log(line);
    return code;
  };

  if (board.inbox === 'unavailable') return emit({
    status: 'inbox-unavailable', inbox: board.inbox,
    lines: ['board-notify: inbox unavailable; snapshot and sent ledger preserved'],
  }, 1);
  const next = snapshotBoard(board, id => collectBusWorkItemEvidence(id, { root: busRoot, now }).evidence);
  const snapshot = readBoardNotifySnapshotResult(dir);
  if (snapshot.status === 'unavailable') return emit({
    status: 'snapshot-unavailable', reason: snapshot.reason, dependency: 'snapshot-storage',
    lines: ['board-notify: snapshot storage unavailable; restore valid notification history before retrying'],
  }, 1);
  const prev = snapshot.status === 'readable' ? snapshot.items : null;
  const sent = readBoardNotifySent(ledgerPath);
  if (sent === null) return emit({ status: 'ledger-unavailable', lines: ['board-notify: sent ledger unreadable; refusing to risk a second post'] }, 1);
  const killed = deps.killed ?? killSwitchOn();
  const transitions = diffBoard(prev ?? [], next);
  const plan = planNotifications(transitions, sent);
  const dropped = plan.dropped.map(({ itemId, state, reason, channel, thread }) => ({
    itemId: reportField(itemId, 128), state, reason: reportField(reason, 512),
    channel: reportField(channel, 64), thread: thread === null ? null : reportField(thread, 256),
  }));
  const transitionsById = new Map(transitions.map(transition => [transition.itemId, transition]));
  const evidenceIndexes = new Set<number>();
  const evidencePending = plan.dropped.flatMap((drop, i) => {
    const transition = transitionsById.get(drop.itemId);
    // RUNNING/RECEIVED never post, so they are never evidence drops; this also narrows the type.
    if (drop.state === 'RUNNING' || drop.state === 'RECEIVED') return [];
    if (transition?.to !== drop.state || missingNoticeEvidence(transition, drop.state) !== drop.reason) return [];
    evidenceIndexes.add(i);
    return [{ itemId: dropped[i]!.itemId, state: drop.state, reason: dropped[i]!.reason }];
  });

  if (dryRun) {
    return emit({
      status: 'dry-run', baselined: prev === null, killed, inbox: board.inbox,
      transitions: transitions.length, planned: plan.notices.length, dropped, evidencePending,
      notices: plan.notices.map(n => ({
        itemId: scrubSecrets(n.itemId), state: n.state, sourceChannel: reportField(n.sourceChannel, 64),
        sourceThread: n.sourceThread === null ? null : reportField(n.sourceThread, 256),
        asOf: scrubSecrets(n.asOf), source: scrubSecrets(n.source), detail: scrubSecrets(n.detail), text: n.text,
      })),
      lines: [
        `board-notify dry-run: transitions=${transitions.length} planned=${plan.notices.length} dropped=${plan.dropped.length}${prev === null ? ' (first pass would baseline)' : ''}${killed ? ' (KILL armed)' : ''}`,
        ...plan.notices.map(n => `would-post [${reportField(n.sourceChannel, 64)}${n.sourceThread ? ` ${reportField(n.sourceThread, 256)}` : ''}] ${reportField(n.text, 1024)}`),
        ...dropped.map(d => `dropped ${d.itemId}: ${d.reason}`),
      ],
    });
  }
  if (killed) return emit({ status: 'halted', planned: plan.notices.length, lines: ['board-notify: KILL is armed; sends halted, snapshot kept for the next pass'] });
  if (prev === null) {
    if (!writeBoardNotifySnapshot(dir, next).ok) return emit({
      status: 'snapshot-persistence-failed', reason: 'snapshot-write-failed',
      lines: ['board-notify: baseline snapshot could not be saved; retry after restoring state storage'],
    }, 1);
    return emit({ status: 'baselined', items: next.length, planned: plan.notices.length,
      lines: [`board-notify: baseline recorded for ${next.length} item(s); transitions post from the next pass`] });
  }

  const injected = deps.senders !== undefined;
  const senders: BoardNotifySenders = deps.senders ?? {
    bus: busReplySender(busRoot),
    slack: slackNoteSender(busRoot, deps.readConfig ?? loadAgentNetworkConfig),
  };
  // Evidence is derived from which sender produced the durable receipt, never
  // from the receipt text: the default Slack sender only appends a bus note
  // for the separate Slack drain, so transport delivery stays unconfirmed.
  const evidence = new Map<BoardNotice, NoticeDelivery>();
  const tracked: Record<string, BoardNotifySender> = {};
  for (const [channel, sender] of Object.entries(senders)) {
    if (!sender) continue;
    tracked[channel] = async notice => {
      const receipt = await sender(notice);
      if (receipt !== null && typeof receipt === 'object' && !Array.isArray(receipt)
        && (receipt.status === 'sent' || receipt.status === 'duplicate')
        && typeof receipt.receipt === 'string' && receipt.receipt.trim() !== '') {
        evidence.set(notice, deliveryFor(channel, injected, receipt.status === 'duplicate'));
      }
      return receipt;
    };
  }
  const results = await sendNotifications(plan.notices, { senders: tracked, ledgerPath });
  // sent.jsonl owns durable receipts only; the attempt journal is the
  // durable trace of everything else this pass decided — plan drops and
  // non-delivered sends — so recurring failures reach the improvement
  // backlog instead of dying in this overwritten report.
  const attempts = appendBoardNotifyAttempts(dir, boardNotifyAttemptRows(plan, results, new Date(now).toISOString()));
  const delivered = results.filter(r => r.status === 'sent' || r.status === 'duplicate');
  const resultEvidence = (r: typeof results[number]): NoticeDelivery | undefined =>
    r.status === 'sent' || r.status === 'duplicate' || (r.status === 'unavailable' && r.reason === 'ledger-append-failed')
      ? evidence.get(r.notice) : undefined;
  const deliveries = results.map(r => ({
    itemId: reportField(r.notice.itemId, 128), state: r.notice.state, status: r.status,
    sourceChannel: reportField(r.notice.sourceChannel, 64),
    sourceThread: r.notice.sourceThread === null ? null : reportField(r.notice.sourceThread, 256),
    ...(r.reason ? { reason: reportField(r.reason, 512) } : {}),
    ...(r.status === 'unavailable' ? { receiptRecorded: false } : {}),
    ...(resultEvidence(r) ?? { evidence: 'none', transport: r.reason === 'missing-sender-receipt' ? 'unconfirmed' : 'none' }),
  }));
  // Counters still require the notifier's durable receipt even when a
  // separate sender-side effect is visible on a failed attempt.
  const count = (e: NoticeDelivery['evidence']): number => delivered.filter(r => resultEvidence(r)?.evidence === e).length;
  const queued = count('slack-bus-note-enqueued');
  const busPosted = count('bus-reply-posted');
  const pending = new Set(results.filter(r => r.status !== 'sent' && r.status !== 'duplicate').map(r => r.notice.itemId));
  for (const drop of plan.dropped) {
    if (drop.reason !== `${drop.state} dropped: already notified`) pending.add(drop.itemId);
  }
  // A truncated listing is a bounded projection, not the whole board:
  // preserve prior rows for items outside the page so their baselines —
  // including pending undelivered updates — are not silently discarded.
  const saved = writeBoardNotifySnapshot(dir, snapshotAfterSend(prev, next, pending, { preserveUnseen: board.truncated })).ok;
  return emit({
    status: !saved ? 'snapshot-persistence-failed' : pending.size > 0 ? 'notifications-pending' : 'completed',
    ...(!saved ? { reason: 'snapshot-write-failed' } : {}), transitions: transitions.length, planned: plan.notices.length,
    // `sent` is the legacy count of durable sender receipts (incl. dedupes). It
    // is NOT a count of Slack deliveries: see `queued`, `busPosted`, `deliveries`.
    sent: delivered.length, queued, busPosted, pending: pending.size, dropped, evidencePending,
    deliveries, attemptJournal: attempts.ok ? 'ok' : 'failed',
    lines: [
      ...(!saved ? ['board-notify: snapshot could not be saved; retry after restoring state storage'] : []),
      `board-notify: transitions=${transitions.length} planned=${plan.notices.length} receipts=${delivered.length} queued=${queued} bus-posted=${busPosted} pending=${pending.size} dropped=${plan.dropped.length}`,
      ...results.map(r => `${describeResult(r.status, resultEvidence(r))} [${reportField(r.notice.sourceChannel, 64)}${r.notice.sourceThread ? ` ${reportField(r.notice.sourceThread, 256)}` : ''}] ${reportField(r.notice.text, 1024)}${r.reason ? ` (${reportField(r.reason, 512)})` : ''}`),
      ...dropped.map((d, i) => `${evidenceIndexes.has(i) ? 'evidence pending' : 'dropped'} ${d.itemId}: ${d.reason}`),
    ],
  }, saved && pending.size === 0 ? 0 : 1);
}
