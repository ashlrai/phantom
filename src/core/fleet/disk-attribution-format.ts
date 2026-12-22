import type { FleetDiskAttribution } from './disk-attribution.js';

export function formatFleetDiskAttribution(disk: FleetDiskAttribution): string[] {
  const size = (bytes: number | null) => bytes === null ? 'unknown' : `${(bytes / 1e9).toFixed(2)} GB`;
  return ['Disk use (read-only, logical bytes):',
    ...disk.categories.map(c => `  ${c.kind === 'worktree' ? 'Worktrees' : 'Job artifacts'}: ${size(c.bytes)}${c.complete ? '' : ` (measured at least ${size(c.measuredBytes)})`}; reclaimable: ${size(c.reclaimable.bytes)}`
      + (c.reclaimable.complete ? '' : c.kind === 'job-artifact' ? ' (not assessed; retained evidence)' : ` (at least ${size(c.reclaimable.provenBytes)} proven)`)),
    `  Largest safe cleanup candidates: ${disk.cleanupCandidates.length || 'none proven'}`,
    ...disk.cleanupCandidates.map(c => `    ${c.job}: ${size(c.bytes)} — ${c.path} (${c.reason}; via ${c.via})`),
    '  Cleanup stays with reap-one or git worktree remove through fleet tooling; preview: phm disk-maint --json',
    '  Inspect details: phm fleet status --json'];
}
