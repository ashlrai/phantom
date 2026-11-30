import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import * as nodesView from '../src/core/fleet/nodes-view.js';
import { buildFleetResourcePlan, readFleetResourcePlan, writeFleetResourceAdvice } from '../src/core/usage/resource-live/fleet-plan.js';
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
  phantom: 'running', freeMemoryBytes: 8_000_000_000, freeMemoryPercent: 60, load: 1, cpuHeadroomPercent: 75,
  lanes: caps, auth: 'unknown', jobsRunning: ['current'], freeSlots: 2, stateCode: 'ready', state: 'ready', joined: true, joinCommand: null };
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

  it('counts machine slots only for the cap a market lane resolves to', () => {
    // codex-personal resolves to the codex cap, so a remote codex computer backs
    // its scale-up; agy is host-bound and no pool computer can take it.
    const codexNode: nodesView.NodeRow = { ...node, name: 'codex-mac', isSelf: false, lanes: ['codex'], freeSlots: 4 };
    const plan = buildFleetResourcePlan(live, [codexNode], status(), ledger, now);
    const codex = plan.lanes.find(row => row.lane === 'codex-personal')!;
    expect(codex.additional_slots).toBe(1);
    expect(codex.target_concurrency).toBe(2);
    expect(plan.lanes.find(row => row.lane === 'agy')!.additional_slots).toBeNull();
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

  it('does not reserve shared slots from raw dispatcher demand for an omitted lane', () => {
    const demand = new Map([['agy', ['eligible-job']]]);
    const plan = buildFleetResourcePlan(live, [{ ...node, freeSlots: 1 }], status(), ledger, now, [], undefined, demand);
    expect(plan.lanes.find(row => row.lane === 'codex-personal')).toMatchObject({
      queued_jobs: 10, target_concurrency: null, additional_slots: null,
    });
    expect(plan.allowances.find(row => row.id === 'codex-personal')?.projected_jobs).toBeNull();
    expect(plan.lanes.find(row => row.lane === 'agy')).toMatchObject({ queued_jobs: 1, additional_slots: 1 });
  });

  it('keeps advisory unfed slots unknown when only the dispatcher total is available', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'phantom-unfed-ready-'));
    try {
      await mkdir(join(dir, 'queue'));
      const snapshot = status();
      const plan = buildFleetResourcePlan(live, [node], snapshot, ledger, now);
      await writeFile(join(dir, 'queue/status.json'), JSON.stringify({
        ...snapshot,
        lanes: { agy: { ...snapshot.lanes['agy'], target: 2 } },
        unfed_capacity: { waiting: 2, lanes: { agy: { waiting_elsewhere: 1 } } },
      }));
      const options = { runsDir: dir, now: () => now, readCapacity: async () => plan };
      const missing = await readUnfedReport(options);
      expect(missing).toMatchObject({ source: 'dispatcher', waiting: 2, unfedSlots: 1 });
      expect(missing.resourcePlan).toContainEqual({ lane: 'agy', running: 1, target: 2, unfedSlots: null });

      await writeFile(join(dir, 'queue/ready.tsv'), '');
      const empty = await readUnfedReport(options);
      expect(empty).toMatchObject({ source: 'dispatcher', waiting: 2, unfedSlots: 1 });
      expect(empty.resourcePlan).toContainEqual({ lane: 'agy', running: 1, target: 2, unfedSlots: 0 });

      await writeFile(join(dir, 'queue/ready.tsv'), 'example\tphantom\tcodex-personal\twork\tfixture.md\n');
      const observed = await readUnfedReport(options);
      expect(observed.resourcePlan).toContainEqual({ lane: 'agy', running: 1, target: 2, unfedSlots: 1 });

      await writeFile(join(dir, 'queue/ready.tsv'), [
        'example\tphantom\tagy\tinvalid\tfixture.md',
        'example\tphantom\tcodex-personal\twork\tfixture.md',
        'example\tphantom\tagy\twork\tfixture.md',
      ].join('\n'));
      const duplicate = await readUnfedReport(options);
      expect(duplicate).toMatchObject({ source: 'dispatcher', waiting: 2, unfedSlots: 1 });
      expect(duplicate.resourcePlan).toContainEqual({ lane: 'agy', running: 1, target: 2, unfedSlots: 1 });
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('distinguishes unmeasured lane eligibility from an observed empty eligible queue', () => {
    const demand = new Map([['agy', []]]);
    const plan = buildFleetResourcePlan(live, [node], status(), ledger, now, [], undefined, demand);
    expect(plan.lanes).toEqual(expect.arrayContaining([
      expect.objectContaining({ lane: 'codex-personal', queued_jobs: null, additional_slots: null, target_concurrency: null }),
      expect.objectContaining({ lane: 'agy', queued_jobs: 0, additional_slots: 0, target_concurrency: 1 }),
    ]));
  });

  it('includes an expiring reset proposal only when the allowance and bank evidence support it', () => {
    const reading = { ...readings[0]!, used: 95, source: 'codex-budget-overrides-weekly' };
    const weekly = { ...live, readings: [reading], history: { [reading.id]: [
      { observed_at: iso(now - hr), used: 90, reset_at: deadline },
      { observed_at: iso(now), used: 95, reset_at: deadline },
    ] } };
    const grant = { count: 1, kind: 'full', source: 'owner-screenshot', expires_at: iso(now + hr / 2) } as const;
    const bank = { observed_at: iso(now), grants: [grant], queued: 3 };
    const plan = (evidence: typeof bank) => buildFleetResourcePlan(weekly, [node], status(), ledger, now, [], evidence);
    expect(plan(bank).reset_proposal).toMatchObject({
      action: 'use-reset-now', requires_explicit_request: true, grant, window: 'weekly', queued_jobs: 3,
    });
    expect(plan({ ...bank, queued: 0 }).reset_proposal).toBeNull();
    expect(buildFleetResourcePlan(weekly, [node], status(), ledger, now, [], bank, new Map()).reset_proposal).toBeNull();
    expect(buildFleetResourcePlan(weekly, [node], status(), ledger, now, [], bank,
      new Map([['agy', []]])).reset_proposal).toBeNull();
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
      const ready = '# original\n' + ineligible + row('first', spec) + row('second', spec);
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
        running: 1, queued_jobs: null, target_concurrency: null, additional_slots: null,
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
      expect(unfed.resourcePlan).toContainEqual({ lane: 'agy', running: 1, target: 2, unfedSlots: 1 });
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
      // The controller ceiling can tighten the configured target. Neither a
      // higher ceiling nor a missing configured target supplies launch room.
      for (const limits of [{ target: 1, effective_target: 2 }, { target: undefined, effective_target: 2 },
        { target: 2, effective_target: 1 }]) {
        const snapshot = { ...dispatch, lanes: Object.fromEntries(Object.entries(dispatch.lanes)
          .map(([lane, state]) => [lane, { ...state, ...limits }])) };
        await write('queue/status.json', snapshot);
        expect(await routeExpiringCapacity(dir, plan, () => now, quiet)).toEqual([]);
        expect(await readFile(join(dir, 'queue/ready.tsv'), 'utf8')).toBe(ready);
      }
      await write('queue/status.json', dispatch);
      await write('queue/slots.json', Object.fromEntries(Object.entries(slots).map(([lane, slot]) => [lane, { ...slot, target: 1 }])));
      expect(await routeExpiringCapacity(dir, plan, () => now, quiet)).toEqual([]);
      expect(await readFile(join(dir, 'queue/ready.tsv'), 'utf8')).toBe(ready);
      await write('queue/slots.json', slots);
      await write('queue/status.json', { ...dispatch, lanes: Object.fromEntries(lanes.map(lane => [lane, {
        ...dispatch.lanes[lane], target: 1, effective_target: 2,
      }])) });
      expect(await routeExpiringCapacity(dir, plan, () => now, quiet)).toEqual([]);
      await write('queue/status.json', dispatch);
      const receipts = await routeExpiringCapacity(dir, plan, () => now, quiet);
      expect(receipts.map(r => [r.job, r.target_lane])).toEqual([['first', 'agy'], ['second', 'codex-personal']]);
      expect(receipts[0]).toMatchObject({ schema: 'work-market.v1', event: 'queue_reroute',
        reason_codes: ['resource_plan_under_target', 'expiring_included_quota'], deadline_at: iso(now + hr) });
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
});
