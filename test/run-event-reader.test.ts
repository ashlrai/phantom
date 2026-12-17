/**
 * Run event log reader (`phm fleet run-events`): the public contract of the
 * read side. A log is trusted only when every line validates, a torn tail is
 * deferred instead of failing, and replay follows parents back from the
 * head. Errors carry a stable code and the file's own line number.
 */
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  isRunEventJobId, readRunEventLog, replayRunState, runBranches, runEventLogPath, runHead, runPath,
  RunEventLogError, type RunEvent,
} from '../src/core/events/run-event-reader.js';

const JOB = 'job-1';
const ev = (seq: number, kind: string, parent: string | null, branch = 'main', data: Record<string, unknown> = {}) =>
  ({ schema: 'run.event.v1', seq, id: `e${seq}`, job: JOB, at: '2026-11-05T00:00:00Z', branch, parent, kind, data });
const lines = (...rows: unknown[]) => rows.map(r => JSON.stringify(r)).join('\n') + '\n';

let dir = '';
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'run-event-reader-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const write = (text: string) => writeFile(join(dir, `${JOB}.events.jsonl`), text);
const read = () => readRunEventLog(JOB, { runsDir: dir });
const failure = async (): Promise<{ code: string; message: string }> => {
  try { await read(); } catch (error) {
    expect(error).toBeInstanceOf(RunEventLogError);
    return { code: (error as RunEventLogError).code, message: (error as Error).message };
  }
  throw new Error('expected the read to fail');
};

describe('job ids and paths', () => {
  it('accepts plain job ids and refuses traversal, separators and newlines', () => {
    expect(isRunEventJobId('RQ-LF-TESTGAP-1.2_x')).toBe(true);
    for (const bad of ['', '../x', 'a/b', '.hidden', '-flag', 'a\nb', 'x'.repeat(81)]) {
      expect(isRunEventJobId(bad)).toBe(false);
    }
  });

  it('builds the log path only under an absolute runs dir', () => {
    expect(runEventLogPath(JOB, '/runs')).toBe(join('/runs', `${JOB}.events.jsonl`));
    expect(() => runEventLogPath('../x', '/runs')).toThrow(expect.objectContaining({ code: 'invalid-job' }));
    expect(() => runEventLogPath(JOB, 'relative')).toThrow(expect.objectContaining({ code: 'invalid-runs-dir' }));
  });
});

describe('readRunEventLog', () => {
  it('treats a missing log as an empty run', async () => {
    expect(await read()).toEqual({ events: [], deferred: false });
  });

  it('defers a torn final line and keeps every complete event', async () => {
    await write(lines(ev(1, 'launch', null)) + '{"schema":"run.ev');
    expect(await read()).toEqual({ events: [ev(1, 'launch', null)], deferred: true });
  });

  it('tolerates blank lines and reports errors at the real line number', async () => {
    await write(`\n${JSON.stringify(ev(1, 'launch', null))}\n\n${JSON.stringify(ev(2, 'note', 'e9'))}\n`);
    expect(await failure()).toEqual({ code: 'invalid-log', message: 'Dangling parent at line 4' });
    await write(`\n${JSON.stringify(ev(1, 'launch', null))}\n\n${JSON.stringify(ev(2, 'note', 'e1'))}\n`);
    expect((await read()).events.map(e => e.id)).toEqual(['e1', 'e2']);
  });

  it.each([
    ['malformed JSON', 'not json\n', 'Malformed event at line 1'],
    ['a wrong schema', lines({ ...ev(1, 'launch', null), schema: 'run.event.v0' }), 'Invalid event at line 1'],
    ['a sequence gap', lines(ev(1, 'launch', null), ev(3, 'note', 'e1')), 'Invalid event at line 2'],
    ['an unknown kind', lines(ev(1, 'explode', null)), 'Invalid event at line 1'],
    ['an invalid timestamp', lines({ ...ev(1, 'launch', null), at: '2026-13-45T00:00:00Z' }), 'Invalid event at line 1'],
    ['a bad branch name', lines(ev(1, 'launch', null, '../main')), 'Invalid event at line 1'],
    ['another job\'s event', lines({ ...ev(1, 'launch', null), job: 'job-2' }), 'Foreign job event at line 1'],
    ['a dangling parent', lines(ev(1, 'launch', 'e2')), 'Dangling parent at line 1'],
    ['non-finite data', lines(ev(1, 'launch', null)).replace('"data":{}', '"data":{"n":1e999}'), 'Invalid event data at line 1'],
    ['oversized data strings', lines(ev(1, 'note', null, 'main', { s: 'x'.repeat(5000) })), 'Invalid event data at line 1'],
    ['a head at an unknown event', lines(ev(1, 'launch', null), ev(2, 'head', 'e1', 'main', { event: 'e9' })),
      'Head record at line 2 targets an unknown event'],
    ['a head at a head', lines(ev(1, 'launch', null), ev(2, 'head', 'e1', 'main', { event: 'e1' }), ev(3, 'head', 'e2', 'main', { event: 'e2' })),
      'Head record at line 3 targets a head record'],
    ['a head with a bad branch', lines(ev(1, 'launch', null), ev(2, 'head', 'e1', 'main', { event: 'e1', branch: 'a b' })),
      'Invalid head branch at line 2'],
  ])('refuses %s with a line-numbered invalid-log error', async (_name, text, message) => {
    await write(text);
    expect(await failure()).toEqual({ code: 'invalid-log', message });
  });

  it('refuses an oversized line', async () => {
    // Each string is under the 4 KB data cap; together they pass the 32 KB line cap.
    const data = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`k${i}`, 'x'.repeat(4000)]));
    await write(lines(ev(1, 'note', null, 'main', data)));
    expect(await failure()).toEqual({ code: 'invalid-log', message: 'Oversized event at line 1' });
  });

  // Symlinks and FIFOs are POSIX-only fixtures; Windows has no mkfifo.
  it('refuses a symlinked log', async () => {
    if (process.platform === 'win32') return;
    await writeFile(join(dir, 'real.jsonl'), lines(ev(1, 'launch', null)));
    await symlink(join(dir, 'real.jsonl'), join(dir, `${JOB}.events.jsonl`));
    expect(await failure()).toMatchObject({ code: 'unsafe-log' });
  });

  it('refuses a FIFO at the log path instead of hanging', async () => {
    if (process.platform === 'win32') return;
    execFileSync('mkfifo', [join(dir, `${JOB}.events.jsonl`)]);
    expect(await failure()).toMatchObject({ code: 'unsafe-log' });
  }, 5_000);
});

describe('head, branches and replay', () => {
  // main: e1 launch -> e2 checkpoint -> e3 finish; e4 forks a `side` branch at e1;
  // e5 is a note on side; e6 moves the head back to main's finish.
  const tree = [
    ev(1, 'launch', null), ev(2, 'checkpoint', 'e1', 'main', { ref: 'cp-1', source: 'git' }),
    ev(3, 'finish', 'e2', 'main', { status: 'ok' }), ev(4, 'head', 'e3', 'main', { event: 'e1', branch: 'side' }),
    ev(5, 'note', 'e1', 'side'), ev(6, 'head', 'e5', 'side', { event: 'e3' }),
  ] as RunEvent[];

  it('reports an empty run on the main branch', () => {
    expect(runHead([])).toEqual({ id: null, branch: 'main' });
    expect(runPath([])).toEqual([]);
    expect(replayRunState(JOB, { events: [], deferred: false }, { now: () => new Date(0) })).toMatchObject({
      schema: 'run.state.v1', generatedAt: '1970-01-01T00:00:00.000Z', head: null, phase: 'empty', path: [], checkpoint: null,
    });
  });

  it('follows head records: a fork relabels the branch, and the head ends where the last record points', () => {
    expect(runHead(tree.slice(0, 4))).toEqual({ id: 'e1', branch: 'side' });
    expect(runHead(tree.slice(0, 5))).toEqual({ id: 'e5', branch: 'side' });
    expect(runHead(tree)).toEqual({ id: 'e3', branch: 'main' });
  });

  it('walks the parent chain from the head or from --at', () => {
    expect(runPath(tree)).toEqual(['e1', 'e2', 'e3']);
    expect(runPath(tree, 'e5')).toEqual(['e1', 'e5']);
    expect(() => runPath(tree, 'e99')).toThrow(expect.objectContaining({ code: 'unknown-event' }));
  });

  it('lists every branch with its tip and own event count', () => {
    expect(runBranches(tree)).toEqual([{ name: 'main', tip: 'e4', depth: 4 }, { name: 'side', tip: 'e6', depth: 2 }]);
  });

  it('replays only the events on the path: phase, counts, checkpoint and finish', () => {
    const state = replayRunState(JOB, { events: tree, deferred: false });
    expect(state).toMatchObject({
      head: { id: 'e3', seq: 3, branch: 'main' }, path: ['e1', 'e2', 'e3'], phase: 'finished',
      checkpoint: { eventId: 'e2', ref: 'cp-1', source: 'git' }, finish: { status: 'ok' }, publish: null,
    });
    expect(state.counts).toMatchObject({ launch: 1, checkpoint: 1, finish: 1, note: 0, head: 0 });
    const side = replayRunState(JOB, { events: tree, deferred: true }, { at: 'e5' });
    expect(side).toMatchObject({ head: { id: 'e5', branch: 'side' }, phase: 'running', checkpoint: null, finish: null, deferred: true });
  });

  it('marks a published run and ignores checkpoints without a ref', () => {
    const events = [ev(1, 'launch', null), ev(2, 'checkpoint', 'e1', 'main', { ref: '' }),
      ev(3, 'finish', 'e2'), ev(4, 'publish', 'e3', 'main', { url: 'https://example.invalid/pr/1' })] as RunEvent[];
    expect(replayRunState(JOB, { events, deferred: false })).toMatchObject({
      phase: 'published', checkpoint: null, publish: { url: 'https://example.invalid/pr/1' },
    });
  });
});
