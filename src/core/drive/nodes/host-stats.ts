import { readNodeApps } from './app-lifecycle.js';
import { sampleHostStats } from './capacity.js';
import type { HostStats } from './state.js';

let appObservation: { sampledAt: number; apps: HostStats['apps'] } | undefined;
export function sampleNodeHostStats(): HostStats {
  const stats = sampleHostStats();
  // A busy worker can send several beats a second. AppKit observations do not
  // need that cadence, and the numeric admission sample stays current.
  if (!appObservation || stats.sampledAtMs - appObservation.sampledAt >= 30_000) {
    appObservation = { sampledAt: stats.sampledAtMs, apps: readNodeApps() };
  }
  const { apps } = appObservation;
  return { ...stats, ...(apps === undefined ? {} : { apps }) };
}
