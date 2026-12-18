import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import * as nodesView from '../src/core/fleet/nodes-view.js';
import { buildFleetResourcePlan, publishFleetResourceAdviceIfDue, readFleetResourcePlan, writeFleetResourceAdvice } from '../src/core/usage/resource-live/fleet-plan.js';
import { resourceLivePath } from '../src/core/usage/resource-live/store.js';
import { routeExpiringCapacity } from '../src/core/fleet/resource-queue-route.js';
import { readResourceQueue } from '../src/core/fleet/resource-queue.js';
import { readUnfedReport } from '../src/core/fleet/unfed-read.js';
import { recordLeaderBoard } from '../src/core/fleet/leader-board.js';
import { readFleetBoard } from '../src/core/fleet/leader-journal.js';

const now = Date.parse('2030-01-01T00:00:00Z');
const hr = 3_600_000, iso = (ms: number) => new Date(ms).toISOString();
const lanes = ['codex-personal', 'agy'];
// A computer advertises provider caps, not market lanes: `codex` is what a
// codex-personal job needs on a node (remoteLaneCap in unfed-market), and the
// literal `agy` stands in for a cap this computer advertises for its own lane.
const caps = ['codex', 'agy'];
const deadline = iso(now + 2 * hr);
const node: nodesView.NodeRow = { name: 'fixture', isSelf: true, reachable: true, lastSeen: iso(now), heartbeatAgeSeconds: 0,
  phantom: 'running', freeMemoryBytes: 8_000_000_000, freeMemoryPercent: 60, diskFreeBytes: 'unknown', load: 1, cpuHeadroomPercent: 75,
  lanes: caps, auth: 'unknown', jobsRunning: ['current'], openJobs: 'unknown', fencedJobs: 'unknown', freeSlots: 2, stateCode: 'ready', state: 'ready', joined: true, joinCommand: null };
const status = (last_tick = iso(now)) => ({ schema: 'dispatchd.status.v1', last_tick, lanes: Object.fromEntries(lanes.map(lane =>
  [lane, { running: 1, ceiling: 3, hard_cap: 2, held: false, queued: 10 }])) });
const readings = [{ id: 'codex-personal', used: 18 }, { id: 'antigravity', used: 20 }].map(row =>
  ({ ...row, verified: true, unit: 'percent', limit: 100, reset_at: deadline, expires_at: null, source: 'fixture', source_tier: 'official',
    observed_at: iso(now), confidence: 'high' }));
const live = { schema: 'resource-live.v1', generated_at: iso(now), readings, history: Object.fromEntries(readings.map(row =>
  [row.id, [{ observed_at: iso(now - hr), used: row.used - 10, reset_at: deadline },
    { observed_at: iso(now), used: row.used, reset_at: deadline }]])) };
const ledger = { missing: false, truncated: false, text: lanes.flatMap(lane => [4000, 8000].map((tokens_total, i) =>
  JSON.stringify({ event: 'finish', lane, ts: iso(now - (i + 1) * hr / 4), wall_s: 1200, tokens_total }))).join('\n') };

describe('fleet resource plan', () => {
  it('suggests upgrading an old Codex CLI without reporting an empty bank', () => {
    const plan = buildFleetResourcePlan(live, [node], status(), ledger, now, [], {
      observed_at: null, grants: null, queued: null, unknown_reason: 'codex-cli-too-old (<0.172.0)',
    });
    expect(plan.codex_reset_bank).toEqual({ count: null, unknown_reason: 'codex-cli-too-old (<0.172.0)',
      hint: 'Upgrade codex-cli to 0.172.0 or newer to read the reset bank.' });
    expect(plan.reset_proposal).toBeNull();
  });

  it('joins measured quota and job throughput with each lane cap and shared machine slots', async () => {
    const plan = buildFleetResourcePlan(live, [node], status(), ledger, now);
    expect(plan.machines).toEqual([{ name: 'fixture', lanes: caps, cpu_headroom_pct: 75, memory_headroom_pct: 60,
      max_concurrency: 3, available_slots: 2 }]);
    for (const lane of lanes) expect(plan.lanes.find(row => row.lane === lane)).toMatchObject({
      running: 1, max_concurrency: 2, target_concurrency: 2, minutes_per_job: 20, tokens_per_job: 6000, additional_slots: 1,
    });
    expect(plan.allowances.find(row => row.id === 'codex-personal')).toMatchObject({ remaining: 82, deadline_at: deadline,
      measured_jobs_for_quota: 2, estimated_quota_per_job: 5, estimate_basis: 'observed-quota-per-token',
      projected_jobs: 6, projected_waste_at_deadline: 52 });
    expect(plan.allowances.find(row => row.id === 'antigravity')?.projected_waste_at_deadline).toBe(50);
    const dir = await mkdtemp(join(tmpdir(), 'phantom-fleet-plan-'));
    try {
      await mkdir(join(dir, 'queue'));
      writeFleetResourceAdvice(dir, plan);
      expect(JSON.parse(await readFile(join(dir, 'queue/resource-capacity-advice.json'), 'utf8')))
        .toEqual({ schema: 'phantom.fleet-resource-plan.v1', generated_at: iso(now), targets: { 'codex-personal': 2, agy: 2 } });
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('republishes the dispatch advice sidecar only when the recorded stamp ages out', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'phantom-fleet-advice-'));
    try {
      await mkdir(join(dir, 'queue'));
      const plan = buildFleetResourcePlan(live, [node], status(), ledger, now);
      const advicePath = join(dir, 'queue/resource-capacity-advice.json');
      // No sidecar: the first due check publishes the plan's targets — until
      // now only the manual `phm resources plan --write-advice` wrote this
      // file, so dispatchd's five-minute advisory_targets bound almost never
      // held and below_advisory_target never steered a route decision.
      expect(await publishFleetResourceAdviceIfDue(dir, plan, { nowMs: now })).toEqual({ wrote: true });
      expect(JSON.parse(await readFile(advicePath, 'utf8')))
        .toEqual({ schema: 'phantom.fleet-resource-plan.v1', generated_at: iso(now), targets: { 'codex-personal': 2, agy: 2 } });
      // Inside the interval the sidecar is left alone: the consumer bound has
      // ample margin and the secured atomic write is not repeated every tick.
      expect(await publishFleetResourceAdviceIfDue(dir, plan, { nowMs: now + 30_000 }))
        .toEqual({ wrote: false, reason: 'fresh' });
      // Past the interval a fresh plan republishes and generated_at moves on.
      const later = buildFleetResourcePlan(live, [node], status(), ledger, now + 61_000);
      expect(await publishFleetResourceAdviceIfDue(dir, later, { nowMs: now + 61_000 })).toEqual({ wrote: true });
      expect(JSON.parse(await readFile(advicePath, 'utf8')).generated_at).toBe(iso(now + 61_000));
      // A corrupt sidecar is replaced rather than trusted.
      await writeFile(advicePath, 'not json');
      expect(await publishFleetResourceAdviceIfDue(dir, plan, { nowMs: now + 62_000 })).toEqual({ wrote: true });
      // A future-dated stamp cannot hold the gate closed.
      await writeFile(advicePath, JSON.stringify({ schema: 'phantom.fleet-resource-plan.v1', generated_at: iso(now + 3_600_000), targets: {} }));
      expect(await publishFleetResourceAdviceIfDue(dir, plan, { nowMs: now + 62_000 })).toEqual({ wrote: true });
      expect(JSON.parse(await readFile(advicePath, 'utf8')).generated_at).toBe(iso(now));
      // An unwritable runs dir degrades to a reported miss, never a throw.
      const file = join(dir, 'not-a-dir');
      await writeFile(file, 'x');
      expect(await publishFleetResourceAdviceIfDue(file, plan, { nowMs: now })).toEqual({ wrote: false, reason: 'error' });
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it.each([
    { name: 'single observation', firstAt: now, evidence: ledger, samples: null },
    { name: 'interval outside the finish window', firstAt: now - 8 * 24 * hr, evidence: ledger, samples: null },
    { name: 'truncated ledger without coverage', firstAt: now - hr, evidence: { ...ledger, truncated: true }, samples: null },
    { name: 'covered interval without finishes', firstAt: now - hr, evidence: { ...ledger, text: '' }, samples: 0 },
  ])('counts quota samples honestly with $name', ({ firstAt, evidence, samples }) => {
    const history = { 'codex-personal': [
      { observed_at: iso(firstAt), used: 8, reset_at: deadline },
      { observed_at: iso(now), used: 18, reset_at: deadline },
    ] };
    const plan = buildFleetResourcePlan({ ...live, history }, [node], status(), evidence, now);
    expect(plan.allowances.find(row => row.id === 'codex-personal')).toMatchObject({
      measured_jobs_for_quota: samples, estimated_quota_per_job: null, projected_waste_at_deadline: null,
    });
    expect(plan.lanes.find(row => row.lane === 'codex-personal')?.additional_slots).toBeNull();
  });

  it('shares the dispatcher’s remaining fleet slots across lane recommendations', () => {
    const snapshot = { ...status(), admission: { ts: iso(now), admit: true, cap: 3, running: 2 } };
    const plan = buildFleetResourcePlan(live, [node], snapshot, ledger, now);
    expect(plan.lanes.find(row => row.lane === 'codex-personal')).toMatchObject({ additional_slots: 1, target_concurrency: 2 });
    expect(plan.lanes.find(row => row.lane === 'agy')).toMatchObject({ additional_slots: 0, target_concurrency: 1 });
  });

  it.each([
    { paused: 'maintenance' },
    { admission: { ts: iso(now), admit: false } },
    { admission: { ts: iso(now), decision: 'stop' } },
    { admission: { ts: iso(now), gate_reason: 'disk' } },
    { admission: { ts: iso(now), cap: 2, running: 2 } },
  ])('withholds added concurrency for a fleet stop (%j)', stop => {
    const plan = buildFleetResourcePlan(live, [node], { ...status(), ...stop }, ledger, now);
    for (const lane of lanes) expect(plan.lanes.find(row => row.lane === lane))
      .toMatchObject({ additional_slots: 0, target_concurrency: 1 });
  });

  it('ignores admission evidence from a different dispatcher tick', () => {
    const snapshot = { ...status(), admission: { ts: iso(now - 30_000), admit: false, cap: 2, running: 2 } };
    const plan = buildFleetResourcePlan(live, [node], snapshot, ledger, now);
    for (const lane of lanes) expect(plan.lanes.find(row => row.lane === lane)?.additional_slots).toBe(1);
  });

  it.each([
    { observed_at: iso(now - hr / 2), used: 7, slots: null },
    { observed_at: iso(now - hr), used: 9, slots: null },
    { observed_at: iso(now - hr), used: 8, slots: 1 },
  ])('requires consistent quota readings for scale-up advice (%j)', ({ observed_at, used, slots }) => {
    const id = 'codex-personal';
    const history = { ...live.history, [id]: [...live.history[id]!, { observed_at, used, reset_at: deadline }] };
    const plan = buildFleetResourcePlan({ ...live, history }, [node], status(), ledger, now);
    expect(plan.allowances.find(row => row.id === id)).toMatchObject({
      remaining: 82,
      measured_jobs_for_quota: slots === null ? null : 2,
      estimated_quota_per_job: slots === null ? null : 5,
    });
    expect(plan.lanes.find(row => row.lane === id)?.additional_slots).toBe(slots);
    expect(plan.lanes.find(row => row.lane === 'agy')?.additional_slots).toBe(1);
  });

  it('requires lane coverage when planning from the eligible ready queue', () => {
    const demand = new Map([['codex-personal', ['RQ-ELIGIBLE']]]);
    const plan = buildFleetResourcePlan(live, [node], status(), ledger, now, [], undefined, demand);
    expect(plan.lanes.find(row => row.lane === 'codex-personal')).toMatchObject({
      queued_jobs: 1, target_concurrency: 2, additional_slots: 1,
    });
    expect(plan.lanes.find(row => row.lane === 'agy')).toMatchObject({
      queued_jobs: null, target_concurrency: null, additional_slots: null,
    });
    expect(plan.allowances.find(row => row.id === 'antigravity')?.projected_waste_at_deadline).toBeNull();

    demand.set('agy', []);
    const empty = buildFleetResourcePlan(live, [node], status(), ledger, now, [], undefined, demand);
    expect(empty.lanes.find(row => row.lane === 'agy')).toMatchObject({
      queued_jobs: 0, target_concurrency: 1, additional_slots: 0,
    });
  });

  it('does not double count shared slots and distinguishes unknown from known zero', () => {
    const plan = buildFleetResourcePlan(live, [{ ...node, freeSlots: 1 }], status(), ledger, now);
    expect(plan.lanes.find(row => row.lane === 'codex-personal')?.additional_slots).toBe(1);
    expect(plan.lanes.find(row => row.lane === 'agy')?.additional_slots).toBe(0);
    expect(plan.allowances.find(row => row.id === 'antigravity')?.projected_waste_at_deadline).toBe(80);
    const noEvidence = buildFleetResourcePlan(live, [{ ...node, cpuHeadroomPercent: 'unknown' }], status(),
      { missing: true, text: null, truncated: false }, now);
    expect(noEvidence.lanes.find(row => row.lane === 'agy')).toMatchObject({ target_concurrency: null, minutes_per_job: null, tokens_per_job: null });
    expect(noEvidence.allowances.find(row => row.id === 'antigravity')?.projected_waste_at_deadline).toBeNull();
    expect(buildFleetResourcePlan(live, [node], status(iso(now - hr)), ledger, now).lanes.every(row => row.target_concurrency === null)).toBe(true);
    expect(buildFleetResourcePlan(null, [], null, ledger, now).allowances.find(row => row.id === 'codex-personal')?.remaining).toBeNull();
  });

  it('excludes bundle and member finishes from standalone throughput and mixed quota estimates', () => {
    const batch = { event: 'finish', lane: 'codex-personal', ts: iso(now - hr / 8) };
    for (const bundled of [
      { ...batch, batch_size: 4, wall_s: null, tokens_total: 24000 },
      { ...batch, bundle: 'B1', wall_s: 10, tokens_total: 24000 },
    ]) {
      const plan = buildFleetResourcePlan(live, [node], status(), {
        ...ledger, text: `${ledger.text}\n${JSON.stringify(bundled)}`,
      }, now);
      expect(plan.lanes.find(row => row.lane === batch.lane)).toMatchObject({
        jobs_sampled: 2, token_jobs_sampled: 2, minutes_per_job: 20, tokens_per_job: 6000, additional_slots: null,
      });
      expect(plan.allowances.find(row => row.id === batch.lane)).toMatchObject({
        measured_jobs_for_quota: 2, estimated_quota_per_job: null, projected_waste_at_deadline: null,
      });
      expect(plan.allowances.find(row => row.id === 'antigravity')?.estimated_quota_per_job).toBe(5);
    }

    const olderBatch = { ...batch, ts: iso(now - 2 * hr), batch_size: 4, wall_s: 600 };
    const plan = buildFleetResourcePlan(live, [node], status(), {
      ...ledger, text: `${JSON.stringify(olderBatch)}\n${ledger.text}`,
    }, now);
    expect(plan.allowances.find(row => row.id === batch.lane)?.estimated_quota_per_job).toBe(5);
  });

  it.each([
    { paused: null, row: { held: true, running: 1 }, target: 1 },
    { paused: 'operator pause', row: { running: 1 }, target: 1 },
    { paused: 'operator pause', row: {}, target: null },
  ])('reports zero additional slots for a fresh hold with partial lane counts (%j)', ({ paused, row, target }) => {
    const snapshot = { ...status(), paused, lanes: { 'codex-personal': row } };
    const read = (last_tick: string) => buildFleetResourcePlan(live, [node], { ...snapshot, last_tick }, ledger, now)
      .lanes.find(lane => lane.lane === 'codex-personal');
    expect(read(iso(now))).toMatchObject({
      held: true, running: target, queued_jobs: null, max_concurrency: null,
      target_concurrency: target, additional_slots: 0,
    });
    expect(read(iso(now - hr))).toMatchObject({ held: null, target_concurrency: null, additional_slots: null });
  });

  it.each([
    ['open-only', 'open\tphantom\t\twork\tfixture.md'],
    ['mixed', 'open\tphantom\tagy\twork\tfixture.md\t{"preferred_lane":null}\nother\tphantom\tcodex-personal\twork\tfixture.md'],
  ])('credits lane-open supply in the %s advisory queue', async (_kind, ready) => {
    const dir = await mkdtemp(join(tmpdir(), 'phantom-unfed-open-'));
    try {
      await mkdir(join(dir, 'queue'));
      const snapshot = status();
      const plan = buildFleetResourcePlan(live, [node], snapshot, ledger, now);
      await writeFile(join(dir, 'queue/status.json'), JSON.stringify({
        ...snapshot,
        lanes: { agy: { ...snapshot.lanes['agy'], target: 2 } },
        unfed_capacity: { waiting: 2, lanes: { agy: { waiting_elsewhere: 1 } } },
      }));
      await writeFile(join(dir, 'queue/ready.tsv'), ready);

      const report = await readUnfedReport({ runsDir: dir, now: () => now, readCapacity: async () => plan });
      expect(report.resourcePlan).toContainEqual({ lane: 'agy', running: 1, target: 2, unfedSlots: 0 });
      expect(report).toMatchObject({ source: 'dispatcher', unfedSlots: 1 });
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it.each([
    ['unknown-lane hint', 'ghosted\tphantom\tghost\twork\tfixture.md'],
    ['unknown-lane spec hint', 'ghosted\tphantom\t\twork\tfixture.md\t{"preferred_lane":"ghost"}'],
  ])('credits %s as open supply in the advisory queue', async (_kind, ready) => {
    const dir = await mkdtemp(join(tmpdir(), 'phantom-unfed-ghost-'));
    try {
      await mkdir(join(dir, 'queue'));
      const snapshot = status();
      const plan = buildFleetResourcePlan(live, [node], snapshot, ledger, now);
      await writeFile(join(dir, 'queue/status.json'), JSON.stringify({
        ...snapshot,
        lanes: { agy: { ...snapshot.lanes['agy'], target: 2 } },
        unfed_capacity: { waiting: 1, lanes: { agy: { waiting_elsewhere: 1 } } },
      }));
      await writeFile(join(dir, 'queue/ready.tsv'), ready);

      // The market routes a hint naming no running lane like open work
      // (unknown_preference override, identical eligibility), so the row is
      // potential supply for agy's unfilled plan slot — never an invisible
      // byLane bucket that would read the slot as genuinely unfed.
      const report = await readUnfedReport({ runsDir: dir, now: () => now, readCapacity: async () => plan });
      expect(report.resourcePlan).toContainEqual({ lane: 'agy', running: 1, target: 2, unfedSlots: 0 });
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('keeps an absent local-lane hint out of open supply in the advisory queue', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'phantom-unfed-localghost-'));
    try {
      await mkdir(join(dir, 'queue'));
      const snapshot = status();
      const plan = buildFleetResourcePlan(live, [node], snapshot, ledger, now);
      await writeFile(join(dir, 'queue/status.json'), JSON.stringify({
        ...snapshot,
        lanes: { agy: { ...snapshot.lanes['agy'], target: 2 } },
        unfed_capacity: { waiting: 1, lanes: { agy: { waiting_elsewhere: 1 } } },
      }));
      // omlx is a local-execution lane absent from the status set: every
      // lane rejects the row local_execution_required — dead supply, not
      // open work — so agy's slot still reads unfed.
      await writeFile(join(dir, 'queue/ready.tsv'), 'localghost\tphantom\tomlx\twork\tfixture.md');

      const report = await readUnfedReport({ runsDir: dir, now: () => now, readCapacity: async () => plan });
      expect(report.resourcePlan).toContainEqual({ lane: 'agy', running: 1, target: 2, unfedSlots: 1 });
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it.each([
    ['open-only', 'open\tphantom\t\twork\tfixture.md'],
    ['mixed', 'open\tphantom\t\twork\tfixture.md\nhinted\tphantom\tcodex-personal\twork\tfixture.md'],
  ])('keeps lane-open supply off local lanes in the %s advisory queue', async (_kind, ready) => {
    const dir = await mkdtemp(join(tmpdir(), 'phantom-unfed-local-'));
    try {
      await mkdir(join(dir, 'queue'));
      const snapshot = status();
      const plan = buildFleetResourcePlan(live, [node], snapshot, ledger, now);
      // The plan's own codex-local row never earns additional_slots through
      // the real read (its allowance measures in models, not jobs), so the
      // stub gives it the unfilled plan slots a custom included allowance
      // could produce — the state the advisory credit must still scope.
      const capacity = { ...plan, lanes: plan.lanes.map(row => row.lane === 'codex-local'
        ? { ...row, running: 0, target_concurrency: 1, additional_slots: 1 } : row) };
      await writeFile(join(dir, 'queue/status.json'), JSON.stringify({
        ...snapshot,
        lanes: Object.fromEntries(Object.entries(snapshot.lanes).map(([lane, row]) => [lane, { ...row, target: 2 }])),
      }));
      await writeFile(join(dir, 'queue/ready.tsv'), ready);

      const report = await readUnfedReport({ runsDir: dir, now: () => now, readCapacity: async () => capacity });
      // codex-local cannot take lane-open rows (local_opt_in_required), so
      // the open row leaves its plan slot genuinely unfilled: 1 unfed slot.
      // agy accepts open supply, so the same row covers its slot: 0.
      expect(report.resourcePlan).toContainEqual({ lane: 'codex-local', running: 0, target: 1, unfedSlots: 1 });
      expect(report.resourcePlan).toContainEqual({ lane: 'agy', running: 1, target: 2, unfedSlots: 0 });
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('honors a controller-reduced target and leaves shared slots for unshed lanes', () => {
    const dispatch = status();
    const codex = dispatch.lanes['codex-personal']!;
    const agy = dispatch.lanes['agy']!;
    const plan = buildFleetResourcePlan(live, [{ ...node, freeSlots: 1 }], {
      ...dispatch,
      lanes: {
        'codex-personal': { ...codex, target: 2, effective_target: 0 },
        agy: { ...agy, target: 1, effective_target: 1 },
      },
    }, ledger, now);
    expect(plan.lanes.find(row => row.lane === 'codex-personal')).toMatchObject({
      running: 1, max_concurrency: 0, target_concurrency: 1, additional_slots: 0,
    });
    expect(plan.lanes.find(row => row.lane === 'agy')).toMatchObject({
      running: 1, max_concurrency: 2, target_concurrency: 2, additional_slots: 1,
    });
  });

  it('includes an expiring reset proposal only when the allowance and bank evidence support it', () => {
    const reading = { ...readings[0]!, used: 95, source: 'codex-budget-overrides-weekly' };
    const weekly = { ...live, readings: [reading], history: { [reading.id]: [
      { observed_at: iso(now - hr), used: 90, reset_at: deadline },
      { observed_at: iso(now), used: 95, reset_at: deadline },
    ] } };
    const grant = { count: 1, kind: 'full', source: 'owner-screenshot', expires_at: iso(now + hr / 2) } as const;
    const bank = { observed_at: iso(now), grants: [grant], queued: 3 };
    const plan = (evidence: typeof bank, demand?: ReadonlyMap<string, readonly string[]>) =>
      buildFleetResourcePlan(weekly, [node], status(), ledger, now, [], evidence, demand);
    expect(plan(bank).reset_proposal).toMatchObject({
      action: 'use-reset-now', requires_explicit_request: true, grant, window: 'weekly', queued_jobs: 3,
    });
    expect(plan({ ...bank, queued: 0 }).reset_proposal).toBeNull();
    expect(plan(bank, new Map()).reset_proposal).toBeNull();
    const omitted = plan(bank, new Map([['agy', ['eligible-job']]]));
    expect(omitted.lanes.find(row => row.lane === 'codex-personal')).toMatchObject({
      queued_jobs: null, additional_slots: null, target_concurrency: null,
    });
    expect(omitted.reset_proposal).toBeNull();
    const empty = plan(bank, new Map([['codex-personal', []]]));
    expect(empty.lanes.find(row => row.lane === 'codex-personal')).toMatchObject({
      queued_jobs: 0, additional_slots: 0, target_concurrency: 1,
    });
    expect(empty.reset_proposal).toBeNull();
    expect(plan(bank, new Map([['codex-personal', ['eligible-job']]])).reset_proposal?.queued_jobs).toBe(1);
  });

  it('reroutes eligible rows once toward the earliest included deadline and shares the plan with readers', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'phantom-capacity-route-'));
    const nodes = vi.spyOn(nodesView, 'readNodesView').mockReturnValue({ nodes: [node] } as nodesView.NodesView);
    try {
      await Promise.all(['queue', 'metrics', 'state'].map(path => mkdir(join(dir, path))));
      const write = (path: string, value: unknown) => writeFile(join(dir, path), JSON.stringify(value));
      const dispatch = { ...status(), paused: null, admission: { admit: true, decision: 'admit' },
        lanes: Object.fromEntries(lanes.map(lane => [lane, { ...status().lanes[lane], target: 2, queued: 0 }])) };
      await write('queue/status.json', dispatch);
      const slots = {
        agy: { cost_class: 'included', capabilities: ['git'], tiers: ['work'], data_class: 'internal' },
        'codex-personal': { cost_class: 'included', capabilities: ['git'], tiers: ['work'], data_class: 'internal' },
      };
      await write('queue/slots.json', slots);
      const row = (id: string, spec: object, tier = 'work') => `${id}\tphantom\t\t${tier}\tfixture.md\t${JSON.stringify(spec)}\n`;
      const spec = { needs: ['git'], data_class: 'internal', min_tier: 'work', exclusive: false };
      const ineligible = row('cap', { needs: ['missing'] }) + row('private', { data_class: 'restricted' }) +
        row('alone', { exclusive: true }) + row('tier', {}, 'frontier') +
        row('PARKED-dep', {}) + row('retired', {}) + row('held', {});
      // 'second' declares a metered ceiling so its receipt discloses the
      // metered->included pin; 'first' leaves the ceiling undeclared.
      const ready = '# original\n' + ineligible + row('first', spec) + row('second', { ...spec, max_cost_class: 'metered' });
      await writeFile(join(dir, 'queue/ready.tsv'), ready);
      await writeFile(join(dir, 'queue/RETIRED'), 'retired\n');
      await writeFile(join(dir, 'queue/router-queue.md'), '- HOLD-SECURITY held (tier=work): needs review\n');
      await writeFile(join(dir, 'metrics/jobs.jsonl'), ledger.text + '\n');
      const sooner = iso(now + hr);
      await writeFile(resourceLivePath(dir), JSON.stringify({
        ...live,
        readings: readings.map(row => row.id === 'antigravity' ? { ...row, reset_at: sooner } : row),
        history: { ...live.history, antigravity: live.history.antigravity!.map(row => ({ ...row, reset_at: sooner })) },
      }));
      const queuedDispatch = { ...dispatch, lanes: status().lanes };
      await write('queue/status.json', { ...queuedDispatch, admission: { admit: false, decision: 'stop' } });
      const stopped = await readFleetResourcePlan(dir, now);
      expect(stopped.lanes.find(lane => lane.lane === 'codex-personal')).toMatchObject({
        running: 1, queued_jobs: null, target_concurrency: 1, additional_slots: 0,
      });

      await write('queue/status.json', queuedDispatch);
      const incomplete = await readFleetResourcePlan(dir, now);
      expect(incomplete.lanes.find(lane => lane.lane === 'codex-personal')).toMatchObject({
        queued_jobs: null, additional_slots: null,
      });

      await write('queue/status.json', dispatch);
      await writeFile(join(dir, 'queue/ready.tsv'), ineligible);
      const empty = await readFleetResourcePlan(dir, now);
      expect(empty.lanes.find(lane => lane.lane === 'codex-personal')).toMatchObject({
        queued_jobs: 0, additional_slots: 0,
      });
      await writeFile(join(dir, 'queue/ready.tsv'), ready);
      const plan = await readFleetResourcePlan(dir, now);
      expect(plan.lanes.filter(lane => lanes.includes(lane.lane)).map(lane => [lane.queued_jobs, lane.additional_slots])).toEqual([[2, 1], [2, 1]]);
      const readCapacity = async () => plan;
      const unfed = await readUnfedReport({ runsDir: dir, now: () => now, readCapacity });
      expect(unfed.resourcePlan).toContainEqual({ lane: 'agy', running: 1, target: 2, unfedSlots: 0 });
      const board = await recordLeaderBoard({ runsDir: dir, nowMs: now, readCapacity });
      expect(board).toMatchObject({ wrote: true, board: { resourcePlan: { lanes: expect.arrayContaining([
        { lane: 'agy', running: 1, target_concurrency: 2 },
      ]), deadlines: expect.arrayContaining([expect.objectContaining({ lane: 'agy', projected_waste_at_deadline: 75 })]) } } });
      expect((await readFleetBoard({ runsDir: dir })).board?.resourcePlan).toEqual(board.wrote && board.board.resourcePlan);
      const busy = async () => ({ quiet: false, release: async () => {} });
      const quiet = async () => ({ quiet: true, release: async () => {} });
      expect(await routeExpiringCapacity(dir, plan, () => now, busy)).toEqual([]);
      await writeFile(join(dir, 'PAUSE'), '');
      expect(await routeExpiringCapacity(dir, plan, () => now, quiet)).toEqual([]);
      await rm(join(dir, 'PAUSE'));
      for (const ts of [iso(now - 1000), iso(now + 1000), null]) {
        await write('queue/status.json', { ...dispatch, admission: { ...dispatch.admission, ts } });
        const mismatched = await readFleetResourcePlan(dir, now);
        // An unverifiable tick supplies no demand evidence: queued_jobs stays
        // unknown rather than falling back to dispatcher counts that can
        // include parked work.
        expect(mismatched.lanes.filter(lane => lanes.includes(lane.lane)).map(lane => lane.queued_jobs)).toEqual([null, null]);
        expect(await routeExpiringCapacity(dir, plan, () => now, quiet)).toEqual([]);
        expect(await readFile(join(dir, 'queue/ready.tsv'), 'utf8')).toBe(ready);
      }

      await write('queue/status.json', { ...dispatch, admission: { ...dispatch.admission, ts: dispatch.last_tick } });
      const setTargets = (target: number) => write('queue/slots.json', Object.fromEntries(
        Object.entries(slots).map(([lane, slot]) => [lane, { ...slot, target }]),
      ));
      await setTargets(0);
      expect(await routeExpiringCapacity(dir, plan, () => now, quiet)).toEqual([]);
      expect(await readFile(join(dir, 'queue/ready.tsv'), 'utf8')).toBe(ready);
      await setTargets(10);
      const receipts = await routeExpiringCapacity(dir, plan, () => now, quiet);
      expect(receipts.map(r => [r.job, r.target_lane])).toEqual([['first', 'agy'], ['second', 'codex-personal']]);
      // Each receipt binds the whole spec mutation: the lane move plus the
      // cost-ceiling pin — 'first' had no declared ceiling (null, the
      // market's metered default), 'second' declared 'metered'.
      expect(receipts[0]).toMatchObject({ schema: 'work-market.v1', event: 'queue_reroute', target: 2,
        reason_codes: ['resource_plan_under_target', 'expiring_included_quota'], deadline_at: iso(now + hr),
        max_cost_class_before: null, max_cost_class_after: 'included' });
      expect(receipts[1]).toMatchObject({ max_cost_class_before: 'metered', max_cost_class_after: 'included' });
      expect(await readFile(join(dir, 'metrics/work-market.jsonl'), 'utf8')).toBe(receipts.map(r => JSON.stringify(r) + '\n').join(''));
      expect(await readFile(join(dir, 'queue/ready.tsv.bak'), 'utf8')).toBe(ready);
      const updated = await readFile(join(dir, 'queue/ready.tsv'), 'utf8');
      expect(updated).toContain(ineligible);
      expect(updated).toContain(`first\tphantom\tagy\twork\tfixture.md\t${JSON.stringify({ ...spec, preferred_lane: 'agy', max_cost_class: 'included' })}`);
      expect(await routeExpiringCapacity(dir, plan, () => now, quiet)).toEqual([]);
    } finally { nodes.mockRestore(); await rm(dir, { recursive: true, force: true }); }
  });

  it('counts each ready job once by its first valid row for reroute and demand', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'phantom-resource-queue-'));
    try {
      await mkdir(join(dir, 'queue'));
      const snapshot = { schema: 'dispatchd.status.v1', last_tick: iso(now), paused: null,
        admission: { admit: true, decision: 'admit' },
        lanes: { agy: { running: 1, target: 2, held: false } } };
      await writeFile(join(dir, 'queue/slots.json'), JSON.stringify({
        agy: { cost_class: 'included', capabilities: ['git'], tiers: ['work'], data_class: 'internal' },
      }));
      const spec = JSON.stringify({ needs: ['git'], data_class: 'internal', min_tier: 'work' });
      const row = (id: string) => `${id}\tphantom\tagy\twork\tfixture.md\t${spec}\n`;
      // 'dup' repeats its READY row, 'shadow' sits beside a status-first parked
      // row and 'lanepark' beside a lane-column parked row; each job still
      // contributes its first valid READY row, like readyHints.
      const ready = row('dup') + row('dup') + row('shadow') + 'PARKED-dep\tshadow\tagy\twork\tphantom\tfixture.md\n' +
        row('lanepark') + `lanepark\tphantom\tPARKED-dep\twork\tfixture.md\t${spec}\n` + row('solo');
      await writeFile(join(dir, 'queue/ready.tsv'), ready);
      const queue = await readResourceQueue(dir, now, snapshot);
      expect(queue?.rows.map(entry => [entry.row.id, entry.index, entry.spec !== null])).toEqual([
        ['dup', 0, true], ['shadow', 2, true], ['lanepark', 4, true], ['solo', 6, true],
      ]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it.each([
    { name: 'exhausted provider credits', slot: { held: true, held_reason: 'credits exhausted (limit)' }, budget: {}, move: true },
    { name: 'automatic provider backoff', slot: { held: true, held_by: 'autobackoff' }, budget: {}, move: true },
    { name: 'zero credit balance', slot: { held: false }, budget: { credits_remaining: 0 }, move: true },
    { name: 'low weekly quota', slot: { held: false }, budget: { weekly_used_pct: 96 }, move: true },
    { name: 'operator hold', slot: { held: true, held_by: 'operator' }, budget: { credits_remaining: 0 }, move: false },
    { name: 'root HOLD', slot: { held: true, held_by: 'autobackoff' }, budget: {}, rootHold: true, move: false },
    { name: 'healthy earlier deadline', slot: { held: false }, budget: {}, move: false },
  ])('reroutes only eligible inactive jobs from $name', async ({ slot, budget, rootHold, move }) => {
    const dir = await mkdtemp(join(tmpdir(), 'phantom-resource-reroute-'));
    const nodes = vi.spyOn(nodesView, 'readNodesView').mockReturnValue({ nodes: [node] } as nodesView.NodesView);
    try {
      await Promise.all(['queue', 'metrics', 'state'].map(path => mkdir(join(dir, path))));
      const write = (path: string, value: unknown) => writeFile(join(dir, path), JSON.stringify(value));
      const source = 'codex-personal', dest = 'agy';
      const dispatch = { ...status(), paused: null, admission: { admit: true },
        lanes: { [source]: { ...status().lanes[source], target: 2, held: slot.held },
          [dest]: { ...status().lanes[dest], target: 2 } } };
      const capabilities = { cost_class: 'included', capabilities: ['git'], tiers: ['work'], data_class: 'internal' };
      await write('queue/status.json', dispatch);
      await write('queue/slots.json', { [source]: { ...capabilities, ...slot }, [dest]: capabilities });
      await write('queue/budget-overrides.json', { [source]: budget });
      if (rootHold) await writeFile(join(dir, 'HOLD'), source + '\n');
      const sooner = iso(now + hr);
      await writeFile(resourceLivePath(dir), JSON.stringify({
        ...live,
        readings: readings.map(row => row.id === source ? { ...row, reset_at: sooner } : row),
        history: { ...live.history, [source]: live.history[source]!.map(row => ({ ...row, reset_at: sooner })) },
      }));
      const row = (id: string, spec: object = {}) =>
        `${id}\tphantom\t${source}\twork\tfixture.md\t${JSON.stringify({ preferred_lane: source, needs: ['git'], ...spec })}\n`;
      const active = row('active');
      const ineligible = row('cap', { needs: ['other'] }) + row('private', { data_class: 'restricted' }) +
        row('exclusive', { exclusive: true }) + row('local-cost', { max_cost_class: 'local' });
      const ready = active + ineligible + row('released') + row('released');
      await writeFile(join(dir, 'queue/ready.tsv'), ready);
      await writeFile(join(dir, 'metrics/jobs.jsonl'), ledger.text + '\n' + [
        { event: 'claim', job: 'active', launch_dedupe: true },
        { event: 'launch', job: 'released' },
        { event: 'finish', job: 'released' },
      ].map(value => JSON.stringify(value)).join('\n') + '\n');

      const plan = await readFleetResourcePlan(dir, now);
      const quiet = async () => ({ quiet: true, release: async () => {} });
      const receipts = await routeExpiringCapacity(dir, plan, () => now, quiet);
      expect(receipts.map(r => [r.job, r.preferred_lane, r.target_lane])).toEqual(move ? [['released', source, dest]] : []);
      const updated = await readFile(join(dir, 'queue/ready.tsv'), 'utf8');
      const movedRow = `released\tphantom\t${dest}\twork\tfixture.md\t${JSON.stringify({ preferred_lane: dest, needs: ['git'], max_cost_class: 'included' })}\n`;
      expect(updated).toBe(move ? active + ineligible + movedRow + row('released') : ready);
      expect(await routeExpiringCapacity(dir, plan, () => now, quiet)).toEqual([]);
      if (move) expect(await readFile(join(dir, 'metrics/work-market.jsonl'), 'utf8')).toBe(JSON.stringify(receipts[0]) + '\n');
    } finally { nodes.mockRestore(); await rm(dir, { recursive: true, force: true }); }
  });

  it('gates the resource queue on a consistent affirmative admission verdict', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'phantom-resource-admission-'));
    try {
      await mkdir(join(dir, 'queue'));
      await writeFile(join(dir, 'queue/slots.json'), JSON.stringify({
        agy: { cost_class: 'included', capabilities: ['git'], tiers: ['work'], data_class: 'internal' },
      }));
      await writeFile(join(dir, 'queue/ready.tsv'), 'job\tphantom\tagy\twork\tfixture.md\n');
      const tick = iso(now);
      const snapshot = (admission: Record<string, unknown>) => ({ schema: 'dispatchd.status.v1',
        last_tick: tick, paused: null, admission: { ts: tick, ...admission }, lanes: {} });
      // The verdict pair goes through the shared dispatcher contract: only an
      // explicit admit unlocks rerouting and demand, contradictions and
      // ambiguous legacy records stay closed.
      const cases: [Record<string, unknown>, boolean][] = [
        [{ admit: true, decision: 'admit' }, true],
        [{ admit: true }, true],
        [{ decision: 'admit' }, true],
        [{ admit: true, decision: 'bogus' }, false],
        [{ admit: true, decision: 'stop' }, false],
        [{ admit: false, decision: 'stop' }, false],
        [{ admit: 'yes', decision: 'admit' }, false],
        [{ admit: true, decision: 'admit', gate_reason: 'load high' }, false],
        [{}, false],
      ];
      for (const [admission, open] of cases) {
        expect((await readResourceQueue(dir, now, snapshot(admission))) !== null, JSON.stringify(admission)).toBe(open);
      }
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
