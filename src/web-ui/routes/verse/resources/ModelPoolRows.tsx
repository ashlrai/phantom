/**
 * Resources rows for the live model catalog: per pool, how many models it offers, what the fleet routes each
 * lane tier to (with running trials of new models), the most-used models with merge rate, and spend-down pacing
 * (burn needed to reach ~100% by reset vs actual). Data: GET /api/verse/resources/models (core/resources/model-pools.ts).
 */
import { useState } from 'react';
import { useQuery, useRefetch } from '../../../data/hooks.js';
import { optionalQuery } from '../command/surface-data.js';
import { usePollWhileVisible } from '../shell/section-visibility.js';
import {
  MODEL_POOLS_PATH, narrowModelPoolsView, pacingLine, type ModelPoolRow, type ModelPoolsView,
} from '../../../../core/resources/model-pools-types.js';
import styles from './ModelPoolRows.module.css';

/** The catalog refreshes every 6 h and routing every 10 min; 60 s polling is plenty. */
export const MODEL_POOLS_POLL_MS = 60_000;
export const modelPoolsQuery = optionalQuery('verse-model-pools', MODEL_POOLS_PATH, 'Model catalog', narrowModelPoolsView);

function pct(n: number | null): string { return n === null ? '–' : Math.round(n * 100) + '%'; }

/** Pure: a pool's one-line summary (exported for tests). */
export function modelPoolSummary(p: ModelPoolRow): string {
  if (p.kind === 'proactive_agent') return 'Proactive agent · one opaque worker, no model choice';
  const t = p.tiers;
  const parts = [p.modelCount + ' models (' + t.frontier + ' frontier · ' + t.work + ' work · ' + t.fast + ' fast)'];
  if (p.includedCount < p.modelCount) parts.push(p.includedCount + ' included');
  if (p.newModels.length) parts.push(p.newModels.length + ' new');
  return parts.join(' · ');
}

/** Pure: the pacing state used for the row tint. */
export function pacingState(p: ModelPoolRow): 'waste' | 'ok' | 'unknown' {
  const u = p.pacing?.projectedUnusedPct;
  if (u === null || u === undefined) return 'unknown';
  return u > 5 ? 'waste' : 'ok';
}

export function ModelPoolRows({ enabled = true, expanded = true, view: injected }: { enabled?: boolean; expanded?: boolean; view?: ModelPoolsView | null }) {
  const read = useQuery(modelPoolsQuery, { enabled: enabled && injected === undefined });
  const refetch = useRefetch(modelPoolsQuery);
  usePollWhileVisible(refetch, MODEL_POOLS_POLL_MS, { enabled: enabled && injected === undefined });
  const [open, setOpen] = useState<string | null>(null);
  const view = injected !== undefined ? injected : read.data?.value ?? null;
  if (!enabled || !expanded || !view || view.pools.length === 0) return null;
  return (
    <div className={styles.group} data-model-pools role="group" aria-label="Models by pool">
      <div className={styles.heading}>
        <span>Models</span>
        <span className={styles.meta}>{view.trials.length ? view.trials.length + ' trials running' : 'routing learned from outcomes'}</span>
      </div>
      {view.pools.map((p) => {
        const isOpen = open === p.id;
        const pace = pacingLine(p.pacing);
        return (
          <div key={p.id} className={styles.pool} data-pool-id={p.id} data-pacing={pacingState(p)}>
            <button type="button" className={styles.row} aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : p.id)}>
              <span className={styles.line}>
                <span className={styles.name}>{p.label}</span>
                <span className={styles.count}>{p.kind === 'proactive_agent' ? 'agent' : p.modelCount}</span>
              </span>
              <span className={styles.meta}>{modelPoolSummary(p)}</span>
              {pace ? <span className={styles.pace}>{pace}</span> : null}
            </button>
            {isOpen ? (
              <div className={styles.detail}>
                {p.routed.length ? (
                  <ul className={styles.list} aria-label={p.label + ' routing'}>
                    {p.routed.map((r) => (
                      <li key={r.key}><code>{r.key}</code> → <code>{r.model}</code>{r.action !== 'keep' ? <span className={styles.action}> {r.action.split(' ')[0]}</span> : null}</li>
                    ))}
                  </ul>
                ) : null}
                {p.topModels.length ? (
                  <ul className={styles.list} aria-label={p.label + ' model outcomes'}>
                    {p.topModels.map((m) => (
                      <li key={m.id}><code>{m.id}</code> {m.launches} runs · {pct(m.mergeRate)} merged{m.medianWallS ? ' · ' + Math.round(m.medianWallS / 60) + ' min' : ''}</li>
                    ))}
                  </ul>
                ) : null}
                {p.newModels.length ? <div className={styles.meta}>New: {p.newModels.slice(0, 6).join(', ')}</div> : null}
                {p.limit ? <div className={styles.meta}>Limit: {p.limit}</div> : null}
                {p.source ? <div className={styles.meta}>Source: {p.source}</div> : null}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
