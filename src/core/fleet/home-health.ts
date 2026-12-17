import { join } from 'node:path';
import { parseReadyLineEnq } from '../queue/schema.js';
import { durationText } from './throughput.js';
import { readFleetHealthAge, type FleetHealthAge } from './health-age.js';
import { readDiskSamples, type HostDiskSample } from './host-top.js';
import { describeHostDisk, diskTrend, type HostDiskTrend } from './host-top-view.js';
import { readSource } from './runs-parked-queue.js';

const ROUTER_QUEUE_MAX_BYTES = 32 * 1024 * 1024;

export interface FleetQueueAgeReport {
  state: 'known' | 'partial' | 'unknown';
  reason: string | null;
  queuedJobs: number | null;
  oldestReadySeconds: number | null;
  unknownAgeJobs: number | null;
}

export interface FleetGuardianFreshnessReport {
  state: 'known' | 'unknown';
  reason: string | null;
  freshness: FleetHealthAge['status'] | null;
  statusAt: string | null;
  ageSeconds: number | null;
  maxAgeSeconds: number | null;
}

export interface FleetDiskTrendReport extends HostDiskTrend {
  state: 'known' | 'unknown';
  reason: string | null;
}

export interface FleetDeliveryReport {
  state: 'moving' | 'stalled' | 'quiet' | 'unknown';
  summary: string;
  mergesLastHour: number | null;
  queuedJobs: number | null;
  oldestReadySeconds: number | null;
  queueAgeState: FleetQueueAgeReport['state'];
}

export interface HomeFleetHealthReport {
  schema: 'home.fleet-health.v1';
  queueAge: FleetQueueAgeReport;
  guardianFreshness: FleetGuardianFreshnessReport;
  diskTrend: FleetDiskTrendReport;
  delivery: FleetDeliveryReport;
}

export interface HomeFleetHealthSources {
  queue: { state: 'healthy' | 'missing' | 'degraded'; text: string | null } | null;
  guardian: FleetHealthAge | null;
  diskSamples: readonly HostDiskSample[] | null;
}

function queueUnknown(reason: string): FleetQueueAgeReport {
  return { state: 'unknown', reason, queuedJobs: null, oldestReadySeconds: null, unknownAgeJobs: null };
}

export function buildQueueAgeReport(queue: HomeFleetHealthSources['queue'], now: number): FleetQueueAgeReport {
  if (!queue) return queueUnknown('The router queue could not be read.');
  if (queue.state === 'missing') return queueUnknown('No router queue has been written yet.');
  if (queue.state !== 'healthy' || queue.text === null) return queueUnknown('The router queue could not be read.');
  const parsed = queue.text.split('\n').flatMap(line => {
    const row = parseReadyLineEnq(line);
    return row ? [row] : [];
  });
  if (!parsed.length) return { state: 'known', reason: null, queuedJobs: 0, oldestReadySeconds: null, unknownAgeJobs: 0 };
  const ages = parsed.flatMap(row => row.enqueuedAtMs !== null && row.enqueuedAtMs <= now ? [Math.floor((now - row.enqueuedAtMs) / 1000)] : []);
  const unknownAgeJobs = parsed.length - ages.length;
  const oldestReadySeconds = ages.length ? Math.max(...ages) : null;
  if (!ages.length) {
    return { state: 'unknown', reason: 'Queued jobs have no enqueue stamps yet.', queuedJobs: parsed.length, oldestReadySeconds: null, unknownAgeJobs };
  }
  if (unknownAgeJobs > 0) {
    return {
      state: 'partial',
      reason: `${unknownAgeJobs} queued job${unknownAgeJobs === 1 ? '' : 's'} ${unknownAgeJobs === 1 ? 'has' : 'have'} no enqueue stamp yet.`,
      queuedJobs: parsed.length,
      oldestReadySeconds,
      unknownAgeJobs,
    };
  }
  return { state: 'known', reason: null, queuedJobs: parsed.length, oldestReadySeconds, unknownAgeJobs: 0 };
}

export function buildGuardianFreshnessReport(guardian: FleetHealthAge | null): FleetGuardianFreshnessReport {
  if (!guardian) {
    return {
      state: 'unknown',
      reason: 'The guardian freshness could not be read.',
      freshness: null,
      statusAt: null,
      ageSeconds: null,
      maxAgeSeconds: null,
    };
  }
  return {
    state: 'known',
    reason: null,
    freshness: guardian.status,
    statusAt: guardian.statusAt,
    ageSeconds: guardian.ageSeconds,
    maxAgeSeconds: guardian.maxAgeSeconds,
  };
}

export function buildDiskTrendReport(samples: readonly HostDiskSample[] | null, now: number): FleetDiskTrendReport {
  if (!samples || !samples.length) {
    return {
      state: 'unknown',
      reason: 'The free-disk trend could not be read.',
      freeGb: null,
      gbPerHour: null,
      direction: 'unknown',
      floorGb: 100,
      hoursToFloor: null,
      warnUnderHours: 12,
      warning: null,
      samples: 0,
      observedAt: null,
    };
  }
  return { state: 'known', reason: null, ...diskTrend(samples, 100, now) };
}

export function buildDeliveryReport(input: {
  mergedLastHour: number | null;
  mergedReason: string | null;
  queueAge: FleetQueueAgeReport;
}): FleetDeliveryReport {
  const { mergedLastHour, mergedReason, queueAge } = input;
  if (mergedLastHour === null) {
    return {
      state: 'unknown',
      summary: `Delivery is unknown: ${mergedReason ?? 'The merge telemetry could not be read.'}`,
      mergesLastHour: null,
      queuedJobs: queueAge.queuedJobs,
      oldestReadySeconds: queueAge.oldestReadySeconds,
      queueAgeState: queueAge.state,
    };
  }
  if (mergedLastHour > 0) {
    return {
      state: 'moving',
      summary: `${mergedLastHour} PR${mergedLastHour === 1 ? '' : 's'} merged in the last hour.`,
      mergesLastHour: mergedLastHour,
      queuedJobs: queueAge.queuedJobs,
      oldestReadySeconds: queueAge.oldestReadySeconds,
      queueAgeState: queueAge.state,
    };
  }
  if (queueAge.state === 'known' && queueAge.queuedJobs === 0) {
    return {
      state: 'quiet',
      summary: 'No PR merged in the last hour, and no queued work is waiting.',
      mergesLastHour: mergedLastHour,
      queuedJobs: 0,
      oldestReadySeconds: null,
      queueAgeState: queueAge.state,
    };
  }
  if (queueAge.state === 'known' && (queueAge.queuedJobs ?? 0) > 0 && queueAge.oldestReadySeconds !== null) {
    const queued = queueAge.queuedJobs!;
    return {
      state: 'stalled',
      summary: `No PR merged in the last hour, and ${queued} queued job${queued === 1 ? ' is' : 's are'} waiting. Oldest wait: ${durationText(queueAge.oldestReadySeconds)}.`,
      mergesLastHour: mergedLastHour,
      queuedJobs: queued,
      oldestReadySeconds: queueAge.oldestReadySeconds,
      queueAgeState: queueAge.state,
    };
  }
  if (queueAge.state === 'partial') {
    return {
      state: 'unknown',
      summary: `No PR merged in the last hour, but queue age is incomplete: ${queueAge.reason ?? 'some queued jobs have no enqueue stamp.'}`,
      mergesLastHour: mergedLastHour,
      queuedJobs: queueAge.queuedJobs,
      oldestReadySeconds: queueAge.oldestReadySeconds,
      queueAgeState: queueAge.state,
    };
  }
  return {
    state: 'unknown',
    summary: `No PR merged in the last hour, and queue age is unknown${queueAge.reason ? `: ${queueAge.reason}` : '.'}`,
    mergesLastHour: mergedLastHour,
    queuedJobs: queueAge.queuedJobs,
    oldestReadySeconds: queueAge.oldestReadySeconds,
    queueAgeState: queueAge.state,
  };
}

export function buildHomeFleetHealthReport(input: {
  mergedLastHour: number | null;
  mergedReason: string | null;
  sources: HomeFleetHealthSources;
  now: number;
}): HomeFleetHealthReport {
  const queueAge = buildQueueAgeReport(input.sources.queue, input.now);
  const guardianFreshness = buildGuardianFreshnessReport(input.sources.guardian);
  const diskTrend = buildDiskTrendReport(input.sources.diskSamples, input.now);
  const delivery = buildDeliveryReport({ mergedLastHour: input.mergedLastHour, mergedReason: input.mergedReason, queueAge });
  return { schema: 'home.fleet-health.v1', queueAge, guardianFreshness, diskTrend, delivery };
}

export async function readHomeFleetHealthSources(runsDir: string, now: number): Promise<HomeFleetHealthSources> {
  const quiet = <T>(read: Promise<T>): Promise<T | null> => read.catch(() => null);
  const [queue, guardian, diskSamples] = await Promise.all([
    quiet(readSource(join(runsDir, 'queue', 'router-queue.md'), ROUTER_QUEUE_MAX_BYTES, false)),
    quiet(readFleetHealthAge({ runsDir, now: () => now })),
    quiet(readDiskSamples(runsDir)),
  ]);
  return { queue, guardian, diskSamples };
}

export function queueAgeText(queueAge: FleetQueueAgeReport): string {
  if (queueAge.state === 'unknown') return `unknown (${queueAge.reason ?? 'Queue age could not be read.'})`;
  if (queueAge.queuedJobs === 0) return 'nothing queued';
  const oldest = queueAge.oldestReadySeconds === null ? 'oldest wait unknown' : `oldest ready job ${durationText(queueAge.oldestReadySeconds)}`;
  const base = `${oldest} across ${queueAge.queuedJobs} queued job${queueAge.queuedJobs === 1 ? '' : 's'}`;
  return queueAge.state === 'partial' ? `${base}; ${queueAge.reason}` : base;
}

export function guardianFreshnessText(guardian: FleetGuardianFreshnessReport): string {
  if (guardian.state === 'unknown') return `unknown (${guardian.reason ?? 'The guardian freshness could not be read.'})`;
  const age = guardian.ageSeconds === null ? 'age unknown' : `${durationText(guardian.ageSeconds)} old`;
  const limit = guardian.maxAgeSeconds === null ? 'limit unknown' : `limit ${durationText(guardian.maxAgeSeconds)}`;
  return `${guardian.freshness}, ${age} (${limit})`;
}

export function diskTrendText(disk: FleetDiskTrendReport): string {
  if (disk.state === 'unknown') return `unknown (${disk.reason ?? 'The free-disk trend could not be read.'})`;
  return describeHostDisk(disk) + (disk.warning ? ' (warning)' : '');
}
