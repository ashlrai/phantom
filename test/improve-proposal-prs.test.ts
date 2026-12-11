/**
 * improve.proposal-prs.v1 — the outcome surface over the opened-PR
 * journal. Hermetic: the fold takes injected records and an injected
 * state resolver, so no gh call or real home is touched; the journal
 * probe cases use a mkdtemp journal path.
 */
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { cmdImprove } from '../src/cli/improve.js';
import {
  buildProposalPrReport,
  PROPOSAL_PR_REPORT_SCHEMA,
  PROPOSAL_PR_RESOLVE_LIMIT,
  PROPOSAL_PR_RESOLVE_LIMIT_MAX,
} from '../src/core/improve/proposal-pr-report.js';
import { proposalPrJournalPath, type ProposalPrRecord, type ProposalPrState } from '../src/core/improve/loop.js';

const rec = (over: Partial<ProposalPrRecord> = {}): ProposalPrRecord => ({
  v: 1,
  at: '2026-12-01T00:00:00.000Z',
  proposalId: 'aaaaaaaaaa',
  repo: 'ashlrai/phantom',
  number: 1,
  url: 'https://github.com/ashlrai/phantom/pull/1',
  title: 'A proposal',
  kind: 'team-feedback',
  ...over,
});

let root: string;
let logs: string[];
let errors: string[];

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'phm-proposal-prs-')));
  vi.stubEnv('HOME', root);
  vi.stubEnv('ASHLR_HOME', join(root, '.ashlr'));
  mkdirSync(join(root, '.ashlr'), { recursive: true, mode: 0o700 });
  logs = [];
  errors = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(' ')); });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('buildProposalPrReport', () => {
  it('reports a missing journal as an empty read, never an error', () => {
    const report = buildProposalPrReport({ journalPath: join(root, 'absent', 'proposal-prs.jsonl') });
    expect(report.schema).toBe(PROPOSAL_PR_REPORT_SCHEMA);
    expect(report.journal).toBe('missing');
    expect(report.proposals).toBe(0);
    expect(report.rows).toEqual([]);
    expect(report.tallies).toEqual({ open: 0, merged: 0, closed: 0, unknown: 0, unresolved: 0 });
    expect(report.byKind).toEqual([]);
  });

  it('reports an unreadable journal path distinctly from missing', () => {
    const dir = join(root, 'journal-dir');
    mkdirSync(dir);
    const report = buildProposalPrReport({ journalPath: dir });
    expect(report.journal).toBe('unreadable');
    expect(report.proposals).toBe(0);
  });

  it('keeps only the latest row per proposalId and sorts newest openedAt first', () => {
    const records = [
      rec({ proposalId: 'aaaaaaaaaa', at: '2026-12-01T00:00:00.000Z', url: 'https://example.invalid/old' }),
      rec({ proposalId: 'bbbbbbbbbb', at: '2026-12-03T00:00:00.000Z', url: 'https://example.invalid/new' }),
      rec({ proposalId: 'aaaaaaaaaa', at: '2026-12-02T00:00:00.000Z', url: 'https://example.invalid/latest', number: 2 }),
    ];
    const report = buildProposalPrReport({ records, stateOf: () => 'open' });
    expect(report.journal).toBe('read');
    expect(report.proposals).toBe(2);
    expect(report.rows.map((r) => r.url)).toEqual(['https://example.invalid/new', 'https://example.invalid/latest']);
    expect(report.rows[1]!.number).toBe(2);
  });

  it('sorts records whose timestamp does not parse last, deterministically', () => {
    const records = [
      rec({ proposalId: 'bbbbbbbbbb', at: 'not-a-date' }),
      rec({ proposalId: 'aaaaaaaaaa', at: '2026-12-01T00:00:00.000Z' }),
    ];
    const report = buildProposalPrReport({ records, stateOf: () => 'open' });
    expect(report.rows.map((r) => r.proposalId)).toEqual(['aaaaaaaaaa', 'bbbbbbbbbb']);
  });

  it('resolves live states into per-state and per-kind tallies', () => {
    const states: Record<string, ProposalPrState> = {
      'https://example.invalid/1': 'merged',
      'https://example.invalid/2': 'open',
      'https://example.invalid/3': 'closed',
      'https://example.invalid/4': 'unknown',
    };
    const records = [
      rec({ proposalId: 'aaaaaaaaaa', url: 'https://example.invalid/1', kind: 'team-feedback', at: '2026-12-04T00:00:00.000Z' }),
      rec({ proposalId: 'bbbbbbbbbb', url: 'https://example.invalid/2', kind: 'team-feedback', at: '2026-12-03T00:00:00.000Z' }),
      rec({ proposalId: 'cccccccccc', url: 'https://example.invalid/3', kind: 'metrics-quality', at: '2026-12-02T00:00:00.000Z' }),
      rec({ proposalId: 'dddddddddd', url: 'https://example.invalid/4', kind: null, at: '2026-12-01T00:00:00.000Z' }),
    ];
    const report = buildProposalPrReport({ records, stateOf: (r) => states[r.url] ?? 'unknown' });
    expect(report.tallies).toEqual({ open: 1, merged: 1, closed: 1, unknown: 1, unresolved: 0 });
    expect(report.resolution).toEqual({ limit: PROPOSAL_PR_RESOLVE_LIMIT, resolved: 4, unresolved: 0 });
    const feedback = report.byKind.find((k) => k.kind === 'team-feedback');
    expect(feedback).toMatchObject({ total: 2, open: 1, merged: 1 });
    const unclassified = report.byKind.find((k) => k.kind === 'unclassified');
    expect(unclassified).toMatchObject({ total: 1, unknown: 1 });
    // byKind sorts total desc then kind asc.
    expect(report.byKind.map((k) => k.kind)).toEqual(['team-feedback', 'metrics-quality', 'unclassified']);
  });

  it('bounds live resolution: rows past the limit report unresolved, never guessed', () => {
    const records = Array.from({ length: 5 }, (_, i) =>
      rec({ proposalId: `${String(i).padStart(10, '0')}`, at: `2026-12-0${i + 1}T00:00:00.000Z`, url: `https://example.invalid/${i}` }));
    const seen: string[] = [];
    const report = buildProposalPrReport({
      records,
      limit: 2,
      stateOf: (r) => { seen.push(r.url); return 'merged'; },
    });
    expect(seen).toEqual(['https://example.invalid/4', 'https://example.invalid/3']);
    expect(report.resolution).toEqual({ limit: 2, resolved: 2, unresolved: 3 });
    expect(report.tallies).toEqual({ open: 0, merged: 2, closed: 0, unknown: 0, unresolved: 3 });
    expect(report.rows.map((r) => r.state)).toEqual(['merged', 'merged', 'unresolved', 'unresolved', 'unresolved']);
  });

  it('clamps the resolution limit into [0, MAX] and defaults on garbage', () => {
    const records = [rec()];
    expect(buildProposalPrReport({ records, stateOf: () => 'open', limit: 999 }).resolution.limit).toBe(PROPOSAL_PR_RESOLVE_LIMIT_MAX);
    expect(buildProposalPrReport({ records, stateOf: () => 'open', limit: -3 }).resolution.limit).toBe(0);
    expect(buildProposalPrReport({ records, stateOf: () => 'open', limit: Number.NaN }).resolution.limit).toBe(PROPOSAL_PR_RESOLVE_LIMIT);
    const none = buildProposalPrReport({ records, stateOf: () => 'open', limit: 0 });
    expect(none.rows[0]!.state).toBe('unresolved');
    expect(none.tallies.unresolved).toBe(1);
  });

  it('maps a throwing or out-of-vocabulary resolver to unknown, never a crash', () => {
    const records = [rec(), rec({ proposalId: 'bbbbbbbbbb' })];
    let calls = 0;
    const report = buildProposalPrReport({
      records,
      stateOf: () => { calls += 1; if (calls === 1) throw new Error('gh missing'); return 'bogus' as ProposalPrState; },
    });
    expect(report.tallies).toEqual({ open: 0, merged: 0, closed: 0, unknown: 2, unresolved: 0 });
  });

  it('reads a real journal file through readProposalPrs when records are not injected', () => {
    const journalPath = join(root, 'improve', 'proposal-prs.jsonl');
    mkdirSync(join(root, 'improve'), { recursive: true });
    writeFileSync(journalPath, [
      JSON.stringify(rec({ url: 'https://example.invalid/1' })),
      'not json',
      JSON.stringify(rec({ proposalId: 'bbbbbbbbbb', url: 'https://example.invalid/2', at: '2026-12-02T00:00:00.000Z' })),
      '',
    ].join('\n'));
    const report = buildProposalPrReport({ journalPath, stateOf: () => 'merged' });
    expect(report.journal).toBe('read');
    expect(report.proposals).toBe(2);
    expect(report.tallies.merged).toBe(2);
  });

  it('treats a symlinked journal as unreadable, matching the no-follow posture', () => {
    const target = join(root, 'target.jsonl');
    writeFileSync(target, `${JSON.stringify(rec())}\n`);
    const link = join(root, 'proposal-prs.jsonl');
    symlinkSync(target, link);
    const report = buildProposalPrReport({ journalPath: link, stateOf: () => 'open' });
    expect(report.journal).toBe('unreadable');
  });
});

describe('phm improve proposal-prs', () => {
  const writeJournal = (rows: ProposalPrRecord[]) => {
    const path = proposalPrJournalPath();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  };

  it('prints the JSON report over a real journal; fake PR URLs resolve unknown', async () => {
    writeJournal([
      rec({ url: 'https://example.invalid/pr/1', kind: 'team-feedback' }),
      rec({ proposalId: 'bbbbbbbbbb', url: 'https://example.invalid/pr/2', kind: 'metrics-quality', at: '2026-12-02T00:00:00.000Z' }),
    ]);
    const log = vi.spyOn(console, 'log');
    expect(await cmdImprove(['proposal-prs', '--json', '--limit', '1'])).toBe(0);
    const printed = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as {
      schema?: string; journal?: string; proposals?: number;
      resolution?: { limit?: number; resolved?: number; unresolved?: number };
      tallies?: { unknown?: number; unresolved?: number };
    };
    expect(printed.schema).toBe(PROPOSAL_PR_REPORT_SCHEMA);
    expect(printed.journal).toBe('read');
    expect(printed.proposals).toBe(2);
    expect(printed.resolution).toEqual({ limit: 1, resolved: 1, unresolved: 1 });
    // example.invalid resolves through gh to 'unknown' — never a guessed state.
    expect(printed.tallies?.unknown).toBe(1);
    expect(printed.tallies?.unresolved).toBe(1);
  });

  it('prints the human report with per-kind tallies', async () => {
    writeJournal([rec({ url: 'https://example.invalid/pr/1' })]);
    const log = vi.spyOn(console, 'log');
    expect(await cmdImprove(['proposal-prs', '--limit', '0'])).toBe(0);
    const out = log.mock.calls.map((c) => String(c[0])).join('\n');
    expect(out).toContain('proposal PRs — 1 recorded');
    expect(out).toContain('unresolved 1');
    expect(out).toContain('team-feedback');
  });

  it('reports a missing journal in human mode without touching gh', async () => {
    const log = vi.spyOn(console, 'log');
    expect(await cmdImprove(['proposal-prs'])).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('No opened proposal PRs recorded');
  });

  it('rejects an unknown option and a bad --limit before reading the journal', async () => {
    expect(await cmdImprove(['proposal-prs', '--bogus'])).toBe(2);
    expect(await cmdImprove(['proposal-prs', '--limit', 'x'])).toBe(2);
    expect(await cmdImprove(['proposal-prs', '--limit', '-1'])).toBe(2);
  });
});
