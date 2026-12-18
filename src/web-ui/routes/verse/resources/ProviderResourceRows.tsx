/**
 * The Resources sidebar's glance, grouped by provider (owner feedback, 4.0.x).
 *
 * Each row: brand mark + a clear two-line name (title over what kind of
 * resource it is), a solid rounded meter of what is LEFT with the number
 * beside it, and quiet secondary text for the reset, the measured pace and
 * the reading's age. A row forecast to run dry before its reset, or whose
 * short cap is used up, turns its bar and that line amber. A
 * small dot carries freshness: live (green, a slow pulse), stale (muted
 * amber, age in the tooltip), awaiting (a hollow ring). Status-only resources
 * (an API key, an agent, a local runtime) have no limit, so they show
 * "Connected · verified · running" with a check and no bar.
 *
 * Collapsed rail: the mark with a hairline meter under it and the dot on its
 * corner; the tooltip holds the rest.
 *
 * Data: GET /api/verse/resources/providers (core/resources/provider-resources.ts).
 * Renders nothing until that read has rows, so the caller can fall back.
 */
import { memo, useEffect, useMemo, useState } from 'react';
import { BrandMark } from '../../../components/primitives/BrandMark.js';
import { IconCheck } from '../../../components/primitives/icons.js';
import { Tooltip } from '../../../components/primitives/Tooltip.js';
import { useQuery, useRefetch } from '../../../data/hooks.js';
import { useDocumentVisible, usePollWhileVisible, useSectionVisible } from '../shell/section-visibility.js';
import { openResources } from './resources-store.js';
import { PROVIDER_RESOURCES_POLL_MS, providerResourcesQuery } from './provider-resources-query.js';
import { nextFreshnessFlip, providerGroupViews, type ProviderRowView } from './provider-resource-rows.js';
import type { ProviderResourcesView } from '../../../../core/resources/provider-resources-types.js';
import styles from './ProviderResourceRows.module.css';

const AGE_TICK_MS = 60_000;

function FreshnessDot({ row }: { row: ProviderRowView }) {
  return <i className={styles.dot} data-freshness={row.freshness} aria-hidden="true" />;
}

function RowTip({ row }: { row: ProviderRowView }) {
  return (
    <div className={styles.tip}>
      <div className={styles.tipHead}><BrandMark brand={row.brand} size={14} /><strong>{row.title}</strong></div>
      <div className={styles.tipValue}>{row.value}</div>
      {row.detail.map(line => <div key={line} className={styles.tipLine}>{line}</div>)}
    </div>
  );
}

function Meter({ row, size }: { row: ProviderRowView; size: 'bar' | 'hairline' }) {
  if (row.leftPercent === null) return null;
  const left = row.leftPercent;
  return (
    <span className={styles.meter} data-size={size} data-level={row.level} data-freshness={row.freshness}
      role="meter" aria-label={`${row.title} left`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(left)}
      aria-valuetext={row.meterText ?? row.value}>
      <span className={styles.meterFill} style={{ inlineSize: `${left}%` }} />
    </span>
  );
}

const ProviderRow = memo(function ProviderRow({ row, expanded }: { row: ProviderRowView; expanded: boolean }) {
  const content = expanded ? (
    <>
      <span className={styles.head}>
        <span className={styles.mark}><BrandMark brand={row.brand} size={16} /></span>
        <span className={styles.names}>
          <span className={styles.title}>{row.title}</span>
          <span className={styles.subtitle}>{row.subtitle}</span>
        </span>
        <FreshnessDot row={row} />
      </span>
      {row.kind === 'status' && row.freshness !== 'awaiting' ? (
        <span className={styles.status} data-connected={row.value !== 'Not connected' || undefined}>
          {row.verified ? <IconCheck className={styles.check} aria-hidden="true" /> : null}
          <span>{row.value}</span>
        </span>
      ) : row.leftPercent === null ? (
        <span className={styles.awaiting}>Awaiting first reading</span>
      ) : (
        <span className={styles.reading}>
          <Meter row={row} size="bar" />
          <span className={styles.value}>{row.value}</span>
        </span>
      )}
      {row.meta ? (
        <span className={styles.meta} data-pace={row.pace ?? undefined}
          data-warn={row.pace === 'runs-out' || row.capReached || undefined}>{row.meta}</span>
      ) : null}
    </>
  ) : (
    <>
      <span className={styles.railMark}>
        <BrandMark brand={row.brand} size={14} />
        <FreshnessDot row={row} />
      </span>
      {row.kind !== 'status' ? <Meter row={row} size="hairline" /> : null}
    </>
  );
  return (
    <Tooltip content={<RowTip row={row} />} placement="right">
      <button type="button" className={styles.row} data-provider-row={row.id} data-kind={row.kind}
        data-freshness={row.freshness} aria-label={`${row.summary} Open Resources`} onClick={() => openResources()}>
        {content}
      </button>
    </Tooltip>
  );
});

export interface ProviderResourceRowsProps {
  expanded: boolean;
  enabled: boolean;
  /** Fixed clock for tests. */
  now?: number;
  /** Reports whether the provider view is showing rows (the bar then demotes its fallbacks). */
  onLive?: (live: boolean) => void;
  /** The bar's compact density: one line per row, the rest in the tooltip. */
  compact?: boolean;
  /** Injected view (tests, previews): skips the network read. */
  view?: ProviderResourcesView | null;
}

export function ProviderResourceRows({ expanded, enabled, now: fixedNow, onLive, compact = false, view: provided }: ProviderResourceRowsProps) {
  const sectionVisible = useSectionVisible();
  const documentVisible = useDocumentVisible();
  const visible = sectionVisible && documentVisible;
  const injected = provided !== undefined;
  const read = useQuery(providerResourcesQuery, { enabled: enabled && visible && !injected, freshMs: PROVIDER_RESOURCES_POLL_MS });
  const refresh = useRefetch(providerResourcesQuery);
  usePollWhileVisible(refresh, PROVIDER_RESOURCES_POLL_MS, { enabled: enabled && !injected });
  const view = injected ? provided : read.data?.value ?? null;
  const [tick, setTick] = useState(() => Date.now());
  usePollWhileVisible(() => setTick(Date.now()), AGE_TICK_MS, { enabled: enabled && fixedNow === undefined });
  const now = fixedNow ?? tick;
  // Wake exactly when the next live row passes its source's cadence.
  useEffect(() => {
    if (fixedNow !== undefined) return;
    const flip = nextFreshnessFlip(view, Date.now());
    if (flip === null) return;
    const id = setTimeout(() => setTick(Date.now()), Math.max(1, flip - Date.now() + 1));
    return () => clearTimeout(id);
  }, [view, fixedNow, tick]);
  const groups = useMemo(() => providerGroupViews(view, now), [view, now]);
  const live = groups.length > 0;
  useEffect(() => { onLive?.(live); }, [live, onLive]);
  if (!live) return null;
  return (
    <div className={styles.root} data-expanded={expanded || undefined} data-compact={expanded && compact || undefined} data-provider-resources role="group" aria-label="Resources by provider">
      {groups.map(group => (
        <section key={group.id} className={styles.group} aria-label={`${group.label} resources`} data-provider-group={group.id}>
          {expanded ? <h3 className={styles.groupName}>{group.label}</h3> : null}
          {group.rows.map(row => <ProviderRow key={row.id} row={row} expanded={expanded} />)}
        </section>
      ))}
    </div>
  );
}
