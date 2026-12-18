/**
 * Public contract of the retained run event log reader behind
 * `phm fleet run-events`: job ids are path-safe, the log is append-only JSONL
 * that is validated record by record (errors name the real file line), a torn
 * last line is deferred rather than fatal, and replay follows the parent
 * chain from the head pointer so forks never leak into the main view.
 */
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  RUN_EVENT_KINDS, RunEventLogError, isRunEventJobId, readRunEventLog, replayRunState, runBranches, runEventLogPath,
  runHead, runPath, type RunEvent,
} from '../src/core/events/run-event-reader.js';

const JOB = 'RQ-RUN-1';
let dir = '';
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'run-event-contract-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const ev = (seq: number, kind: string, parent: string | null, branch = 'main', data: Record<string, unknown> = {}): RunEvent =>
  ({ schema: 'run.event.v1', seq, id: `e${seq}`, job: JOB, at: `2026-12-01T00:00:${String(seq).padStart(2, '0')}Z`, branch, parent, kind, data } as RunEvent);
const jsonl = (rows: unknown[]): string => rows.map(r => JSON.stringify(r)).join('\n') + '\n';
const writeLog = (text: string): Promise<void> => writeFile(join(dir, `${JOB}.events.jsonl`), text);
const read = () => readRunEventLog(JOB, { runsDir: dir });
const rejection = async (text: string): Promise<{ code: string; message: string }> => {
  await writeLog(text);
  const error = await read().then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(RunEventLogError);
  return { code: (error as RunEventLogError).code, message: (error as Error).message };
};

describe('job ids and log paths', () => {
  it('accepts plain job ids and refuses traversal, separators, newlines and oversize ids', () => {
    for (const ok of ['RQ-RUN-1', 'job_2.retry', 'a', 'A'.repeat(80)]) expect(isRunEventJobId(ok), ok).toBe(true);
    for (const bad of ['', '../x', '.hidden', '-flag', 'a/b', 'a\\b', 'a\nb', 'a b', 'A'.repeat(81)]) {
      expect(isRunEventJobId(bad), JSON.stringify(bad)).toBe(false);
    }
  });

  it('places the log at <runsDir>/<job>.events.jsonl and refuses bad ids or relative dirs', () => {
    expect(runEventLogPath(JOB, dir)).toBe(join(dir, `${JOB}.events.jsonl`));
    expect(() => runEventLogPath('../escape', dir)).toThrow(expect.objectContaining({ code: 'invalid-job' }));
    expect(() => runEventLogPath(JOB, 'relative/runs')).toThrow(expect.objectContaining({ code: 'invalid-runs-dir' }));
  });
});

describe('readRunEventLog', () => {
  it('reads a missing log as empty, not an error', async () => {
    await expect(read()).resolves.toEqual({ events: [], deferred: false });
  });

  it('skips blank lines and defers a torn last line', async () => {
    const rows = [ev(1, 'launch', null), ev(2, 'note', 'e1')];
    await writeLog(`${JSON.stringify(rows[0])}\n\n   \n${JSON.stringify(rows[1])}\n{"schema":"run.ev`);
    await expect(read()).resolves.toEqual({ events: rows, deferred: true });
  });

  it('refuses a symlinked log and a log that is not a regular file', async () => {
    const real = join(dir, 'real.jsonl');
    await writeFile(real, jsonl([ev(1, 'launch', null)]));
    await symlink(real, join(dir, `${JOB}.events.jsonl`));
    await expect(read()).rejects.toMatchObject({ code: 'unsafe-log' });
    await rm(join(dir, `${JOB}.events.jsonl`));
    await mkdir(join(dir, `${JOB}.events.jsonl`));
    await expect(read()).rejects.toMatchObject({ code: 'unsafe-log' });
  });

  it('names the real file line of a bad record, counting blank lines', async () => {
    const { code, message } = await rejection(`${JSON.stringify(ev(1, 'launch', null))}\n\n${JSON.stringify(ev(3, 'note', 'e1'))}\n`);
    expect(code).toBe('invalid-log');
    expect(message).toBe('Invalid event at line 3');
  });

  it.each([
    ['malformed JSON', 'not json\n', /Malformed event at line 1/],
    ['wrong schema', jsonl([{ ...ev(1, 'launch', null), schema: 'run.event.v0' }]), /Invalid event at line 1/],
    ['a sequence gap', jsonl([ev(1, 'launch', null), ev(3, 'note', 'e1')]), /Invalid event at line 2/],
    ['an id that is not e<seq>', jsonl([{ ...ev(1, 'launch', null), id: 'e7' }]), /Invalid event at line 1/],
    ['an unknown kind', jsonl([{ ...ev(1, 'launch', null), kind: 'explode' }]), /Invalid event at line 1/],
    ['a timestamp without a zone', jsonl([{ ...ev(1, 'launch', null), at: '2026-12-01T00:00:00' }]), /Invalid event at line 1/],
    ['a path-like branch', jsonl([ev(1, 'launch', null, '../main')]), /Invalid event at line 1/],
    ['array data', jsonl([{ ...ev(1, 'launch', null), data: [] }]), /Invalid event at line 1/],
    ['a non-finite number', `${JSON.stringify(ev(1, 'launch', null)).replace('"data":{}', '"data":{"n":1e999}')}\n`, /Invalid event data at line 1/],
    ['data nested too deep', jsonl([ev(1, 'launch', null, 'main', { a: { b: { c: { d: { e: { f: { g: { h: 1 } } } } } } } })]), /Invalid event data at line 1/],
    ['an oversized line', jsonl([ev(1, 'launch', null, 'main', { s: 'x'.repeat(33 * 1024) })]), /Oversized event at line 1/],
    ['another job\'s record', jsonl([{ ...ev(1, 'launch', null), job: 'RQ-OTHER' }]), /Foreign job event at line 1/],
    ['a parent that comes later', jsonl([ev(1, 'launch', 'e2'), ev(2, 'note', 'e1')]), /Dangling parent at line 1/],
    ['a head with no target', jsonl([ev(1, 'launch', null), ev(2, 'head', 'e1', 'main', { event: 'e9' })]), /targets an unknown event/],
    ['a head pointing at a head', jsonl([ev(1, 'launch', null), ev(2, 'head', 'e1', 'main', { event: 'e1' }), ev(3, 'head', 'e2', 'main', { event: 'e2' })]), /targets a head record/],
    ['a head with a bad branch', jsonl([ev(1, 'launch', null), ev(2, 'head', 'e1', 'main', { event: 'e1', branch: 'a/b' })]), /Invalid head branch at line 2/],
  ])('rejects %s as invalid-log', async (_name, text, message) => {
    const error = await rejection(text);
    expect(error.code).toBe('invalid-log');
    expect(error.message).toMatch(message);
  });
});

describe('head, branches, path and replay', () => {
  // main: e1 launch -> e2 checkpoint -> e3 finish; e4 forks back to e2 as `retry`;
  // retry: e5 checkpoint -> e6 finish -> e7 publish.
  const forked = [
    ev(1, 'launch', null),
    ev(2, 'checkpoint', 'e1', 'main', { ref: 'cp-a', source: 'git' }),
    ev(3, 'finish', 'e2', 'main', { status: 'failed' }),
    ev(4, 'head', 'e3', 'main', { event: 'e2', branch: 'retry' }),
    ev(5, 'checkpoint', 'e2', 'retry', { ref: 'cp-b' }),
    ev(6, 'finish', 'e5', 'retry', { status: 'ok' }),
    ev(7, 'publish', 'e6', 'retry', { pr: 7 }),
  ];
  const now = () => new Date('2026-12-02T00:00:00Z');

  it('an empty log has no head and replays as empty', () => {
    expect(runHead([])).toEqual({ id: null, branch: 'main' });
    expect(runPath([])).toEqual([]);
    expect(runBranches([])).toEqual([]);
    expect(replayRunState(JOB, { events: [], deferred: false }, { now })).toMatchObject({
      schema: 'run.state.v1', generatedAt: '2026-12-02T00:00:00.000Z', job: JOB, head: null, path: [],
      phase: 'empty', checkpoint: null, finish: null, publish: null, branches: [], deferred: false,
      counts: Object.fromEntries(RUN_EVENT_KINDS.map(k => [k, 0])),
    });
  });

  it('a head record moves the pointer and relabels the working branch', () => {
    expect(runHead(forked.slice(0, 4))).toEqual({ id: 'e2', branch: 'retry' });
    expect(runHead(forked)).toEqual({ id: 'e7', branch: 'retry' });
  });

  it('the path follows parents from the head, so the abandoned finish drops out', () => {
    expect(runPath(forked)).toEqual(['e1', 'e2', 'e5', 'e6', 'e7']);
    expect(runPath(forked, 'e3')).toEqual(['e1', 'e2', 'e3']);
    expect(() => runPath(forked, 'e99')).toThrow(expect.objectContaining({ code: 'unknown-event' }));
  });

  it('replay reports phase, counts, the latest checkpoint and outcome along the path', () => {
    const state = replayRunState(JOB, { events: forked, deferred: true }, { now });
    expect(state).toMatchObject({
      head: { id: 'e7', seq: 7, branch: 'retry' },
      path: ['e1', 'e2', 'e5', 'e6', 'e7'],
      phase: 'published',
      checkpoint: { eventId: 'e5', ref: 'cp-b', source: null, at: forked[4]!.at },
      finish: { status: 'ok' },
      publish: { pr: 7 },
      deferred: true,
    });
    expect(state.counts).toMatchObject({ launch: 1, checkpoint: 2, finish: 1, publish: 1, head: 0 });
    expect(state.branches.map(b => b.name)).toEqual(['main', 'retry']);
  });

  it('replay --at reads one point in history on its own branch', () => {
    expect(replayRunState(JOB, { events: forked, deferred: false }, { at: 'e3', now })).toMatchObject({
      head: { id: 'e3', branch: 'main' }, phase: 'finished', finish: { status: 'failed' },
      checkpoint: { eventId: 'e2', ref: 'cp-a', source: 'git' }, publish: null,
    });
    expect(replayRunState(JOB, { events: forked.slice(0, 1), deferred: false }, { now }).phase).toBe('running');
    expect(() => replayRunState(JOB, { events: forked, deferred: false }, { at: 'e42', now }))
      .toThrow(expect.objectContaining({ code: 'unknown-event' }));
  });

  it('a log on disk round-trips through read and replay', async () => {
    await writeLog(jsonl(forked));
    const state = replayRunState(JOB, await read(), { now });
    expect(state.phase).toBe('published');
    expect(state.path).toEqual(['e1', 'e2', 'e5', 'e6', 'e7']);
  });
});
