/**
 * `phm knowledge handoff --file <handoff.json> [--json]` — the planner-to-worker
 * handoff gate. The contract pinned here is the published one: a bounded
 * validation report (at most 50 problems, `omittedProblemCount` for the rest),
 * problem details that name locations and never echo input data, and exit codes
 * 0 valid / 1 unreadable-or-invalid / 2 bad arguments.
 *
 * The underlying helpers (validateHandoff/renderHandoff) live in
 * src/core/verse/handoff.ts and are covered by verse-handoff.test.ts; this file
 * covers only the CLI boundary in src/cli/knowledge-handoff.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runKnowledgeHandoff } from '../src/cli/knowledge-handoff.js';
import { renderHandoff, type WorkerHandoff } from '../src/core/verse/handoff.js';

let dir: string;
let out: string[];
let err: string[];

const handoff = (overrides: Partial<WorkerHandoff> = {}): WorkerHandoff => ({
  id: 'w1',
  task: 'make applyDiscount treat pct as a percentage',
  files: [{ path: 'src/cart.js', lines: { from: 6, to: 8 }, why: 'the function' }],
  constraints: [{ rule: 'Keep the signature', reason: 'two external callers' }],
  check: 'applyDiscount(100, 10) returns 90',
  ...overrides,
});

const put = (value: unknown, name = 'handoff.json'): string => {
  const path = join(dir, name);
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
  return path;
};

const run = (args: string[]) => runKnowledgeHandoff(args);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'knowledge-handoff-'));
  out = [];
  err = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { out.push(String(chunk)); return true; });
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => { err.push(String(chunk)); return true; });
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => { out.push(String(line)); });
  vi.spyOn(console, 'error').mockImplementation((line: unknown) => { err.push(String(line)); });
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const stdout = () => out.join('');
const stderr = () => err.join('');

describe('phm knowledge handoff — argument contract', () => {
  it('prints usage and exits 0 on --help', async () => {
    expect(await run(['--help'])).toBe(0);
    expect(stdout()).toContain('phm knowledge handoff --file');
  });

  it('refuses a missing --file with exit 2', async () => {
    expect(await run([])).toBe(2);
    expect(stderr()).toContain('error: --file is required');
  });

  it('refuses an unexpected argument with exit 2', async () => {
    expect(await run(['--file', put(handoff()), '--bogus'])).toBe(2);
    expect(stderr()).toContain('error: Unexpected argument or flag: --bogus');
  });

  it('refuses --file without a value, with a flag-like value, and a second --file', async () => {
    expect(await run(['--file'])).toBe(2);
    expect(await run(['--file', '--json'])).toBe(2);
    const path = put(handoff());
    expect(await run(['--file', path, '--file', path])).toBe(2);
  });

  it('refuses a duplicated --json switch', async () => {
    expect(await run(['--file', put(handoff()), '--json', '--json'])).toBe(2);
  });
});

describe('phm knowledge handoff — validation contract', () => {
  it('renders the worker prompt in text mode and exits 0 for a valid handoff', async () => {
    const input = handoff({ findings: ['first note'] });
    expect(await run(['--file', put(input)])).toBe(0);
    // Text mode prints exactly the rendered prompt the worker would receive.
    expect(stdout()).toBe(renderHandoff(input) + '\n');
    expect(stdout()).toContain('## Task');
    expect(stdout()).toContain('## Found along the way');
    expect(stderr()).toBe('');
  });

  it('emits the versioned success envelope in --json mode', async () => {
    const input = handoff();
    expect(await run(['--file', put(input), '--json'])).toBe(0);
    const report = JSON.parse(stdout()) as Record<string, unknown>;
    expect(report).toMatchObject({ v: 1, valid: true });
    expect(report.prompt).toBe(renderHandoff(input));
    expect(report.renderedChars).toBe(renderHandoff(input).length);
    expect(typeof report.estimatedTokens).toBe('number');
  });

  it('reports an unreadable file as a problem, exit 1', async () => {
    expect(await run(['--file', join(dir, 'missing.json'), '--json'])).toBe(1);
    const report = JSON.parse(stdout()) as { v: number; valid: boolean; problems: { field: string; detail: string }[] };
    expect(report.valid).toBe(false);
    expect(report.problems).toHaveLength(1);
    expect(report.problems[0]!.field).toBe('file');
    expect(report.problems[0]!.detail).toMatch(/^unreadable/);
  });

  it('reports non-JSON input as a problem without echoing it', async () => {
    const sentinel = 'not-json-0xDEADBEEF';
    expect(await run(['--file', put(`{${sentinel}`), '--json'])).toBe(1);
    const report = JSON.parse(stdout()) as { problems: { field: string; detail: string }[] };
    expect(report.problems).toEqual([{ field: 'handoff', detail: 'must be valid JSON' }]);
    expect(stdout() + stderr()).not.toContain(sentinel);
  });

  it('reports shape problems by location, never echoing input values', async () => {
    const sentinel = 'sentinel-9f3d-value';
    const bad = { id: sentinel, task: 12, check: 'x', files: 'nope', constraints: 'nope', extra: 'k' };
    expect(await run(['--file', put(bad), '--json'])).toBe(1);
    const report = JSON.parse(stdout()) as { valid: boolean; problems: { field: string; detail: string }[] };
    expect(report.valid).toBe(false);
    const fields = report.problems.map((p) => p.field);
    expect(fields).toContain('handoff');
    expect(fields).toContain('task');
    expect(fields).toContain('files');
    expect(fields).toContain('constraints');
    // Problems name where the defect is — the offending value stays unread.
    expect(stdout() + stderr()).not.toContain(sentinel);
    expect(stdout() + stderr()).not.toContain('extra');
  });

  it('passes shape but fails semantic validation: blank task, empty files, reason-less constraint', async () => {
    const bad = handoff({ task: '  ', files: [], constraints: [{ rule: 'no globals', reason: '' }] });
    expect(await run(['--file', put(bad), '--json'])).toBe(1);
    const report = JSON.parse(stdout()) as { problems: { field: string }[] };
    const fields = report.problems.map((p) => p.field);
    expect(fields).toContain('task');
    expect(fields).toContain('files');
    expect(fields).toContain('constraints[0].reason');
  });

  it('bounds emitted problems at 50 and counts the remainder', async () => {
    // 60 shape-invalid file refs produce 60 problems; the report stays bounded.
    const bad = { id: 'w', task: 't', check: 'c', files: Array.from({ length: 60 }, () => 7), constraints: [] };
    expect(await run(['--file', put(bad), '--json'])).toBe(1);
    const report = JSON.parse(stdout()) as { problems: { field: string }[]; omittedProblemCount?: number };
    expect(report.problems).toHaveLength(50);
    expect(report.omittedProblemCount).toBe(10);
    expect(report.problems[0]!.field).toBe('files[0]');
  });

  it('prints problems to stderr in text mode', async () => {
    expect(await run(['--file', put({})])).toBe(1);
    expect(stderr()).toContain('error: invalid handoff');
    expect(stderr()).toContain('id: must be a string');
    expect(stderr()).toContain('files: must be an array');
  });

  it('flags an unexpected top-level key as a shape problem', async () => {
    const bad = { ...handoff(), typoField: 1 };
    expect(await run(['--file', put(bad), '--json'])).toBe(1);
    const report = JSON.parse(stdout()) as { problems: { field: string; detail: string }[] };
    expect(report.problems).toContainEqual({ field: 'handoff', detail: 'unexpected key' });
    // The offending key name is not echoed back — locations, not data.
    expect(stdout() + stderr()).not.toContain('typoField');
  });

  it('accepts a minimal handoff: findings optional, constraints may be empty', async () => {
    expect(await run(['--file', put({ id: 'w2', task: 'do it', files: [{ path: 'src/x.ts' }], constraints: [], check: 'it works' }), '--json'])).toBe(0);
    expect(JSON.parse(stdout())).toMatchObject({ v: 1, valid: true });
  });
});
