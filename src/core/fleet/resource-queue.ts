import { join } from 'node:path';
import { activeLaunchJobs } from './active-attempts.js';
import { laneLaunchTarget, validDispatcherAdmissionDecision } from './lane-launch-target.js';
import { readJobsTail, type JobsTailRead } from './report-ledger.js';
import { readSource } from './runs-parked-queue.js';
import { admissionLocalGates, derivedRowCodes, marketContext, marketLaneView, parseReadyMarketRows, readySpecCell, type ReadyMarketRow } from './unfed-market.js';

const MAX_BYTES = 2 * 1024 * 1024;
const FRESH_MS = 120_000;

const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, unknown> : {};
const count = (value: unknown): number | null => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

export async function readResourceQueue(runsDir: string, now: number, status: unknown, ledger?: JobsTailRead) {
  const snapshot = object(status), admission = object(snapshot.admission);
  const tick = Date.parse(String(snapshot.last_tick ?? ''));
  // Only an affirmative admit verdict unlocks the queue: `admit: true` or an
  // explicit `decision: 'admit'` with no contradicting `admit`. Routing the
  // pair through the shared validator rejects records the old hand-rolled
  // check let through — `admit: true` beside an unknown decision — while a
  // legacy record omitting both verdict fields still degrades this read:
  // rerouting writes, so ambiguous stays closed.
  if (snapshot.schema !== 'dispatchd.status.v1' || !(tick <= now && now - tick <= FRESH_MS) ||
      (admission.ts !== undefined && admission.ts !== snapshot.last_tick) ||
      (snapshot.paused !== null && snapshot.paused !== false) ||
      !validDispatcherAdmissionDecision(admission.admit, admission.decision) ||
      (admission.admit !== true && admission.decision !== 'admit') || admission.gate_reason) return null;
  const read = (name: string, max = MAX_BYTES) => readSource(join(runsDir, name), max, false);
  const [ready, slots, models, budget, adaptive, hold, retired, router, pause, orchOff, batchSessions, claudeRecoveries, resourceLive, jobs] = await Promise.all([
    read('queue/ready.tsv'), read('queue/slots.json'), read('models.json'), read('queue/budget-overrides.json'),
    read('queue/adaptive.json'), read('HOLD'), read('queue/RETIRED'), read('queue/router-queue.md', 32 * 1024 * 1024),
    read('PAUSE'), read('ORCH_OFF'),
    // dispatchd's per-job gates read these: Devin scope, recovery-lane
    // exclusion and the API promo->metered cost rewrite. Optional evidence —
    // a degraded read degrades the gate to inert, never blocks the queue.
    read('bin/batch-sessions.json'), read('queue/claude-recoveries.json'), read('state/resource-live.json'),
    ledger ?? readJobsTail(join(runsDir, 'metrics', 'jobs.jsonl')),
  ]);
  if (ready.state !== 'healthy' || slots.state !== 'healthy' || pause.state !== 'missing' || orchOff.state !== 'missing' ||
      [models, budget, adaptive, hold, retired, router].some(row => row.state === 'degraded') ||
      (jobs.text === null && !jobs.missing)) return null;
  const healthy = (row: { state: string; text: string }) => row.state === 'healthy' ? row.text : null;
  const ctx = marketContext({
    slots: slots.text, models: models.text, budget: budget.text, adaptive: adaptive.text, hold: hold.text, nowMs: now,
    routerQueue: router.text,
    batchSessions: healthy(batchSessions), claudeRecoveries: healthy(claudeRecoveries), resourceLive: healthy(resourceLive),
    ...admissionLocalGates(snapshot.admission, snapshot.last_tick),
  });
  if (!ctx) return null;
  const blockedIds = new Set(retired.text.split(/\s+/));
  for (const match of router.text.matchAll(/^- (?:RETIRED|HOLD(?:-[A-Z]+)*) ([^[(\n]*)/gm)) {
    for (const token of match[1]!.trim().split(/\s+/)) blockedIds.add(token);
  }
  const lines = ready.text.split('\n');
  const lanes = new Map(Object.entries(object(snapshot.lanes)).flatMap(([lane, raw]) => {
    const row = object(raw), running = count(row.running), tickTarget = count(row.target);
    if (running === null || tickTarget === null || typeof row.held !== 'boolean' || !Object.hasOwn(ctx.slots, lane)) return [];
    const target = laneLaunchTarget(laneLaunchTarget(tickTarget, count(row.effective_target)), count(object(ctx.slots[lane]).target));
    return [[lane, marketLaneView(lane, running, target, row.held, ctx,
      typeof row.healthy === 'boolean' ? row.healthy : null)] as const];
  }));
  // Only provider-imposed holds permit moving work off a held lane. A
  // HOLD entry or a separately attributed operator hold keeps its jobs put.
  const movableLane = (lane: string) => {
    const view = lanes.get(lane);
    if (!view || view.local || ctx.holds.has(lane)) return false;
    const slot = object(ctx.slots[lane]);
    return !view.held || (slot.held === true &&
      (slot.held_by === 'autobackoff' || (slot.held_by === undefined &&
        (slot.held_reason === 'auth_failure' || String(slot.held_reason ?? '').startsWith('credits exhausted')))));
  };
  const activeAttempts = activeLaunchJobs(jobs.text ?? '');
  // Each job contributes once, using its first market-valid row — the same
  // rule readyHints and stoppedReadyHints apply. A duplicate READY row or a
  // READY row beside a parked shadow must not hide the job from rerouting or
  // demand accounting; parked rows never parse as market rows.
  const seen = new Set<string>();
  const rows = lines.flatMap((line, index) => {
    const cells = line.replace(/\r$/, '').split('\t');
    if (cells.length < 5 || !cells[4] || blockedIds.has(cells[0]!)) return [];
    const row = parseReadyMarketRows(cells.join('\t'), router.text).rows[0];
    if (!row || seen.has(row.id)) return [];
    seen.add(row.id);
    if (activeAttempts.has(row.id)) return [];
    const spec = readySpecCell(cells[5]);
    const canReroute = cells.length === 6 && spec !== null && spec !== 'invalid' && spec.exclusive !== true &&
      (row.hint === null || movableLane(row.hint)) &&
      (!cells[2] || movableLane(cells[2]));
    return [{ row, index, spec: canReroute ? spec : null }];
  });
  const eligible = (row: ReadyMarketRow, lane: string, requireDispatchHeadroom: boolean) => {
    const view = lanes.get(lane);
    return view?.costClass === 'included' && derivedRowCodes(row, lane,
      requireDispatchHeadroom ? view : { ...view, target: view.running + 1 })[0] === 'deferred_after_selection';
  };
  const sourceUnavailable = (row: ReadyMarketRow) => {
    if (row.hint === null) return false;
    const view = lanes.get(row.hint);
    // Saturation of a healthy lane is transient. Ignore it when deciding
    // whether the existing hint deserves deadline priority, but allow a
    // zero-target or quota-paced lane's jobs to move to available capacity.
    return view !== undefined && (view.target === 0 ||
      derivedRowCodes(row, row.hint, { ...view, target: view.running + 1 })[0] !== 'deferred_after_selection');
  };
  return { text: ready.text, tick, lines, rows, eligible, sourceUnavailable,
    lanes: new Map([...lanes].map(([lane, { running, target, costClass }]) => [lane, { running, target, costClass }] as const)) };
}
