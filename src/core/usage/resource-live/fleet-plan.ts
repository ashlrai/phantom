import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { capServesLane, defaultNodesViewDeps, readNodesView, type NodeRow } from '../../fleet/nodes-view.js';
import { remoteLaneCap } from '../../fleet/unfed-market.js';
import { readJobsTail, type JobsTailRead } from '../../fleet/report-ledger.js';
import { readResourceQueue } from '../../fleet/resource-queue.js';
import { writePrivateFileAtomically } from '../../util/private-file-write.js';
import { asNonNegativeNumber, asUsageRecord, roundTo } from '../resource-usage-types.js';
import { ANTIGRAVITY_EXHAUSTION, antigravityQuota } from './antigravity-quota.js';
import { planBurnDown } from './burn-down.js';
import { codexResetBankUpgradeHint, planBankedReset, readBankedResets } from './banked-resets.js';
import { readCustomResources } from './custom.js';
import { parseResourceLiveSidecar, readPrivateJson, readResourceLiveFile, unverified } from './store.js';
import { RESOURCE_LIVE_ALLOWANCES, type ResourceLiveAllowance } from './types.js';

export const FLEET_RESOURCE_PLAN_SCHEMA = 'phantom.fleet-resource-plan.v1';
const MINUTE = 60_000;
const FINISH_WINDOW_MS = 7 * 1440 * MINUTE;
const count = (value: unknown): number | null => Number.isSafeInteger(value) ? asNonNegativeNumber(value) : null;
const time = (value: unknown): number => typeof value === 'string' ? Date.parse(value) : NaN;

interface Finish { lane: string; at: number; minutes: number | null; tokens: number | null; fable: boolean; bundled: boolean }
function finishes(ledger: JobsTailRead, now: number): Finish[] {
  const out: Finish[] = [];
  for (const line of ledger.text?.split('\n') ?? []) {
    if (!line) continue;
    let row: Record<string, unknown>;
    try { row = asUsageRecord(JSON.parse(line)); } catch { continue; }
    const at = time(row['ts']), seconds = asNonNegativeNumber(row['wall_s']);
    if (row['event'] !== 'finish' || typeof row['lane'] !== 'string' || !Number.isFinite(at) ||
      at > now || at < now - FINISH_WINDOW_MS) continue;
    const bundled = Boolean(row['bundle']) || (count(row['batch_size']) ?? 0) > 0;
    const minutes = seconds === null || seconds === 0 ? null : seconds / 60;
    if (bundled || minutes !== null) {
      out.push({ lane: row['lane'], at, minutes, tokens: asNonNegativeNumber(row['tokens_total']), fable: row['sublane'] === 'fable', bundled });
    }
  }
  return out;
}

function machine(node: NodeRow) {
  const cpu = asNonNegativeNumber(node.cpuHeadroomPercent), memory = asNonNegativeNumber(node.freeMemoryPercent);
  const free = count(node.freeSlots), running = Array.isArray(node.jobsRunning) ? node.jobsRunning.length : null;
  const additional = node.stateCode === 'offline' || node.stateCode === 'held' || node.phantom === 'not-running' ||
    (node.reachable === true && (cpu === 0 || memory === 0 || free === 0)) ? 0
    : node.stateCode === 'ready' && cpu !== null && memory !== null ? free : null;
  return { name: node.name, lanes: Array.isArray(node.lanes) ? node.lanes : null, cpu_headroom_pct: cpu,
    memory_headroom_pct: memory, max_concurrency: free === null || running === null ? null : free + running,
    available_slots: additional };
}

export function buildFleetResourcePlan(raw: unknown, nodes: NodeRow[], status: unknown, ledger: JobsTailRead, now: number,
  custom: readonly ResourceLiveAllowance[] = [], resets?: Awaited<ReturnType<typeof readBankedResets>>,
  demand?: ReadonlyMap<string, readonly string[]>) {
  const sidecar = parseResourceLiveSidecar(raw, custom);
  const measured = new Map<string, typeof sidecar.readings[number]>(sidecar.readings.map(row => [row.id, row]));
  const readings = new Map([...RESOURCE_LIVE_ALLOWANCES, ...custom]
    .map(row => [row.id, measured.get(row.id) ?? unverified(row, 'source-returned-nothing')]));
  const plan = planBurnDown([...readings.values()], sidecar.history, now);
  const machines = nodes.map(machine);
  const slots = machines.map(row => row.available_slots);
  const jobs = finishes(ledger, now);
  const dispatch = asUsageRecord(status);
  const age = now - time(dispatch['last_tick']);
  const statusLanes = dispatch['schema'] === 'dispatchd.status.v1' && age >= 0 && age < 5 * MINUTE ? asUsageRecord(dispatch['lanes']) : {};
  const recordedAdmission = asUsageRecord(dispatch['admission']);
  const admission = recordedAdmission.ts === undefined || recordedAdmission.ts === dispatch['last_tick'] ? recordedAdmission : {};
  const admissionStopped = Boolean(dispatch['paused']) || admission.admit === false || admission.decision === 'stop' ||
    (typeof admission.gate_reason === 'string' && admission.gate_reason.trim().length > 0);
  const fleetCap = count(admission.cap), fleetRunning = count(admission.running);
  let fleetSlots = admissionStopped ? 0 : fleetCap === null || fleetRunning === null ? null : Math.max(0, fleetCap - fleetRunning);
  const paused = dispatch['paused'] === true || (typeof dispatch['paused'] === 'string' && dispatch['paused'].trim().length > 0);
  const antigravity = antigravityQuota(measured.get('antigravity'), now);
  const queuedJobs = (lane: string, fallback: number | null) => demand === undefined
    ? fallback : demand.get(lane)?.length ?? null;
  const laneNames = [...new Set([...plan.allowances.flatMap(row => row.lane ? [row.lane] : []), ...Object.keys(statusLanes)])];
  const lanes = laneNames.map(lane => {
    const row = asUsageRecord(statusLanes[lane]);
    const running = count(row['running']), ceiling = count(row['ceiling']), hard = count(row['hard_cap']);
    const target = count(row['target']), effective = count(row['effective_target']);
    // The configured target can grow up to the advisory cap, but an active
    // controller reduction is a bound on what the lane can launch now.
    const shed = target !== null && effective !== null && effective < target;
    const cap = ceiling === null || hard === null ? null : Math.min(ceiling, hard, shed ? effective : Infinity);
    const held = (paused && Object.hasOwn(statusLanes, lane)) || (typeof row['held'] === 'boolean' ? row['held'] : null);
    const queued = queuedJobs(lane, count(row['queued']));
    const recent = jobs.filter(job => job.lane === lane && !job.bundled && job.minutes !== null);
    const tokenJobs = recent.filter(job => job.tokens !== null);
    const exhaustedUntil = (lane === 'agy' || lane === 'agy-neon') ? antigravity.reset_at : null;
    return { lane, running, held, max_concurrency: cap, queued_jobs: queued,
      jobs_sampled: ledger.text === null ? null : recent.length,
      token_jobs_sampled: ledger.text === null ? null : tokenJobs.length,
      minutes_per_job: recent.length ? recent.reduce((sum, job) => sum + job.minutes!, 0) / recent.length : null,
      tokens_per_job: tokenJobs.length ? tokenJobs.reduce((sum, job) => sum + job.tokens!, 0) / tokenJobs.length : null,
      target_concurrency: exhaustedUntil ? 0 : null as number | null, additional_slots: exhaustedUntil ? 0 : null as number | null,
      ...(exhaustedUntil ? { reason: ANTIGRAVITY_EXHAUSTION, reset_at: exhaustedUntil } : {}) };
  });
  const laneByName = new Map(lanes.map(lane => [lane.lane, lane]));
  const allowances = plan.allowances.map(row => {
    const reading = readings.get(row.id)!;
    const lane = row.lane ? laneByName.get(row.lane) : undefined;
    const deadline = time(row.deadline_at);
    const minutes = Number.isFinite(deadline) ? (deadline - now) / MINUTE : null;
    const points = (sidecar.history[row.id] ?? []).filter(point => point.reset_at === reading.reset_at &&
      time(point.observed_at) <= now).sort((a, b) => time(a.observed_at) - time(b.observed_at));
    const first = points[0], last = points.at(-1);
    const inconsistent = points.some((point, index) => {
      const previous = points[index - 1];
      return previous !== undefined && (point.used < previous.used ||
        (time(point.observed_at) === time(previous.observed_at) && point.used !== previous.used));
    });
    const start = time(first?.observed_at);
    const interval = !inconsistent && ledger.text !== null && last && start < time(last.observed_at) &&
      start >= now - FINISH_WINDOW_MS && (!ledger.truncated || jobs.some(job => job.at <= start))
      ? jobs.filter(job => job.lane === row.lane && (row.id !== 'claude-fable' || job.fable) &&
        job.at > start && job.at <= time(last.observed_at)) : null;
    const measured = interval?.filter(job => !job.bundled) ?? null;
    const spent = first && last ? last.used - first.used : null;
    const tokens = measured?.every(job => job.tokens !== null) ? measured.reduce((sum, job) => sum + job.tokens!, 0) : 0;
    const tokenFit = tokens > 0 && lane?.tokens_per_job != null && lane.tokens_per_job > 0;
    const perJob = measured?.length && !interval?.some(job => job.bundled) && spent !== null && spent > 0 && reading.unit !== 'models'
      ? tokenFit ? spent / tokens * lane!.tokens_per_job! : spent / measured.length : null;
    const jobsPerSlot = minutes === null || lane?.minutes_per_job == null ? null : Math.floor(minutes / lane.minutes_per_job);
    return { id: row.id, label: reading.label, class: reading.class, lane: row.lane, unit: row.unit, remaining: row.remaining, deadline_at: row.deadline_at,
      jobs_per_slot: jobsPerSlot, measured_jobs_for_quota: measured?.length ?? null,
      estimated_quota_per_job: perJob, estimate_basis: perJob === null ? null : tokenFit ? 'observed-quota-per-token' : 'observed-quota-per-finish',
      projected_jobs: null as number | null, projected_waste_at_deadline: null as number | null,
      action: row.action };
  });
  const resetProposal = resets ? planBankedReset({ ...resets, queued: queuedJobs('codex-personal', resets.queued) },
    plan.allowances, new Map([...readings].map(([id, row]) => [id, row.source])), now).proposal : null;
  const deadlines = new Map<string, number>();
  for (const row of allowances) {
    if (!row.lane || (row.class !== 'included' && row.class !== 'expiring') || row.action !== 'burn' ||
        row.jobs_per_slot === null || row.jobs_per_slot <= 0 || row.estimated_quota_per_job === null) continue;
    deadlines.set(row.lane, Math.min(time(row.deadline_at), deadlines.get(row.lane) ?? Infinity));
  }
  if (resetProposal) deadlines.set('codex-personal', Math.min(time(resetProposal.grant.expires_at), deadlines.get('codex-personal') ?? Infinity));
  const ordered = [...new Set([...plan.lane_order, ...laneNames])]
    .sort((a, b) => (deadlines.get(a) ?? Infinity) - (deadlines.get(b) ?? Infinity));
  const reserved = new Set<string>(), plannedJobs = new Map<string, number>();
  for (const name of ordered) {
    const lane = laneByName.get(name)!;
    if (lane.reason === ANTIGRAVITY_EXHAUSTION) continue;
    if (lane.held === true) {
      lane.target_concurrency = lane.running;
      lane.additional_slots = 0;
      continue;
    }
    const candidates = allowances.filter(row => row.lane === name);
    const active = candidates.filter(row => row.action === 'burn' && row.remaining !== null && row.jobs_per_slot !== null &&
      row.jobs_per_slot > 0 && row.estimated_quota_per_job !== null);
    // Plan lanes are market lanes; machines advertise provider caps. The claim
    // bridge resolves the lane to the cap a node needs (remoteLaneCap): a lane
    // it can send remote counts every machine advertising that cap; a lane that
    // only runs on this host or on an API key counts this computer alone, and
    // only when its own caps serve the lane.
    const remoteCap = remoteLaneCap(name);
    const eligible = machines.flatMap((row, index) => {
      const serves = remoteCap !== null ? row.lanes?.includes(remoteCap)
        : nodes[index]?.isSelf === true && (row.lanes?.some(cap => capServesLane(cap, name)) ?? false);
      return serves ? [index] : [];
    });
    if (fleetSlots === 0 && lane.running !== null) {
      lane.target_concurrency = lane.running;
      lane.additional_slots = 0;
      continue;
    }
    // When queue eligibility was evaluated, an omitted lane has no verified
    // demand. Its raw dispatcher count must not reserve shared slots.
    const laneDemand = demand?.get(name);
    if (lane.running === null || lane.max_concurrency === null || lane.queued_jobs === null || lane.held === null) continue;
    if (lane.queued_jobs === 0 || lane.running >= lane.max_concurrency || candidates.some(row => row.action === 'hold')) {
      lane.target_concurrency = lane.running;
      lane.additional_slots = 0;
      continue;
    }
    if (demand !== undefined && laneDemand === undefined) continue;
    if (!active.length || !eligible.length || eligible.some(index => slots[index] === null)) continue;
    const need = Math.max(...active.map(row => Math.ceil(row.remaining! / row.estimated_quota_per_job! / row.jobs_per_slot!)));
    const total = eligible.reduce((sum, index) => sum + slots[index]!, 0);
    const available = laneDemand?.filter(job => !reserved.has(job));
    const additional = Math.min(need, total, available?.length ?? lane.queued_jobs,
      Math.max(0, lane.max_concurrency - lane.running), fleetSlots ?? Infinity);
    if (fleetSlots !== null) fleetSlots -= additional;
    if (available) {
      for (const job of available.slice(0, additional)) reserved.add(job);
      plannedJobs.set(name, additional);
    }
    lane.target_concurrency = lane.running + additional;
    lane.additional_slots = additional;
    let take = additional;
    for (const index of eligible.sort((a, b) => machines[a]!.lanes!.length - machines[b]!.lanes!.length)) {
      const used = Math.min(take, slots[index]!);
      slots[index] = slots[index]! - used;
      take -= used;
    }
  }
  for (const name of ordered) {
    const assigned = plannedJobs.get(name);
    const additional = laneByName.get(name)?.additional_slots;
    if (assigned === undefined || !additional) continue;
    const horizon = Math.max(1, ...allowances.filter(row => row.lane === name).map(row => row.jobs_per_slot ?? 0));
    const more = demand!.get(name)!.filter(job => !reserved.has(job)).slice(0, Math.max(0, additional * horizon - assigned));
    for (const job of more) reserved.add(job);
    plannedJobs.set(name, assigned + more.length);
  }
  for (const row of allowances) {
    const lane = row.lane ? laneByName.get(row.lane) : undefined;
    if (row.deadline_at === null || row.remaining === null) continue;
    if (row.remaining === 0) { row.projected_waste_at_deadline = 0; continue; }
    if (lane?.additional_slots === 0 || row.jobs_per_slot === 0) {
      row.projected_jobs = 0;
      row.projected_waste_at_deadline = row.remaining;
      continue;
    }
    if (lane?.additional_slots == null || lane.queued_jobs === null || row.jobs_per_slot === null || row.estimated_quota_per_job === null) continue;
    row.projected_jobs = Math.min(plannedJobs.get(lane.lane) ?? lane.queued_jobs, lane.additional_slots * row.jobs_per_slot);
    row.projected_waste_at_deadline = roundTo(Math.max(0, row.remaining - row.projected_jobs * row.estimated_quota_per_job), 3);
  }
  const resetReason = resets?.unknown_reason;
  const resetHint = codexResetBankUpgradeHint(resetReason);
  return { schema: FLEET_RESOURCE_PLAN_SCHEMA, generated_at: new Date(now).toISOString(),
    antigravity,
    ...(resetReason ? { codex_reset_bank: { count: null, unknown_reason: resetReason, ...(resetHint ? { hint: resetHint } : {}) } } : {}),
    reset_bank_deadlines: resets?.grants?.map(({ expires_at, count, kind }) => ({ expires_at, count, kind })) ?? null,
    reset_proposal: resetProposal,
    ledger_truncated: ledger.text === null ? null : ledger.truncated, machines,
    lanes: lanes.map(row => ({ ...row, minutes_per_job: row.minutes_per_job === null ? null : roundTo(row.minutes_per_job, 3),
      tokens_per_job: row.tokens_per_job === null ? null : roundTo(row.tokens_per_job, 3) })),
    allowances: allowances.map(row => ({ ...row,
      estimated_quota_per_job: row.estimated_quota_per_job === null ? null : roundTo(row.estimated_quota_per_job, 3) })) };
}

export async function readFleetResourcePlan(runsDir: string, now = Date.now()) {
  const [live, status, ledger, custom, resets] = await Promise.all([readResourceLiveFile(runsDir),
    readPrivateJson(join(runsDir, 'queue', 'status.json'), 1024 * 1024), readJobsTail(join(runsDir, 'metrics', 'jobs.jsonl')),
    readCustomResources(), readBankedResets(runsDir, now)]);
  const queue = await readResourceQueue(runsDir, now, status, ledger);
  const demand = queue && new Map([...queue.lanes.keys()].map(lane => [
    lane, queue.rows.filter(({ row, spec }) => (row.hint === lane || spec !== null) && queue.eligible(row, lane, false))
      .sort((a, b) => Number(b.row.hint === lane) - Number(a.row.hint === lane)).map(({ row }) => row.id),
  ] as const).filter(([lane]) => queue.lanes.get(lane)?.costClass === 'included'));
  // An unavailable eligible queue supplies no demand evidence. Dispatcher totals can include parked work.
  return buildFleetResourcePlan(live, readNodesView(defaultNodesViewDeps()).nodes, status, ledger, now, custom, resets, demand ?? new Map());
}

export function writeFleetResourceAdvice(runsDir: string, plan: Awaited<ReturnType<typeof readFleetResourcePlan>>): void {
  const path = join(runsDir, 'queue', 'resource-capacity-advice.json');
  const document = { schema: FLEET_RESOURCE_PLAN_SCHEMA, generated_at: plan.generated_at,
    targets: Object.fromEntries(plan.lanes.filter(row => row.additional_slots !== null && row.additional_slots > 0)
      .map(row => [row.lane, row.target_concurrency])) };
  writePrivateFileAtomically(`${path}.${randomUUID()}.tmp`, path, JSON.stringify(document) + '\n',
    { anchorPath: runsDir, label: 'fleet resource advice' });
}

/**
 * Republish cadence for the dispatcher's capacity-advice sidecar. dispatchd's
 * work_market.advisory_targets honors queue/resource-capacity-advice.json only
 * while generated_at is under 300 s old, so the sidecar must be rewritten well
 * inside that bound; 60 s leaves margin for tick jitter and parked loops.
 */
export const FLEET_RESOURCE_ADVICE_MIN_INTERVAL_MS = 60_000;

/**
 * Publish queue/resource-capacity-advice.json from an already-built plan, at
 * most once per FLEET_RESOURCE_ADVICE_MIN_INTERVAL_MS of recorded sidecar age.
 *
 * Until now the only publisher was the manual `phm resources plan
 * --write-advice` command: the file had to be under five minutes old to steer
 * dispatch at all, so between operator runs advisory_targets read {} and the
 * below_advisory_target ranking term never applied — the fleet's
 * compute-constrained concurrency advice was dead machinery. The Leader's
 * board tick already computes this same plan every tick for
 * routeExpiringCapacity and the board's resourcePlan field; calling this
 * beside them keeps the sidecar inside the consumer bound at no extra plan
 * cost. A missing, unreadable, future-dated or interval-expired sidecar is
 * (re)written; a fresh one is left alone. Never throws: a failed publish or
 * unreadable sidecar degrades to { wrote: false, reason: 'error' } and the
 * tick continues.
 */
export async function publishFleetResourceAdviceIfDue(
  runsDir: string,
  plan: Awaited<ReturnType<typeof readFleetResourcePlan>>,
  opts: { nowMs?: number; minIntervalMs?: number } = {},
): Promise<{ wrote: boolean; reason?: 'fresh' | 'error' }> {
  try {
    const nowMs = opts.nowMs ?? Date.now();
    const minIntervalMs = opts.minIntervalMs ?? FLEET_RESOURCE_ADVICE_MIN_INTERVAL_MS;
    const existing = await readPrivateJson(join(runsDir, 'queue', 'resource-capacity-advice.json'), 64 * 1024);
    const stamp = existing !== null && typeof existing === 'object' && !Array.isArray(existing)
      ? Date.parse(String((existing as Record<string, unknown>)['generated_at'] ?? '')) : NaN;
    const age = Number.isFinite(stamp) ? nowMs - stamp : NaN;
    if (Number.isFinite(age) && age >= 0 && age < minIntervalMs) return { wrote: false, reason: 'fresh' };
    writeFleetResourceAdvice(runsDir, plan);
    return { wrote: true };
  } catch {
    return { wrote: false, reason: 'error' };
  }
}
