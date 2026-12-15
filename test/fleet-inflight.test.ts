import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { JOB_IN_FLIGHT, readReadyInflight } from '../src/core/fleet/ready-inflight.js';
import { currentUnfed } from '../src/core/fleet/unfed-capacity.js';
import {
  derivedRowCodes, marketContext, marketLaneView, parseReadyMarketRows,
} from '../src/core/fleet/unfed-market.js';

const NOW_MS = Date.parse('2026-12-08T12:00:00Z');
const READY = 'RQ-T-9\tphantom\tdevin\tmid\t/runs/queue/prompts/RQ-T-9.md\n'
  + 'RQ-T-10\tphantom\tclaude\twork\t/runs/queue/prompts/RQ-T-10.md\n';
const ROOT = '/runs';
const PUBLISH = (job: string) => join(ROOT, `${job}.publish`);

const io = (files: Record<string, string> = {}) => ({
  readText: async (path: string) => files[path] ?? null,
});

describe('readReadyInflight', () => {
  it('returns undefined without ready text', async () => {
    await expect(readReadyInflight(ROOT, null, null, ['RQ-T-9.base'], ['RQ-T-9.reaping'], { io: io() }))
      .resolves.toBeUndefined();
  });

  it('returns undefined when rows exist but no listing is observable', async () => {
    await expect(readReadyInflight(ROOT, READY, null, null, null, { io: io() }))
      .resolves.toBeUndefined();
  });

  it('marks a ready row whose own job carries a .reaping marker', async () => {
    const waits = await readReadyInflight(ROOT, READY, null, [], ['RQ-T-9.reaping'], { io: io() });
    expect(waits).toEqual(new Map([['RQ-T-9', JOB_IN_FLIGHT]]));
  });

  it('marks a ready row whose own job carries a .dispatched grace mark', async () => {
    const waits = await readReadyInflight(ROOT, READY, null, [], ['RQ-T-10.dispatched'], { io: io() });
    expect(waits).toEqual(new Map([['RQ-T-10', JOB_IN_FLIGHT]]));
  });

  it('marks a .base job with no publish receipt and clears one with a RESULT line', async () => {
    const waits = await readReadyInflight(ROOT, READY, null,
      ['RQ-T-9.base', 'RQ-T-10.base'], [], {
        io: io({ [PUBLISH('RQ-T-10')]: 'RESULT PR https://github.com/ashlrai/phantom/pull/1 opened\n' }),
      });
    expect(waits).toEqual(new Map([['RQ-T-9', JOB_IN_FLIGHT]]));
  });

  it('keeps a .reaping member even when its publish receipt carries a RESULT line', async () => {
    // dispatchd's j in reaping is raw marker membership — the completion
    // filter applies only to the .base leg's alive approximation.
    const waits = await readReadyInflight(ROOT, READY, null, [], ['RQ-T-9.reaping'], {
      io: io({ [PUBLISH('RQ-T-9')]: 'RESULT PR https://github.com/ashlrai/phantom/pull/1 opened\n' }),
    });
    expect(waits).toEqual(new Map([['RQ-T-9', JOB_IN_FLIGHT]]));
  });

  it('ignores in-flight evidence for jobs with no ready row', async () => {
    const waits = await readReadyInflight(ROOT, READY, null, ['RQ-OTHER.base'],
      ['RQ-OTHER.reaping', 'RQ-OTHER2.dispatched'], { io: io() });
    expect(waits).toEqual(new Map());
  });
});

const CTX = marketContext({ slots: '{"devin":{"executor_ready":true,"capabilities":["git","node","gh"],"tiers":["fast","mid","work","frontier"],"cost_class":"included","target":4,"ceiling":8,"hard_cap":8},"claude":{"executor_ready":true,"capabilities":["git","node","claude-cli"],"tiers":["fast","mid","work","frontier"],"cost_class":"included","target":4,"ceiling":8,"hard_cap":8}}' });
const VIEW = (lane: string) => marketLaneView(lane, 0, 4, false, CTX!);

describe('job_in_flight in derivedRowCodes', () => {
  const row = (inflight?: ReadonlyMap<string, string>) =>
    parseReadyMarketRows(READY, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null, inflight).rows[0]!;

  it('emits job_in_flight on a market-passed row and supersedes deferred_after_selection', () => {
    const codes = derivedRowCodes(row(new Map([['RQ-T-9', JOB_IN_FLIGHT]])), 'devin', VIEW('devin'));
    expect(codes).toEqual([JOB_IN_FLIGHT]);
  });

  it('keeps genuine market rejections beside the verdict', () => {
    // claude lane lacks the gh capability RQ-T-9's devin hint implies? no —
    // use a lane that rejects: omlx is not in slots, so use 'codex-local' view
    // built from the same ctx: it has no slot entry -> builtin defaults.
    const r = row(new Map([['RQ-T-9', JOB_IN_FLIGHT]]));
    const codes = derivedRowCodes(r, 'claude-api', VIEW('claude-api'));
    expect(codes).toContain(JOB_IN_FLIGHT);
    expect(codes.length).toBeGreaterThan(1);
  });

  it('stays unmodelled without the inflight map', () => {
    const codes = derivedRowCodes(row(), 'devin', VIEW('devin'));
    expect(codes).toEqual(['deferred_after_selection']);
  });
});

describe('currentUnfed integration', () => {
  it('reports job_in_flight in blocked codes on the derived view', () => {
    const status = JSON.stringify({
      schema: 'dispatchd.status.v1',
      last_tick: new Date(NOW_MS).toISOString(),
      lanes: {
        devin: { running: 0, target: 4, held: false },
        claude: { running: 0, target: 4, held: true },
      },
    });
    const report = currentUnfed(status, READY, {
      slots: '{"devin":{"executor_ready":true,"capabilities":["git","node","gh"],"tiers":["fast","mid","work","frontier"],"cost_class":"included","target":4,"ceiling":8,"hard_cap":8},"claude":{"executor_ready":true,"capabilities":["git","node","claude-cli"],"tiers":["fast","mid","work","frontier"],"cost_class":"included","target":4,"ceiling":8,"hard_cap":8}}',
      inflight: new Map([['RQ-T-9', JOB_IN_FLIGHT]]),
      nowMs: NOW_MS,
    });
    const devin = report.resources.find(r => r.lane === 'devin')!;
    // RQ-T-9 hints devin, so its verdict is the lane's own hinted-blocked
    // count — `blocked` only covers rows waiting under another lane's hint.
    expect(devin.hintedBlocked?.[JOB_IN_FLIGHT]).toBe(1);
    expect(devin.blocked[JOB_IN_FLIGHT]).toBeUndefined();
  });
});
