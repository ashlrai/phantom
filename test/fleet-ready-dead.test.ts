import { describe, expect, it } from 'vitest';
import {
  batchedJobIds, drainTargetRepo, publishResultLine, publishResultPr, readReadyDeadJobs, recoveryDeadCode,
  recoveryRelations, retiredJobIds,
  DEAD_SUPPLY_BATCH_LEASED, DEAD_SUPPLY_RECOVERY_DONE, DEAD_SUPPLY_RECOVERY_PARENT,
  DEAD_SUPPLY_RESULT_EMPTY, DEAD_SUPPLY_RESULT_PR, DEAD_SUPPLY_RETIRED,
} from '../src/core/fleet/ready-dead.js';
import {
  derivedRowCodes, marketContext, marketLaneView, parseReadyMarketRows, readyMarketLine,
} from '../src/core/fleet/unfed-market.js';

const NOW_MS = Date.parse('2026-11-26T12:00:00Z');
const READY = 'RQ-T-1\tphantom\tclaude\twork\t/runs/queue/prompts/RQ-T-1.md\n'
  + 'RQ-T-2\tphantom\tdevin\tmid\t/runs/queue/prompts/RQ-T-2.md\n'
  + 'RQ-T-3\tphantom\tcodex-personal\tfast\t/runs/queue/prompts/RQ-T-3.md\n';

describe('batchedJobIds', () => {
  it('extracts job ids from .batched leases and ignores other entries', () => {
    expect([...batchedJobIds([
      'RQ-T-1.batched', 'RQ-T-1.launch', 'RQ-T-1.log', 'notes.txt',
      'RQ-T-2.batched', '.batched', 'x.BATCHED',
    ])].sort()).toEqual(['RQ-T-1', 'RQ-T-2']);
  });

  it('keeps dotted job ids intact by stripping exactly one suffix', () => {
    expect([...batchedJobIds(['RQ-A.B.batched', 'RQ-A.B.batched.batched'])].sort())
      .toEqual(['RQ-A.B', 'RQ-A.B.batched']);
  });
});

describe('publishResultPr', () => {
  it('reads the last RESULT line like dispatchd', () => {
    expect(publishResultPr('noise\nRESULT EMPTY\nmore\nRESULT PR https://github.com/x/y/pull/1\n')).toBe(true);
    expect(publishResultPr('RESULT PR https://github.com/x/y/pull/1\nRESULT EMPTY\n')).toBe(false);
    expect(publishResultPr('RESULT EMPTY\n')).toBe(false);
    expect(publishResultPr('RESULT FAIL no work\n')).toBe(false);
    expect(publishResultPr('no result lines\n')).toBe(false);
    expect(publishResultPr('')).toBe(false);
  });

  it('matches dispatchd startswith semantics, not a stricter parse', () => {
    // "RESULT PRX" still starts with "RESULT PR" — dispatchd drops it too.
    expect(publishResultPr('RESULT PRX trailing\n')).toBe(true);
    expect(publishResultPr('RESULT  PR https://x\n')).toBe(false);
  });
});

describe('retiredJobIds', () => {
  const jobs = ['RQ-T-1', 'RQ-T-2', 'RQ-T-3', 'RQ-ABC'];

  it('returns no verdicts without a router-queue read', () => {
    expect(retiredJobIds(null, 'RQ-T-1', jobs).size).toBe(0);
    expect(retiredJobIds(undefined, 'RQ-T-1', jobs).size).toBe(0);
  });

  it('drops queue/RETIRED members only while the queue is readable', () => {
    expect([...retiredJobIds('- READY RQ-T-9 (x):', 'RQ-T-1 RQ-T-2\n', jobs)].sort())
      .toEqual(['RQ-T-1', 'RQ-T-2']);
  });

  it('drops jobs named by - RETIRED router-queue lines', () => {
    const rq = [
      '- READY RQ-T-9 (pool claude): keep',
      '- RETIRED RQ-T-1 (superseded by RQ-T-9)',
      '- RETIRED other-job RQ-T-2 cleanup',
      '- RETIRED RQ-T-3[blocked upstream]',
      '- PROPOSED RQ-T-1 again',
    ].join('\n');
    expect([...retiredJobIds(rq, null, jobs)].sort()).toEqual(['RQ-T-1', 'RQ-T-2', 'RQ-T-3']);
  });

  it('does not match job ids inside longer tokens or without a delimiter', () => {
    const rq = [
      '- RETIRED RQ-ABC-extra note',
      '- RETIRED RQ-T-1', // job at end of line: no trailing space/[/ ( — no match, like dispatchd
    ].join('\n');
    expect(retiredJobIds(rq, null, jobs).size).toBe(0);
  });
});

describe('drainTargetRepo', () => {
  it('matches dispatchd\'s exact RQ-DRAIN id shape and nothing looser', () => {
    expect(drainTargetRepo('RQ-DRAIN-phantom-7429-abc1234', 'phantom')).toBe(true);
    expect(drainTargetRepo('RQ-DRAIN-ashlr-plugin-12-deadbee-CR1', 'ashlr-plugin')).toBe(true);
    // -CR1 strips once, like removesuffix; the base id must still match.
    expect(drainTargetRepo('RQ-DRAIN-phantom-1-abcdef0-CR1-CR1', 'phantom')).toBe(false);
    expect(drainTargetRepo('RQ-DRAIN-phantom-01-abcdef0', 'phantom')).toBe(false);
    expect(drainTargetRepo('RQ-DRAIN-phantom-1-abc123', 'phantom')).toBe(false);
    expect(drainTargetRepo('RQ-DRAIN-phantom-1-abcdef0-extra', 'phantom')).toBe(false);
    expect(drainTargetRepo('RQ-DRAIN-other-1-abcdef0', 'phantom')).toBe(false);
    expect(drainTargetRepo('RQ-DRAIN-phantom-1-abcdef0', '')).toBe(false);
    expect(drainTargetRepo('RQ-T-1', 'phantom')).toBe(false);
  });
});

describe('publishResultLine', () => {
  it('returns the last RESULT line and null without one', () => {
    expect(publishResultLine('RESULT A\nnoise\nRESULT B tail\n')).toBe('RESULT B tail');
    expect(publishResultLine('RESULT A\nnoise\n')).toBe('RESULT A');
    expect(publishResultLine('no result\nXRESULT B\n')).toBeNull();
    expect(publishResultLine('')).toBeNull();
  });
});

describe('readReadyDeadJobs', () => {
  const readText = (files: Record<string, string>) => async (path: string) => files[path] ?? null;
  const RQ = '- READY RQ-T-9 (x):\n';

  it('returns undefined without ready text and an empty map with no rows', async () => {
    await expect(readReadyDeadJobs('/runs', null, RQ, null)).resolves.toBeUndefined();
    await expect(readReadyDeadJobs('/runs', '# only comments\n', RQ, null)).resolves.toEqual(new Map());
  });

  it('holds every row when the router-queue is unreadable, like dispatchd', async () => {
    // dispatchd's retired() fails closed for the whole tick: an unreadable
    // router-queue.md holds each row BEFORE the RESULT/.batched legs, so
    // even provably dead supply stays waiting — an empty map, not partial
    // verdicts.
    const dead = await readReadyDeadJobs('/runs', READY, null, ['RQ-T-1.batched'],
      { io: { readText: readText({
        '/runs/RQ-T-2.publish': 'RESULT PR https://github.com/x/y/pull/8\n',
      }) } });
    expect(dead?.size).toBe(0);
  });

  it('records dispatchd first-match precedence across the legs', async () => {
    const dead = await readReadyDeadJobs('/runs', READY, RQ,
      ['RQ-T-1.batched', 'RQ-T-2.batched', 'RQ-T-3.batched'],
      { io: { readText: readText({
        '/runs/queue/RETIRED': 'RQ-T-1\n',
        '/runs/RQ-T-2.publish': 'RESULT PR https://github.com/x/y/pull/8\n',
        '/runs/RQ-T-3.publish': 'RESULT EMPTY\n',
      }) } });
    // RQ-T-1 is retired AND leased: retired wins, like dispatchd's order.
    // RQ-T-2 published before the lease check: result_pr wins over batch_leased.
    // RQ-T-3 leased only — RESULT EMPTY drops only RQ-DRAIN jobs, so the
    // lease is its first applicable cause.
    expect(dead?.get('RQ-T-1')).toBe(DEAD_SUPPLY_RETIRED);
    expect(dead?.get('RQ-T-2')).toBe(DEAD_SUPPLY_RESULT_PR);
    expect(dead?.get('RQ-T-3')).toBe(DEAD_SUPPLY_BATCH_LEASED);
    expect(dead?.size).toBe(3);
  });

  it('drops an RQ-DRAIN job whose receipt finished RESULT EMPTY', async () => {
    const ready = 'RQ-DRAIN-phantom-7429-abc1234\tphantom\tclaude\twork\t/runs/queue/prompts/RQ-DRAIN-phantom-7429-abc1234.md\n'
      + 'RQ-T-9\tphantom\tclaude\twork\t/runs/queue/prompts/RQ-T-9.md\n';
    const dead = await readReadyDeadJobs('/runs', ready, RQ, null,
      { io: { readText: readText({
        '/runs/queue/RETIRED': '',
        '/runs/RQ-DRAIN-phantom-7429-abc1234.publish': 'attempt 1\nRESULT EMPTY no changes\n',
        '/runs/RQ-T-9.publish': 'RESULT EMPTY no changes\n',
      }) } });
    // The drain job drops on its empty receipt; the ordinary job's RESULT
    // EMPTY is not a drop (dispatchd gates it on drain_target) and it has
    // no lease, so it stays live.
    expect(dead?.get('RQ-DRAIN-phantom-7429-abc1234')).toBe(DEAD_SUPPLY_RESULT_EMPTY);
    expect(dead?.has('RQ-T-9')).toBe(false);
  });

  it('keeps every leg optional: missing files yield no verdicts', async () => {
    const dead = await readReadyDeadJobs('/runs', READY, RQ, null,
      { io: { readText: async () => null } });
    expect(dead?.size).toBe(0);
  });

  it('drops a superseded recovery parent and a finished recovery child', async () => {
    const ready = 'RQ-P\tphantom\tclaude\twork\t/runs/queue/prompts/RQ-P.md\n'
      + 'RQ-P-CR1\tphantom\tclaude\twork\t/runs/queue/prompts/RQ-P-CR1.md\n'
      + 'RQ-Q\tphantom\tclaude\twork\t/runs/queue/prompts/RQ-Q.md\n'
      + 'RQ-Q-CR1\tphantom\tclaude\twork\t/runs/queue/prompts/RQ-Q-CR1.md\n'
      + 'RQ-T-9\tphantom\tclaude\twork\t/runs/queue/prompts/RQ-T-9.md\n';
    const dead = await readReadyDeadJobs('/runs', ready, RQ, null,
      { io: { readText: readText({
        '/runs/queue/RETIRED': '',
        // RQ-P owns an active recovery (done:false) -> the parent row is
        // superseded; RQ-P-CR1 is its live child -> stays. RQ-Q's recovery
        // finished (done:true) -> the -CR1 child row is stale.
        '/runs/queue/claude-recoveries.json': JSON.stringify({
          'RQ-P': { job: 'RQ-P-CR1', done: false },
          'RQ-Q': { job: 'RQ-Q-CR1', done: true },
        }),
      }) } });
    expect(dead?.get('RQ-P')).toBe(DEAD_SUPPLY_RECOVERY_PARENT);
    // A parent keys `recoveries` regardless of its child's done flag, so
    // RQ-Q is superseded too; only its finished -CR1 child reads recovery_done.
    expect(dead?.get('RQ-Q')).toBe(DEAD_SUPPLY_RECOVERY_PARENT);
    expect(dead?.get('RQ-Q-CR1')).toBe(DEAD_SUPPLY_RECOVERY_DONE);
    expect(dead?.has('RQ-P-CR1')).toBe(false);   // active recovery child: live
    expect(dead?.has('RQ-T-9')).toBe(false);
    expect(dead?.size).toBe(3);
  });

  it('records recovery drops before retired in first-match order', async () => {
    // RQ-P is BOTH a recovery parent and RETIRED-listed: the recovery drop
    // precedes retired() in dispatchd's candidate filter, so it wins.
    const dead = await readReadyDeadJobs('/runs', READY, RQ, null,
      { io: { readText: readText({
        '/runs/queue/RETIRED': 'RQ-T-1\n',
        '/runs/queue/claude-recoveries.json': JSON.stringify({
          'RQ-T-1': { job: 'RQ-T-1-CR1', done: false },
        }),
      }) } });
    expect(dead?.get('RQ-T-1')).toBe(DEAD_SUPPLY_RECOVERY_PARENT);
  });

  it('keeps recovery verdicts when the router-queue is unreadable', async () => {
    // The claude-recovery drop precedes retired()'s fail-close, so an
    // unreadable router-queue.md still drops superseded parents and done
    // children while every other row stays deferred — recovery verdicts
    // survive where the RESULT/.batched legs cannot.
    const dead = await readReadyDeadJobs('/runs', READY, null, ['RQ-T-1.batched'],
      { io: { readText: readText({
        '/runs/queue/claude-recoveries.json': JSON.stringify({
          'RQ-T-1': { job: 'RQ-T-1-CR1', done: false },
        }),
      }) } });
    expect(dead?.get('RQ-T-1')).toBe(DEAD_SUPPLY_RECOVERY_PARENT);
    expect(dead?.size).toBe(1);
  });
});

describe('recoveryRelations and recoveryDeadCode', () => {
  it('folds parents and children from claude-recoveries.json', () => {
    const rel = recoveryRelations(JSON.stringify({
      'RQ-P': { job: 'RQ-P-CR1', done: false },
      'RQ-Q': { job: 'RQ-Q-CR1', done: true },
      'RQ-BAD': { notjob: 1 },
    }));
    expect(rel.parents.has('RQ-P')).toBe(true);
    expect(rel.parents.has('RQ-Q')).toBe(true);
    expect(rel.parents.has('RQ-BAD')).toBe(true);   // key is a parent even without a child id
    expect(rel.children.get('RQ-P-CR1')).toEqual({ parent: 'RQ-P', done: false });
    expect(rel.children.get('RQ-Q-CR1')).toEqual({ parent: 'RQ-Q', done: true });
  });

  it('yields empty relations on absent or malformed input', () => {
    expect(recoveryRelations(null).parents.size).toBe(0);
    expect(recoveryRelations('not json').parents.size).toBe(0);
    expect(recoveryRelations('[1,2]').parents.size).toBe(0);
    expect(recoveryRelations('{}').children.size).toBe(0);
  });

  it('classifies superseded parents and done children only', () => {
    const rel = recoveryRelations(JSON.stringify({
      'RQ-P': { job: 'RQ-P-CR1', done: false },
      'RQ-Q': { job: 'RQ-Q-CR1', done: true },
    }));
    expect(recoveryDeadCode('RQ-P', rel)).toBe(DEAD_SUPPLY_RECOVERY_PARENT);
    expect(recoveryDeadCode('RQ-Q-CR1', rel)).toBe(DEAD_SUPPLY_RECOVERY_DONE);
    expect(recoveryDeadCode('RQ-P-CR1', rel)).toBeNull();  // active child: live
    expect(recoveryDeadCode('RQ-Q', rel)).toBe(DEAD_SUPPLY_RECOVERY_PARENT); // parent keys supersede regardless of done
    expect(recoveryDeadCode('RQ-T-9', rel)).toBeNull();
  });
});

describe('deadCode through the market replay', () => {
  const ctx = marketContext({ slots: '{}', nowMs: NOW_MS })!;
  const rowFor = (deadJobs: ReadonlyMap<string, string> | null) =>
    parseReadyMarketRows(READY, null, null, null, null, null, deadJobs).rows;

  it('populates deadCode from the dead-jobs map and leaves clean rows null', () => {
    const rows = rowFor(new Map([['RQ-T-1', DEAD_SUPPLY_RETIRED]]));
    expect(rows[0]!.deadCode).toBe('retired');
    expect(rows[1]!.deadCode ?? null).toBeNull();
  });

  it('replaces deferred_after_selection on every lane view', () => {
    const [row] = rowFor(new Map([['RQ-T-1', DEAD_SUPPLY_RESULT_PR]]));
    const view = marketLaneView('claude', 0, 2, false, ctx);
    expect(derivedRowCodes(row!, 'claude', view)).toEqual(['result_pr']);
  });

  it('reports the dead code beside genuine market rejections', () => {
    const [row] = rowFor(new Map([['RQ-T-1', DEAD_SUPPLY_BATCH_LEASED]]));
    // codex-local is a local lane: a claude-hinted row is rejected there, and
    // the dead code still reports beside the rejection.
    const view = marketLaneView('codex-local', 0, 2, false, ctx);
    const codes = derivedRowCodes(row!, 'codex-local', view);
    expect(codes).toContain('batch_leased');
    expect(codes).not.toContain('deferred_after_selection');
  });

  it('supersedes an empty-gate verdict and the pacing verdict', () => {
    const dead = new Map([['RQ-T-1', DEAD_SUPPLY_RETIRED]]);
    const skips = new Map([['RQ-T-1', 'task_empty_repeat_24h']]);
    const [row] = parseReadyMarketRows(READY, null, null, null, null, skips, dead).rows;
    const view = marketLaneView('claude', 0, 2, false, ctx);
    expect(derivedRowCodes(row!, 'claude', view)).toEqual(['retired']);
  });

  it('reports a recovery drop ahead of an active-attempt defer', () => {
    // dispatchd's claude-recovery drop precedes ACTIVE_LAUNCHES: a row that
    // is both a superseded recovery parent and still launch-claimed reads
    // recovery_superseded, not active_attempt.
    const dead = new Map([['RQ-T-1', DEAD_SUPPLY_RECOVERY_PARENT]]);
    const [row] = parseReadyMarketRows(READY, null, null, null, null, null, dead,
      null, new Set(['RQ-T-1'])).rows;
    expect(row!.activeAttempt).toBe(true);
    const view = marketLaneView('claude', 0, 2, false, ctx);
    expect(derivedRowCodes(row!, 'claude', view)).toEqual(['recovery_superseded']);
  });

  it('leaves rows unchanged when no dead evidence is supplied', () => {
    const [row] = rowFor(null);
    expect(row!.deadCode ?? null).toBeNull();
    const view = marketLaneView('claude', 0, 2, false, ctx);
    expect(derivedRowCodes(row!, 'claude', view)).toEqual(['deferred_after_selection']);
  });

  it('readyMarketLine resolves the same deadCode field', () => {
    const row = readyMarketLine(READY.split('\n')[0]!, null, null, null, null, null,
      new Map([['RQ-T-1', DEAD_SUPPLY_BATCH_LEASED]]));
    expect(row !== null && row !== 'invalid' ? row.deadCode : null).toBe('batch_leased');
  });
});
