/**
 * routes/verse/fleet-observe/ObservePane.tsx — the Observe cockpit: every
 * running session across all lanes, the merge ticker, quota gauges, the
 * agent-to-agent feed and incidents in one pane.
 *
 * Real data only: one fleet snapshot, the provider accounts and the durable
 * bus, polled while the pane is on top. Every region is a labelled landmark
 * and every control a named button, so an agent driving the app through the
 * accessibility tree (`phm desktopctl`) reads and operates it the same way a
 * person does.
 */
import { useMemo, useState } from 'react';
import { Button, SkeletonLine, Tag } from '../../../components/primitives/index.js';
import { copyText } from '../../../components/primitives/clipboard.js';
import { apiGet } from '../../../data/client.js';
import { useQuery, useRefetch } from '../../../data/hooks.js';
import type { QueryDef } from '../../../data/queries.js';
import { formatCount, formatDuration, formatRelative } from '../autonomy/format.js';
import { agentBusFeedQuery } from '../fleet-events/agent-bus-feed-query.js';
import { requestWorkerLogJob } from '../fleet-job-log/worker-log-selection.js';
import { fleetUsageRunsQuery } from '../fleet-usage/fleet-usage-queries.js';
import { rowsFromAccounts } from '../fleet-usage/usage-pane-model.js';
import { openInterjectDialog } from '../fleet/interject-dialog-store.js';
import { liveAgeSeconds } from '../fleet/live-age.js';
import { laneAvgJobMinutes } from '../fleet/runs-lanes-model.js';
import { ageText } from '../fleet/workers-card-model.js';
import type { PaneProps } from '../panes/pane-registry.js';
import { usePollWhileVisible } from '../shell/section-visibility.js';
import { usedPercentText } from '../percent-text.js';
import { verseAccountsQuery } from '../usage/usage-queries.js';
import { projectAccountsSnapshot } from '../usage/usage-contract.js';
import { VERSE_AGENT_ROSTER_PATH } from '../../../../core/verse/agent-roster-path.js';
import { ObserveFacts } from './ObserveFacts.js';
import { observeDigest } from './observe-digest.js';
import { gaugeMetaText } from './gauge-meta.js';
import { commsReplyLabel, commsReplyPrefill } from './comms-reply.js';
import { awaitingReply } from './comms-await.js';
import { commsRows } from './comms-rows.js';
import { commsSender } from './comms-sender.js';
import { incidentWhen } from './incident-when.js';
import { incidentTellPrefill } from './incident-tell.js';
import { laneRows } from './lane-rows.js';
import { laneStarveSummary, laneStarveTellLabel, laneStarveTellPrefill, starvedText } from './lane-starve.js';
import { filterSessionsByLane, sessionFilterText } from './session-filter.js';
import { overflowText } from './list-overflow.js';
import { mergeJobId } from './merge-job.js';
import { markReverts, revertCountText } from './merge-revert.js';
import { heldIncidents, readComms, readGauges, readLanes, readMerges, readRoster, readSessions } from './observe-model.js';
import { quotaEmptyText } from './quota-empty.js';
import { quotaSummary } from './quota-summary.js';
import { orderGaugesByConstraint } from './quota-order.js';
import { lastActiveText, sortByLastActive } from './roster-activity.js';
import { isBlockedRow, rosterSummary } from './roster-summary.js';
import { rosterBlockedTellLabel, rosterBlockedTellPrefill } from './roster-tell.js';
import { sessionEtaText } from './session-eta.js';
import { orderSessions } from './session-order.js';
import { sessionSummary } from './session-summary.js';
import { snapshotFreshness } from './snapshot-freshness.js';
import { stuckIncidents } from './stuck-incidents.js';
import styles from './fleet-observe.module.css';

const POLL_MS = 5_000;
const ROSTER_POLL_MS = 20_000;
const ACCOUNTS_POLL_MS = 60_000;
const LIST_ROW_LIMIT = 8;

const agentRosterQuery: QueryDef<unknown> = {
  key: 'verse-fleet-agent-roster',
  fetch: (signal) => apiGet<unknown>(VERSE_AGENT_ROSTER_PATH, signal),
};

export function ObservePane({ visible, host }: PaneProps) {
  const runs = useQuery(fleetUsageRunsQuery, { enabled: visible, freshMs: 0 });
  const accounts = useQuery(verseAccountsQuery, { enabled: visible, freshMs: 0 });
  const bus = useQuery(agentBusFeedQuery, { enabled: visible, freshMs: 0 });
  const rosterQuery = useQuery(agentRosterQuery, { enabled: visible, freshMs: 0 });
  const refetchRuns = useRefetch(fleetUsageRunsQuery);
  const refetchAccounts = useRefetch(verseAccountsQuery);
  const refetchBus = useRefetch(agentBusFeedQuery);
  const refetchRoster = useRefetch(agentRosterQuery);
  usePollWhileVisible(refetchRuns, POLL_MS, { enabled: visible });
  usePollWhileVisible(refetchBus, POLL_MS, { enabled: visible });
  usePollWhileVisible(refetchRoster, ROSTER_POLL_MS, { enabled: visible });
  usePollWhileVisible(refetchAccounts, ACCOUNTS_POLL_MS, { enabled: visible });

  const snapshot = runs.data;
  const nowMs = Date.now();
  const sessions = useMemo(() => readSessions(snapshot), [snapshot]);
  const lanes = useMemo(() => readLanes(snapshot), [snapshot]);
  const rows = useMemo(() => laneRows(lanes), [lanes]);
  const starveSummary = useMemo(() => laneStarveSummary(lanes), [lanes]);
  const [laneFilter, setLaneFilter] = useState<string | null>(null);
  const [copyLabel, setCopyLabel] = useState<'Copy summary' | 'Copied' | 'Copy failed'>('Copy summary');
  // A filtered lane that left the snapshot no longer filters (derived, no effect).
  const activeLane = laneFilter !== null && lanes.some((l) => l.lane === laneFilter) ? laneFilter : null;
  const summary = sessionSummary(sessions);
  const shownSessions = orderSessions(filterSessionsByLane(sessions, activeLane));
  const filterText = sessionFilterText(shownSessions.length, sessions.length, activeLane);
  const merges = useMemo(() => readMerges(snapshot), [snapshot]);
  const marked = useMemo(() => markReverts(merges), [merges]);
  const revertText = revertCountText(marked);
  const gauges = useMemo(() => {
    const read = accounts.data;
    const rows = rowsFromAccounts(read?.available ? projectAccountsSnapshot(read.raw) : null);
    return orderGaugesByConstraint(readGauges(rows));
  }, [accounts.data]);
  const { comms, incidents } = useMemo(() => readComms(bus.data), [bus.data]);
  const commsView = commsRows(comms, nowMs);
  const awaiting = useMemo(() => awaitingReply(comms), [comms]);
  const roster = useMemo(() => rosterQuery.data === undefined ? null : readRoster(rosterQuery.data), [rosterQuery.data]);
  const generatedAt = snapshot && typeof snapshot === 'object' && 'generatedAt' in snapshot && typeof snapshot.generatedAt === 'string' ? snapshot.generatedAt : null;
  const held = heldIncidents(lanes);
  const stuck = useMemo(() => stuckIncidents(sessions, (s) =>
    s.ageSeconds === null || generatedAt === null ? s.ageSeconds : liveAgeSeconds(s.ageSeconds, generatedAt, nowMs),
  ), [sessions, generatedAt, nowMs]);

  if (snapshot === null) return <p className={styles.message}>Observe is not in this build</p>;
  if (snapshot === undefined) return <div className={styles.root} role="status">{runs.status === 'error' ? 'The fleet could not be read.' : <><span>Reading the fleet…</span><SkeletonLine /><SkeletonLine /></>}</div>;

  const running = sessions.filter((s) => s.status === 'running').length;
  const copySummary = async () => {
    const digest = observeDigest({
      generatedAt, sessions, laneCount: lanes.length, heldLaneCount: held.length, mergeCount: merges.length,
      revertCount: marked.filter((m) => m.revert === 'revert').length, gauges, stuckCount: stuck.length,
      heldIncidentCount: held.length, ciIncidentCount: incidents.length,
    }, Date.now());
    setCopyLabel((await copyText(digest)) ? 'Copied' : 'Copy failed');
    setTimeout(() => setCopyLabel('Copy summary'), 2_000);
  };
  const openJob = (job: string) => { requestWorkerLogJob(job); host?.openPane('worker-log'); };
  const mergeOverflow = overflowText(merges.length, LIST_ROW_LIMIT, 'merged in the last hour');
  const incidentOverflow = overflowText(incidents.length, LIST_ROW_LIMIT, 'incidents');

  return <section className={styles.root} aria-label="Observe">
    <header className={styles.top}>
      <h2 className={styles.headline}>{running} running · {lanes.length} lanes · {merges.length} merged in the last hour</h2>
      <Button size="sm" variant="ghost" aria-label="Copy summary" onClick={() => { void copySummary(); }}>{copyLabel}</Button>
      {(() => {
        const { state, text } = snapshotFreshness(generatedAt, nowMs);
        return state === 'stale' ? <p className={styles.notice} role="status" data-stale="true">{text}</p> : null;
      })()}
      {runs.status === 'error' ? <p className={styles.notice} role="status">Could not refresh. Showing the last reading.</p> : null}
    </header>

    <ObserveFacts visible={visible} />
    <section className={styles.region} aria-label="Sessions">
      <h3 className={styles.title}>Sessions</h3>
      {summary.text !== null && <p className={styles.meta} role="status" data-stuck={summary.stuck > 0 ? 'true' : undefined}>{summary.text}</p>}
      {filterText !== null && <p role="status" className={styles.meta}>{filterText} <button type="button" className={styles.job} onClick={() => setLaneFilter(null)}>Show all</button></p>}
      {sessions.length === 0 ? <p className={styles.quiet}>No sessions running.</p> : shownSessions.length === 0 ? null : <table className={styles.table}>
        <thead><tr><th>Job</th><th>Lane</th><th>Status</th><th className={styles.num}>Age</th><th className={styles.num}>ETA</th><th className={styles.num}>Lane tokens/h</th></tr></thead>
        <tbody>{shownSessions.map((s) => {
          const age = s.ageSeconds === null || generatedAt === null ? s.ageSeconds : liveAgeSeconds(s.ageSeconds, generatedAt, nowMs);
          const eta = s.status === 'running' || s.status === 'held' ? sessionEtaText(age, laneAvgJobMinutes(s.lane)) : null;
          return <tr key={`${s.lane}:${s.job}`} data-status={s.status} data-age-state={s.ageState}>
            <td><button type="button" className={styles.job} aria-label={`Open log for ${s.job}`} onClick={() => openJob(s.job)}>{s.job}</button><span className={styles.meta}>{s.repo}</span></td>
            <td><Tag title={s.tier}>{s.lane}</Tag></td>
            <td>{s.status}{s.ageState !== 'normal' ? ` · ${s.ageState === 'stuck' ? 'stuck?' : 'long'}` : ''}</td>
            <td className={styles.num}>{age === null ? '—' : ageText(age)}</td>
            <td className={styles.num} title={eta?.title} data-overrun={eta?.overrun ? 'true' : undefined}>{eta?.text ?? '—'}</td>
            <td className={styles.num}>{formatCount(s.laneTokensLastHour)}</td>
          </tr>;
        })}</tbody>
      </table>}
    </section>

    <section className={styles.region} aria-label="Lanes">
      <h3 className={styles.title}>Lanes</h3>
      {starveSummary.text !== null ? <p className={styles.meta} role="status" data-starved="true">{starveSummary.text}</p> : null}
      {rows.length === 0 ? <p className={styles.quiet}>No active lanes.</p> : <table className={styles.table}>
        <thead><tr><th>Lane</th><th className={styles.num}>Running</th><th className={styles.num}>Queued</th><th>State</th></tr></thead>
        <tbody>{rows.map((row) => { const starved = lanes.find((l) => l.lane === row.lane); const starvedNote = starved ? starvedText(starved) : null; return <tr key={row.lane} data-tone={row.tone ?? (starvedNote ? 'warn' : undefined)}>
          <td><button type="button" className={styles.job} aria-pressed={activeLane === row.lane} aria-label={`Show sessions for ${row.lane}`} onClick={() => setLaneFilter(activeLane === row.lane ? null : row.lane)}>{row.lane}</button></td>
          <td className={styles.num}>{row.load}</td>
          <td className={styles.num}>{row.queued}</td>
          <td>{row.stateText}{starved && starvedNote ? <> · {starvedNote} <button type="button" className={styles.job} aria-label={laneStarveTellLabel(starved)} onClick={() => openInterjectDialog({ prefill: laneStarveTellPrefill(starved) })}>Tell the leaders</button></> : null}</td>
        </tr>; })}</tbody>
      </table>}
    </section>

    <section className={styles.region} aria-label="All agents">
      <h3 className={styles.title}>All agents</h3>
      {roster === null ? <p className={styles.quiet}>{rosterQuery.status === 'error' || rosterQuery.status === 'success' ? 'The agent roster could not be read.' : 'Reading the agent roster.'}</p> : <>
        {roster.rows.length > 0 ? <p className={styles.meta} role="status">{rosterSummary(roster.rows).text}</p> : null}
        {roster.rows.length === 0 ? <p className={styles.quiet}>No known sessions.</p> : <table className={styles.table}>
          <thead><tr><th>Provider</th><th>Session</th><th>State</th><th>Last active</th><th>Owner</th><th className={styles.num}>Claims</th><th>Blockers</th></tr></thead>
          <tbody>{sortByLastActive(roster.rows).map((row) => <tr key={`${row.provider}:${row.sessionId}`} data-tone={isBlockedRow(row) ? 'warn' : undefined}>
            <td>{row.provider}</td>
            <td>{row.sessionId}{row.title ? <span className={styles.meta}>{row.title}</span> : null}</td>
            <td>{row.state}</td>
            <td className={styles.meta} title={row.lastActivity ?? undefined}>{lastActiveText(row.lastActivity, nowMs)}</td>
            <td>{row.ownership ?? 'unknown'}</td>
            <td className={styles.num}>{row.claims}</td>
            <td>{row.blockers || 'none'}{isBlockedRow(row) ? <>{' '}<button type="button" className={styles.job} aria-label={rosterBlockedTellLabel(row)} onClick={() => openInterjectDialog({ prefill: rosterBlockedTellPrefill(row) })}>Tell the leaders</button></> : null}</td>
          </tr>)}</tbody>
        </table>}
        <ul className={styles.list}>{roster.sources.filter((source) => source.availability === 'unknown').map((source) =>
          <li key={source.source} className={styles.row}><span className={styles.text}>{source.source}: unknown. {source.error ?? 'reason unknown'}</span></li>)}</ul>
      </>}
    </section>

    <section className={styles.region} aria-label="Quota">
      <h3 className={styles.title}>Quota</h3>
      {gauges.length > 0 ? (() => { const q = quotaSummary(gauges, nowMs); return <p className={styles.meta} role="status" data-at-limit={q.atLimit > 0 ? 'true' : undefined}>{q.text}</p>; })() : null}
      {gauges.length === 0 ? <p className={styles.quiet} role="status">
        {quotaEmptyText({ status: accounts.status, data: accounts.data, gaugeCount: gauges.length })}
      </p> : <ul className={styles.list}>{gauges.map((g) =>
        <li key={g.id} className={styles.gauge} data-tone={g.tone}>
          <span className={styles.label}>{g.account} · {g.window}</span>
          <span className={styles.track} role="meter" aria-label={`${g.account} ${g.window} used`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={g.usedPercent ?? undefined} aria-valuetext={usedPercentText(g.usedPercent)}>
            <span className={styles.fill} style={{ width: `${Math.max(0, Math.min(100, g.usedPercent ?? 0))}%` }} />
          </span>
          <span className={styles.pct}>{usedPercentText(g.usedPercent)}</span>
          <span className={styles.meta}>{gaugeMetaText(g, nowMs)}</span>
        </li>)}</ul>}
    </section>

    <section className={styles.region} aria-label="Merge ticker">
      <h3 className={styles.title}>Merges</h3>
      {revertText ? <span className={styles.meta}>{revertText}</span> : null}
      {marked.length === 0 ? <p className={styles.quiet}>Nothing merged in the last hour.</p> : <ul className={styles.list}>{marked.slice(0, LIST_ROW_LIMIT).map((m) => {
        const job = mergeJobId(m.title);
        return <li key={m.id} className={styles.row} data-tone={m.revert === 'revert' ? 'danger' : undefined}>
          <span className={styles.meta}>{m.mergedAt ? formatRelative(m.mergedAt, nowMs) : '—'}</span>
          {m.url ? <a href={m.url} target="_blank" rel="noopener noreferrer">{m.repo} #{m.number}</a> : <span>{m.repo} #{m.number}</span>}
          {m.revert === 'revert' ? <Tag>Revert</Tag> : m.revert === 'reverted' ? <Tag>Reverted</Tag> : null}
          <span className={styles.text}>{m.revert === 'reverted' ? <s>{m.title}</s> : m.title}</span>
          {job !== null ? <button type="button" className={styles.job} aria-label={`Open log for ${job}`} onClick={() => openJob(job)}>Open log</button> : null}
        </li>;
      })}</ul>}
      {mergeOverflow !== null ? <p className={styles.meta}>{mergeOverflow}</p> : null}
    </section>

    <section className={styles.region} aria-label="Agent comms">
      <div className={styles.row}>
        <h3 className={styles.title}>Agent comms</h3>
        <button type="button" className={styles.job} onClick={() => openInterjectDialog()}>Message the fleet</button>
      </div>
      {awaiting.text !== null ? <p className={styles.meta} role="status">{awaiting.text}</p> : null}
      {comms.length === 0 ? <p className={styles.quiet}>{bus.data === null || bus.status === 'error' ? 'The bus is not readable.' : 'No agent traffic.'}</p> : <ul className={styles.list}>{commsView.rows.map((c) => {
        const s = commsSender(c.text);
        const prefill = commsReplyPrefill(c.text);
        return <li key={c.id} className={styles.row} data-mine={s.mine ? 'true' : undefined} data-tone={s.priority === 0 ? 'danger' : undefined}>
          {s.mine ? <Tag>You</Tag> : null}{awaiting.ids.has(c.id) ? <Tag>Awaiting reply</Tag> : null}{s.priority === 0 ? <Tag>P0</Tag> : null}<span className={styles.text}>{c.text}</span>
          {c.when !== null ? <time className={styles.meta} dateTime={c.at}>{c.when}</time> : null}
          {prefill !== null ? <button type="button" className={styles.job} aria-label={commsReplyLabel(c.text)} onClick={() => openInterjectDialog({ prefill })}>Reply</button> : null}
        </li>;
      })}
        {commsView.hidden > 0 ? <li className={styles.meta}>+{commsView.hidden} older not shown</li> : null}</ul>}
    </section>

    <section className={styles.region} aria-label="Incidents">
      <h3 className={styles.title}>Incidents</h3>
      {incidents.length + held.length + stuck.length === 0 ? <p className={styles.quiet}>No open incidents.</p> : <ul className={styles.list}>
        {stuck.map(({ job, lane, text }) => <li key={`${lane}:${job}`} className={styles.row} data-tone="warn">
          <span className={styles.text}>{text}</span>
          {job ? <button type="button" className={styles.job} aria-label={`Open log for ${job}`} onClick={() => openJob(job)}>Open log</button> : null}
          <Button size="sm" variant="ghost" aria-label={`Tell the leaders about ${job || text}`}
            onClick={() => openInterjectDialog({ prefill: incidentTellPrefill({ kind: 'stuck', job: job || null, lane, text }) })}>Tell the leaders</Button>
        </li>)}
        {held.map((text) => <li key={text} className={styles.row} data-tone="danger">
          <span className={styles.text}>{text}</span>
          <Button size="sm" variant="ghost" aria-label={`Tell the leaders about ${text}`}
            onClick={() => openInterjectDialog({ prefill: incidentTellPrefill({ kind: 'held', text }) })}>Tell the leaders</Button>
        </li>)}
        {incidents.slice(0, LIST_ROW_LIMIT).map((i, index, shown) => {
          const subject = shown.findIndex((incident) => incident.text === i.text) === index
            ? i.text : `${i.text} (incident ${index + 1})`;
          const w = incidentWhen(i, nowMs);
          return <li key={i.id} className={styles.row} data-tone="danger">
            <span className={styles.text}>{i.text}</span>
            {w.when !== null ? <time className={styles.meta} dateTime={w.dateTime ?? undefined} title={w.title ?? undefined}>{w.when}</time> : null}
            {i.url ? <a href={i.url} target="_blank" rel="noopener noreferrer" aria-label={`GitHub run for ${i.text}`}>Run</a> : null}
            <Button size="sm" variant="ghost" aria-label={`Tell the leaders about ${subject}`}
              onClick={() => openInterjectDialog({ prefill: incidentTellPrefill({ kind: 'ci', text: i.text, url: i.url }) })}>Tell the leaders</Button>
          </li>;
        })}
      </ul>}
      {incidentOverflow !== null ? <p className={styles.meta}>{incidentOverflow}</p> : null}
    </section>
    {generatedAt ? <p className={styles.meta}>Snapshot {formatDuration(Math.max(0, nowMs - Date.parse(generatedAt)))} old</p> : null}
  </section>;
}
