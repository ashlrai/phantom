/** Offline advisory evidence; no provider probes or dispatch authority. */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { defaultLaneTruthReaders, LANE_TRUTH_MAX_AGE_MS, type LaneState, type MeterSample } from '../fleet/lane-truth.js';
import { readResourceLedger, type ResourceLedgerV1 } from '../fleet/runs-resource-ledger.js';
import { readLaneTargets } from '../fleet/runs-lane-targets.js';
import type { WasteRiskInput } from './waste-risk.js';

export interface WasteRiskFacts {
  lanes: readonly LaneState[];
  meters: readonly MeterSample[];
  ledger: ResourceLedgerV1;
  overageLanes?: readonly string[];
}
const sane = (n: number | null | undefined): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;

function observedWindowStart(resetAt: string | null | undefined, minutes: number, observedAt: number): string | null {
  if (!Number.isSafeInteger(minutes) || minutes <= 0) return null;
  const reset = Date.parse(resetAt ?? '');
  const start = new Date(reset - minutes * 60_000);
  return start.getTime() <= observedAt && observedAt < reset ? start.toISOString() : null;
}

export function buildWasteRiskInputs(facts: WasteRiskFacts, nowIso: string): WasteRiskInput[] {
  const now = Date.parse(nowIso);
  return [...new Set([...facts.lanes.map(l => l.lane), ...facts.ledger.lanes.map(l => l.lane), ...facts.meters.map(m => m.provider)])].sort().map(lane => {
    const state = facts.lanes.find(l => l.lane === lane);
    const row = facts.ledger.lanes.find(l => l.lane === lane);
    const at = Date.parse(row?.observation?.asOf ?? row?.quotaEvidence?.statusQuota?.observedAt ?? '');
    const fresh = at <= now && now - at <= LANE_TRUTH_MAX_AGE_MS;
    // The ledger labels these as weekly windows; percent units have limit 100.
    let start = fresh && row?.window === 'weekly' ? observedWindowStart(row.resetAt, 7 * 24 * 60, at) : null;
    let used = start !== null && sane(row?.usedPct) && row.usedPct <= 100 ? row.usedPct : null;
    let reset = used !== null ? row?.resetAt ?? null : null;
    if (used === null) start = null;
    let burn: number | null = null;
    const samples = facts.meters.filter(m => m.provider === lane && sane(m.usedPercent) && m.usedPercent <= 100 && Date.parse(m.sampledAt) <= now)
      .sort((a, b) => Date.parse(b.sampledAt) - Date.parse(a.sampledAt));
    const latest = samples[0];
    const sampledAt = Date.parse(latest?.sampledAt ?? '');
    const meterStart = latest && observedWindowStart(latest.resetAt, Number(latest.window.split(':')[1]), sampledAt);
    if (latest && meterStart && now - sampledAt <= LANE_TRUTH_MAX_AGE_MS) {
      used = latest.usedPercent;
      reset = latest.resetAt;
      start = meterStart;
      const previous = samples.find(m => m.window === latest.window && m.resetAt === reset && Date.parse(m.sampledAt) < sampledAt && Date.parse(m.sampledAt) >= Date.parse(meterStart));
      if (previous && latest.usedPercent! >= previous.usedPercent!) burn = (latest.usedPercent! - previous.usedPercent!) / ((sampledAt - Date.parse(previous.sampledAt)) / 3600_000);
    }
    const paid = lane === 'claude-api' || row?.window === 'credits' || facts.overageLanes?.includes(lane) === true;
    return { lane, used, limit: used === null ? null : 100, window_start: start, reset_at: reset, now: nowIso,
      burn_per_hour: burn, per_job_cost: null, running: state?.running ?? 0,
      ceiling: state?.target ?? 0, held: state?.held !== false, credit_guard: null, overage_costs_money: paid };
  });
}

export async function readWasteRiskInputs(runsDir = process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs'), nowIso = new Date().toISOString()): Promise<WasteRiskInput[]> {
  const readers = defaultLaneTruthReaders(homedir(), Date.parse(nowIso));
  // readers.lanes() resolves the same root (ASHLR_RUNS_DIR under the real
  // home), so slot-derived lane states apply exactly when runsDir names it.
  const laneTruthRoot = process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  const [ledger, meters, targets, localLanes] = await Promise.all([
    readResourceLedger({ runsDir, now: () => Date.parse(nowIso) }), readers.meters(),
    readLaneTargets({ runsDir }), runsDir === laneTruthRoot ? readers.lanes() : Promise.resolve([]),
  ]);
  const lanes = runsDir === laneTruthRoot ? localLanes : targets.lanes.map(l => ({ lane: l.lane, target: l.target, running: ledger.lanes.find(r => r.lane === l.lane)?.running ?? null, held: l.held, queued: null }));
  return buildWasteRiskInputs({ lanes, meters, ledger }, nowIso);
}
