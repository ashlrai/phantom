/**
 * The Leader pane as the dock and Home mount it: who is working right now,
 * then the conversation. The strip and the conversation are siblings so the
 * strip can hand a job to the reply box without the conversation knowing it.
 *
 * Thread on a strip line reads that session as a conversation in this pane
 * (what it was told, said and did, and a reply box aimed at it). In a pane
 * wide enough for both (surface-layout.ts) it opens beside the Leader chat,
 * which stays live with its own reply box; in a narrower pane it covers the
 * chat, which stays mounted underneath, so an unsent draft and the reading
 * position are there when Esc or Back returns to it. Either way [ and ] step
 * to the previous and next working session without going back to the strip.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useQuery, useRefetch } from '../../../data/hooks.js';
import { requestWorkerLogJob } from '../fleet-job-log/worker-log-selection.js';
import { useLeaderReading } from './leader-reading.js';
import { SessionThread } from '../fleet-sessions/SessionThread.js';
import { liveSessionsQuery, SESSIONS_POLL_MS } from '../fleet-sessions/sessions-model.js';
import type { PaneProps } from '../panes/pane-registry.js';
import { usePollWhileVisible } from '../shell/section-visibility.js';
import { LeaderRoster } from './LeaderRoster.js';
import { LeaderThreadPane } from './LeaderThreadPane.js';
import { rosterRows } from './leader-roster-model.js';
import { holdsSession, stepWords, threadStep, useBeside } from './surface-layout.js';
import { readSurfaceView, writeSurfaceView } from './surface-view-store.js';
import styles from './leader-roster.module.css';

const BACK_TO_LEADER = { label: 'Back to the Leader chat', text: '← Leader' };
const CLOSE_BESIDE = { label: 'Close this conversation', text: 'Close' };

export function LeaderSurface({ visible, host }: Pick<PaneProps, 'visible' | 'host'>) {
  const [thread, setThread] = useState<{ id: string; restored: boolean } | null>(null);
  const threadId = thread?.id ?? null;
  const [pendingSession, setPendingSession] = useState(() => readSurfaceView().session);
  const [mountedAt] = useState(Date.now);
  const root = useRef<HTMLDivElement>(null);
  const chat = useRef<HTMLDivElement>(null);
  const beside = useBeside(root);
  // The line whose conversation was just closed gets the keyboard back.
  const returnTo = useRef<string | null>(null);
  useEffect(() => {
    if (threadId !== null) { returnTo.current = threadId; return; }
    const from = returnTo.current;
    returnTo.current = null;
    if (from === null) return;
    [...(chat.current?.querySelectorAll<HTMLElement>('[data-roster-thread]') ?? [])].find(button => button.dataset.rosterThread === from)?.focus();
  }, [threadId]);
  const openLog = (job: string) => { requestWorkerLogJob(job); host.openPane('worker-log'); };
  const show = useCallback((session: string | null) => {
    setPendingSession(null);
    setThread(session === null ? null : { id: session, restored: false });
    writeSurfaceView({ session });
  }, []);
  // A job named in the chat (a routed row, a command's answer, /thread) opens here too, not in another pane.
  useLeaderReading(root, threadId, show);
  const reading = threadId !== null;
  // Covered: the conversation is over the chat, so the strip is not on screen to keep the list fresh.
  const covered = reading && !beside;

  // Share the roster's query. A pending restore needs a new live result before it can use or clear the saved ID.
  const sessions = useQuery(liveSessionsQuery, {
    enabled: visible && (reading || pendingSession !== null),
    freshMs: pendingSession === null ? SESSIONS_POLL_MS : 0,
  });
  const initialRead = useRef(sessions);
  useEffect(() => {
    if (!visible || !beside || pendingSession === null || sessions === initialRead.current
      || sessions.status !== 'success' || sessions.updatedAt === null || sessions.updatedAt < mountedAt
      || !sessions.data?.live) return;

    setPendingSession(null);
    if (holdsSession(sessions.data, pendingSession)) {
      setThread({ id: pendingSession, restored: true });
    } else {
      writeSurfaceView({ session: null });
    }
  }, [beside, mountedAt, pendingSession, sessions, visible]);

  const refetch = useRefetch(liveSessionsQuery);
  usePollWhileVisible(refetch, SESSIONS_POLL_MS, { enabled: visible && covered });
  const working = useMemo(() => (sessions.data ? rosterRows(sessions.data).map(row => row.session) : null), [sessions.data]);
  const before = reading && working ? threadStep(working, threadId, -1) : null;
  const after = reading && working ? threadStep(working, threadId, 1) : null;

  function onReadingKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
    // In a text field the brackets are text.
    if (event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLInputElement) return;
    const to = event.key === ']' ? after : event.key === '[' ? before : null;
    if (to === null) return;
    event.preventDefault();
    show(to);
  }

  return <div ref={root} className={styles.surface} data-layout={reading && beside ? 'beside' : undefined}>
    <div ref={chat} className={styles.chat} hidden={covered}>
      <LeaderRoster visible={visible && !covered} onOpenSessions={() => host.openPane('fleet-sessions')} onOpenLog={openLog} onOpenThread={show} openSession={threadId} />
      <div className={styles.thread}><LeaderThreadPane visible={visible && !covered} /></div>
    </div>
    {thread !== null && <div className={styles.reading} data-layout={beside ? 'beside' : 'over'} onKeyDown={onReadingKeyDown}>
      <nav className={styles.stepper} aria-label="Working sessions">
        <button type="button" className={styles.side} disabled={before === null} aria-label="Previous working session" title="Previous working session ([)"
          onClick={() => before !== null && show(before)}>‹</button>
        <span className={styles.position} role="status" data-tone={working === null || !working.includes(thread.id) ? 'unknown' : undefined}>{stepWords(working, thread.id)}</span>
        <button type="button" className={styles.side} disabled={after === null} aria-label="Next working session" title="Next working session (])"
          onClick={() => after !== null && show(after)}>›</button>
      </nav>
      {/* Keyed by session: lines sent from one conversation never show in the next. */}
      <div className={styles.scroller}>
        <SessionThread key={thread.id} id={thread.id} visible={visible} onBack={() => show(null)} onOpenLog={openLog} backTo={beside ? CLOSE_BESIDE : BACK_TO_LEADER}
          autoFocus={!thread.restored}
          // Beside the chat, the chat's own notice is on screen; over it, this conversation is the only place left to say it.
          leaderHealth={!beside} />
      </div>
    </div>}
  </div>;
}
