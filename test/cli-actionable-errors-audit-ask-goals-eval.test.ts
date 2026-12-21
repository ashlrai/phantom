import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parsePositiveInt } from '../src/cli/args.js';
import { cmdAudit } from '../src/cli/audit.js';
import { cmdAsk } from '../src/cli/ask.js';
import { cmdFailures } from '../src/cli/failures.js';
import { cmdGoals } from '../src/cli/goals.js';
import { cmdInvent } from '../src/cli/invent.js';
import { cmdSweBench } from '../src/cli/eval-swe-bench.js';

// Every message names what happened and the exact `phm` command or flag that
// fixes it, and never leaks internal milestone ids or stack frames.
let out = '';
const dirs: string[] = [];
const scratch = (): string => { const d = mkdtempSync(join(tmpdir(), 'phm-errmsg-')); dirs.push(d); return d; };

beforeEach(() => {
  out = '';
  const sink = (chunk: unknown): boolean => { out += String(chunk); return true; };
  vi.spyOn(process.stderr, 'write').mockImplementation(sink as never);
  vi.spyOn(process.stdout, 'write').mockImplementation(sink as never);
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { out += a.join(' ') + '\n'; });
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { out += a.join(' ') + '\n'; });
});
afterEach(() => { vi.restoreAllMocks(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const noInternals = (): void => {
  expect(out).not.toMatch(/M21|M25|not yet built|src\/core|\n\s+at /);
};

describe('shared integer flag validation', () => {
  it('shows the accepted shape with an example', () => {
    expect(parsePositiveInt('limit', 'abc')).toEqual({
      error: '--limit requires a positive integer, got: abc (pass a whole number above 0, e.g. --limit 5)',
    });
    expect(parsePositiveInt('limit', undefined)).toMatchObject({ error: expect.stringContaining('got: (missing) (pass a whole number') });
  });
});

describe('phm audit argument errors', () => {
  it.each([
    [['--limit', 'zero'], 'phm audit --limit 20'],
    [['--since', 'yesterday'], 'phm audit --since 2026-12-01'],
    [['--bogus'], 'phm audit --help'],
  ])('%j names the fix', async (args, fix) => {
    expect(await cmdAudit(args)).toBe(2);
    expect(out).toContain(fix);
    noInternals();
  });
});

describe('phm ask refusals', () => {
  it('tells an unenrolled repo how to enroll with the phm spelling', async () => {
    expect(await cmdAsk(['what is this', '--repo', scratch()])).toBe(1);
    expect(out).toContain('not enrolled');
    expect(out).toContain('`phm enroll add <path>`');
    expect(out).not.toContain('ashlr enroll');
  });
});

describe('phm failures', () => {
  it('says how to get to a checkout when the library is missing', async () => {
    expect(await cmdFailures(['scan'], { root: scratch() })).toBe(2);
    expect(out).toContain('cd <your-phantom-checkout>');
    expect(out).toContain('phm failures scan');
    expect(out).not.toContain('run from a Phantom checkout');
  });
});

describe('phm eval swe-bench missing files', () => {
  it('names the flag that fixes a missing dataset', async () => {
    expect(await cmdSweBench(['--dataset', join(scratch(), 'nope.jsonl')])).toBe(1);
    expect(out).toContain('dataset not found');
    expect(out).toContain('--fixtures');
  });
  it('names the flag that fixes a missing baseline', async () => {
    expect(await cmdSweBench(['--fixtures', '--baseline', join(scratch(), 'nope.json')])).toBe(1);
    expect(out).toContain('baseline not found');
    expect(out).toContain('--baseline <report.json>');
  });
});

describe('phm invent missing repo', () => {
  it('points at enrolled repos', async () => {
    expect(await cmdInvent([join(scratch(), 'missing-dir')])).toBe(1);
    expect(out).toContain('repo not found');
    expect(out).toContain('`phm enroll list`');
  });
});

describe('phm goals milestone not found', () => {
  it.each([['pause', 'ghost', 'm1'], ['skip', 'ghost', 'm1']])('%s lists goals', async (sub, id, ms) => {
    expect(await cmdGoals([sub!, id!, ms!])).toBe(1);
    expect(out).toContain('goal or milestone not found');
    expect(out).toContain('`phm goals list`');
  });
});
