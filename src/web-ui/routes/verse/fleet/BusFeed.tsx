import { useState } from 'react';
import { Button } from '../../../components/primitives/Button.js';
import { EmptyState } from '../../../components/primitives/EmptyState.js';
import { RefreshIndicator } from '../../../components/primitives/RefreshIndicator.js';
import { SkeletonLine } from '../../../components/primitives/Skeleton.js';
import { StatusBadge } from '../../../components/primitives/StatusBadge.js';
import { Tag } from '../../../components/primitives/Tag.js';
import { apiGet } from '../../../data/client.js';
import type { QueryDef } from '../../../data/queries.js';
import { useQuery, useRefetch } from '../../../data/hooks.js';
import { openDockPane } from '../dock/dock-store.js';
import { requestWorkerLogJob } from '../fleet-job-log/worker-log-selection.js';
import { usePollWhileVisible, useSectionVisible, useDocumentVisible } from '../shell/section-visibility.js';
import { summarizeRequestStates } from './request-state-summary.js';
import { JobRefs } from './JobRefs.js';
import { busFeedMissing, busFeedQuery } from './bus-feed-queries.js';
import { busTimeline, eventTone, relativeAt } from './bus-feed-model.js';
import { filteredBusTimeline, readBusFeedFilter, writeBusFeedFilter, type BusFeedFilter } from './bus-feed-filter.js';
import { WORK_TRACE_MAX_IDS, parseWorkTrace, requestMessageId, unknownWorkChip, workStateChip, workTraceUrl, type WorkTrace } from './work-trace-model.js';
import styles from './bus-feed.module.css';

// One batched, read-only call for the request rows on screen; keyed by the id set.
const idleTrace: QueryDef<WorkTrace | null> = { key: 'verse-fleet-work-trace:none', fetch: async () => null };
const workTraceQuery = (ids: readonly string[]): QueryDef<WorkTrace | null> => ids.length === 0 ? idleTrace : {
  key: `verse-fleet-work-trace:${ids.join('\n')}`,
  fetch: async signal => parseWorkTrace(await apiGet<unknown>(workTraceUrl(ids), signal)),
};

export function BusFeed({ now }: { now: number }) {
  const [filter, setFilter] = useState(readBusFeedFilter);
  const sectionVisible = useSectionVisible();
  const documentVisible = useDocumentVisible();
  const query = useQuery(busFeedQuery, { enabled: sectionVisible && documentVisible });
  const refetch = useRefetch(busFeedQuery);
  const fullRows = query.data ? busTimeline(query.data) : [];
  const requestIds = [...new Set(fullRows.flatMap(row => row.kind === 'inbox' ? requestMessageId(row.text) ?? [] : []))].slice(0, WORK_TRACE_MAX_IDS);
  const trace = workTraceQuery(requestIds);
  const traceQuery = useQuery(trace, { enabled: sectionVisible && documentVisible && requestIds.length > 0 });
  const refetchTrace = useRefetch(trace);
  usePollWhileVisible(() => { if (!busFeedMissing()) { refetch(); if (requestIds.length > 0) refetchTrace(); } }, 10_000, { enabled: !busFeedMissing() });
  if (busFeedMissing()) return <p>Agent bus is not in this build yet.</p>;
  if (query.status === 'loading' || query.status === 'idle') return <SkeletonLine />;
  if (!query.data) return <p>Agent bus is unavailable.</p>;
  const data = query.data;
  const { rows, counts } = filteredBusTimeline(data, filter);
  const traced = new Map((traceQuery.data?.items ?? []).map(item => [item.id, item]));
  const traceFailed = traceQuery.data == null;
  const requestRows = fullRows.flatMap(row => row.kind === 'inbox' ? [row] : []);
  const summary = summarizeRequestStates(requestRows.map(row => { const id = requestMessageId(row.text); return chipFor(id, traced.get(id ?? ''), traceFailed); }));
  const capped = new Set(requestRows.flatMap(row => requestMessageId(row.text) ?? [])).size > WORK_TRACE_MAX_IDS;
  return <div className={styles.feed}>
    {query.error && query.updatedAt !== null ? <p role="status">Agent bus could not refresh · showing the reading from {new Date(query.updatedAt).toLocaleTimeString('en-GB')}</p> : null}
    <div className={styles.header}>
      <span>Agent bus · {data.hops.length ? `${data.hops.length} hops · last hop ${relativeAt(data.lastHopAt, now)}` : 'no hops yet'}</span>
      {query.status === 'refreshing' ? <RefreshIndicator /> : null}
      {(['hops', 'events'] as const).map(source => data.sources[source] !== 'healthy'
        ? <StatusBadge key={source} status={data.sources[source]} tone="warning">{source === 'hops' ? 'hop log' : 'events'} {data.sources[source]}</StatusBadge> : null)}
    </div>
    {summary ? <p role="status" data-request-summary data-tone={summary.tone} className={styles.summary}>{summary.text}{capped ? ` · first ${WORK_TRACE_MAX_IDS} shown` : ''}</p> : null}
    {data.hopsDropped > 0 ? <p>{data.hopsDropped} older hops omitted.</p> : null}
    <div role="group" aria-label="Bus filter" className={styles.header}>
      {(['all', 'requests', 'events'] as const).map(option => <Button key={option} size="sm" aria-pressed={filter === option} onClick={() => {
        setFilter(option);
        writeBusFeedFilter(option);
      }}>{filterLabel(option)} ({counts[option]})</Button>)}
    </div>
    {rows.length === 0 ? <EmptyState compact title={counts.all === 0 ? 'The bus is quiet. Hops appear when agents message each other.' : `No ${filter} on the bus yet.`} /> : null}
    <ul aria-label="Agent bus" className={styles.list}>
      {rows.map(row => <li key={row.key} className={styles.row} data-tone={row.kind === 'hop' ? 'neutral' : eventTone(row.kind)}>
        {row.kind !== 'hop' ? <><time dateTime={row.at ?? undefined} title={row.at ?? undefined}>{relativeAt(row.at, now)}</time><Tag size="sm" className={styles.kind}>{row.kind}</Tag></> : null}
        {row.kind === 'inbox' ? <WorkChip id={requestMessageId(row.text)} item={traced.get(requestMessageId(row.text) ?? '')} failed={traceFailed} /> : null}
        <span className={`${styles.text} ${row.kind === 'hop' ? styles.hop : ''}`} title={row.text}><JobRefs text={row.text} onOpenJob={job => { requestWorkerLogJob(job); openDockPane('worker-log'); }} /></span>
      </li>)}
    </ul>
  </div>;
}

function filterLabel(filter: BusFeedFilter): string {
  return filter.charAt(0).toUpperCase() + filter.slice(1);
}

type TraceItem = Parameters<typeof workStateChip>[0];

/** Never silently absent: loading, failure and an unreadable id all read "state unknown". Shared by the chips and the summary line. */
function chipFor(id: string | null, item: TraceItem, failed: boolean) {
  return id === null ? unknownWorkChip('This row does not name a message id.')
    : failed ? unknownWorkChip('Work state could not be read yet.') : workStateChip(item);
}

function WorkChip({ id, item, failed }: { id: string | null; item: TraceItem; failed: boolean }) {
  const chip = chipFor(id, item, failed);
  return <span data-work-state={chip.label} data-work-tone={chip.tone} className={styles.kind}><Tag size="sm" title={chip.title}>{chip.label}</Tag></span>;
}
