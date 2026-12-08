import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolve } from 'node:path';
const io = vi.hoisted(() => ({ raw: '', reads: new Map<string, string>(), files: new Map<string, string>(), scanFails: false }));
vi.mock('node:fs/promises', () => ({
  readFile: vi.fn(async () => 'trusted scanner'),
  mkdir: vi.fn(async () => undefined),
  open: vi.fn(async (path: string, flags: string) => {
    if (flags === 'wx' && io.files.has(path)) throw new Error('exists');
    const content = () => io.reads.get(path) ?? io.raw;
    return { stat: async () => ({ size: content().length }), readFile: async () => content(),
      writeFile: async (s: string) => { io.files.set(path, s); }, close: async () => undefined };
  }),
}));
vi.mock('node:child_process', () => ({ execFile: vi.fn((_bin, _args, _opts, cb) => {
  queueMicrotask(() => cb(io.scanFails ? new Error('sensitive scanner diagnostic') : null));
  return { stdin: { on: vi.fn(), end: vi.fn() } };
}) }));
import { cmdTune } from '../src/cli/tune.js';
import { digest, sampleHash } from '../src/core/tune/dataset.js';
afterEach(() => { vi.restoreAllMocks(); io.files.clear(); io.reads.clear(); io.scanFails = false; io.raw = ''; });
describe('tune CLI boundaries', () => {
  it('prints help and refuses unsupported training commands', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await cmdTune(['--help'])).toBe(0); expect(log).toHaveBeenCalled();
    expect(await cmdTune(['train'])).toBe(2); expect(io.files.size).toBe(0);
  });
  it('writes only scrub-checked samples and refuses reuse', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    io.raw = Array.from({ length: 5 }, (_, i) => {
      const s = { jobId: `job-${i}`, task: `Fix case ${i}`, mergedDiff: `+return ${i};`,
        mergeSha: 'a'.repeat(40), mergedAt: `2026-01-0${i + 1}T00:00:00Z` };
      return JSON.stringify({ ...s, review: { model: 'claude', verdict: 'approve', critique: 'Fix is correct.', contentHash: sampleHash(s) } });
    }).join('\n');
    expect(await cmdTune(['prepare', 'input', 'output', 'scanner'])).toBe(0);
    expect(io.files.size).toBe(5);
    expect(await cmdTune(['prepare', 'input', 'output', 'scanner'])).toBe(1);
    io.files.clear(); io.scanFails = true;
    expect(await cmdTune(['prepare', 'input', 'output', 'scanner'])).toBe(1);
    expect(io.files.size).toBe(0); expect(JSON.stringify(err.mock.calls)).not.toContain('sensitive scanner diagnostic');
  });
  it('reports paired eligibility and rejects invalid measurements without printing input', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const baseline = Array.from({ length: 5 }, (_, i) => ({ taskId: digest(String(i)), passed: false, mergeGatePassed: true, latencyMs: 100, tokensPerSecond: 20 }));
    io.raw = JSON.stringify({ baseline, candidate: baseline.map(r => ({ ...r, passed: true })), heldoutIds: baseline.map(r => r.taskId) });
    expect(await cmdTune(['evaluate', 'report'])).toBe(0);
    expect(String(log.mock.calls[0]?.[0])).toContain('eligible-for-review');
    io.raw = '{private malformed input';
    expect(await cmdTune(['evaluate', 'report'])).toBe(1);
    expect(JSON.stringify(err.mock.calls)).not.toContain('private malformed input');
  });
  it('expands fixture-supplied tool drills to JSONL and refuses malformed fixtures', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    io.raw = JSON.stringify([
      { id: 'a', cli: 'a-cli', mcp: 'a-mcp', fixtures: [{ id: 'f1', prompt: 'private prompt', expected: 'private expected' }] },
      { id: 'b', mcp: 'b-mcp', fixtures: [{ id: 'f2', prompt: 'p2', expected: 'e2' }, { id: 'f3', prompt: 'p3', expected: 'e3' }] },
    ]);
    expect(await cmdTune(['drills', 'tools.json'])).toBe(0);
    const lines = String(log.mock.calls[0]?.[0]).trim().split('\n').map(line => JSON.parse(line));
    expect(lines).toHaveLength(3);
    expect(lines.map(drill => drill.interface)).toEqual(['cli', 'mcp', 'mcp']);
    expect(lines[0]).toMatchObject({ tool: 'a', prompt: 'private prompt', expected: 'private expected' });
    expect(JSON.stringify(lines)).not.toContain('a-cli');
    io.raw = '{"not":"an array"}';
    expect(await cmdTune(['drills', 'tools.json'])).toBe(1);
    io.raw = '[{"id":"a","cli":"x","fixtures":[{"id":"f","prompt":"p","expected":"e"},{"id":"f","prompt":"p","expected":"e"}]}]';
    expect(await cmdTune(['drills', 'tools.json'])).toBe(1);
    expect(JSON.stringify(err.mock.calls)).not.toContain('private prompt');
  });
  it('grades recorded answers against drills and reports honest counts', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    io.reads.set(resolve('drills.jsonl'), [
      { id: 'd1', tool: 'a', interface: 'cli', prompt: 'p1', expected: 'yes' },
      { id: 'd2', tool: 'b', interface: 'mcp', prompt: 'p2', expected: 'no' },
      { id: 'd3', tool: 'c', interface: 'cli', prompt: 'p3', expected: 'maybe' },
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
    io.reads.set(resolve('answers.jsonl'), [
      { id: 'd1', answer: 'yes' },
      { id: 'd2', answer: 'yes' },
      { id: 'd1', answer: 'yes' },
      { id: 'zz', answer: 'x' },
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
    expect(await cmdTune(['grade', 'drills.jsonl', 'answers.jsonl'])).toBe(0);
    const report = JSON.parse(String(log.mock.calls[0]?.[0]));
    expect(report).toMatchObject({
      schema: 'tune.drill-grade.v1', drills: 3, answered: 2, passed: 1, failed: 1,
      missing: 1, unmatchedAnswers: 1, duplicateAnswers: 1,
    });
    expect(report.verdicts).toEqual([
      { id: 'd1', result: 'pass' }, { id: 'd2', result: 'fail' }, { id: 'd3', result: 'missing' },
    ]);
  });
  it('refuses malformed drill files without echoing their contents', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    io.reads.set(resolve('drills.jsonl'), '{"id":"d1","tool":"a","interface":"cli","prompt":"p","expected":"e"}\nnot-json\n');
    io.reads.set(resolve('answers.jsonl'), '{"id":"d1","answer":"e"}\n');
    expect(await cmdTune(['grade', 'drills.jsonl', 'answers.jsonl'])).toBe(1);
    io.reads.set(resolve('drills.jsonl'), '{"id":"d1","tool":"a","interface":"cli","prompt":"p","expected":"e"}\n');
    io.reads.set(resolve('answers.jsonl'), '{"id":"d1","answer":42}\n');
    expect(await cmdTune(['grade', 'drills.jsonl', 'answers.jsonl'])).toBe(1);
    expect(log).not.toHaveBeenCalled();
    expect(JSON.stringify(err.mock.calls)).not.toContain('not-json');
  });
  it('refuses drill expansion that exceeds the grader 8 MiB ceiling and keeps emitted drills gradeable', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // Each tool expands 1,000 compact fixtures; adding the 64-byte SHA-256 id
    // plus tool/interface fields pushes the emitted JSONL over 8 MiB even while
    // the input fixture JSON stays below 8 MiB.
    const tools = Array.from({ length: 65 }, (_, t) => ({
      id: `t${t}`,
      cli: 'c',
      fixtures: Array.from({ length: 1000 }, (_, f) => ({ id: `${f}`, prompt: 'p', expected: 'e' })),
    }));
    const oversizedInput = JSON.stringify(tools);
    expect(Buffer.byteLength(oversizedInput, 'utf8')).toBeLessThan(8 * 1024 * 1024);
    io.raw = oversizedInput;
    expect(await cmdTune(['drills', 'tools.json'])).toBe(1);
    expect(log).not.toHaveBeenCalled();

    // A fixture within the shared ceiling emits JSONL that `tune grade` accepts.
    io.raw = JSON.stringify([
      { id: 't0', cli: 'c', fixtures: [{ id: 'f0', prompt: 'p0', expected: 'ok' }] },
    ]);
    expect(await cmdTune(['drills', 'tools.json'])).toBe(0);
    const emitted = String(log.mock.calls[0]?.[0]) + '\n';
    const [drill] = emitted.trim().split('\n').map(line => JSON.parse(line) as { id: string });
    io.reads.set(resolve('drills.jsonl'), emitted);
    io.reads.set(resolve('answers.jsonl'), JSON.stringify({ id: drill!.id, answer: 'ok' }) + '\n');
    log.mockClear();
    expect(await cmdTune(['grade', 'drills.jsonl', 'answers.jsonl'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({ drills: 1, passed: 1, failed: 0, missing: 0 });
  });
});
