import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadFailureLibrary, verifyFailureLibrary, type FailureLibrary } from '../src/core/failures/library.js';
import { cleanLine, fetchCiTraces, findMaskedExhaustion, isErrorLine, mineTraces, proposePatterns, readJobLogTraces, readLaneHealth, signature, type Trace } from '../src/core/failures/mine.js';
import { cmdFailures } from '../src/cli/failures.js';

const ROOT = join(__dirname, '..');
const library = (): FailureLibrary => loadFailureLibrary(join(ROOT, 'data/failure-library.json'));
const dirs: string[] = [];
const scratch = (): string => { const d = mkdtempSync(join(tmpdir(), 'phm-failures-')); dirs.push(d); return d; };
afterEach(() => { vi.restoreAllMocks(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

// Redacted lines from real Dec 15-16 traces, one per known pattern.
const ESC = String.fromCharCode(27);
const CI_TRACES: Trace[] = [
  { id: 'ci:dup', source: 'ci-log', lines: ['Ubuntu authority (3/3)\tRun tests\t2026-12-16T18:00:00.0000000Z ' + ESC + '[41m FAIL ' + ESC + '[49m unit test/check-test-names.test.ts > check-test-names > the repository test tree has no new duplicate test names'] },
  { id: 'ci:tmp', source: 'ci-log', lines: ['Mac exhaustive (3/4)\tUNKNOWN STEP\t2026-12-16T17:54:15.4910350Z ' + ESC + '[22m' + ESC + '[39mbus checkpoint: unsafe checkpoint directory'] },
  { id: 'ci:mock', source: 'ci-log', lines: ['Error: Resource evidence is unsafe: adapter-failed'] },
  { id: 'ci:wait', source: 'ci-log', lines: ['    10645|       await vi.waitFor(() => expect(ownerSignal?.aborted).toBe(true), …'] },
  { id: 'ci:realio', source: 'ci-log', lines: ['FAIL realio lane lint'] },
  { id: 'ci:other-1', source: 'ci-log', lines: ['Error: widget cache 12 is stale', 'FAIL  unit  test/widget.test.ts > widget > keeps 3 rows'] },
  { id: 'ci:other-2', source: 'ci-log', lines: ['Error: widget cache 98 is stale'] },
];

describe('failure library', () => {
  it('the checked-in library passes its own rerunnable check', () => {
    expect(verifyFailureLibrary(library(), ROOT)).toEqual([]);
  });

  it('seeds the patterns fixed on Dec 16 with their PRs', () => {
    const ids = library().patterns.map(p => p.id);
    for (const id of ['duplicate-test-names', 'macos-tmpdir-outside-private-home', 'darwin-probe-mock-intercept', 'short-wait-on-loaded-mac', 'realio-lane-membership-missing', 'lane-credit-exhausted-masked']) expect(ids).toContain(id);
  });

  it('reports broken detectors, uncaught examples and missing check files', () => {
    const lib = structuredClone(library());
    lib.patterns[0]!.examples.negative.push(lib.patterns[0]!.examples.positive[0]!);
    lib.patterns[1]!.detectors.push({ source: 'ci-log', pattern: '(' });
    lib.patterns.push({ ...structuredClone(lib.patterns[2]!), check: { kind: 'test', status: 'enforced', path: 'test/does-not-exist.test.ts' } });
    const problems = verifyFailureLibrary(lib, ROOT).map(p => p.id + ': ' + p.problem);
    expect(problems.some(p => p.includes('negative example detected'))).toBe(true);
    expect(problems.some(p => p.includes('detector does not compile'))).toBe(true);
    expect(problems.some(p => p.includes('duplicate id'))).toBe(true);
    expect(problems.some(p => p.includes('check path does not exist'))).toBe(true);
  });
});

describe('trace mining', () => {
  it('cleans CI prefixes, ANSI codes, home paths and credential-shaped text', () => {
    expect(cleanLine('job\tstep\t2026-12-16T17:54:15.4910350Z ' + ESC + '[31mError' + ESC + '[39m: boom')).toBe('Error: boom');
    expect(cleanLine('Error: Failed to create config directory: /Users/someone/.ashlr-runs/lane-devin')).toBe('Error: Failed to create config directory: ~/.ashlr-runs/lane-devin');
    expect(cleanLine('error: bad token ghp_abcdefghijklmnop1234')).toBe('error: bad token [REDACTED]');
  });

  it('keeps failure-shaped lines and drops prompt echo and summary footers', () => {
    expect(isErrorLine('Error: widget cache 12 is stale')).toBe(true);
    expect(isErrorLine('- fix the unsafe checkpoint directory error in comms bus')).toBe(false);
    expect(isErrorLine('##[error]Process completed with exit code 1.')).toBe(false);
    expect(isErrorLine('Error: full CI required job fast-gate concluded failure')).toBe(false);
    expect(signature('Error: widget cache 12 is stale')).toBe(signature('Error: widget cache 98 is stale'));
  });

  it('rediscovers the Dec 16 patterns from CI traces and clusters the rest', () => {
    const report = mineTraces(CI_TRACES, library());
    expect(report.patterns.map(p => p.id).sort()).toEqual(['darwin-probe-mock-intercept', 'duplicate-test-names', 'macos-tmpdir-outside-private-home', 'realio-lane-membership-missing', 'short-wait-on-loaded-mac']);
    expect(report.unknown).toEqual([expect.objectContaining({ traces: 2, source: 'ci-log', signature: 'Error: widget cache <n> is stale' })]);
  });

  it('files a recurring line under the known pattern it always rides with', () => {
    const traces: Trace[] = ['a', 'b'].map(id => ({ id, source: 'ci-log', lines: ['AssertionError: CODEOWNERS drifted: regenerate', 'FAIL  unit  test/authority-codeowners-310b.test.ts > CODEOWNERS > owner block'] }));
    const report = mineTraces(traces, library());
    expect(report.patterns[0]).toMatchObject({ id: 'codeowners-drift', traces: 2 });
    expect(report.unknown).toEqual([]);
    expect(report.alongside).toEqual([expect.objectContaining({ alongside: 'codeowners-drift', traces: 2 })]);
  });

  it('flags a lane the provider calls exhausted while its balance reading shows money', () => {
    const health = { lanes: { 'claude-api': { healthy: false, reason: 'Credit balance is too low', since: '2026-12-16T13:28:08-0500' }, agy: { healthy: false, reason: 'Individual quota reached' } } };
    const masked = findMaskedExhaustion(health, { pools: [{ pool: 'anthropic-org-promo', lane: 'claude-api', status: 'active', exhausted: false, remaining: 175.17, unit: 'usd' }] });
    expect(masked).toEqual([{ lane: 'claude-api', pool: 'anthropic-org-promo', reason: 'Credit balance is too low', since: '2026-12-16T13:28:08-0500', reportedRemaining: 175.17, unit: 'usd' }]);
    expect(findMaskedExhaustion(health, { pools: [{ pool: 'anthropic-org-promo', lane: 'claude-api', status: 'exhausted', exhausted: true, remaining: 0 }] })).toEqual([]);
  });

  it('reads recent job logs, lane health and the balance file from a runs directory', () => {
    const dir = scratch();
    mkdirSync(join(dir, 'queue', 'run'), { recursive: true });
    writeFileSync(join(dir, 'RQ-LF-ERRMSG-ONE-1.log'), 'working\nCredit balance is too low\n');
    writeFileSync(join(dir, 'queue', 'run', 'RQ-DEVIN-TWO-2.log'), 'Error: Failed to create config directory: /Users/x/.ashlr-runs/lane-devin\n');
    writeFileSync(join(dir, 'RQ-OLD-3.log'), 'Credit balance is too low\n');
    const old = new Date('2026-10-01T00:00:00Z');
    utimesSync(join(dir, 'RQ-OLD-3.log'), old, old);
    writeFileSync(join(dir, 'queue', 'lane-health.json'), JSON.stringify({ lanes: { 'claude-api': { healthy: false, reason: 'Credit balance is too low' } } }));
    writeFileSync(join(dir, 'queue', 'pools-balance.json'), JSON.stringify({ pools: [{ pool: 'anthropic-org-promo', lane: 'claude-api', status: 'active', remaining: 175.17 }] }));
    const jobs = readJobLogTraces(dir, { days: 14 });
    expect(jobs.map(t => t.id).sort()).toEqual(['RQ-DEVIN-TWO-2', 'RQ-LF-ERRMSG-ONE-1']);
    const lanes = readLaneHealth(dir);
    const report = mineTraces([...jobs, ...lanes.traces], library(), { masked: lanes.masked });
    expect(report.patterns.map(p => [p.id, p.traces])).toEqual([['lane-credit-exhausted-masked', 2], ['devin-lane-config-dir', 1]]);
    expect(report.masked).toHaveLength(1);
  });

  it('fetches failed-job logs through gh and skips runs without a log', async () => {
    const gh = vi.fn(async (args: string[]) => args[1] === 'list'
      ? { ok: true, stdout: JSON.stringify([{ databaseId: 11, workflowName: 'CI' }, { databaseId: 12, workflowName: 'CI' }]) }
      : args[2] === '11' ? { ok: true, stdout: 'CI\tstep\tFAIL realio lane lint\n' } : { ok: false, stdout: '' });
    const { traces, errors } = await fetchCiTraces('ashlrai/phantom', 2, gh);
    expect(traces.map(t => t.id)).toEqual(['ci:11']);
    expect(errors).toEqual(['run 12: log unavailable']);
  });

  it('drafts a proposed entry whose detector catches its own example', () => {
    const report = mineTraces(CI_TRACES, library());
    const [draft] = proposePatterns(report, new Set(library().patterns.map(p => p.id)));
    expect(draft).toMatchObject({ status: 'proposed', check: { status: 'proposed' } });
    expect(new RegExp(draft!.detectors[0]!.pattern).test(draft!.examples.positive[0]!)).toBe(true);
  });
});

describe('phm failures', () => {
  it('verify exits 0 on the checked-in library', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await cmdFailures(['verify'], { root: ROOT })).toBe(0);
    expect(String(log.mock.calls[0]?.[0])).toContain('OK');
  });

  it('scan --json reads a CI log directory without touching the network', async () => {
    const dir = scratch();
    writeFileSync(join(dir, '101.txt'), 'Mac exhaustive (3/4)\tstep\tbus checkpoint: unsafe checkpoint directory\n');
    const out: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((s: unknown) => { out.push(String(s)); });
    const gh = vi.fn();
    expect(await cmdFailures(['scan', '--ci-dir', dir, '--json'], { root: ROOT, gh })).toBe(0);
    expect(gh).not.toHaveBeenCalled();
    expect(JSON.parse(out.join('\n')).patterns[0]).toMatchObject({ id: 'macos-tmpdir-outside-private-home', traces: 1 });
  });

  it('refuses unknown subcommands and flags with usage exit 2', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    expect(await cmdFailures(['explode'], { root: ROOT })).toBe(2);
    expect(await cmdFailures(['scan', '--ci-runs', '0'], { root: ROOT })).toBe(2);
    expect(await cmdFailures(['scan', '--write'], { root: ROOT })).toBe(2);
  });
});
