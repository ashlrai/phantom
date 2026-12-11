import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildJobsCost, buildJobsCoverage, JOB_COVERAGE_SCHEMA, buildJobsTokens, jobsCostLines, JOB_COST_SCHEMA, JOB_TOKENS_SCHEMA, parseClaudeUsage, parseCodexUsage, parseJobUsage } from '../src/core/fleet/job-tokens.js';

const fixture = (name: string): string => readFileSync(new URL(`./fixtures/job-tokens/${name}`, import.meta.url), 'utf8');
const now = Date.parse('2026-11-19T12:00:00Z');
const row = (o: Record<string, unknown>): string => JSON.stringify({ ts: '2026-11-19T10:00:00Z', ...o });
const job = (id: string, lane: string, extra: Record<string, unknown> = {}, merged = true): string[] => [
  row({ event: 'launch', job: id, lane, tier: 'work', repo: 'phantom' }),
  row({ event: 'finish', job: id, ...extra }),
  ...(merged ? [row({ event: 'outcome', job: id, state: 'MERGED' })] : []),
];

describe('parseClaudeUsage', () => {
  it('reads a json result log', () => {
    expect(parseClaudeUsage(fixture('json-result.json'))).toEqual({ input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200, total_tokens: 1350, total_cost_usd: 0.5, model: null });
  });
  it('reads the last result in a stream-json.jsonl', () => {
    expect(parseClaudeUsage(fixture('stream-json.jsonl'))?.total_tokens).toBe(135);
  });
  it('reads a json event array', () => {
    const text = JSON.stringify([{ type: 'system' }, { type: 'result', usage: { input_tokens: 3, output_tokens: 4 } }]);
    expect(parseClaudeUsage(text)).toMatchObject({ total_tokens: 7, total_cost_usd: null });
  });
  it('treats a log without usage as unmeasured', () => {
    expect(parseClaudeUsage(fixture('no-usage.txt'))).toBeNull();
    expect(parseClaudeUsage('')).toBeNull();
    expect(parseClaudeUsage('{"type":"result","usage":{}}')).toBeNull();
  });
});

describe('parseCodexUsage', () => {
  it('reads the tokens used line', () => {
    expect(parseCodexUsage(fixture('codex-usage.txt'))).toMatchObject({ total_tokens: 12345, input_tokens: null, model: null });
    expect(parseCodexUsage('tokens used: 7')?.total_tokens).toBe(7);
    expect(parseJobUsage(fixture('codex-usage.txt'))?.total_tokens).toBe(12345);
  });
  it('is unknown without the line', () => {
    expect(parseCodexUsage(fixture('no-usage.txt'))).toBeNull();
    expect(parseJobUsage(fixture('no-usage.txt'))).toBeNull();
  });
});

describe('model from the result block', () => {
  it('picks the model that wrote the most', () => {
    const text = JSON.stringify({ type: 'result', usage: { input_tokens: 1, output_tokens: 2 }, modelUsage: { small: { outputTokens: 1 }, big: { outputTokens: 9 } } });
    expect(parseClaudeUsage(text)?.model).toBe('big');
  });
});

describe('buildJobsCost', () => {
  const logs: Record<string, string> = { A1: fixture('json-result.json'), A3: fixture('no-usage.txt'), C2: fixture('codex-usage.txt') };
  const read = async (path: string): Promise<string | null> => logs[path.split('/').pop()!.replace('.log', '')] ?? null;
  const lines = [...job('A1', 'claude'), ...job('A3', 'claude'), ...job('C1', 'codex', { tokens_total: 100 }, false), ...job('C2', 'codex'), ...job('Z1', 'zai')];

  it('rolls up per lane with unknown where nothing was printed', async () => {
    const report = await buildJobsCost(lines, '/runs', 24, now, 'lane', read);
    expect(report).toMatchObject({ schema: JOB_COST_SCHEMA, by: 'lane', known: true });
    const by = Object.fromEntries(report.rows.map(r => [r.key, r]));
    expect(by.claude).toMatchObject({ jobs: 2, measured: 1, coverage: 0.5, merged: 2, tokens_total: 1350, input_tokens: 100, output_tokens: 50, cache_tokens: 1200, tokens_per_merged_pr: 1350 });
    expect(by.codex).toMatchObject({ jobs: 2, measured: 2, merged: 1, tokens_total: 12445, input_tokens: null, tokens_per_merged_pr: 12345 });
    expect(by.zai).toMatchObject({ jobs: 1, measured: 0, coverage: 0, tokens_total: null, tokens_per_merged_pr: null });
    expect(report.total).toMatchObject({ jobs: 5, measured: 3, merged: 4, merged_measured: 2 });
    expect(jobsCostLines(report).join('\n')).toContain('unknown');
  });
  it('groups by model, using the launch row model when the log names none', async () => {
    const withModel = [row({ event: 'launch', job: 'A1', lane: 'claude', model: 'opus' }), row({ event: 'finish', job: 'A1' }), row({ event: 'launch', job: 'A3', lane: 'claude' }), row({ event: 'finish', job: 'A3' })];
    const report = await buildJobsCost(withModel, '/runs', 24, now, 'model', read);
    expect(report.rows.map(r => r.key).sort()).toEqual(['opus', 'unknown']);
  });
});

describe('buildJobsTokens', () => {
  const logs: Record<string, string> = { A1: fixture('json-result.json'), A2: fixture('stream-json.jsonl'), A3: fixture('no-usage.txt') };
  const read = async (path: string): Promise<string | null> => logs[path.split('/').pop()!.replace('.log', '')] ?? null;

  it('reports coverage over a mixed set', async () => {
    const lines = [...job('A1', 'claude'), ...job('A2', 'claude'), ...job('A3', 'claude'), ...job('A4', 'claude', {}, false),
      ...job('C1', 'codex', { tokens_total: 999 }), ...job('A5', 'claude', { tokens_total: 15 })];
    const report = await buildJobsTokens(lines, '/runs', 'claude', 24, now, read);
    expect(report).toMatchObject({ schema: JOB_TOKENS_SCHEMA, lane: 'claude', jobs: 5, measured: 3, coverage: 0.6, tokens_total: 1350 + 135 + 15, merged: 4, merged_measured: 3 });
    expect(report.tokens_per_merged_pr).toBe((1350 + 135 + 15) / 3);
    expect(report.cost_usd).toBe(0.75);
  });
  it('leaves everything unknown when no job is measured', async () => {
    const report = await buildJobsTokens(job('A3', 'claude'), '/runs', 'claude', 24, now, read);
    expect(report).toMatchObject({ jobs: 1, measured: 0, coverage: 0, tokens_total: null, tokens_per_merged_pr: null, cost_usd: null });
  });
  it('has null coverage for a lane with no jobs', async () => {
    expect(await buildJobsTokens(job('C1', 'codex'), '/runs', 'zai', 24, now, read)).toMatchObject({ jobs: 0, coverage: null, known: true });
  });
});

describe('phm jobs cost', () => {
  it('prints typed JSON with a schema id and rejects a bad --by', async () => {
    const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { cmdJobsCost } = await import('../src/cli/jobs-cost.js');
    const root = mkdtempSync(join(tmpdir(), 'job-cost-'));
    mkdirSync(join(root, 'metrics'));
    writeFileSync(join(root, 'metrics', 'jobs.jsonl'), job('A1', 'claude').join('\n') + '\n');
    writeFileSync(join(root, 'A1.log'), fixture('json-result.json'));
    const out: string[] = [];
    const spy = (await import('vitest')).vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
    const err = (await import('vitest')).vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await cmdJobsCost(['--json', '--metrics', join(root, 'metrics', 'jobs.jsonl')], undefined, now)).toBe(0);
      expect(JSON.parse(out[0]!)).toMatchObject({ schema: 'jobs.cost.v1', by: 'lane', rows: [{ key: 'claude', tokens_per_merged_pr: 1350 }] });
      expect(await cmdJobsCost(['--by', 'tier'])).toBe(2);
    } finally { spy.mockRestore(); err.mockRestore(); }
  });
  it('a --json usage refusal answers jobs.cost.v1 on stdout and keeps the usage on stderr', async () => {
    const { cmdJobsCost } = await import('../src/cli/jobs-cost.js');
    const out: string[] = [], err: string[] = [];
    const spy = (await import('vitest')).vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
    const errs = (await import('vitest')).vi.spyOn(console, 'error').mockImplementation((s: string) => { err.push(s); });
    try {
      expect(await cmdJobsCost(['--by', 'tier', '--json'])).toBe(2);
      expect(JSON.parse(out[0]!)).toEqual({ schema: 'jobs.cost.v1', readOnly: true, error: 'Usage: phm jobs cost [--since 24h] [--by lane|model] [--metrics <jobs.jsonl>] [--json]' });
      expect(err[0]).toContain('Usage: phm jobs cost');
      out.length = 0; err.length = 0;
      expect(await cmdJobsCost(['--json', '--bogus'])).toBe(2);
      expect(JSON.parse(out[0]!)).toMatchObject({ schema: 'jobs.cost.v1', readOnly: true });
      out.length = 0; err.length = 0;
      expect(await cmdJobsCost(['--by', 'tier'])).toBe(2);
      expect(out).toEqual([]);
    } finally { spy.mockRestore(); errs.mockRestore(); }
  });
});

describe('phm jobs tokens', () => {
  it('prints typed JSON with a schema id and rejects a missing lane', async () => {
    const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { cmdJobsTokens } = await import('../src/cli/jobs-tokens.js');
    const root = mkdtempSync(join(tmpdir(), 'job-tokens-'));
    mkdirSync(join(root, 'metrics'));
    writeFileSync(join(root, 'metrics', 'jobs.jsonl'), job('A1', 'claude').join('\n') + '\n');
    writeFileSync(join(root, 'A1.log'), fixture('json-result.json'));
    const out: string[] = [];
    const spy = (await import('vitest')).vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
    const err = (await import('vitest')).vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await cmdJobsTokens(['--lane', 'claude', '--json', '--metrics', join(root, 'metrics', 'jobs.jsonl')], undefined, now)).toBe(0);
      expect(JSON.parse(out[0]!)).toMatchObject({ schema: 'jobs.tokens.v1', lane: 'claude', jobs: 1, measured: 1, coverage: 1, tokens_total: 1350, tokens_per_merged_pr: 1350 });
      expect(await cmdJobsTokens(['--json'])).toBe(2);
    } finally { spy.mockRestore(); err.mockRestore(); }
  });
  it('a --json usage refusal answers the named mode schema on stdout and keeps the usage on stderr', async () => {
    const { cmdJobsTokens } = await import('../src/cli/jobs-tokens.js');
    const out: string[] = [], err: string[] = [];
    const spy = (await import('vitest')).vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
    const errs = (await import('vitest')).vi.spyOn(console, 'error').mockImplementation((s: string) => { err.push(s); });
    try {
      // Bare --json names no mode, so the per-lane schema answers.
      expect(await cmdJobsTokens(['--json'])).toBe(2);
      expect(JSON.parse(out[0]!)).toEqual({ schema: 'jobs.tokens.v1', readOnly: true, error: 'Usage: phm jobs tokens (--lane <lane> | --coverage) [--since 24h] [--metrics <jobs.jsonl>] [--json]' });
      expect(err[0]).toContain('Usage: phm jobs tokens');
      out.length = 0; err.length = 0;
      // --coverage names the coverage report even when the refusal fires first.
      expect(await cmdJobsTokens(['--coverage', '--lane', 'claude', '--json'])).toBe(2);
      expect(JSON.parse(out[0]!)).toMatchObject({ schema: 'jobs.coverage.v1', readOnly: true });
      out.length = 0; err.length = 0;
      expect(await cmdJobsTokens(['--coverage', '--lane', 'claude'])).toBe(2);
      expect(out).toEqual([]);
    } finally { spy.mockRestore(); errs.mockRestore(); }
  });
});

describe('phm jobs tokens --coverage', () => {
  const logs: Record<string, string> = { A1: fixture('json-result.json'), A3: fixture('no-usage.txt'), C2: fixture('codex-usage.txt') };
  const read = async (path: string): Promise<string | null> => logs[path.split('/').pop()!.replace('.log', '')] ?? null;
  const lines = [...job('A1', 'claude'), ...job('A3', 'claude'), ...job('C2', 'codex'), ...job('L1', 'local')];

  it('counts measured and unknown jobs per lane', async () => {
    const report = await buildJobsCoverage(lines, '/runs', 24, now, read);
    expect(report).toMatchObject({ schema: JOB_COVERAGE_SCHEMA, version: 1, known: true });
    const by = Object.fromEntries(report.lanes.map(r => [r.lane, r]));
    expect(by.claude).toMatchObject({ jobs: 2, measured: 1, unknown: 1, coverage: 0.5 });
    expect(by.codex).toMatchObject({ jobs: 1, measured: 1, unknown: 0, coverage: 1 });
    expect(by.local).toMatchObject({ jobs: 1, measured: 0, unknown: 1, coverage: 0 });
    expect(report.total).toMatchObject({ lane: 'all', jobs: 4, measured: 2, unknown: 2 });
  });
  it('prints typed JSON and rejects --coverage with --lane', async () => {
    const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { cmdJobsTokens } = await import('../src/cli/jobs-tokens.js');
    const root = mkdtempSync(join(tmpdir(), 'job-cov-'));
    mkdirSync(join(root, 'metrics'));
    writeFileSync(join(root, 'metrics', 'jobs.jsonl'), job('A1', 'claude').join('\n') + '\n');
    writeFileSync(join(root, 'A1.log'), fixture('json-result.json'));
    const out: string[] = [];
    const spy = (await import('vitest')).vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
    const err = (await import('vitest')).vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await cmdJobsTokens(['--coverage', '--json', '--metrics', join(root, 'metrics', 'jobs.jsonl')], undefined, now)).toBe(0);
      expect(JSON.parse(out[0]!)).toMatchObject({ schema: 'jobs.coverage.v1', lanes: [{ lane: 'claude', jobs: 1, measured: 1, unknown: 0 }] });
      expect(await cmdJobsTokens(['--coverage', '--lane', 'claude'])).toBe(2);
    } finally { spy.mockRestore(); err.mockRestore(); }
  });
});
