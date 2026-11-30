import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';
import { OUTBOX_KIND_LABEL } from '../../../../core/fleet/outbox-kind.js';
import { computeLaneHealth, laneHealthLine, stuckBadge } from '../../../../core/fleet/lane-health.js';
import { VERSE_FLEET_RUNS_PATH } from '../../../../core/verse/fleet-runs-types.js';
import { MutationTokenDialog } from '../../../components/auth/MutationTokenDialog.js';
import { hasMutationHold } from '../../../data/auth-store.js';
import { refetchQuery, runQuery } from '../../../data/cache.js';
import { ApiError, apiGet, readFailureReason } from '../../../data/client.js';
import { useQuery, useRefetch } from '../../../data/hooks.js';
import type { QueryDef } from '../../../data/queries.js';
import { MessageMarkdown } from '../MessageMarkdown.js';
import { useNow } from '../autonomy/use-ticker.js';
import { formatRelative } from '../autonomy/format.js';
import { ActionStatus, useSurfaceActions } from '../command/actions.js';
import { fleetLiveQuery, leaderQuery } from '../command/surface-data.js';
import { openDockPane } from '../dock/dock-store.js';
import { requestWorkerLogJob } from '../fleet-job-log/worker-log-selection.js';
import { laneTargetsQuery } from '../ops/lane-targets-queries.js';
import { agentBusMissing, agentBusPageQuery, agentBusStatusQuery } from '../fleet-bus/agent-bus-queries.js';
import { ordersTraceQuery } from '../fleet-inbox/fleet-inbox-queries.js';
import { narrowOrderTrace, type OrderTraceV1 } from '../fleet-inbox/order-trace-model.js';
import { readMerges, type Merged, type Pending } from '../fleet-merges/fleet-merges-model.js';
import { narrowWorkers, validJob } from '../fleet/workers-card-model.js';
import { jobDetailQuery } from '../fleet/workers-card-queries.js';
import { DirectivesStrip } from '../leader/DirectivesStrip.js';
import { ChannelBadge } from '../leader/ThreadItems.js';
import { leaderDirectivesQuery, leaderThreadQuery } from '../leader/thread-data.js';
import { leaderJournalQuery } from '../leader-journal/leader-journal-queries.js';
import { clockTime, dayLabel } from '../leader/thread-model.js';
import type { LeaderThreadMessage } from '../leader/thread-types.js';
import type { PaneProps } from '../panes/pane-registry.js';
import { usePollWhileVisible } from '../shell/section-visibility.js';
import leaderStyles from '../leader/leader.module.css';
import styles from './leader-thread.module.css';
import { DotReplyAge } from './DotReplyAge.js';
import { busRepliesToMason, mergeByTime, type BusReply } from './thread-bus-replies.js';
import { appendLaneLog, laneEventItems, laneTransitions, loadLaneLog, type LaneEvent } from './thread-lane-events.js';
import { fleetInbox, fleetOutbox, lineChannel, lineSourceLabel, mergeThread } from './thread-merge-model.js';
import { canSend, scrollTargetIndex, trimReply } from './thread-reply-model.js';
import { stepMatch, threadMatches, type ThreadFindItem } from './thread-find-model.js';
import { LeaderFleetContext } from './LeaderFleetContext.js';
import { LeaderCatchUp } from './LeaderCatchUp.js';
import { mentionedRefs } from './thread-refs.js';
import { MentionedSessions } from './MentionedSessions.js';
import { splitScreenshotMarkers } from './thread-screenshots.js';
import { ThreadScreenshot } from './ThreadScreenshot.js';
import { ReplyAttachment } from './ReplyAttachment.js';
import { leaderCeoSummary } from './leader-ceo-model.js';
import { LeaderOfficeStrip } from './LeaderOfficeStrip.js';
import { DeliveryReceipt } from './DeliveryReceipt.js';
import { AsksCard } from '../mobile/AsksCard.js';
import { LeaderAsks } from './LeaderAsks.js';
import { openLeaderAsks } from './leader-asks-model.js';
import { OwnerChannelsStrip } from './OwnerChannelsStrip.js';
import { leaderOfficeQuery } from './leader-office-data.js';
import { mergeOwnerLines, ownerThreadLines, type LabeledLine } from './owner-thread-lines.js';
import { NO_OWNER_THREAD, ownerThreadQuery } from './owner-thread-queries.js';
import { LeaderHealth } from './LeaderHealth.js';
import { LeaderPresence } from './LeaderPresence.js';
import { fetchLeaderStatusNow } from './leader-status-now.js';
import { leaderComposeKey, sendLeaderInboxMessage, sendLeaderThreadMessage, type LeaderComposeKey } from './leader-inbox-data.js';
import { subscribeLeaderDraft, takeLeaderDraft } from './leader-draft-store.js';
import { ReplyDraft } from './ReplyDraft.js';
import { COMMS_CONFIRM_LINE, COMMS_TOML_PATH, INBOX_HELD_SENTENCE, inboxHeld } from './inbox-held-model.js';
import { CopyPill } from '../apps/CopyPill.js';
import { commandHints, completeCommand, parseComposerDraft } from './composer-commands.js';
import { commandGate, liveComposerDeps, runComposerCommand, type ComposerCommand } from './composer-command-run.js';
import { steerTargetId, steerTargetOutcome, type SteerTargetJobFacts } from './steer-target-outcome.js';
import { OrderRouting } from './OrderRouting.js';
import { inboxAtForLine, lineRouting, routingInFlight, type LineRouting } from './thread-routing-model.js';
import { openConversationFromLeader } from './leader-reading.js';
import { useComposerAssist } from './ComposerAssist.js';
import { recallable } from './composer-assist-model.js';
import { EarlierMessages, useEarlierMessages } from './LeaderEarlier.js';
import { ComposerResultLine } from './ComposerResultLine.js';
import { AppActionRunView, useThreadAppActions } from './AppActionRun.js';
import { conversationActions, runCountWords, weaveAppActions } from './thread-app-actions.js';
import { AskNowPending, useAskNow } from './AskNow.js';
import { askGate, isAskChord, putBack } from './ask-now-model.js';
import askStyles from './ask-now.module.css';

/** Shared 'verse-fleet-runs' key so the pane rides the same cache and SSE invalidation as the other fleet panes. */
const fleetRunsQuery: QueryDef<unknown> = {
  key: 'verse-fleet-runs',
  fetch: signal => apiGet<unknown>(VERSE_FLEET_RUNS_PATH, signal),
};

const NO_MESSAGES: LeaderThreadMessage[] = [];
/** A thread scrolled within this of its end counts as "at the end" (new lines follow it down). */
const STICK_PX = 96;
/** Stand-in def for the disabled slot; `enabled: false` means it never fetches. */
const NO_JOB_DETAIL: QueryDef<null> = { key: 'steer-target:no-detail', fetch: () => Promise.resolve(null) };

/** localStorage can be denied (private mode); the lane-event log just stays session-only then. */
function laneEventStorage(): Storage | null {
  try { return window.localStorage; } catch { return null; }
}

/** One merged line: a system note stays the centered quiet line; the leaders' rows keep the conversation's look; Mason's get a left rule and a source chip. */
function LineView({ line, match, current }: { line: LabeledLine; match?: boolean; current?: boolean }) {
  const leader = line.who === 'leader';
  const iso = Number.isFinite(line.at) ? new Date(line.at).toISOString() : null;
  const clock = iso ? clockTime(iso) : 'unknown';
  if (line.quiet === 'status-ask') {
    return <p className={styles.note} data-find-match={match || undefined} data-find-current={current || undefined}>You asked for status · <span className={leaderStyles.channel}>{lineSourceLabel(line.source)}</span> · <time dateTime={iso ?? undefined}>{clock}</time></p>;
  }
  if (line.source === 'system') {
    return <p className={leaderStyles.system} data-find-match={match || undefined} data-find-current={current || undefined}>{line.text}{iso ? <> <time dateTime={iso}>{clock}</time></> : null}</p>;
  }
  const channel = lineChannel(line.source);
  const label = lineSourceLabel(line.source);
  const refs = leader ? mentionedRefs(line.text) : [];
  return (
    <section data-find-match={match || undefined} data-find-current={current || undefined} className={leader ? leaderStyles.group : `${leaderStyles.group} ${styles.masonLine}`} data-from={line.who} data-source={line.source} aria-label={`${leader ? 'Leader' : 'You'}, ${clock}`}>
      <header className={leaderStyles.groupHead}>
        <span className={leaderStyles.avatar} data-from={line.who} aria-hidden="true">{leader ? 'L' : 'M'}</span>
        <span className={leaderStyles.who}>{line.label ?? (leader ? 'Leader' : 'You')}</span>
        {leader && channel ? <ChannelBadge channel={channel} /> : <span className={leaderStyles.channel} data-channel={channel ?? undefined} title={`Sent via ${label}`}>{label}</span>}
        {line.kind ? <span className={leaderStyles.channel}>{OUTBOX_KIND_LABEL[line.kind]}</span> : null}
        {!leader && line.ack ? <span className={leaderStyles.channel} data-ack={line.ack.state}>{line.ack.text}</span> : null}
        <time className={leaderStyles.time} dateTime={iso ?? undefined} title={iso ? new Date(line.at).toLocaleString('en-US') : 'Time unknown'}>{clock}</time>
      </header>
      <div className={leaderStyles.groupBody}>
        <div className={leaderStyles.entry}>
          {leader
            ? <div className={leaderStyles.leaderText}>
              <div className={leaderStyles.prose}><MessageMarkdown text={line.text} /></div>
              {line.receipt ? <DeliveryReceipt items={line.receipt} /> : null}
              <MentionedSessions refs={refs} onOpenLog={job => { requestWorkerLogJob(job); openDockPane('worker-log'); }} onOpenConversation={openConversationFromLeader} />
            </div>
            : <div className={leaderStyles.masonItem}>
              {splitScreenshotMarkers(line.text).map((segment, index) => segment.kind === 'shot'
                ? <ThreadScreenshot key={index} name={segment.name} raw={segment.raw} />
                : segment.text.trim() !== '' ? <p key={index} className={leaderStyles.bubble}>{segment.text}</p> : null)}
            </div>}
        </div>
      </div>
    </section>
  );
}

/** The quiet follow-up under a Mason entry that aimed a steer order at one job (@RQ-id). */
function SteerTargetLine({ id, text, trace, merges, liveByJob, now }: {
  id: string;
  text: string;
  trace: OrderTraceV1 | null;
  merges: { merged: readonly Merged[]; pending: readonly Pending[] };
  liveByJob: ReadonlyMap<string, number | null>;
  now: number;
}) {
  const detailDef = useMemo(() => (validJob(id) ? jobDetailQuery(id) : null), [id]);
  const detail = useQuery(detailDef ?? NO_JOB_DETAIL, { enabled: detailDef !== null });
  usePollWhileVisible(() => { if (detailDef) void runQuery(detailDef.key, () => detailDef.fetch()); }, 10_000, { enabled: detailDef !== null });
  const facts = useMemo<SteerTargetJobFacts>(() => {
    const traceJob = trace?.orders.flatMap(order => order.jobs).find(job => job.id === id) ?? null;
    const merged = merges.merged.find(item => item.job === id) ?? null;
    const pending = merges.pending.find(item => item.job === id) ?? null;
    const age = liveByJob.get(id);
    const data = detail.data;
    return {
      trace: traceJob ? { state: traceJob.state, url: traceJob.url } : null,
      merged: merged ? { number: merged.number, href: merged.href } : null,
      pending: pending ? { href: pending.href } : null,
      live: age === undefined ? null : { launchedAt: age === null ? null : new Date(now - age * 1_000).toISOString() },
      detail: data ? { state: data.state, prUrl: data.publish?.prUrl ?? null, launchedAt: data.launchedAt } : null,
    };
  }, [id, trace, merges, liveByJob, detail.data, now]);
  const outcome = steerTargetOutcome(text, facts);
  if (outcome === null) return null;
  return <p className={leaderStyles.system} data-steer-outcome={outcome.stage}>{outcome.href ? <a href={outcome.href} target="_blank" rel="noreferrer">{outcome.text}</a> : outcome.text}</p>;
}

function BusReplyView({ row, now, match, current }: { row: BusReply; now: number; match?: boolean; current?: boolean }) {
  return <section data-find-match={match || undefined} data-find-current={current || undefined} className={leaderStyles.group} aria-label="Bus reply">
    <header className={leaderStyles.groupHead}>
      <span className={leaderStyles.who}>{row.from}</span>
      <span className={leaderStyles.channel}>Via bus</span>
      <span className={leaderStyles.channel}>{row.kind}</span>
      {row.expired ? <span className={leaderStyles.channel}>expired</span> : null}
      <time className={leaderStyles.time} dateTime={row.at} title={new Date(row.at).toLocaleString()}>{formatRelative(row.at, now)}</time>
    </header>
    <div className={leaderStyles.groupBody}><div className={leaderStyles.entry}>{row.excerpt}</div></div>
  </section>;
}

export function LeaderThreadPane({ visible }: Pick<PaneProps, 'visible'>) {
  const thread = useQuery(leaderThreadQuery, { enabled: visible, freshMs: 5_000 });
  const runs = useQuery(fleetRunsQuery, { enabled: visible, freshMs: 5_000 });
  const laneTargets = useQuery(laneTargetsQuery, { enabled: visible, freshMs: 5_000 });
  const journal = useQuery(leaderJournalQuery, { enabled: visible, freshMs: 30_000 });
  const leader = useQuery(leaderQuery, { enabled: visible, freshMs: 30_000 });
  const fleet = useQuery(fleetLiveQuery, { enabled: visible, freshMs: 30_000 });
  const directives = useQuery(leaderDirectivesQuery, { enabled: visible, freshMs: 30_000 });
  const office = useQuery(leaderOfficeQuery, { enabled: visible, freshMs: 30_000 });
  const owner = useQuery(ownerThreadQuery, { enabled: visible, freshMs: 5_000 });
  const busStatus = useQuery(agentBusStatusQuery, { enabled: visible && !agentBusMissing(), freshMs: 10_000 });
  const after = Math.max(0, (busStatus.data?.retainedCount ?? 0) - 100);
  const busPageQuery = useMemo(() => agentBusPageQuery(after, 100), [after]);
  const busPage = useQuery(busPageQuery, { enabled: visible && busStatus.data?.source === 'available' && !agentBusMissing(), freshMs: 10_000 });
  const orders = useQuery(ordersTraceQuery, { enabled: visible, freshMs: 10_000 });
  const apps = useThreadAppActions(visible);
  const refetchThread = useRefetch(leaderThreadQuery);
  const refetchRuns = useRefetch(fleetRunsQuery);
  const refetchTargets = useRefetch(laneTargetsQuery);
  const refetchOwner = useRefetch(ownerThreadQuery);
  const refetchJournal = useRefetch(leaderJournalQuery);
  const refetchLeader = useRefetch(leaderQuery);
  const refetchFleet = useRefetch(fleetLiveQuery);
  const refetchDirectives = useRefetch(leaderDirectivesQuery);
  const refetchOffice = useRefetch(leaderOfficeQuery);
  const refetchBusStatus = useRefetch(agentBusStatusQuery);
  const refetchBusPage = useRefetch(busPageQuery);
  const refetchOrders = useRefetch(ordersTraceQuery);
  const actions = useSurfaceActions();
  const logRef = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  const inFlight = useRef(false);
  // One request id per composed message: a retry reposts it and the hub
  // lands the compose once; a confirmed send clears it for the next message.
  const composeKey = useRef<LeaderComposeKey | null>(null);
  const [statusNow, setStatusNow] = useState<string | null>(null);
  const [checkingStatus, setCheckingStatus] = useState(false);
  const [needsYouOnly, setNeedsYouOnly] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [findIndex, setFindIndex] = useState(0);
  const findRef = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState('');
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const [sending, setSending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [held, setHeld] = useState(false);
  const [unlockOpen, setUnlockOpen] = useState(false);
  /** Which of the two sends the token dialog was opened for, so unlocking finishes that one. */
  const unlockFor = useRef<'send' | 'ask'>('send');
  const [scrollVersion, setScrollVersion] = useState(0);
  // Ask now: the thread answers in the same request; the inbox read follows so the line's routing and receipts catch up.
  const askNow = useAskNow(() => { refetchRuns(); setScrollVersion(version => version + 1); });
  const [addingDirective, setAddingDirective] = useState(false);
  /** Composer command results; local to this session, never sent as messages. */
  const [commandLines, setCommandLines] = useState<LabeledLine[]>([]);
  /** Lane held/resumed events, seeded from the persisted log so a reload keeps them. */
  const [laneEvents, setLaneEvents] = useState<LaneEvent[]>(() => loadLaneLog(laneEventStorage()).events);
  // Inbox wall times, the merge and the day labels want a coarse tick.
  const now = useNow(10_000);

  useEffect(() => {
    const take = () => {
      const text = takeLeaderDraft();
      if (!text) return;
      setDraft(prev => prev.trim() ? `${prev.trimEnd()}\n\n${text}` : text);
      inputRef.current?.focus();
    };
    take();
    return subscribeLeaderDraft(take);
  }, []);

  usePollWhileVisible(() => { refetchThread(); refetchRuns(); refetchTargets(); refetchOwner(); }, 5_000, { enabled: visible });
  usePollWhileVisible(refetchDirectives, 30_000, { enabled: visible });
  usePollWhileVisible(() => { refetchJournal(); refetchLeader(); refetchFleet(); refetchOffice(); }, 30_000, { enabled: visible });
  usePollWhileVisible(() => {
    if (!agentBusMissing()) { refetchBusStatus(); if (busStatus.data?.source === 'available') refetchBusPage(); }
  }, 10_000, { enabled: visible && !agentBusMissing() });
  usePollWhileVisible(refetchOrders, 15_000, { enabled: visible });

  // Each lane-targets read is diffed against the stored snapshot; the first
  // ever read records a baseline and emits nothing.
  useEffect(() => {
    const data = laneTargets.data;
    if (!data) return;
    const storage = laneEventStorage();
    const events = laneTransitions(loadLaneLog(storage).snapshot, data.lanes, Date.now());
    const next = appendLaneLog(storage, data.lanes, events);
    setLaneEvents(prev => {
      const last = next.events[next.events.length - 1];
      const prevLast = prev[prev.length - 1];
      return prev.length === next.events.length && prevLast?.lane === last?.lane && prevLast?.kind === last?.kind && prevLast?.atMs === last?.atMs ? prev : next.events;
    });
  }, [laneTargets.data]);

  const read = thread.data;
  const { messages, control: earlier } = useEarlierMessages(read?.value?.messages ?? NO_MESSAGES);
  const inbox = useMemo(() => fleetInbox(runs.data), [runs.data]);
  const asks = useMemo(() => openLeaderAsks(messages), [messages]);
  const openAsks = asks.length;
  const outbox = useMemo(() => fleetOutbox(runs.data), [runs.data]);
  const laneItems = useMemo(() => laneEventItems(laneEvents), [laneEvents]);
  const merged = useMemo(() => mergeThread(messages, inbox, now, runs.data, outbox, laneItems), [messages, inbox, outbox, laneItems, now, runs.data]);
  const busRows = useMemo(() => busRepliesToMason(busPage.data?.messages ?? [], now, outbox), [busPage.data, now, outbox]);
  const ownerRead = owner.data ?? NO_OWNER_THREAD;
  const ownerLines = useMemo(() => ownerRead.paused ? [] : ownerThreadLines(ownerRead.lines, merged.lines, ownerRead.receipts ?? {}), [ownerRead, merged.lines]);
  const trace = useMemo(() => (orders.error ? null : narrowOrderTrace(orders.data)), [orders.data, orders.error]);
  const merges = useMemo(() => readMerges(runs.data), [runs.data]);
  const liveByJob = useMemo(() => new Map((narrowWorkers(runs.data)?.workers ?? []).map(worker => [worker.job, worker.ageSeconds] as const)), [runs.data]);
  const summary = leaderCeoSummary(journal.data);
  const bottleneck = summary.bottleneck ?? leader.data?.value?.latest?.bottleneck?.statement ?? null;
  const health = useMemo(() => fleet.data?.value ? computeLaneHealth(fleet.data.value) : null, [fleet.data]);

  // The conversation's lines and bus replies, then the Mac's app actions placed between them by time.
  const spoken = useMemo(() => mergeByTime([...mergeOwnerLines(merged.lines, ownerLines), ...merged.undated], busRows), [merged, ownerLines, busRows]);
  const appActions = useMemo(() => conversationActions(apps.report, spoken), [apps.report, spoken]);

  // One row per line, keeping the conversation's day separators; undated lines go last.
  const items = useMemo(() => {
    const out: ThreadFindItem[] = [];
    let day = '';
    for (const item of weaveAppActions(spoken, appActions)) {
      if (needsYouOnly && (item.type !== 'line' || !((item.line.source === 'outbox' && (item.line.kind === 'decision' || item.line.kind === 'alert')) || (item.line.who === 'mason' && !item.line.quiet && item.line.ack?.state === 'waiting')))) continue;
      const at = item.type === 'line' ? item.line.at : item.type === 'app' ? item.run.atMs : Date.parse(item.row.at);
      if (Number.isFinite(at)) {
        const d = new Date(at);
        const key = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
        if (key !== day) {
          day = key;
          out.push({ type: 'day', key: `day-${key}`, label: dayLabel(d.toISOString(), now) });
        }
      }
      out.push(item.type === 'line' ? { ...item, key: item.line.id } : item.type === 'app' ? { ...item, key: item.run.key } : { ...item, key: item.row.key });
    }
    return out;
  }, [spoken, appActions, now, needsYouOnly]);

  // Where each of Mason's inbox messages went: the jobs citing it, by lane and stage.
  const routings = useMemo(() => {
    const out = new Map<string, LineRouting>();
    for (const item of items) {
      if (item.type !== 'line' || item.line.who !== 'mason') continue;
      const routing = lineRouting(trace, inboxAtForLine(item.line, inbox), { lineAtMs: item.line.at, nowMs: now, skipJob: steerTargetId(item.line.text), quiet: item.line.quiet !== undefined });
      if (routing) out.set(item.key, routing);
    }
    return out;
  }, [items, trace, inbox, now]);
  const routedInFlight = useMemo(() => routingInFlight([...routings.values()]), [routings]);
  const routingUnavailable = trace === null && (orders.error !== undefined || orders.data !== undefined);

  const matches = useMemo(() => threadMatches(items, findQuery), [items, findQuery]);
  const currentIndex = matches.length ? findIndex % matches.length : 0;
  const currentKey = matches[currentIndex];
  useEffect(() => { if (findOpen) findRef.current?.focus(); }, [findOpen]);
  useLayoutEffect(() => {
    if (findOpen && currentKey) logRef.current?.querySelector<HTMLElement>('[data-find-current="true"]')?.scrollIntoView?.({ block: 'center' });
  }, [findOpen, currentKey]);
  function closeFind() {
    setFindOpen(false);
    setFindQuery('');
    setFindIndex(0);
  }

  const lastKey = items.length ? items[items.length - 1]!.key : null;
  const forcedAt = useRef(scrollVersion);
  useLayoutEffect(() => {
    if (findOpen) return;
    const el = logRef.current;
    const entries = el?.firstElementChild?.children;
    if (!el || !entries || scrollTargetIndex(entries) === -1) return;
    const force = scrollVersion !== forcedAt.current;
    forcedAt.current = scrollVersion;
    if (!force && !atEnd.current) return;
    atEnd.current = true;
    el.scrollTop = el.scrollHeight;
  }, [lastKey, scrollVersion, findOpen]);

  async function checkStatus() {
    setCheckingStatus(true);
    setStatusNow(null);
    try {
      setStatusNow(await fetchLeaderStatusNow() ?? 'Status is unavailable right now.');
    } catch {
      setStatusNow('Status is unavailable right now.');
    } finally {
      setCheckingStatus(false);
    }
  }

  function runCommand(command: ComposerCommand) {
    if (actions.busy) return;
    const done = (text: string) => {
      const at = Date.now();
      setCommandLines(lines => [...lines, { id: `composer-${at}-${lines.length}`, at, who: 'mason', source: 'system', text, ack: null }]);
      setDraft('');
      setScrollVersion(version => version + 1);
    };
    const gate = commandGate(command);
    const run = () => runComposerCommand(command, liveComposerDeps);
    // Writes go through the pane's guarded actions: the button's confirm, then the mutation hold.
    if (gate) actions.act(run, gate.reason, { confirm: gate.confirm ?? undefined, onDone: done });
    else void run().then(done);
  }

  async function send() {
    if (inFlight.current || !canSend(draft, sending) || actions.readOnly) return;
    const parsed = parseComposerDraft(draft);
    if (parsed.kind === 'command') {
      runCommand(parsed);
      return;
    }
    if (!hasMutationHold()) {
      unlockFor.current = 'send';
      setUnlockOpen(true);
      return;
    }
    const text = trimReply(draft);
    inFlight.current = true;
    setSending(true);
    setFailure(null);
    setHeld(false);
    try {
      composeKey.current = leaderComposeKey(composeKey.current, text);
      await sendLeaderInboxMessage(text, composeKey.current.id);
      composeKey.current = null;
      setDraft('');
      await refetchQuery(fleetRunsQuery.key, () => fleetRunsQuery.fetch(), true);
      setScrollVersion(version => version + 1);
    } catch (error) {
      if (inboxHeld(error)) setHeld(true);
      else setFailure(readFailureReason(error));
    } finally {
      inFlight.current = false;
      setSending(false);
    }
  }

  /** The thread route has no comms gate, so a held inbox message can still reach the Leader. */
  async function sendToThread() {
    if (inFlight.current || !canSend(draft, sending) || actions.readOnly) return;
    if (!hasMutationHold()) {
      unlockFor.current = 'send';
      setUnlockOpen(true);
      return;
    }
    inFlight.current = true;
    setSending(true);
    setFailure(null);
    try {
      await sendLeaderThreadMessage(trimReply(draft));
      setDraft('');
      setHeld(false);
      refetchThread();
      refetchRuns();
      setScrollVersion(version => version + 1);
    } catch (error) {
      setFailure(readFailureReason(error));
    } finally {
      inFlight.current = false;
      setSending(false);
    }
  }

  /** Ask now: the words show at once as a pending line and the box is free while the Leader answers. A command still runs as a command. */
  function ask() {
    if (!askGate({ draft, readOnly: actions.readOnly, threadMissing, asking: askNow.asking }).can || sending) return;
    if (parseComposerDraft(draft).kind === 'command') {
      void send();
      return;
    }
    if (!hasMutationHold()) {
      unlockFor.current = 'ask';
      setUnlockOpen(true);
      return;
    }
    const text = trimReply(draft);
    setDraft('');
    setFailure(null);
    setHeld(false);
    setScrollVersion(version => version + 1);
    askNow.ask(text);
  }

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void send();
  }

  // Typing @ lists the running sessions to aim at; Up in an empty box recalls what Mason already said here.
  const sentTexts = useMemo(() => recallable(merged.lines.filter(line => line.who === 'mason' && line.source !== 'system' && !line.quiet).map(line => line.text)), [merged.lines]);
  const assist = useComposerAssist({ draft, setDraft, inputRef, enabled: visible && !actions.readOnly, sent: sentTexts });

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (assist.onKeyDown(event)) return;
    if (event.key === 'Tab' && !event.shiftKey) {
      const completed = completeCommand(draft);
      if (completed !== null) { event.preventDefault(); setDraft(completed); }
      return;
    }
    // Cmd/Ctrl+Shift+Enter asks the Leader now instead of leaving the words for its next pass.
    if (isAskChord(event) && !event.nativeEvent.isComposing && event.keyCode !== 229) {
      event.preventDefault();
      event.stopPropagation();
      ask();
      return;
    }
    // A command runs on plain Enter; a message still needs Cmd/Ctrl+Enter.
    const command = !event.shiftKey && parseComposerDraft(draft).kind === 'command';
    if (event.key !== 'Enter' || (!command && !event.metaKey && !event.ctrlKey) || event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    event.stopPropagation();
    void send();
  }

  const hints = commandHints(draft);
  const threadMissing = read !== undefined && read.value === null;
  const asking = askGate({ draft, readOnly: actions.readOnly, threadMissing, asking: askNow.asking });
  // An ask that is out is conversation too: it replaces the "All quiet" placeholder.
  const empty = items.length === 0 && askNow.pending.length === 0;
  const loading = empty && read === undefined && runs.data === undefined && runs.error === undefined;
  const busError = busStatus.error ?? busPage.error;
  const busUnavailable = agentBusMissing() || (busError instanceof ApiError && (busError.status === 404 || busError.status === 503))
    || busStatus.data?.source === 'missing' || busStatus.data?.source === 'unavailable';
  let note: string | null = null;
  if (!empty && threadMissing) note = read!.reason ?? 'The Leader conversation is not available on this server.';
  else if (!empty && !inbox.length && runs.error !== undefined) note = 'The fleet inbox could not be reached.';

  let body: ReactNode;
  if (loading) {
    body = <p className={leaderStyles.placeholder} aria-busy="true">Reading the conversation…</p>;
  } else if (empty) {
    // A server that cannot answer is a different fact from a quiet thread, and must not read as "all clear".
    body = threadMissing && !needsYouOnly
      ? <p className={leaderStyles.placeholder} data-tone="unknown">{read!.reason ?? 'The Leader conversation did not answer.'}</p>
      : <div className={leaderStyles.empty}>
        {/* An open question is answered in the tray under the conversation, so the filtered view must not read as all clear. */}
        <p className={leaderStyles.emptyTitle}>{!needsYouOnly ? 'All quiet' : openAsks === 0 ? 'Nothing needs you right now.' : `The Leader is asking you ${openAsks === 1 ? 'a question' : `${openAsks} questions`}, below.`}</p>
        {needsYouOnly ? null : <p className={leaderStyles.emptyBody}>No conversation or interjections yet — reply below or post to the inbox from any channel.</p>}
      </div>;
  } else {
    body = items.map(item => {
      if (item.type === 'day') return <div key={item.key} className={leaderStyles.day} role="separator" aria-label={item.label}><span>{item.label}</span></div>;
      if (item.type === 'app') return <AppActionRunView key={item.key} run={item.run} now={now} match={findOpen && matches.includes(item.key)} current={findOpen && item.key === currentKey} onOpenHost={() => openDockPane('fleet-host')} />;
      if (item.type !== 'line') return <BusReplyView key={item.key} row={item.row} now={now} match={findOpen && matches.includes(item.key)} current={findOpen && item.key === currentKey} />;
      const target = item.line.who === 'mason' ? steerTargetId(item.line.text) : null;
      const routing = routings.get(item.key);
      return <Fragment key={item.key}>
        <LineView line={item.line} match={findOpen && matches.includes(item.key)} current={findOpen && item.key === currentKey} />
        {target !== null ? <SteerTargetLine id={target} text={item.line.text} trace={trace} merges={merges} liveByJob={liveByJob} now={now} /> : null}
        {routing ? <OrderRouting routing={routing} onOpenJob={job => { requestWorkerLogJob(job); openDockPane('worker-log'); }}
          onOpenConversation={openConversationFromLeader} /> : null}
      </Fragment>;
    });
  }

  return <div className={styles.root}>
    <ActionStatus actions={actions} />
    {/* The ask ledger at the very top: the open things only Mason can answer, one tap each (same card as the phone). */}
    <AsksCard />
    <section className={styles.overview} aria-label="Leader overview">
      <h2>Engineering leader</h2>
      {summary.lines.length ? <ul className={styles.summary} aria-label="CEO summary">{summary.lines.map((line, index) => <li key={index}>{line}</li>)}</ul>
        : <p className={styles.unknown}>CEO summary unavailable.</p>}
      {/* A named bottleneck is the one thing here that asks for attention; an unknown one must not look like it. */}
      <p className={styles.bottleneck} data-tone={bottleneck ? 'warning' : 'unknown'}><strong>Current bottleneck:</strong> {bottleneck ?? 'Unknown'}</p>
      <LeaderOfficeStrip view={office.data?.value ?? null} />
      <details className={styles.laneHealth}>
        <summary>Lane health</summary>
        {health?.lanes.length ? <ul>{health.lanes.map(lane => <li key={lane.lane} data-stuck={stuckBadge(lane) ? 'true' : undefined}>
          <strong>{lane.lane}</strong>: {laneHealthLine(lane)}{stuckBadge(lane) ? ` · ${stuckBadge(lane)}` : ''}
        </li>)}</ul> : <p className={styles.unknown}>Lane health unavailable.</p>}
      </details>
    </section>
    <DirectivesStrip read={directives.data} actions={actions} adding={addingDirective} onAddingChange={setAddingDirective} />
    <header className={styles.toolbar}>
      <DotReplyAge visible={visible} />
      <button type="button" className={styles.tool} disabled={checkingStatus} aria-busy={checkingStatus || undefined} onClick={() => void checkStatus()}>{checkingStatus ? 'Checking…' : 'Status now'}</button>
      <button type="button" className={styles.tool} aria-pressed={needsYouOnly} onClick={() => setNeedsYouOnly(value => !value)}>Needs you only</button>
      <button type="button" className={styles.tool} aria-pressed={apps.show} onClick={() => apps.setShow(!apps.show)}
        title={apps.show ? 'Hide what Phantom opened, focused, quit or restarted on this Mac' : 'Show what Phantom opened, focused, quit or restarted on this Mac, where it happened in the conversation'}>App actions</button>
      <button type="button" className={styles.tool} onClick={() => setFindOpen(true)}>Find</button>
      <span className={styles.toolbarMeta}>
        {routingUnavailable ? <span data-tone="unknown" title="The order trace did not answer, so messages show no routing.">Routing unavailable</span>
          : routedInFlight > 0 ? <span title="Jobs from the messages below that are queued, launched or awaiting merge">{routedInFlight} routed {routedInFlight === 1 ? 'job' : 'jobs'} in flight</span> : null}
        <span>{busRows.length} bus replies</span>
        {apps.unknown ? <span role="status" data-tone="unknown" title="The app action log did not answer, so the conversation shows no app actions. It is read again every 30 seconds.">App actions unknown</span>
          : appActions.length > 0 ? <span title="Actions Phantom took on this Mac's apps since the first message shown">{runCountWords(appActions.length)}</span> : null}
        {busUnavailable ? <span role="status" data-tone="unknown">Durable bus unavailable</span> : null}
      </span>
    </header>
    <LeaderFleetContext evidence={{
      routing: trace === null ? null : routedInFlight,
      lanes: !fleet.error && health ? health.lanes.length : null,
      delivery: !runs.error && merges.sourceState === 'healthy' ? merges.count : null,
    }} onOpen={openDockPane} />
    {findOpen ? <div className={styles.findBar} onKeyDown={event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeFind(); }
    }}>
      <input ref={findRef} aria-label="Find in conversation" value={findQuery} onChange={event => { setFindQuery(event.target.value); setFindIndex(0); }} onKeyDown={event => {
        if (event.key === 'Enter') { event.preventDefault(); setFindIndex(stepMatch(currentIndex, matches.length, event.shiftKey ? -1 : 1)); }
      }} />
      <span role="status">{matches.length ? `${currentIndex + 1} of ${matches.length}` : 'No matches'}</span>
      <button type="button" className={styles.tool} onClick={() => setFindIndex(stepMatch(currentIndex, matches.length, -1))}>Prev</button>
      <button type="button" className={styles.tool} onClick={() => setFindIndex(stepMatch(currentIndex, matches.length, 1))}>Next</button>
      <button type="button" className={styles.tool} onClick={closeFind}>Close</button>
    </div> : null}
    {statusNow !== null ? <section className={styles.statusNow} aria-label="Status now" role="status"><p>{statusNow}</p><button type="button" className={styles.tool} onClick={() => setStatusNow(null)}>Dismiss</button></section> : null}
    <OwnerChannelsStrip channels={ownerRead.channels} paused={ownerRead.paused} replyGap={ownerRead.replyGap} />
    {/* What arrived while the pane was off screen, with a jump to the first new line. */}
    <LeaderCatchUp visible={visible} lines={merged.lines} ownerLines={ownerLines} busRows={busRows} merged={runs.data === undefined ? null : merges.merged} asks={asks} logRef={logRef} />
    <div ref={logRef} className={leaderStyles.log} role="log" aria-label="Conversation with the Leader" aria-live="polite" aria-relevant="additions" tabIndex={0}
      onScroll={() => {
        const el = logRef.current;
        if (el) atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight <= STICK_PX;
      }}>
      <div className={leaderStyles.logInner}>
        {ownerRead.paused ? <p className={leaderStyles.system}>Owner channels paused</p> : null}
        <EarlierMessages control={earlier} />
        {body}
        {merged.hiddenNoise > 0 ? <p className={styles.note}>{merged.hiddenNoise} stray command {merged.hiddenNoise === 1 ? 'line' : 'lines'} hidden</p> : null}
        {/* A command's answer; the jobs it names open as conversations. */}
        {commandLines.map(line => <ComposerResultLine key={line.id} text={line.text} at={line.at}
          onOpenConversation={openConversationFromLeader} />)}
        {/* Asked now and not in the thread yet: Mason's words, then the Leader's typing dots or the reason it did not go. */}
        <AskNowPending askNow={askNow} onEdit={text => { setDraft(prev => putBack(prev, text)); inputRef.current?.focus(); }} />
      </div>
    </div>
    {/* What the Leader is waiting on Mason for, answerable without scrolling back. */}
    <LeaderAsks visible={visible} readOnly={actions.readOnly} />
    {/* Said where Mason writes: the Leader's own passes are failing, so these words will wait. */}
    <LeaderHealth visible={visible} />
    {note ? <p className={styles.note} role="note">{note}</p> : null}
    <form className={styles.reply} onSubmit={onSubmit}>
      {assist.panel}
      <div className={styles.replyRow}>
        <textarea ref={inputRef} aria-label="Reply to the Leader" placeholder="Reply to the Leader…" value={draft} maxLength={6000}
          disabled={sending || actions.readOnly} {...assist.inputProps} onKeyDown={onKeyDown} />
        <button type="button" className={askStyles.button} disabled={!asking.can || sending} title={asking.why} aria-keyshortcuts="Meta+Shift+Enter Control+Shift+Enter"
          aria-busy={askNow.asking || undefined} onClick={ask}>Ask now</button>
        <button type="submit" className={styles.send} disabled={!canSend(draft, sending) || actions.readOnly}>Send</button>
      </div>
      {askNow.notice ? <p className={askStyles.notice} role="status">{askNow.notice}</p> : null}
      {hints.length ? <ul className={styles.note} aria-label="Composer commands">
        {hints.map(hint => <li key={hint.name}><code>{hint.usage}</code> {hint.summary}</li>)}
      </ul> : null}
      {/* The unsent draft is kept on this computer and put back after a reload. */}
      <ReplyDraft draft={draft} onDraft={setDraft} />
      {held ? <div className={styles.note} role="status">
        <p>{INBOX_HELD_SENTENCE} Only the owner edits this file.</p>
        <CopyPill text={COMMS_TOML_PATH} what="the comms.toml path" />
        <CopyPill text={COMMS_CONFIRM_LINE} what="the comms.toml confirmation line" />
        <button type="button" className={styles.tool} disabled={!canSend(draft, sending) || actions.readOnly} onClick={() => void sendToThread()}>Send to the Leader thread instead</button>
      </div> : null}
      {/* Paste, drop or pick a screenshot: its line joins the draft and shows here as a chip. */}
      <ReplyAttachment draft={draft} onDraft={setDraft} disabled={sending || actions.readOnly} />
      {failure ? <p className={styles.replyFailure} role="alert">{failure}</p> : null}
    </form>
    {/* Under the reply box: when the Leader last read the inbox and when it reads next. */}
    <LeaderPresence visible={visible} />
    <MutationTokenDialog open={unlockOpen} onClose={() => setUnlockOpen(false)} onUnlocked={() => { if (unlockFor.current === 'ask') ask(); else void send(); }}
      reason="Messaging the Leader requires the dispatch token." tokenHelp="the mutation token ashlr verse printed" />
    {actions.dialogs}
  </div>;
}
