import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cmdBusLog, BUS_LOG_USAGE } from '../src/cli/bus-log.js';

let dir: string;
let file: string;
let out: string[];
let err: string[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bus-log-argv-'));
  file = join(dir, 'q', 'agent-bus.jsonl');
  process.env.PHM_BUS_FILE = file;
  out = [];
  err = [];
  vi.spyOn(console, 'log').mockImplementation((m?: unknown) => { out.push(String(m)); });
  vi.spyOn(console, 'error').mockImplementation((m?: unknown) => { err.push(String(m)); });
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.PHM_BUS_FILE;
  rmSync(dir, { recursive: true, force: true });
});

const snapshot = () => existsSync(file) ? { text: readFileSync(file, 'utf8'), mtimeMs: statSync(file).mtimeMs } : null;
const expectUnchanged = (before: { text: string; mtimeMs: number } | null) => expect(snapshot()).toEqual(before);

describe('cmdBusLog argv contract regressions (1215s6)', () => {
  it('preserves successful post/tail/ack/help behavior including --name=value and mailbox-vs-log routing contract', async () => {
    let stdinReads = 0;
    expect(await cmdBusLog(['post', '--from=a', '--to=b', '--body=inline'])).toBe(0);
    expect(await cmdBusLog(['post', '--from', 'a', '--to', 'b', '--kind=result', '--ref=R1', '--body', '-'], {
      readStdin: () => { stdinReads += 1; return 'from-stdin'; },
    })).toBe(0);

    out.length = 0;
    expect(await cmdBusLog(['tail', '--to=b', '--json', '--limit=2'])).toBe(0);
    const tailRows = out.map((line) => JSON.parse(line));
    expect(tailRows).toHaveLength(2);
    expect(tailRows[0]).toMatchObject({ body: 'inline', kind: 'msg' });
    expect(tailRows[1]).toMatchObject({ body: 'from-stdin', kind: 'result', ref: 'R1' });

    out.length = 0;
    expect(await cmdBusLog(['ack', tailRows[0].id, '--by=b', '--json'])).toBe(0);
    expect(JSON.parse(out[0]!)).toMatchObject({ kind: 'ack', ref: tailRows[0].id, from: 'b' });

    out.length = 0;
    expect(await cmdBusLog(['tail', '--to', 'b', '--pending', '--json'])).toBe(0);
    expect(out.map((line) => JSON.parse(line).body)).toEqual(['from-stdin']);

    out.length = 0;
    expect(await cmdBusLog(['tail', '--help'])).toBe(0);
    expect(out).toEqual([BUS_LOG_USAGE]);
    expect(stdinReads).toBe(1);
  });

  it('rejects unknown verb before store resolution or stdin reads', async () => {
    let stdinReads = 0;
    let fileResolutions = 0;
    const before = snapshot();

    expect(await cmdBusLog(['bogus', '--from', 'a', '--to', 'b', '--body', '-'], {
      resolveFile: () => { fileResolutions += 1; return file; },
      readStdin: () => { stdinReads += 1; return 'unexpected'; },
    })).toBe(2);
    expect(err[0]).toContain('Unknown verb bogus.');
    expect(err[1]).toBe(BUS_LOG_USAGE);
    expect(stdinReads).toBe(0);
    expect(fileResolutions).toBe(0);
    expectUnchanged(before);
  });

  it('rejects unsupported flag combinations and ignored post/tail positionals without touching the log', async () => {
    expect(await cmdBusLog(['post', '--from', 'a', '--to', 'b', '--body', 'ok'])).toBe(0);
    const before = snapshot();

    err.length = 0;
    expect(await cmdBusLog(['post', '--from', 'a', '--to', 'b', '--body', 'x', '--pending'])).toBe(2);
    expect(err[0]).toContain('--pending is not supported with post.');
    expectUnchanged(before);

    err.length = 0;
    expect(await cmdBusLog(['post', '--from', 'a', '--to', 'b', '--body', 'x', 'extra'])).toBe(2);
    expect(err[0]).toContain('Unexpected argument extra.');
    expectUnchanged(before);

    err.length = 0;
    expect(await cmdBusLog(['tail', 'extra'])).toBe(2);
    expect(err[0]).toContain('Unexpected argument extra.');
    expectUnchanged(before);

    err.length = 0;
    expect(await cmdBusLog(['ack', 'id1', '--by', 'b', '--limit', '1'])).toBe(2);
    expect(err[0]).toContain('--limit is not supported with ack.');
    expectUnchanged(before);
  });

  it('rejects missing flag values before durable reads or writes', async () => {
    let stdinReads = 0;
    let fileResolutions = 0;
    const before = snapshot();

    expect(await cmdBusLog(['post', '--from', 'a', '--to', 'b', '--body'], {
      resolveFile: () => { fileResolutions += 1; return file; },
      readStdin: () => { stdinReads += 1; return 'unexpected'; },
    })).toBe(2);
    expect(err[0]).toContain('--body needs a value.');
    expect(stdinReads).toBe(0);
    expect(fileResolutions).toBe(0);
    expectUnchanged(before);

    err.length = 0;
    expect(await cmdBusLog(['tail', '--limit'], {
      resolveFile: () => { fileResolutions += 1; return file; },
    })).toBe(2);
    expect(err[0]).toContain('--limit needs a value.');
    expect(fileResolutions).toBe(0);
    expectUnchanged(before);

    err.length = 0;
    expect(await cmdBusLog(['ack', 'id1', '--by'], {
      resolveFile: () => { fileResolutions += 1; return file; },
    })).toBe(2);
    expect(err[0]).toContain('--by needs a value.');
    expect(fileResolutions).toBe(0);
    expectUnchanged(before);
  });

  it('rejects unsafe integer limits and never creates the bus file', async () => {
    let fileResolutions = 0;
    const before = snapshot();

    expect(await cmdBusLog(['tail', '--limit', '9007199254740992'], {
      resolveFile: () => { fileResolutions += 1; return file; },
    })).toBe(2);
    expect(err[0]).toContain('--limit takes a safe positive integer.');
    expect(fileResolutions).toBe(0);
    expectUnchanged(before);
    expect(existsSync(file)).toBe(false);
  });

  it('does not read stdin when validation fails before body consumption', async () => {
    let stdinReads = 0;
    let fileResolutions = 0;
    const before = snapshot();

    expect(await cmdBusLog(['post', '--from', 'a', '--to', 'b', '--body', '-', '--pending'], {
      resolveFile: () => { fileResolutions += 1; return file; },
      readStdin: () => { stdinReads += 1; return 'unexpected'; },
    })).toBe(2);
    expect(err[0]).toContain('--pending is not supported with post.');
    expect(stdinReads).toBe(0);
    expect(fileResolutions).toBe(0);
    expectUnchanged(before);
  });

  it.each([
    [['post', '--to', 'b', '--body', '-'], '--from'],
    [['post', '--from', 'a', '--body', '-'], '--to'],
    [['ack', 'id1', '--by='], '--by'],
  ] as const)('validates missing routing fields before I/O for %j', async (args, missing) => {
    const readStdin = vi.fn(() => 'unexpected');
    const resolveFile = vi.fn(() => file);
    expect(await cmdBusLog([...args], { readStdin, resolveFile })).toBe(2);
    expect(err[0]).toBe(`${missing} is required.`);
    expect(readStdin).not.toHaveBeenCalled();
    expect(resolveFile).not.toHaveBeenCalled();
  });
});
