/**
 * routes/fleet-dashboard/StatGrid.tsx — the glanceable header row: repos,
 * tools, activity, MCP health, genome, inbox. Pure presentation — the
 * parent view decides loading/refreshing/error.
 */
import type { DashboardSnapshot } from '../../data/api-types.js';
import { SkeletonCardGrid } from '../../components/primitives/Skeleton.js';
import { Tooltip } from '../../components/primitives/Tooltip.js';
import { arrowNavKeyDown } from '../../hooks/arrow-nav.js';
import styles from './StatGrid.module.css';

export function StatGridSkeleton() {
  return <SkeletonCardGrid count={6} />;
}

/** 'attention' = needs the operator (warning tone); 'critical' = something is down (danger tone). */
type StatTone = 'attention' | 'critical';

function Stat({ label, value, caption, hint, tone }: { label: string; value: string; caption?: string; hint: string; tone?: StatTone }) {
  return (
    <Tooltip label={hint} placement="bottom">
      <div
        className={styles.stat}
        role="listitem"
        tabIndex={0}
        data-nav-item
        data-tone={tone}
        aria-label={`${label}: ${value}${caption ? ` ${caption}` : ''}`}
      >
        <span className={styles.statLabel}>{label}</span>
        <span className={styles.statValue}>{value}</span>
        {caption ? <span className={styles.statCaption}>{caption}</span> : null}
      </div>
    </Tooltip>
  );
}

export function StatGrid({ snapshot }: { snapshot: DashboardSnapshot }) {
  const mcpUp = snapshot.mcp.filter((m) => m.ok).length;
  return (
    <div className={styles.grid} role="list" aria-label="Fleet summary" onKeyDown={arrowNavKeyDown}>
      <Stat
        label="Repos"
        value={String(snapshot.repos.total)}
        caption={`${snapshot.repos.dirty} dirty · ${snapshot.repos.stale} stale`}
        hint="Repositories Phantom tracks, and how many have uncommitted changes or have gone stale."
      />
      <Stat label="Tools" value={`${snapshot.tools.installed}/${snapshot.tools.total}`} caption="installed" hint="Agent tools detected on this machine out of all tools Phantom knows." />
      <Stat
        label="Activity"
        value={String(snapshot.activity.sessions)}
        caption={`${snapshot.activity.tokens.toLocaleString()} tok · $${snapshot.activity.estCostUsd.toFixed(2)}`}
        hint="Sessions in the snapshot window with their token count and estimated (not billed) cost."
      />
      <Stat
        label="MCP"
        value={`${mcpUp}/${snapshot.mcp.length}`}
        caption="reachable"
        hint="MCP servers that answered their last health probe."
        tone={mcpUp < snapshot.mcp.length ? 'critical' : undefined}
      />
      <Stat
        label="Genome"
        value={String(snapshot.genome.entries)}
        caption={`${snapshot.genome.projects} projects`}
        hint="Genome entries stored across tracked projects."
      />
      <Stat
        label="Inbox"
        value={String(snapshot.inbox.pending)}
        caption="pending"
        hint="Items waiting on an operator decision."
        tone={snapshot.inbox.pending > 0 ? 'attention' : undefined}
      />
    </div>
  );
}
