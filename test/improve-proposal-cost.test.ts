import * as fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendLedger, readLedger, scoreOutcomes, type LedgerEvent, type MetricSpec } from '../src/core/improve/outcomes.js';
import { backlogProposalId } from '../src/core/improve/backlog-sync.js';
import {
  proposalDeliveryCosts,
  summarizeProposalCosts,
  type ProposalCostCloudTask,
  type ProposalCostDevinTask,
} from '../src/core/improve/proposal-cost.js';
import { cmdImprove } from '../src/cli/improve.js';

const A = 'a'.repeat(40), B = 'b'.repeat(40);
const metric: MetricSpec = { name: 'eval-pass-rate', direction: 'increase', runner: { kind: 'node', path: 'scripts/metric.mjs' } };
let dir: string;
let ledger: string;
beforeEach(() => { dir = fs.mkdtempSync(join(tmpdir(), 'phm-proposal-cost-')); ledger = join(dir, 'outcomes.jsonl'); });
afterEach(() => { vi.restoreAllMocks(); delete process.env.ASHLR_HOME; fs.rmSync(dir, { recursive: true, force: true }); });

const reg = (id: string, kind = 'team-feedback'): LedgerEvent =>
  ({ type: 'registered', proposalId: id, title: `Proposal ${id}`, proposalKind: kind, source: { kind: 'deterministic', rule: 'cloud-backlog' }, metric, predictedDelta: null });
const m = (id: string, phase: 'base' | 'head', sha: string, value: number | null): LedgerEvent =>
  ({ type: 'measured', proposalId: id, phase, sha, value, reason: value === null ? 'script failed' : null });
const write = (...events: LedgerEvent[]) => { for (const e of events) appendLedger(e, { path: ledger }); return scoreOutcomes(readLedger(ledger).records); };

const cloudTask = (id: string, over: Record<string, unknown> = {}): ProposalCostCloudTask =>
  ({ id, backlogItemId: 'item-1', estimatedCostUsd: 3, ...over });
const devinTask = (id: string, over: Record<string, unknown> = {}): ProposalCostDevinTask =>
  ({ id, backlogItemId: 'item-1', devinMode: 'normal', session: { acusConsumed: 2 }, ...over });

describe('proposalDeliveryCosts', () => {
  it('joins each backlog task to the proposalId the ledger registered it under', () => {
    const costs = proposalDeliveryCosts({
      cloud: [cloudTask('ct_1', { estimatedCostUsd: 3.5 }), cloudTask('ct_2', { backlogItemId: null })],
      devin: [devinTask('dv_1', { session: { acusConsumed: 4.25 }, devinMode: 'fast' })],
    });
    expect(costs.get(backlogProposalId('ct_1'))).toEqual({
      proposalId: backlogProposalId('ct_1'), lane: 'cloud', acus: null, estimatedCostUsd: 3.5, devinMode: null,
    });
    expect(costs.get(backlogProposalId('dv_1'))).toEqual({
      proposalId: backlogProposalId('dv_1'), lane: 'devin', acus: 4.25, estimatedCostUsd: null, devinMode: 'fast',
    });
    // A task with no backlog item can never have registered a proposal.
    expect(costs.has(backlogProposalId('ct_2'))).toBe(false);
    expect(costs.size).toBe(2);
  });

  it('keeps unknown cost figures unknown — never the ACU cap, never a fabricated estimate', () => {
    const costs = proposalDeliveryCosts({
      cloud: [
        cloudTask('ct_bad1', { estimatedCostUsd: -1 }),
        cloudTask('ct_bad2', { estimatedCostUsd: 'three' }),
        cloudTask('ct_bad3', { estimatedCostUsd: Number.NaN }),
      ],
      devin: [
        // maxAcu is a budget bound, not spend: an unpolled session records no figure.
        devinTask('dv_nosession', { session: null, maxAcu: 10 }),
        devinTask('dv_badacus', { session: { acusConsumed: -2 } }),
        devinTask('dv_badmode', { devinMode: 'turbo' }),
      ],
    });
    expect(costs.get(backlogProposalId('ct_bad1'))!.estimatedCostUsd).toBeNull();
    expect(costs.get(backlogProposalId('ct_bad2'))!.estimatedCostUsd).toBeNull();
    expect(costs.get(backlogProposalId('ct_bad3'))!.estimatedCostUsd).toBeNull();
    expect(costs.get(backlogProposalId('dv_nosession'))!.acus).toBeNull();
    expect(costs.get(backlogProposalId('dv_badacus'))!.acus).toBeNull();
    expect(costs.get(backlogProposalId('dv_badmode'))!.devinMode).toBeNull();
  });
});

describe('summarizeProposalCosts', () => {
  it('reports per-kind cost coverage with per-lane units kept separate', () => {
    const devinImproved = backlogProposalId('dv_i');
    const devinRegressed = backlogProposalId('dv_r');
    const cloudImproved = backlogProposalId('ct_c');
    const manual = '0123456789';
    const outcomes = write(
      reg(devinImproved, 'perf'), m(devinImproved, 'base', A, 1), m(devinImproved, 'head', B, 2),
      reg(devinRegressed, 'perf'), m(devinRegressed, 'base', A, 1), m(devinRegressed, 'head', B, 0.5),
      reg(cloudImproved, 'fleet-gap'), m(cloudImproved, 'base', A, 1), m(cloudImproved, 'head', B, 2),
      reg(manual, 'perf'),
    );
    const costs = proposalDeliveryCosts({
      devin: [devinTask('dv_i', { session: { acusConsumed: 4 } }), devinTask('dv_r', { session: { acusConsumed: 6 } })],
      cloud: [cloudTask('ct_c', { estimatedCostUsd: 3 })],
    });
    const report = summarizeProposalCosts(outcomes, costs);
    expect(report.priced).toBe(3);
    expect(report.unpriced).toBe(1);
    expect(report.acusKnown).toBe(2);
    expect(report.acusTotal).toBe(10);
    expect(report.estUsdKnown).toBe(1);
    expect(report.estUsdTotal).toBe(3);
    const perf = report.kinds.find((k) => k.kind === 'perf')!;
    expect(perf).toMatchObject({
      outcomes: 3, measured: 2, improved: 1, regressed: 1, unknown: 1,
      priced: 2, devinPriced: 2, cloudPriced: 0,
      acusKnown: 2, acusTotal: 10, acusImproved: 1, acusRegressed: 1,
      // Net measured improvement inside the cost-known subset is zero: no ratio.
      acusPerNetImprovement: null,
      estUsdKnown: 0, estUsdTotal: null, estUsdPerNetImprovement: null,
    });
    const gap = report.kinds.find((k) => k.kind === 'fleet-gap')!;
    expect(gap).toMatchObject({
      outcomes: 1, priced: 1, cloudPriced: 1, devinPriced: 0,
      acusKnown: 0, acusTotal: null, acusPerNetImprovement: null,
      estUsdKnown: 1, estUsdTotal: 3, estUsdImproved: 1, estUsdRegressed: 0,
      estUsdPerNetImprovement: 3,
    });
    // Priced-descending order puts 'perf' (2 priced) before 'fleet-gap' (1).
    expect(report.kinds.map((k) => k.kind)).toEqual(['perf', 'fleet-gap']);
  });

  it('counts unmeasured spend in the numerator — cost per *measured* net improvement stays conservative', () => {
    const known = backlogProposalId('dv_k');
    const unmeasured = backlogProposalId('dv_u');
    const outcomes = write(
      reg(known, 'perf'), m(known, 'base', A, 1), m(known, 'head', B, 2),
      reg(unmeasured, 'perf'), m(unmeasured, 'base', A, 1), // head never measured → unknown
    );
    const costs = proposalDeliveryCosts({
      devin: [devinTask('dv_k', { session: { acusConsumed: 4 } }), devinTask('dv_u', { session: { acusConsumed: 8 } })],
    });
    const [perf] = summarizeProposalCosts(outcomes, costs).kinds;
    // 12 recorded ACUs against one measured improvement — the unmeasured
    // delivery's spend is not forgiven out of the ratio.
    expect(perf).toMatchObject({ acusKnown: 2, acusTotal: 12, acusImproved: 1, acusRegressed: 0, acusPerNetImprovement: 12 });
  });

  it('a priced join with no recorded figure is priced-but-unknown, never zero', () => {
    const id = backlogProposalId('dv_none');
    const outcomes = write(reg(id, 'perf'), m(id, 'base', A, 1), m(id, 'head', B, 2));
    const costs = proposalDeliveryCosts({ devin: [devinTask('dv_none', { session: null })] });
    const [perf] = summarizeProposalCosts(outcomes, costs).kinds;
    expect(perf).toMatchObject({ priced: 1, devinPriced: 1, acusKnown: 0, acusTotal: null, acusPerNetImprovement: null });
    expect(summarizeProposalCosts([], costs)).toMatchObject({ priced: 0, unpriced: 0, acusTotal: null, kinds: [] });
  });
});

describe('phm improve outcomes cost section', () => {
  it('reports delivery-cost coverage in --json and degrades honestly with empty stores', async () => {
    process.env.ASHLR_HOME = dir;
    const file = join(dir, 'p.json');
    fs.writeFileSync(file, JSON.stringify({ id: '0123456789', title: 'Faster gate', kind: 'team-feedback', predictedDelta: 0.1,
      source: { kind: 'deterministic', rule: 'team-feedback' }, metric }));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await cmdImprove(['register', file])).toBe(0);
    expect(await cmdImprove(['outcomes', '--json'])).toBe(0);
    const report = JSON.parse(String(log.mock.calls.at(-1)![0]));
    expect(report.costs).toMatchObject({ priced: 0, unpriced: 1, acusKnown: 0, acusTotal: null, kinds: [
      expect.objectContaining({ kind: 'team-feedback', outcomes: 1, priced: 0 }),
    ] });
    log.mockClear();
    expect(await cmdImprove(['outcomes'])).toBe(0);
    const text = log.mock.calls.map((c) => String(c[0])).join('\n');
    expect(text).toContain('delivery cost');
    expect(text).toContain('0 of 1 scored proposals joined');
  });
});
