import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { planRestock } from '../src/core/portfolio/restock-plan.js';
import { classifyRestockPrecheckReceipt } from '../src/core/portfolio/restock-precheck.js';
import { cmdFleetRestock, restockPrecheck } from '../src/cli/fleet-restock.js';

const repos = ['phantom', 'locus', 'lexicon', 'ashlr-stack', 'ashlr-md'];
const candidates = (n: number, repo = 'phantom') => Array.from({ length: n }, (_, i) =>
  `- READY RQ-${repo.toUpperCase()}-${i} (repo=${repo}, pool=codex-personal, tier=work): Add case ${i} in test/example.test.ts; run npm test.`).join('\n');
const options = { isDir: () => true };

it('turns 30 cases across five repos into five six-item jobs', async () => {
  const report = await planRestock(
    repos.map(repo => candidates(6, repo)).join('\n'),
    async (item) => ({ code: 0, output: `GO ${item.jobId}\n` }),
    options,
  );
  expect(report.jobs).toHaveLength(5);
  expect(report.jobs.map(job => job.items.length)).toEqual([6, 6, 6, 6, 6]);
  expect(report.jobs.every(job => job.items.every(item => item.repo === job.repo))).toBe(true);
  expect(report.invalid).toEqual([]);
});

it('checks every item before batching and records unproven completion context instead of only code 13', async () => {
  const check = vi.fn(async (item: { jobId: string }) => item.jobId.endsWith('-0')
    ? { code: 13, output: `SKIP ${item.jobId} code=13 reason=symbols_defined\n` }
    : { code: 0, output: `GO ${item.jobId}\n` });
  const report = await planRestock(candidates(7), check, options);
  expect(check).toHaveBeenCalledTimes(7);
  expect(report.excluded).toEqual([expect.objectContaining({
    jobId: 'RQ-PHANTOM-0',
    code: 13,
    reason: 'symbols_defined',
    classification: 'unproven-completion',
    action: 'inspect-evidence',
    retryable: true,
    context: { receipt: 'skip', target: 'candidate' },
  })]);
  expect(report.jobs[0]!.items).toHaveLength(6);
  expect(report.jobs[0]!.prompt).not.toContain('RQ-PHANTOM-0:');
});

it('balances 6–10 item jobs and keeps transient failures out of jobs with retry context', async () => {
  for (const n of [5, 11, 12, 21, 30]) {
    const report = await planRestock(candidates(n), async (item) => ({ code: 0, output: `GO ${item.jobId}\n` }), options);
    expect(report.jobs.every(job => job.items.length >= 6 && job.items.length <= 10)).toBe(true);
    expect(report.jobs.flatMap(job => job.items).length + report.held.length).toBe(n);
  }
  const report = await planRestock(candidates(6), async () => { throw new Error('timeout'); }, options);
  expect(report.jobs).toEqual([]);
  expect(report.excluded).toHaveLength(6);
  expect(report.excluded.every(item => item.classification === 'transient-failure' && item.retryable)).toBe(true);
});

it('uses the existing precheck and withholds candidates when unavailable', async () => {
  const report = await planRestock(candidates(6), restockPrecheck('/missing-restock-fixture', '/missing-repos'), options);
  expect(report.jobs).toEqual([]);
  expect(report.excluded).toHaveLength(6);
});

it('classifies invalid targets, duplicate work, and transient failures without copying secret-shaped output', () => {
  const item = { jobId: 'RQ-PHANTOM-9' };
  expect(classifyRestockPrecheckReceipt(item, 10, 'SKIP RQ-PHANTOM-9 code=10 reason=pr_41_CLOSED\n')).toMatchObject({
    code: 10,
    reason: 'pr_41_CLOSED',
    classification: 'invalid-target',
    action: 'fix-candidate',
    retryable: false,
    context: { receipt: 'skip', target: 'target-pr', pr: 41, state: 'CLOSED' },
  });
  expect(classifyRestockPrecheckReceipt(item, 12, 'SKIP RQ-PHANTOM-9 code=12 reason=id_open_pr_52\n')).toMatchObject({
    code: 12,
    reason: 'id_open_pr_52',
    classification: 'duplicate-work',
    action: 'check-pr',
    retryable: true,
    context: { receipt: 'skip', target: 'job-id', pr: 52, state: 'OPEN' },
  });
  const transient = classifyRestockPrecheckReceipt(item, 75, 'RETRY code=75 reason=PRECHECK_UNSURE_open\nTOKEN=secret-value\n');
  expect(transient).toMatchObject({
    code: 75,
    reason: 'unexpected_receipt',
    classification: 'transient-failure',
    action: 'retry',
    retryable: true,
    context: { receipt: 'error', target: 'precheck' },
  });
  expect(JSON.stringify(transient)).not.toContain('secret-value');
});

it('reports malformed candidate targets as invalid and not retryable', () => {
  const parsed = classifyRestockPrecheckReceipt({ jobId: 'RQ-PHANTOM-2' }, 64, 'REJECT code=64 reason=invalid_job\n');
  expect(parsed).toMatchObject({
    code: 64,
    reason: 'invalid_job',
    classification: 'invalid-target',
    action: 'fix-candidate',
    retryable: false,
    context: { receipt: 'reject', target: 'candidate' },
  });
});

it('provides one CLI path and rejects unknown flags', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  expect(await cmdFleetRestock(['plan', '--apply'])).toBe(2);
  error.mockRestore();
});

it('emits the typed plan as JSON through the CLI', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    expect(await cmdFleetRestock(['plan', '--json'], {
      text: candidates(6),
      check: async (item) => ({ code: 0, output: `GO ${item.jobId}\n` }),
      options,
    })).toBe(0);
    expect(JSON.parse(String(log.mock.calls[0]![0]))).toMatchObject({ schema: 'fleet.restock-plan.v1', readOnly: true, jobs: [{ repo: 'phantom' }], excluded: [], held: [], invalid: [] });
  } finally { log.mockRestore(); }
});

it('answers a missing router queue with the typed error envelope under --json', async () => {
  const root = await mkdtemp(join(tmpdir(), 'restock-missing-'));
  const saved = process.env.ASHLR_RUNS_DIR;
  process.env.ASHLR_RUNS_DIR = root;
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const err = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    expect(await cmdFleetRestock(['plan', '--json'])).toBe(1);
    expect(err).not.toHaveBeenCalled();
    const report = JSON.parse(String(log.mock.calls[0]![0]));
    expect(report).toMatchObject({ schema: 'fleet.restock-plan.v1', readOnly: true });
    expect(report.error).toContain(join(root, 'queue', 'router-queue.md'));
    expect(report.error).toContain('no fleet queue');
  } finally {
    log.mockRestore(); err.mockRestore();
    if (saved === undefined) delete process.env.ASHLR_RUNS_DIR; else process.env.ASHLR_RUNS_DIR = saved;
    await rm(root, { recursive: true, force: true });
  }
});

it('names the missing queue path on stderr in text mode', async () => {
  const root = await mkdtemp(join(tmpdir(), 'restock-missing-text-'));
  const saved = process.env.ASHLR_RUNS_DIR;
  process.env.ASHLR_RUNS_DIR = root;
  const err = vi.spyOn(console, 'error').mockImplementation(() => {});
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    expect(await cmdFleetRestock(['plan'])).toBe(1);
    expect(log).not.toHaveBeenCalled();
    expect(String(err.mock.calls[0]![0])).toContain(join(root, 'queue', 'router-queue.md'));
  } finally {
    err.mockRestore(); log.mockRestore();
    if (saved === undefined) delete process.env.ASHLR_RUNS_DIR; else process.env.ASHLR_RUNS_DIR = saved;
    await rm(root, { recursive: true, force: true });
  }
});

it('reports an unreadable router queue as unreadable, not missing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'restock-unreadable-'));
  await mkdir(join(root, 'queue', 'router-queue.md'), { recursive: true });
  const saved = process.env.ASHLR_RUNS_DIR;
  process.env.ASHLR_RUNS_DIR = root;
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    expect(await cmdFleetRestock(['plan', '--json'])).toBe(1);
    const report = JSON.parse(String(log.mock.calls[0]![0]));
    expect(report).toMatchObject({ schema: 'fleet.restock-plan.v1', readOnly: true });
    expect(report.error).toContain('cannot be read');
  } finally {
    log.mockRestore();
    if (saved === undefined) delete process.env.ASHLR_RUNS_DIR; else process.env.ASHLR_RUNS_DIR = saved;
    await rm(root, { recursive: true, force: true });
  }
});

it('honors code 13 from the dispatcher script at generation time', async () => {
  const root = await mkdtemp(join(tmpdir(), 'restock-precheck-'));
  try {
    await mkdir(join(root, 'bin'));
    await writeFile(join(root, 'bin/precheck.sh'), 'id=${1%% *}\necho "SKIP $id code=13 reason=symbols_defined"\nexit 13\n');
    const report = await planRestock(candidates(6), restockPrecheck(root, root), options);
    expect(report.jobs).toEqual([]);
    expect(report.excluded.map(item => item.code)).toEqual([13, 13, 13, 13, 13, 13]);
    expect(report.excluded.every(item => item.classification === 'unproven-completion')).toBe(true);
  } finally { await rm(root, { recursive: true, force: true }); }
});
