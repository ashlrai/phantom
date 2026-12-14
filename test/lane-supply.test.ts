import { describe, expect, it } from 'vitest';
import type { FleetLaneSnapshot, FleetLaneView } from '../src/core/fleet/lane-console.js';
import { readStarved } from '../src/core/fleet/lane-starved.js';
import { asLaneSupplyReport, buildLaneSupply, formatLaneSupply, readPlannerFacts } from '../src/core/fleet/lane-supply.js';

const NOW = Date.parse('2026-11-20T12:00:00Z');
const credit = (leftPct: number | null, resetAt: string | null = '2026-11-22T12:00:00Z'): FleetLaneView['credit'] => ({
  state: leftPct === null ? 'unknown' : 'observed', label: '', remainingPct: leftPct, remainingCredits: null, creditsUnit: null,
  resetAt, burnPerHour: null, projectedExhaustionAt: null, observedAt: null, source: null,
});
const lane = (name: string, over: Partial<FleetLaneView> = {}): FleetLaneView => ({
  lane: name, queueDepth: 0, liveJobs: 0, mergesPerHour: null, startsInWindow: null, credit: credit(50),
  slotTarget: 4, hold: null, health: { state: 'ok', reason: '', number: null }, ...over,
});
const snapshot = (lanes: FleetLaneView[], openRows: number | null = 0): FleetLaneSnapshot => ({
  lanes,
  starved: { lanes: {}, waiting_elsewhere: 0, open_rows: openRows },
} as FleetLaneSnapshot);

describe('lane supply verdicts', () => {
  it.each([0, 1, null])('uses projected launch headroom (%s) for idle alarms', freeSlots => {
    const snap = snapshot([lane('claude', { liveJobs: 1, slotTarget: 8 })], 0);
    snap.starved = readStarved([{
      lane: 'claude', target: freeSlots === null ? null : 1 + freeSlots,
      running: 1, ready: 0, held: false, drained: false,
    }], {}, NOW, 0);
    const report = buildLaneSupply(snap, null, NOW);
    expect(report.lanes[0]).toMatchObject({ freeSlots, target: 8, running: 1 });
    expect(report.idle).toEqual(freeSlots === 1 ? ['claude'] : []);
    expect(report.alarm).toBe(freeSlots === 1 ? 'claude idle: 1 free slot, 50% left' : null);
    if (freeSlots === 0) expect(report.lanes[0]?.text).toBe('claude: no launch slots available');
  });

  it('marks the report readOnly like the sibling fleet read envelopes', () => {
    const report = buildLaneSupply(snapshot([lane('claude')]), null, NOW);
    expect(report.readOnly).toBe(true);
    expect(asLaneSupplyReport(report)?.readOnly).toBe(true);
  });

  it('raises the alarm for a lane with free slots, nothing queued and usage left', () => {
    const report = buildLaneSupply(snapshot([lane('claude', { liveJobs: 2, slotTarget: 8, credit: credit(68) })]), null, NOW);
    expect(report.lanes[0]).toMatchObject({ verdict: 'idle-with-usage-left', freeSlots: 6, usedPct: 32, leftPct: 68, hoursToReset: 48 });
    expect(report.alarm).toBe('claude idle: 6 free slots, 68% left');
    expect(report.idle).toEqual(['claude']);
  });

  it('calls a lane busy when work is queued or all slots run', () => {
    const report = buildLaneSupply(snapshot([lane('a', { liveJobs: 1, queueDepth: 3 }), lane('b', { liveJobs: 4 })]), null, NOW);
    expect(report.lanes.map(l => l.verdict)).toEqual(['busy', 'busy']);
    expect(report.alarm).toBeNull();
  });

  it('reports zero launchable slots and the reset for an exhausted pool below target', () => {
    const [row] = buildLaneSupply(snapshot([lane('codex', { credit: credit(0, '2026-11-21T06:30:00Z') })]), null, NOW).lanes;
    expect(row).toMatchObject({ verdict: 'out-of-usage', freeSlots: 0, target: 4, running: 0, usedPct: 100, hoursToReset: 18.5 });
    expect(row!.text).toBe('codex out of usage until 2026-11-21 06:30 UTC');
  });

  it('trusts the lane badge drained verdict when the credits meter is spent but the percent reads high', () => {
    const [row] = buildLaneSupply(snapshot([lane('codex-personal', {
      credit: credit(76),
      health: { state: 'drained', reason: 'drained: credit is spent, nothing launched here would run', number: 0 },
    })]), null, NOW).lanes;
    expect(row).toMatchObject({ verdict: 'out-of-usage', freeSlots: 0, leftPct: 76 });
  });

  it('reports a held lane as held and never as idle', () => {
    const [row] = buildLaneSupply(snapshot([lane('devin', { hold: { held: true, reason: 'weekly pool', until: null, by: 'manual', since: null } })]), null, NOW).lanes;
    expect(row).toMatchObject({ verdict: 'held', freeSlots: 0, text: 'devin held: weekly pool' });
  });

  it('does not claim usage is left when the pool reading is missing', () => {
    const report = buildLaneSupply(snapshot([lane('grok', { credit: credit(null, null) })]), null, NOW);
    expect(report.lanes[0]).toMatchObject({ verdict: 'idle-usage-unknown', usedPct: null, hoursToReset: null });
    expect(report.alarm).toBeNull();
  });

  it('keeps a lane with no target (null ceiling) or unknown running count out of the alarm', () => {
    const report = buildLaneSupply(snapshot([lane('x', { slotTarget: null }), lane('y', { liveJobs: null })]), null, NOW);
    expect(report.lanes.map(l => l.verdict)).toEqual(['unknown', 'unknown']);
    expect(report.lanes[0]!.freeSlots).toBeNull();
  });

  it('puts the lane with the most free slots first in the alarm', () => {
    const report = buildLaneSupply(snapshot([lane('a', { slotTarget: 2 }), lane('b', { slotTarget: 5 })]), null, NOW);
    expect(report.idle).toEqual(['b', 'a']);
  });

  it('reads a free lane with usage left as open supply, not idle, while lane-open rows wait', () => {
    const report = buildLaneSupply(snapshot([lane('claude', { liveJobs: 2, slotTarget: 8, credit: credit(68) })], 12), null, NOW);
    expect(report.lanes[0]).toMatchObject({ verdict: 'open-supply', freeSlots: 6, leftPct: 68 });
    expect(report.lanes[0]!.text).toBe('claude open supply: 6 free slots, 68% left, 12 open rows wait');
    expect(report.idle).toEqual([]);
    expect(report.alarm).toBeNull();
  });

  it.each(['codex-local', 'omlx'])('keeps the idle alarm for %s when only open work waits', local => {
    const report = buildLaneSupply(snapshot([lane(local, { credit: credit(68) })], 12), null, NOW);
    expect(report.lanes[0]).toMatchObject({ verdict: 'idle-with-usage-left', leftPct: 68 });
    expect(report.idle).toEqual([local]);
  });

  it.each(['codex-local', 'omlx'])('keeps the idle alarm for %s when lane-open supply is unknown', local => {
    // Open rows can never reach a local executor, so an unreadable open_rows
    // total must not mask its idle-with-usage-left verdict the way it does
    // for lanes that accept open work.
    const report = buildLaneSupply(snapshot([lane(local, { credit: credit(68) })], null), null, NOW);
    expect(report.lanes[0]).toMatchObject({ verdict: 'idle-with-usage-left', leftPct: 68 });
    expect(report.idle).toEqual([local]);
    expect(report.alarm).toBe(`${local} idle: 4 free slots, 68% left`);
  });

  it.each(['codex-local', 'omlx'])('reports %s idle with unknown usage rather than blaming lane-open supply', local => {
    const report = buildLaneSupply(snapshot([lane(local, { credit: credit(null, null) })], null), null, NOW);
    expect(report.lanes[0]).toMatchObject({ verdict: 'idle-usage-unknown', detail: null });
    expect(report.lanes[0]!.text).toBe(`${local} idle: 4 free slots, usage unknown`);
    expect(report.alarm).toBeNull();
  });

  it('withholds the idle alarm when lane-open supply is unknown despite a known empty lane queue', () => {
    const report = buildLaneSupply(snapshot([lane('claude', { liveJobs: 2, slotTarget: 8, credit: credit(68) })], null), null, NOW);
    expect(report.lanes[0]).toMatchObject({ verdict: 'unknown', queued: 0, freeSlots: 6, leftPct: 68, detail: 'lane-open supply unknown' });
    expect(report.idle).toEqual([]);
    expect(report.alarm).toBeNull();
  });

  it('keeps out-of-usage and held verdicts ahead of open supply', () => {
    const report = buildLaneSupply(snapshot([
      lane('codex', { credit: credit(0, '2026-11-21T06:30:00Z') }),
      lane('devin', { hold: { held: true, reason: 'weekly pool', until: null, by: 'manual', since: null } }),
    ], 5), null, NOW);
    expect(report.lanes.map(l => l.verdict)).toEqual(['out-of-usage', 'held']);
    expect(report.alarm).toBeNull();
  });

  it('reports free slots with an unreadable queue as unknown, never busy or idle', () => {
    const report = buildLaneSupply(snapshot([lane('claude', { liveJobs: 1, queueDepth: null })]), null, NOW);
    expect(report.lanes[0]).toMatchObject({ verdict: 'unknown', queued: null, freeSlots: 3 });
    expect(report.lanes[0]!.text).toBe('claude: 1 of 4 running, queue depth unknown');
    expect(report.lanes[0]!.text).not.toContain('0 queued');
    expect(report.idle).toEqual([]);
    expect(report.alarm).toBeNull();
  });

  it('still calls a lane at target busy when the queue read is unknown', () => {
    const report = buildLaneSupply(snapshot([lane('claude', { liveJobs: 4, queueDepth: null })]), null, NOW);
    expect(report.lanes[0]).toMatchObject({ verdict: 'busy', freeSlots: 0 });
    expect(report.lanes[0]!.text).toBe('claude busy: 4 of 4 running, unknown queued');
  });
});

describe('planner and autofill facts', () => {
  const record = (over: Record<string, unknown> = {}) => JSON.stringify({
    v: 1, at: '2026-11-20T11:30:00Z', mode: 'apply', state: 'ran',
    steps: [{ step: 'planner-tick', state: 'ok', exitCode: 0, report: { autofill: { runs: [{ applied: 3 }], reason: 'lane starved' } } }], ...over,
  });

  it('reads the last pass age and the autofill decision', () => {
    expect(readPlannerFacts(record(), NOW)).toEqual({
      planner: { state: 'known', lastPassAt: '2026-11-20T11:30:00.000Z', ageSeconds: 1800 },
      autofill: { state: 'ran', items: 3, note: 'lane starved' },
    });
  });

  it('is unknown, never zero, for a missing, broken or planner-less record', () => {
    for (const text of [null, 'not json', record({ steps: [] }), record({ state: 'busy' })]) {
      expect(readPlannerFacts(text, NOW)).toEqual({ planner: { state: 'unknown', lastPassAt: null, ageSeconds: null }, autofill: { state: 'unknown', items: null, note: null } });
    }
  });
});

describe('format and guard', () => {
  it('prints one plain line per lane, the alarm and the planner facts', () => {
    const text = formatLaneSupply(buildLaneSupply(snapshot([lane('claude', { liveJobs: 2, slotTarget: 8, credit: credit(68) })]), null, NOW));
    expect(text).toContain('claude: 2/8 running, 0 queued, 32% used, resets in 48 h; IDLE WITH USAGE LEFT');
    expect(text).toContain('ALARM: claude idle: 6 free slots, 68% left');
    expect(text).toContain('Planner last pass: unknown');
  });

  it('words held and out-of-usage lanes plainly', () => {
    const text = formatLaneSupply(buildLaneSupply(snapshot([
      lane('devin', { hold: { held: true, reason: 'weekly pool', until: null, by: 'manual', since: null } }),
      lane('codex', { credit: credit(0, '2026-11-21T06:30:00Z') }),
    ]), null, NOW));
    expect(text).toContain('codex: 0/4 running, 0 queued, 100% used, resets in 18.5 h; out of usage until 2026-11-21 06:30 UTC');
    expect(text).toContain('devin: 0/4 running, 0 queued, 50% used, resets in 48 h; held weekly pool');
    expect(text).toContain('No lane is idle with usage left.');
  });

  it('prints the open-supply verdict plainly', () => {
    const text = formatLaneSupply(buildLaneSupply(snapshot([lane('claude', { liveJobs: 2, slotTarget: 8, credit: credit(68) })], 3), null, NOW));
    expect(text).toContain('claude: 2/8 running, 0 queued, 32% used, resets in 48 h; open supply');
    expect(text).toContain('No lane is idle with usage left.');
  });

  it('names the unmeasured state when every lane reads unknown, not a measured all-clear', () => {
    // No dispatcher snapshot and no launch-headroom read leaves every lane
    // 'unknown': the summary must not assert a fleet-wide "no idle lane"
    // negative nobody measured — the same honesty launchable's "Work market
    // unmeasured" and starved's "last published state" lines keep.
    const report = buildLaneSupply(snapshot([
      lane('claude', { slotTarget: null }),
      lane('devin', { liveJobs: null }),
    ]), null, NOW);
    expect(report.lanes.map(l => l.verdict)).toEqual(['unknown', 'unknown']);
    expect(report.alarm).toBeNull();
    const text = formatLaneSupply(report);
    expect(text).toContain('Lane supply unmeasured: every lane read unknown.');
    expect(text).not.toContain('No lane is idle with usage left.');
  });

  it('keeps the idle summary when at least one lane produced a reading', () => {
    // A measured 'busy' lane beside an 'unknown' one means the report did
    // take a reading, so the no-idle negative stays the honest summary.
    const report = buildLaneSupply(snapshot([
      lane('claude', { queueDepth: 3 }),
      lane('devin', { slotTarget: null }),
    ]), null, NOW);
    expect(report.lanes.map(l => l.verdict)).toEqual(['busy', 'unknown']);
    expect(report.alarm).toBeNull();
    expect(formatLaneSupply(report)).toContain('No lane is idle with usage left.');
  });

  it('only accepts its own schema', () => {
    expect(asLaneSupplyReport(buildLaneSupply(snapshot([]), null, NOW))).not.toBeNull();
    expect(asLaneSupplyReport({ schema: 'other' })).toBeNull();
    expect(asLaneSupplyReport(null)).toBeNull();
  });
});
