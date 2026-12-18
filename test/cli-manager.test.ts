/**
 * `ashlr manager` — the fleet oversight scorecard command. The published
 * contract: SHADOW MODE by default (a pass records judgements and writes a
 * report but never merges or rejects), `--window 7d|30d|all`, `--limit N`
 * (positive integer), `--apply-rejects`, `--json`; exit 0 on a report, 1 on a
 * bad window/limit or a failed pass, 2 on an unknown or value-less option.
 * Derived rates print 'unknown' until a proposal lands — never a misleading
 * "0.0%".
 *
 * The judging engine lives in src/core/fleet/manager.ts and is covered by
 * m120.manager.test.ts; this file covers only the CLI wrapper in
 * src/cli/manager.ts, with runManager mocked. HOME is the vitest worker's
 * isolated home, so loadConfig bootstraps a default config.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagerReport } from '../src/core/fleet/manager.js';
import { runManager } from '../src/core/fleet/manager.js';
import { cmdManager } from '../src/cli/manager.js';

vi.mock('../src/core/fleet/manager.js', () => ({ runManager: vi.fn() }));

const manager = vi.mocked(runManager);

const report = (overrides: Partial<ManagerReport> = {}): ManagerReport => ({
  generatedAt: '2026-12-17T12:00:00.000Z',
  window: '7d',
  metrics: {
    window: '7d', proposalsCreated: 3, merged: 2, rejected: 0, pending: 5,
    withDiff: 3, emptyRate: 0, trivialRatio: 1 / 3, acceptRate: 2 / 3,
    rejectRate: 0, verifyPassRate: 1, avgDiffLines: 42, byEngine: {}, byRepo: {},
  },
  verdicts: [
    { proposalId: 'prop-abcdef123', verdict: 'ship', value: 5, correctness: 5, scope: 1, alignment: 5, rationale: 'small focused fix', wouldMerge: true },
    { proposalId: 'prop-noise-999', verdict: 'noise', value: 1, correctness: 4, scope: 1, alignment: 2, rationale: 'doc churn', wouldMerge: false },
  ],
  wins: ['prop-abcdef123 — small focused fix'],
  concerns: ['noise proposals are rising'],
  recommendations: ['Tighten trivial-proposal admission'],
  narrative: 'Fleet quality is holding with mild noise pressure.',
  judgeEngine: 'claude-opus-4-5',
  proposalSourceQuality: {
    sourceState: 'healthy', sourcePresent: true, complete: true,
    stopReasons: [], filesDiscovered: 3, filesRead: 3, bytesRead: 512,
    invalidFiles: 0, unreadableFiles: 0,
  },
  ...overrides,
});

let out: string[];
let err: string[];

beforeEach(() => {
  out = [];
  err = [];
  manager.mockReset().mockResolvedValue(report());
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { out.push(String(chunk)); return true; });
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => { err.push(String(chunk)); return true; });
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => { out.push(line === undefined ? '' : String(line)); });
  vi.spyOn(console, 'error').mockImplementation((line: unknown) => { err.push(line === undefined ? '' : String(line)); });
});

afterEach(() => vi.restoreAllMocks());

const stdout = () => out.join('\n');
const stderr = () => err.join('\n');

describe('ashlr manager — argument contract', () => {
  it('prints usage on --help and exits 0 without judging', async () => {
    expect(await cmdManager(['--help'])).toBe(0);
    expect(stdout()).toContain('--apply-rejects');
    expect(manager).not.toHaveBeenCalled();
  });

  it('refuses an unknown option with exit 2 before any work', async () => {
    expect(await cmdManager(['--definitely-not-a-flag'])).toBe(2);
    expect(stderr()).toContain('error: unknown option: --definitely-not-a-flag');
    expect(stderr()).toContain('usage: ashlr manager');
    expect(manager).not.toHaveBeenCalled();
  });

  it('refuses a value flag left dangling with exit 2', async () => {
    expect(await cmdManager(['--window'])).toBe(2);
    expect(stderr()).toContain('option --window requires a value');
    expect(manager).not.toHaveBeenCalled();
  });

  it('refuses a window outside 7d|30d|all with exit 1', async () => {
    expect(await cmdManager(['--window', '1h'])).toBe(1);
    expect(stderr()).toContain('--window must be 7d, 30d, or all (got 1h)');
    expect(manager).not.toHaveBeenCalled();
  });

  it.each([['0'], ['abc'], ['5x']])('refuses a non-positive-integer --limit %s with exit 1', async (value) => {
    expect(await cmdManager(['--limit', value])).toBe(1);
    expect(stderr()).toContain('--limit must be a positive integer');
    expect(manager).not.toHaveBeenCalled();
  });

  it('passes window, limit and apply-rejects through to the engine', async () => {
    expect(await cmdManager(['--window', '30d', '--limit', '42', '--apply-rejects'])).toBe(0);
    expect(manager).toHaveBeenCalledWith(expect.anything(), { window: '30d', limit: 42, applyRejects: true });
  });

  it('defaults to window 7d, limit 20, shadow mode', async () => {
    expect(await cmdManager([])).toBe(0);
    expect(manager).toHaveBeenCalledWith(expect.anything(), { window: '7d', limit: 20, applyRejects: false });
  });
});

describe('ashlr manager — report contract', () => {
  it('emits the ManagerReport verbatim in --json mode', async () => {
    const expected = report();
    manager.mockResolvedValue(expected);
    expect(await cmdManager(['--json'])).toBe(0);
    expect(JSON.parse(out.join(''))).toEqual(expected);
  });

  it('renders the scorecard: metrics, verdicts, wins, concerns, recommendations', async () => {
    expect(await cmdManager([])).toBe(0);
    const text = stdout();
    expect(text).toContain('ashlr manager');
    expect(text).toContain('Fleet metrics');
    expect(text).toContain('proposals created:  3');
    expect(text).toContain('accept rate:        66.7%');
    expect(text).toContain('Verdicts (2 proposal(s) judged)');
    expect(text).toContain('prop-abcdef123');
    expect(text).toContain('advisory: would-merge');
    expect(text).toContain('noise proposals are rising');
    expect(text).toContain('Tighten trivial-proposal admission');
    expect(text).toContain('Fleet quality is holding');
    // Shadow mode: the report is the whole output — no merge/reject claims.
    expect(text).not.toContain('rejected in the inbox');
  });

  it('shows derived rates as unknown, never 0.0%, until a proposal lands', async () => {
    manager.mockResolvedValue(report({ metrics: { ...report().metrics, proposalsCreated: 0 }, verdicts: [] }));
    expect(await cmdManager([])).toBe(0);
    const text = stdout();
    expect(text).toContain('accept rate:        unknown');
    expect(text).toContain('trivial ratio:      unknown');
    expect(text).not.toContain('0.0%');
    expect(text).toContain('No proposals to judge.');
  });

  it('names rejected proposals when --apply-rejects ran', async () => {
    expect(await cmdManager(['--apply-rejects'])).toBe(0);
    expect(manager).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ applyRejects: true }));
    expect(stdout()).toContain('1 noise/harmful proposal(s) rejected in the inbox.');
  });

  it('reports an engine failure on stderr with exit 1', async () => {
    manager.mockRejectedValue(new Error('judge unreachable'));
    expect(await cmdManager([])).toBe(1);
    expect(stderr()).toContain('manager failed: judge unreachable');
  });
});
