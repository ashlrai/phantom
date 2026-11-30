import type { HarnessOutcomeRowV1, HarnessOutcomesV1 } from '../../../../core/learn/harness-types.js';
import { formatPercent, formatUsd } from '../../../components/charts/format.js';
import styles from './harness-outcomes.module.css';

/** Unknown is a dash, never a zero. */
export function formatWall(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '—';
  const min = ms / 60_000;
  if (min < 60) return `${Math.max(1, Math.round(min))} m`;
  const h = min / 60;
  return h < 48 ? `${Math.round(h)} h` : `${Math.round(h / 24)} d`;
}

export function outcomeCells(row: HarnessOutcomeRowV1): string[] {
  return [
    row.versionId ?? 'Compiled defaults',
    String(row.dispatches),
    String(row.merges),
    row.mergeRate === null ? '—' : formatPercent(row.mergeRate),
    row.medianCostUsd === null ? '—' : formatUsd(row.medianCostUsd),
    formatWall(row.medianWallMs),
  ];
}

/** Compact per-version outcomes under Harness level; renders nothing until there are rows. */
export function HarnessOutcomesTable({ outcomes }: { outcomes: HarnessOutcomesV1 | undefined }) {
  if (!outcomes || outcomes.rows.length === 0) return null;
  return (
    <table className={styles.table} aria-label={`Harness outcomes · ${outcomes.windowDays}d`}>
      <caption className={styles.caption}>Outcomes by harness · {outcomes.windowDays}d. Wall = dispatch to merge; — is unknown.</caption>
      <thead>
        <tr>
          {['Harness', 'Dispatches', 'Merges', 'Merge rate', 'Median cost', 'Median wall'].map((h) => <th key={h} scope="col">{h}</th>)}
        </tr>
      </thead>
      <tbody>
        {outcomes.rows.map((row) => (
          <tr key={row.versionId ?? 'baseline'}>
            {outcomeCells(row).map((c, i) => (i === 0 ? <th key={i} scope="row">{c}</th> : <td key={i}>{c}</td>))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
