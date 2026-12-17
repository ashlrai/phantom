import { appendFileSync, mkdirSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { classifyLaneJob, laneClassShare } from '../src/core/fleet/lane-class-share.js';
import { cmdFleetClassShare, readClassShareJobs } from '../src/cli/fleet-class-share.js';

const now = Date.parse('2026-10-31T12:00:00Z');
const row = (job: string, event: string, extra = {}) => ({ job, event, ts: '2026-10-31T11:00:00Z', lane: 'codex-personal', ...extra });
afterEach(() => vi.restoreAllMocks());

describe('lane class share', () => {
  it('classifies bounded identifiers including generated filler', () => {
    expect(['RQ-PHX-LANECLASSSHARE31', 'RQ-FIXUP-123Q8', 'RQ-PREFLIGHT-test-m30.ci.test.ts', 'RQ-PHX2A20261031Q8', 'RQ-STACK12A20261031Q8', 'RQ-FILL-2', 'RQ-FILL-2-retry', 'RQ-unknown', 'RQ-STACK12A20261031Q8-retry'].map(classifyLaneJob))
      .toEqual(['phx', 'fixup', 'fixup', 'filler', 'filler', 'filler', 'other', 'other', 'other']);
  });

  it('classifies time- and sequence-stamped filler ids, not only date-stamped ones', () => {
    // Author filler ids stamp A<digits>Q8 with a date (A20261031, eight digits)
    // or a time/sequence (A111623, A103123, A11180 — five to six digits). The
    // canonical FILLER_ID in slot-yield.ts accepts any digit run; ids the
    // fleet's other filler reads already count must not read 'other' here.
    expect(['RQ-LOCUS1A111623Q8', 'RQ-CDX1A103123Q8', 'RQ-MD0A11180Q8', 'RQ-MD3A111800Q8', 'RQ-LEXICON21A110919Q8', 'RQ-NEEDSYOUN19NQ8', 'RQ-CL-DOCS-1795041171'].map(classifyLaneJob))
      .toEqual(['filler', 'filler', 'filler', 'filler', 'filler', 'other', 'other']);
  });

  it('reports every class, missing finishes, per-lane totals and unique PRs', () => {
    const ids = ['RQ-PHX-test', 'RQ-FIXUP-1Q8', 'RQ-PHX2A20261031Q8', 'manual'];
    const rows = ids.flatMap((id, i) => [row(id, 'launch'), ...(i === 3 ? [] : [row(id, 'finish', { tokens_total: (i + 1) * 10 })])]);
    rows.push(row(ids[0]!, 'outcome', { lane: undefined, state: 'OPEN', url: 'https://github.com/ashlrai/phantom/pull/1' }),
      row(ids[0]!, 'outcome', { state: 'MERGED', url: 'https://github.com/ashlrai/phantom/pull/1' }),
      row(ids[0]!, 'outcome', { state: 'MERGED', url: 'https://github.com/ashlrai/phantom/pull/1' }),
      row(ids[0]!, 'launch'), row(ids[0]!, 'finish', { tokens_total: 10 }),
      row('RQ-PHX-second', 'launch', { lane: 'claude' }));
    const report = laneClassShare(rows, 3, now);
    expect(report.rows).toContainEqual({ lane: 'codex-personal', class: 'phx', launches: 1, tokens_total: 10, prs_opened: 1, prs_merged: 1 });
    expect(report.rows).toContainEqual({ lane: 'codex-personal', class: 'other', launches: 1, tokens_total: 0, prs_opened: 0, prs_merged: 0 });
    expect(report.rows.find(r => r.class === 'filler')?.tokens_total).toBe(30);
    expect(report.rows.find(r => r.class === 'fixup')?.tokens_total).toBe(20);
    expect(report.rows.find(r => r.lane === 'claude')?.launches).toBe(1);
  });

  it('ignores malformed lines, invalid totals and PR URLs, and excludes old/future events', () => {
    const text = ['broken', 'null', '[]', '{}', JSON.stringify(row('old', 'launch', { ts: '2026-10-30T00:00:00Z' })),
      JSON.stringify(row('future', 'launch', { ts: '2026-11-01T00:00:00Z' })),
      JSON.stringify(row('manual', 'launch')), JSON.stringify(row('manual', 'finish', { tokens_total: -1 })),
      JSON.stringify(row('manual', 'outcome', { state: 'MERGED', url: 'https://example.com/pull/1' })), ''].join('\n');
    expect(laneClassShare(text, 3, now)).toMatchObject({ readOnly: true, malformed: 4, rows: [{ launches: 1, tokens_total: 0, prs_merged: 0 }] });
  });

  it('uses an old launch lane for a finish in the window, regardless of input order', () => {
    const report = laneClassShare([row('manual', 'finish', { lane: undefined, tokens_total: 5 }), row('manual', 'launch', { ts: '2026-10-30T00:00:00Z' })], 3, now);
    expect(report.rows[0]).toMatchObject({ launches: 0, tokens_total: 5 });
  });

  it('exposes JSON and validates CLI arguments before reading', async () => {
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    const read = vi.fn(async () => JSON.stringify(row('RQ-PHX-test', 'launch')));
    expect(await cmdFleetClassShare(['--hours', '3', '--json'], read, now)).toBe(0);
    expect(JSON.parse(String(output.mock.calls[0]![0]))).toMatchObject({ readOnly: true, hours: 3, rows: [{ class: 'phx', launches: 1 }] });
    // --hours=<N> is the inline spelling of the same flag; it reports the
    // identical window the separate form does.
    expect(await cmdFleetClassShare(['--hours=3', '--json'], read, now)).toBe(0);
    expect(JSON.parse(String(output.mock.calls[1]![0]))).toMatchObject({ hours: 3, ledgerTruncated: false });
    read.mockClear();
    for (const args of [['--hours', '0'], ['--hours'], ['--wat'], ['--json', '--json'],
      ['--hours='], ['--hours=0'], ['--hours=abc'], ['--hours=3', '--hours=4'], ['--json=x']]) {
      expect(await cmdFleetClassShare(args, read, now)).toBe(2);
    }
    expect(read).not.toHaveBeenCalled();
  });

  it('reads the newest ledger tail when jobs.jsonl exceeds the read bound', async () => {
    const dir = join(homedir(), '.ashlr-runs', 'metrics');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, 'jobs.jsonl');
    try {
      writeFileSync(path, '');
      truncateSync(path, 32 * 1024 * 1024 + 1);
      appendFileSync(path, `\n${JSON.stringify(row('RQ-PHX-TAILBOUND', 'launch'))}\n${JSON.stringify(row('RQ-PHX-TAILBOUND', 'finish', { tokens_total: 50 }))}\n`);
      expect((await readClassShareJobs()).text).toContain('RQ-PHX-TAILBOUND');
      const output = vi.spyOn(console, 'log').mockImplementation(() => {});
      expect(await cmdFleetClassShare(['--json'], undefined, now)).toBe(0);
      const report = JSON.parse(String(output.mock.calls[0]![0]));
      expect(report.ledgerTruncated).toBe(true);
      expect(report.rows).toContainEqual({ lane: 'codex-personal', class: 'phx', launches: 1, tokens_total: 50, prs_opened: 0, prs_merged: 0 });
    } finally {
      rmSync(path, { force: true });
    }
  });

  it('reads the ledger under ASHLR_RUNS_DIR when set, like the other fleet reads', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'class-share-runs-'));
    try {
      mkdirSync(join(dir, 'metrics'), { recursive: true });
      writeFileSync(join(dir, 'metrics', 'jobs.jsonl'), `${JSON.stringify(row('RQ-PHX-ENVRUNS', 'launch'))}\n`);
      const prior = process.env.ASHLR_RUNS_DIR;
      process.env.ASHLR_RUNS_DIR = dir;
      try {
        expect((await readClassShareJobs()).text).toContain('RQ-PHX-ENVRUNS');
      } finally {
        if (prior === undefined) delete process.env.ASHLR_RUNS_DIR; else process.env.ASHLR_RUNS_DIR = prior;
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('discloses a retained-tail read as ledgerTruncated in JSON and a note in text', async () => {
    const jobs = JSON.stringify(row('RQ-PHX-test', 'launch'));
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    const read = async () => ({ text: jobs, truncated: true });
    expect(await cmdFleetClassShare(['--json'], read, now)).toBe(0);
    expect(JSON.parse(String(output.mock.calls[0]![0]))).toMatchObject({ ledgerTruncated: true });
    expect(await cmdFleetClassShare([], read, now)).toBe(0);
    expect(String(output.mock.calls[1]![0]).split('\n')[0])
      .toBe('Job history covered only the newest 32 MiB of metrics/jobs.jsonl; older rows were not counted.');
  });

  it('reports unavailable metrics without leaking the source error', async () => {
    const output = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await cmdFleetClassShare([], async () => { throw new Error('private path'); }, now)).toBe(1);
    expect(output).toHaveBeenCalledWith('fleet class-share: metrics unavailable');
  });

  it('reports unavailable metrics as a schema document under --json', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await cmdFleetClassShare(['--json'], async () => { throw new Error('private path'); }, now)).toBe(1);
    expect(JSON.parse(String(log.mock.calls[0]![0]))).toEqual({ schema: 'fleet.class-share.v1', readOnly: true, error: 'metrics unavailable' });
    expect(error).not.toHaveBeenCalled();
  });
});
