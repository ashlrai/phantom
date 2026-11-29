/**
 * `--task-file <path>` on `phm node enqueue` and `phm node task-digest` reads
 * the embedded task text from a file instead of argv — the form a multi-line
 * prompt wants. The CLI layer rewrites it to the `--task-part` chunks the fleet
 * parser already accepts, so the required `--task-sha256` digest contract, the
 * store and the pool wire are untouched: the file content is the same joined
 * text `--task-part` would have carried, and a digest printed for `--task-part`
 * matches one printed for `--task-file` on the same text.
 */
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NodesState, NodesStore } from '../src/core/drive/nodes/index.js';
import { emptyState } from '../src/core/drive/nodes/state.js';
import { NODE_TASK_LIMIT, nodeTaskDigest } from '../src/core/drive/nodes/task.js';
import { resolveNodeTaskFileArgs } from '../src/cli/node-task-file.js';
import { cmdNodeTaskDigest } from '../src/cli/node-task-digest.js';
import { cmdNodeFleet } from '../src/cli/node-fleet.js';

class MemoryStore implements NodesStore {
  state = emptyState();
  transaction<T>(fn: (state: NodesState) => T): T {
    const draft = structuredClone(this.state);
    const result = fn(draft);
    this.state = draft;
    return structuredClone(result);
  }
}

function capture() {
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
  vi.spyOn(console, 'error').mockImplementation((line: unknown) => { lines.push(String(line)); });
  return lines;
}
const lastJson = (lines: string[]) => JSON.parse(lines.at(-1)!);
afterEach(() => vi.restoreAllMocks());

const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

async function taskFile(content: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'phm-task-file-'));
  const path = join(dir, 'task.txt');
  await writeFile(path, content, 'utf8');
  return path;
}

describe('resolveNodeTaskFileArgs', () => {
  it('passes argv through untouched when no --task-file is present', async () => {
    const args = ['--job', 'j', '--task-part', 'hi', '--task-sha256', 'sha256:x'];
    expect(await resolveNodeTaskFileArgs(args)).toEqual({ args });
  });

  it('rewrites --task-file to --task-part chunks carrying the file text', async () => {
    const path = await taskFile('line one\nline two');
    const resolved = await resolveNodeTaskFileArgs(['--job', 'j', '--task-file', path, '--json']);
    expect(resolved).toEqual({ args: ['--job', 'j', '--json', '--task-part=line one\nline two'] });
  });

  it('splits a file past the per-part ceiling into ordered --task-part chunks', async () => {
    const text = 'a'.repeat(4000) + 'b'.repeat(4000) + 'tail';
    const path = await taskFile(text);
    const resolved = await resolveNodeTaskFileArgs(['--task-file=' + path]);
    expect(resolved).toEqual({ args: [
      `--task-part=${'a'.repeat(4000)}`, `--task-part=${'b'.repeat(4000)}`, '--task-part=tail'] });
  });

  it('refuses --task-file combined with --task-part, a repeated --task-file, a missing path and an empty file', async () => {
    const path = await taskFile('do the thing');
    for (const args of [
      ['--task-file', path, '--task-part', 'x'],
      ['--task-part=x', '--task-file', path],
      ['--task-file', path, '--task-file', path],
      ['--task-file'],
      ['--task-file', '--json'],
      ['--task-file='],
      ['--task-file', await taskFile('')],
      ['--task-file', join(tmpdir(), 'phm-task-file-does-not-exist.txt')],
    ]) {
      const resolved = await resolveNodeTaskFileArgs(args);
      expect(resolved, args.join(' ')).toHaveProperty('error');
    }
  });

  it('refuses a file larger than the embedded-task limit before reading it', async () => {
    const path = await taskFile('x'.repeat(NODE_TASK_LIMIT + 1));
    expect(await resolveNodeTaskFileArgs(['--task-file', path])).toHaveProperty('error');
  });
});

describe('phm node task-digest --task-file', () => {
  it('prints the same digest --task-part prints for the same text', async () => {
    const lines = capture();
    const path = await taskFile('Summarize the README.\nSecond line.');
    expect(await cmdNodeTaskDigest(['--task-file', path])).toBe(0);
    expect(lines).toEqual([`sha256:${sha('Summarize the README.\nSecond line.')}`]);
  });

  it('reports a bad --task-file as a usage error without echoing content', async () => {
    const lines = capture();
    expect(await cmdNodeTaskDigest(['--task-file', join(tmpdir(), 'missing-task.txt'), '--json'])).toBe(2);
    expect(lastJson(lines)).toMatchObject({ command: 'task-digest', error: { code: 'usage' } });
  });
});

describe('phm node enqueue --task-file', () => {
  it('enqueues a codex-file job whose stored task is the file text', async () => {
    const lines = capture();
    const store = new MemoryStore();
    const text = 'Review this diff:\n- src/a.ts\n+ src/b.ts';
    const path = await taskFile(text);
    const digest = nodeTaskDigest(text)!;
    expect(await cmdNodeFleet('enqueue', ['--job', 'tf-1', '--owner', 'acme', '--pack', 'codex-file',
      '--task-file', path, '--task-sha256', digest, '--json'], { store })).toBe(0);
    expect(lastJson(lines)).toMatchObject({ command: 'enqueue', jobId: 'tf-1', enqueued: true });
    const job = store.state.jobs.find(j => j.id === 'tf-1');
    expect(job?.task).toEqual({ text, sha256: sha(text) });
  });

  it('still requires --task-sha256 for --task-file, matching --task-part', async () => {
    const lines = capture();
    const path = await taskFile('do the thing');
    const store = new MemoryStore();
    expect(await cmdNodeFleet('enqueue', ['--job', 'tf-2', '--owner', 'acme', '--pack', 'codex-file',
      '--task-file', path, '--json'], { store })).toBe(2);
    expect(lastJson(lines)).toMatchObject({ command: 'enqueue', error: { code: 'missing-flag' } });
    expect(store.state.jobs).toEqual([]);
  });

  it('refuses --task-file on a verb that does not take it', async () => {
    const lines = capture();
    const store = new MemoryStore();
    const path = await taskFile('x');
    expect(await cmdNodeFleet('status', ['--owner', 'acme', '--task-file', path, '--json'], { store })).toBe(2);
    expect(lastJson(lines)).toMatchObject({ command: 'status', error: { code: 'unknown-flag' } });
  });
});
