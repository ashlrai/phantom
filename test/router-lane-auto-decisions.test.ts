import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { explainRoutes } from '../src/core/queue/route-explain.js';
import {
  foldLaneAutoDecisions, laneAutoReceiptFrom, readLaneAutoDecisions,
} from '../src/core/router/lane-auto-decisions.js';

const AT = '2026-11-20T10:00:00.000Z';
const dispatch = (over: Record<string, unknown> = {}) => JSON.stringify({
  v: 1, type: 'dispatch', at: AT, itemId: 'RQ-AUTO-1', taskId: null, runId: null,
  repo: 'ashlrai/phantom', title: 't', source: 'queue', backend: 'devin',
  model: null, lane: 'devin-cli', seatId: null, dispatched: true, skipReason: null,
  proposalId: null, spentUsd: 0, seatDecision: null, hold: null, ...over,
});
const landing = () => JSON.stringify({
  v: 1, type: 'landing', at: AT, landingId: 'L-1', kind: 'merge',
  repo: 'ashlrai/phantom', prNumber: 1, proposalId: null,
});
const receipt = (over: Record<string, unknown> = {}) => ({
  schema: 'route.lane-auto.v1', lane: 'devin-cli', tier: 'work', via: 'devin-cli.work',
  model: 'swe-2', reason: 'scored', minimumSamples: 5,
  candidates: [
    { model: 'swe-2', samples: 12, heldMergeRate: 0.8, firstPassCiRate: 0.9, usdPerHeldMerge: 1.5 },
    { model: 'swe-1.5', samples: 4, heldMergeRate: null, firstPassCiRate: null, usdPerHeldMerge: null },
  ],
  ...over,
});

it('folds lane-auto receipts into per-config tallies with the newest receipt detail', () => {
  const older = receipt({ reason: 'scored', model: 'swe-2' });
  const newer = receipt({ reason: 'held', model: null, candidates: [] });
  const other = receipt({ lane: 'grok-cli', tier: 'fast', via: 'grok-cli.fast', model: 'grok-4' });
  const text = [
    dispatch({ at: '2026-11-20T09:00:00.000Z', autoModel: older }),
    dispatch(), // concrete-model dispatch: counted, no receipt
    landing(),  // the journal's other record kind: skipped, not malformed
    dispatch({ at: '2026-11-20T11:00:00.000Z', autoModel: newer }),
    dispatch({ at: '2026-11-20T10:30:00.000Z', autoModel: other }),
    '',
  ].join('\n');
  const digest = foldLaneAutoDecisions([text], '/fleet/runtime/runs.jsonl', false);
  expect(digest).toMatchObject({
    schema: 'route.lane-auto-decisions.v1', state: 'read', truncated: false,
    path: '/fleet/runtime/runs.jsonl', dispatch_rows: 4, receipts: 3, invalid_rows: 0,
    oldest_at: '2026-11-20T09:00:00.000Z', newest_at: '2026-11-20T11:00:00.000Z',
  });
  expect(digest.configs).toHaveLength(2);
  const devin = digest.configs.find(c => c.via === 'devin-cli.work')!;
  expect(devin).toMatchObject({ lane: 'devin-cli', tier: 'work', receipts: 2, scored: 1, held: 1, threshold_fallback: 0 });
  // The held receipt folded last for this config, so it is the reported newest.
  expect(devin.newest).toMatchObject({ at: '2026-11-20T11:00:00.000Z', reason: 'held', model: null,
    minimum_samples: 5, candidates: [], candidates_omitted: 0 });
  const grok = digest.configs.find(c => c.via === 'grok-cli.fast')!;
  expect(grok).toMatchObject({ receipts: 1, scored: 1 });
  expect(grok.newest?.candidates).toEqual([
    { model: 'swe-2', samples: 12, held_merge_rate: 0.8, first_pass_ci_rate: 0.9, usd_per_held_merge: 1.5 },
    { model: 'swe-1.5', samples: 4, held_merge_rate: null, first_pass_ci_rate: null, usd_per_held_merge: null },
  ]);
});

it('counts contract violations as invalid rows and drops malformed candidates without failing the receipt', () => {
  const badReceipt = receipt({ lane: 'not-a-lane' });
  const thinReceipt = receipt({
    lane: 'grok-cli', tier: 'fast', via: 'grok-cli.fast',
    candidates: [
      { model: 'ok', samples: 3, heldMergeRate: 0.5, firstPassCiRate: null, usdPerHeldMerge: null },
      { model: '', samples: 3 },
      { model: 'neg', samples: -1 },
      { model: 'rate', samples: 2, heldMergeRate: 1.5 },
      'not-an-object',
    ],
  });
  const digest = foldLaneAutoDecisions([[
    '{not json',
    JSON.stringify({ v: 1, type: 'dispatch', at: 'soon', itemId: 'x', dispatched: true }),
    dispatch({ itemId: '' }),
    dispatch({ autoModel: badReceipt }),
    dispatch({ autoModel: { schema: 'other.v1' } }),
    dispatch({ autoModel: thinReceipt }),
    dispatch({ autoModel: receipt({ model: 42 }) }), // non-string model folds as unnamed, receipt stays valid
  ].join('\n')], '/x', true);
  // '{not json', the unparseable `at`, the empty itemId and two bad receipts are invalid;
  // the four well-formed dispatch rows count, two carry valid receipts.
  expect(digest).toMatchObject({ dispatch_rows: 4, receipts: 2, invalid_rows: 5, truncated: true });
  const devin = digest.configs.find(c => c.via === 'devin-cli.work')!;
  expect(devin).toMatchObject({ receipts: 1 });
  // The non-string model folds as unnamed rather than failing the receipt.
  expect(devin.newest?.model).toBeNull();
  const grok = digest.configs.find(c => c.via === 'grok-cli.fast')!;
  expect(grok.receipts).toBe(1);
  // Only the fully-valid candidate survives; malformed entries drop, the receipt stands.
  expect(grok.newest?.candidates).toEqual([
    { model: 'ok', samples: 3, held_merge_rate: 0.5, first_pass_ci_rate: null, usd_per_held_merge: null },
  ]);
});

it('keeps only validated candidate rows and reports the emitted bound honestly', () => {
  const many = Array.from({ length: 20 }, (_, i) => ({
    model: `m-${i}`, samples: i, heldMergeRate: null, firstPassCiRate: null, usdPerHeldMerge: null,
  }));
  const digest = foldLaneAutoDecisions([[
    dispatch({ autoModel: receipt({ candidates: many }) }),
  ].join('\n')], '/x', false);
  expect(digest.receipts).toBe(1);
  const newest = digest.configs[0]!.newest!;
  expect(newest.candidates).toHaveLength(16);
  expect(newest.candidates_omitted).toBe(4);
  expect(newest.candidates[0]).toMatchObject({ model: 'm-0', samples: 0 });
});

it('reports missing, non-file and symlinked journals as degraded states with empty tallies', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lane-auto-decisions-'));
  try {
    const journal = join(dir, 'runs.jsonl');
    expect(await readLaneAutoDecisions({ journalPath: journal })).toMatchObject({
      state: 'missing', receipts: 0, dispatch_rows: 0, configs: [], oldest_at: null, newest_at: null,
    });
    await mkdir(journal); // a directory where the file belongs
    expect((await readLaneAutoDecisions({ journalPath: journal })).state).toBe('not-file');
    await rm(journal, { recursive: true });
    const evidence = join(dir, 'evidence.jsonl');
    await writeFile(evidence, dispatch({ autoModel: receipt() }));
    await symlink(evidence, journal);
    const linked = await readLaneAutoDecisions({ journalPath: journal });
    expect(linked.state).toBe('unreadable');
    expect(linked.receipts).toBe(0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('reads the rotated predecessor tail so the window reaches back across a rotation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lane-auto-rotation-'));
  try {
    const journal = join(dir, 'runs.jsonl');
    const previous = join(dir, 'runs.1.jsonl');
    await writeFile(previous, dispatch({ at: '2026-11-19T00:00:00.000Z', autoModel: receipt({ reason: 'held' }) }));
    await writeFile(journal, dispatch({ at: '2026-11-20T00:00:00.000Z', autoModel: receipt({ reason: 'scored' }) }));
    const digest = await readLaneAutoDecisions({ journalPath: journal });
    expect(digest).toMatchObject({ state: 'read', truncated: false, receipts: 2, dispatch_rows: 2 });
    expect(digest.configs[0]).toMatchObject({ receipts: 2, scored: 1, held: 1 });
    expect(digest.configs[0]!.newest?.reason).toBe('scored');
    expect(digest.oldest_at).toBe('2026-11-19T00:00:00.000Z');
    // Only the predecessor present still reads: current missing is not a refusal when evidence exists.
    await rm(journal);
    const rotated = await readLaneAutoDecisions({ journalPath: journal });
    expect(rotated).toMatchObject({ state: 'read', receipts: 1 });
    expect(rotated.configs[0]!.newest?.reason).toBe('held');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('surfaces the lane-auto digest on route explain on both the available and unavailable returns', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lane-auto-explain-'));
  const dir = await mkdtemp(join(tmpdir(), 'lane-auto-journal-'));
  try {
    const journal = join(dir, 'runs.jsonl');
    const bare = await explainRoutes(root, Date.now() / 1000, journal);
    expect(bare.available).toBe(false);
    expect(bare.lane_auto).toMatchObject({ schema: 'route.lane-auto-decisions.v1', state: 'missing', receipts: 0 });
    await writeFile(journal, [
      dispatch({ autoModel: receipt() }),
      dispatch({ autoModel: receipt({ reason: 'threshold-fallback', model: 'swe-2-mini' }) }),
    ].join('\n'));
    await mkdir(join(root, 'queue'));
    await writeFile(join(root, 'queue/route-state.json'), '{}');
    const report = await explainRoutes(root, Date.now() / 1000, journal);
    expect(report.available).toBe(true);
    expect(report.lane_auto).toMatchObject({ state: 'read', receipts: 2, dispatch_rows: 2 });
    expect(report.lane_auto?.configs[0]).toMatchObject({ receipts: 2, scored: 1, threshold_fallback: 1 });
    expect(report.lane_auto?.configs[0]?.newest?.model).toBe('swe-2-mini');
  } finally { await rm(root, { recursive: true, force: true }); await rm(dir, { recursive: true, force: true }); }
});

it('validates receipts field by field against the route.lane-auto.v1 contract', () => {
  expect(laneAutoReceiptFrom(receipt())).toMatchObject({ lane: 'devin-cli', tier: 'work', via: 'devin-cli.work',
    reason: 'scored', model: 'swe-2', minimum_samples: 5 });
  expect(laneAutoReceiptFrom(null)).toBeNull();
  expect(laneAutoReceiptFrom({ ...receipt(), schema: 'route.lane-auto.v2' })).toBeNull();
  expect(laneAutoReceiptFrom({ ...receipt(), lane: 'bogus' })).toBeNull();
  expect(laneAutoReceiptFrom({ ...receipt(), tier: 'enterprise' })).toBeNull();
  expect(laneAutoReceiptFrom({ ...receipt(), via: 'Bad Via!' })).toBeNull();
  expect(laneAutoReceiptFrom({ ...receipt(), reason: 'guessed' })).toBeNull();
  expect(laneAutoReceiptFrom({ ...receipt(), minimumSamples: 0 })).toBeNull();
  expect(laneAutoReceiptFrom({ ...receipt(), candidates: 'none' })).toBeNull();
});
