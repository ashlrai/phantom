import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { queueDeadHeads, ledgerDeadHeadSkips } from '../src/core/fleet/queue-dead-heads.js';
import { cmdFleetDeadHeads } from '../src/cli/fleet-dead-heads.js';
import { fileURLToPath } from 'node:url';

const deferred = Array.from({ length: 8 }, (_, i) => `FAKE-DEAD-${String(i + 1).padStart(2, '0')}`);
const reasons = new Map(deferred.map((job, i) => [job, `after_open_FAKE-DEP-${String(i + 1).padStart(2, '0')}`]));
const ready = [...deferred, 'FAKE-LIVE-09', 'FAKE-LIVE-10'].map(job => `${job}\tdevin\tmid\tfake/repo\tFake job`).join('\n');
afterEach(() => vi.restoreAllMocks());

describe('queue dead heads', () => {
  it('counts eight deferred rounds before the ninth line can launch', () => {
    expect(queueDeadHeads(ready, reasons, 4)).toEqual([{
      lane: 'devin', deadLines: deferred.map((job, i) => ({ job, position: i + 1, reason: reasons.get(job) })),
      firstLaunchablePosition: 9, roundsLost: 8,
    }]);
  });
  it('reports a lane without dead lines and a lane without launchable lines', () => {
    expect(queueDeadHeads(`FAKE-LIVE\tcodex\n${ready.split('\n')[0]}`, reasons, 4)).toMatchObject([
      { lane: 'codex', deadLines: [], firstLaunchablePosition: 1, roundsLost: 0 },
      { lane: 'devin', firstLaunchablePosition: null, roundsLost: 1 },
    ]);
  });
  it('ignores malformed rows, parked lane values and non-ready states', () => {
    expect(queueDeadHeads('job\tpool\tstatus\nFAKE-A\tPARKED-AFTER.devin\tREADY\n../bad\tdevin\tREADY\nFAKE-B\tdevin\tRUNNING\nmissing\nFAKE-C\tdevin\tREADY\n', reasons, 4))
      .toEqual([{ lane: 'devin', deadLines: [], firstLaunchablePosition: 1, roundsLost: 0 }]);
  });
  it('attributes spec-less rows through their router-queue envelope like the market', () => {
    // The lane column says codex, but each row's envelope names the lane the
    // market would actually route to; an open envelope leaves the row
    // lane-unhinted, invisible to every lane's dead-head count.
    const routerQueue = [
      '- READY phantom RQ-DEAD-A (preferred_lane=claude): dead on claude',
      '- READY phantom RQ-LIVE-A (preferred_lane=claude): launchable on claude',
      '- READY phantom RQ-OPEN-A (P2): open supply',
    ].join('\n');
    const specLess = [
      'RQ-DEAD-A\tphantom\tcodex\twork\tprompts/a.md',
      'RQ-LIVE-A\tphantom\tcodex\twork\tprompts/b.md',
      'RQ-OPEN-A\tphantom\tcodex\twork\tprompts/c.md',
    ].join('\n');
    const localReasons = new Map([['RQ-DEAD-A', 'after_open_RQ-DEP-1']]);
    expect(queueDeadHeads(specLess, localReasons, 4, routerQueue)).toEqual([{
      lane: 'claude',
      deadLines: [{ job: 'RQ-DEAD-A', position: 1, reason: 'after_open_RQ-DEP-1' }],
      firstLaunchablePosition: 2,
      roundsLost: 1,
    }]);
    // Without the envelope text the same rows keep their lane-column hints.
    expect(queueDeadHeads(specLess, localReasons, 4)).toEqual([{
      lane: 'codex',
      deadLines: [{ job: 'RQ-DEAD-A', position: 1, reason: 'after_open_RQ-DEP-1' }],
      firstLaunchablePosition: 2,
      roundsLost: 1,
    }]);
  });
  it('stops after the requested launch cap, counting intervening dead rounds', () => {
    expect(queueDeadHeads(`FAKE-LIVE\tdevin\n${ready}`, reasons, 1)[0]).toMatchObject({ deadLines: [], roundsLost: 0 });
    expect(queueDeadHeads(`FAKE-LIVE\tdevin\n${ready}`, reasons, 2)[0]).toMatchObject({ roundsLost: 8, firstLaunchablePosition: 1 });
    expect(() => queueDeadHeads(ready, reasons, 0)).toThrow(RangeError);
  });
  it('counts each job once when ready.tsv repeats its READY row', () => {
    // The market launches jobs, not lines: a repeated READY row must not spend
    // a second position, a second lost round, or a second cap slot.
    const repeatedDead = `${deferred[0]}\tdevin\tmid\tfake/repo\tFake job\n${ready}`;
    expect(queueDeadHeads(repeatedDead, reasons, 4)).toEqual([{
      lane: 'devin',
      deadLines: deferred.map((job, i) => ({ job, position: i + 1, reason: reasons.get(job) })),
      firstLaunchablePosition: 9, roundsLost: 8,
    }]);
    const deadOnly = deferred.map(job => `${job}\tdevin\tmid\tfake/repo\tFake job`).join('\n');
    const liveRow = 'FAKE-LIVE-09\tdevin\tmid\tfake/repo\tFake job';
    const repeatedLive = `${liveRow}\n${liveRow}\n${deadOnly}`;
    expect(queueDeadHeads(repeatedLive, reasons, 2)[0]).toMatchObject({ roundsLost: 8, firstLaunchablePosition: 1 });
  });
  it('prints the eight fake devin lines through the read-only CLI', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const root = fileURLToPath(new URL('./fixtures/queue-dead-heads', import.meta.url));
    expect(await cmdFleetDeadHeads(['--root', root, '--json'])).toBe(0);
    const report = JSON.parse(String(log.mock.calls[0]![0]));
    expect(report.schema).toBe('fleet.dead-heads.v1');
    expect(report.lanes).toEqual(queueDeadHeads(ready, reasons, 4));
  });
  it('resolves spec-less envelopes when router-queue.md outgrows the old read bound', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dead-heads-bound-'));
    try {
      mkdirSync(join(root, 'queue', 'run'), { recursive: true });
      writeFileSync(join(root, 'queue', 'ready.tsv'), 'RQ-DEEP-A\tphantom\tcodex\twork\tprompts/a.md\n');
      writeFileSync(join(root, 'queue', 'run', 'RQ-DEEP-A.skipped-empty'), 'after_open_RQ-DEP-1');
      const pad = `# ${'y'.repeat(1024)}\n`.repeat(2200);
      writeFileSync(join(root, 'queue', 'router-queue.md'), pad +
        '- READY phantom RQ-DEEP-A (preferred_lane=claude): dead on claude\n');
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      expect(await cmdFleetDeadHeads(['--root', root, '--json'])).toBe(0);
      const report = JSON.parse(String(log.mock.calls.at(-1)![0]));
      expect(report.lanes).toEqual([{
        lane: 'claude',
        deadLines: [{ job: 'RQ-DEEP-A', position: 1, reason: 'after_open_RQ-DEP-1' }],
        firstLaunchablePosition: null,
        roundsLost: 1,
      }]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('rejects invalid options and reports unavailable evidence without filesystem details', async () => {
    expect(await cmdFleetDeadHeads(['--cap', '0'])).toBe(2);
    expect(await cmdFleetDeadHeads(['--write'])).toBe(2);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await cmdFleetDeadHeads(['--root', fileURLToPath(new URL('./fixtures/queue-dead-heads/absent', import.meta.url))])).toBe(1);
    expect(error).toHaveBeenCalledWith('fleet dead-heads: queue evidence unavailable');
  });
  it('answers --json evidence failures with the error envelope, exit 1', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const absent = fileURLToPath(new URL('./fixtures/queue-dead-heads/absent', import.meta.url));
    expect(await cmdFleetDeadHeads(['--root', absent, '--json', '--cap', '7'])).toBe(1);
    // No lanes key — the report never claims an empty dead-head list it did not read.
    expect(JSON.parse(String(log.mock.calls.at(-1)![0]))).toEqual({
      schema: 'fleet.dead-heads.v1', readOnly: true, error: 'queue evidence unavailable',
    });
    expect(error).toHaveBeenCalledWith('fleet dead-heads: queue evidence unavailable');
  });
  it('answers --json usage refusals with the report envelope on stdout', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // --json can sit after the flag that fails, so the envelope reads it off
    // raw argv — the same rule fleet supply's work mode follows.
    for (const args of [['--json', '--write'], ['--cap', '0', '--json'], ['--json', '--json']]) {
      log.mockClear();
      expect(await cmdFleetDeadHeads(args)).toBe(2);
      expect(JSON.parse(String(log.mock.calls[0]![0]))).toMatchObject({
        schema: 'fleet.dead-heads.v1', readOnly: true, error: expect.stringContaining('dead-heads'),
      });
      expect(error).toHaveBeenCalled();
    }
    // Text mode keeps the refusal on stderr and prints nothing to stdout.
    log.mockClear();
    error.mockClear();
    expect(await cmdFleetDeadHeads(['--write'])).toBe(2);
    expect(log).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalled();
  });
  it('discloses a cut jobs-ledger tail as ledgerTruncated in JSON and a note in text', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dead-heads-trunc-'));
    try {
      mkdirSync(join(root, 'queue', 'run'), { recursive: true });
      mkdirSync(join(root, 'metrics'), { recursive: true });
      writeFileSync(join(root, 'queue', 'ready.tsv'),
        'RQ-TRUNC-DEAD-01\tdevin\tmid\tfake/repo\tFake truncated ledger job\n');
      // Over the 2 MiB ledger bound: one torn pad line, then the verdict rows
      // the retained tail still folds.
      writeFileSync(join(root, 'metrics', 'jobs.jsonl'),
        `${'x'.repeat(2 * 1024 * 1024)}\n` +
        '{"event":"skipped_empty","job":"RQ-TRUNC-DEAD-01","lane":"devin","reason":"task_empty_repeat_24h","ts":"2026-11-20T10:00:00+0000"}\n');
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      expect(await cmdFleetDeadHeads(['--root', root, '--json'])).toBe(0);
      const report = JSON.parse(String(log.mock.calls.at(-1)![0]));
      expect(report.ledgerTruncated).toBe(true);
      expect(report.lanes).toEqual([{
        lane: 'devin',
        deadLines: [{ job: 'RQ-TRUNC-DEAD-01', position: 1, reason: 'task_empty_repeat_24h' }],
        firstLaunchablePosition: null, roundsLost: 1,
      }]);
      expect(await cmdFleetDeadHeads(['--root', root])).toBe(0);
      expect(String(log.mock.calls.at(-1)![0])).toMatch(
        /^Job history covered only the newest 2 MiB of metrics\/jobs\.jsonl; older rows were not counted\.\ndevin: /);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('reads live skipped_empty ledger events when no marker files exist', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const root = fileURLToPath(new URL('./fixtures/queue-dead-heads-ledger', import.meta.url));
    expect(await cmdFleetDeadHeads(['--root', root, '--json'])).toBe(0);
    const report = JSON.parse(String(log.mock.calls[0]![0]));
    expect(report.lanes).toEqual([{
      lane: 'devin',
      deadLines: [
        { job: 'RQ-LEDGER-DEAD-01', position: 1, reason: 'prompt_empty_same_base_24h' },
        { job: 'RQ-LEDGER-OVER-04', position: 4, reason: 'task_empty_repeat_24h' },
      ],
      firstLaunchablePosition: 2, roundsLost: 2,
    }]);
  });
});

describe('ledger dead-head skips', () => {
  it('folds skipped_empty rows to one verdict per job, last row wins', () => {
    const verdicts = ledgerDeadHeadSkips([
      '{"event":"skipped_empty","job":"RQ-A","lane":"devin","reason":"old_reason","ts":"2026-11-20T09:00:00+0000"}',
      '{"event":"skipped_empty","job":"RQ-A","lane":"devin","reason":"new_reason","ts":"2026-11-20T10:00:00+0000"}',
      '{"event":"launch","job":"RQ-B","lane":"devin","ts":"2026-11-20T10:00:00+0000"}',
      'not json',
      '{"event":"skipped_empty","job":"RQ-C","reason":"task_empty_repeat_24h"}',
    ].join('\n'));
    expect(verdicts.get('RQ-A')).toEqual({ dead: true, reason: 'new_reason' });
    expect(verdicts.has('RQ-B')).toBe(false);
    expect(verdicts.get('RQ-C')).toEqual({ dead: true, reason: 'task_empty_repeat_24h' });
  });
  it('excludes coded precheck declines and lets the last applied verdict win', () => {
    const verdicts = ledgerDeadHeadSkips([
      '{"event":"skipped_empty","job":"RQ-PRECHECK","code":11,"ts":"2026-11-20T10:00:00+0000"}',
      '{"event":"skipped_empty","job":"RQ-DRY","reason":"prompt_empty_same_base_24h","applied":false}',
      '{"event":"skipped_empty","job":"RQ-DRY","reason":"prompt_empty_same_base_24h","applied":true}',
    ].join('\n'));
    expect(verdicts.has('RQ-PRECHECK')).toBe(false);
    expect(verdicts.get('RQ-DRY')).toEqual({ dead: true, reason: 'prompt_empty_same_base_24h' });
  });
  it('reads the event/type/kind and job id dialects and keeps a missing reason null', () => {
    const verdicts = ledgerDeadHeadSkips([
      '{"type":"skipped_empty","jobId":"RQ-DIALECT"}',
      '{"event":"skipped_empty","job":"RQ-NOREASON","lane":"devin"}',
    ].join('\n'));
    expect(verdicts.get('RQ-DIALECT')).toEqual({ dead: true, reason: null });
    expect(verdicts.get('RQ-NOREASON')).toEqual({ dead: true, reason: null });
  });
  it('returns an empty map for a missing ledger', () => {
    expect(ledgerDeadHeadSkips(null).size).toBe(0);
  });
});
