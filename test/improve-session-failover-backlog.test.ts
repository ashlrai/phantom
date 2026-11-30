import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  foldSessionFailoverCells,
  parseSessionFailoverLine,
  parseSessionFailoverRows,
  SESSION_FAILOVER_MAX_ITEMS,
  SESSION_FAILOVER_MIN_DAYS,
  SESSION_FAILOVER_MIN_JOBS,
  sessionFailoverBacklogItems,
  type SessionFailoverRecord,
} from '../src/core/improve/session-failover-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const NOW = Date.parse('2026-11-23T12:00:00.000Z');
const NOW_S = NOW / 1000;
const CUTOFF = NOW - 7 * 24 * 60 * 60 * 1000;

/** The producer's row shape (contrib/mac/session_handoff.py handoff_advice) plus the journal's own stamp. */
const advisory = (o: Record<string, unknown> = {}): Record<string, unknown> => ({
  schema: 'session-failover.v1', event: 'session_handoff_advisory', advisory: true,
  job: 'RQ-A1', lane: 'claude', trigger: 'rate-limit', target: null, ...o,
});
/** jobs.jsonl dialect: metric() stamps an ISO `ts`. */
const jobsRow = (ts: string, o: Record<string, unknown> = {}): string => JSON.stringify(advisory({ ts, ...o }));
/** work-market.jsonl dialect: market_metric() stamps epoch-seconds `ts`. */
const marketRow = (ts: number, o: Record<string, unknown> = {}): string => JSON.stringify(advisory({ ts, ...o }));
const record = (atMs: number, o: Partial<SessionFailoverRecord> = {}): SessionFailoverRecord => ({
  atMs, source: 'jobs', trigger: 'rate-limit', job: 'RQ-A1', lane: 'claude', target: null, ...o,
});

describe('parseSessionFailoverLine', () => {
  it('accepts the producer row under each journal timestamp dialect', () => {
    const jobs = parseSessionFailoverLine(jobsRow('2026-11-23T10:00:00.000Z'), 'jobs', CUTOFF, NOW);
    expect(jobs).toMatchObject({ source: 'jobs', trigger: 'rate-limit', job: 'RQ-A1', lane: 'claude', target: null });
    expect(jobs!.atMs).toBe(Date.parse('2026-11-23T10:00:00.000Z'));
    // dispatchd's %z stamp has no colon in the offset — ledgerEventTs reads it.
    const offset = parseSessionFailoverLine(jobsRow('2026-11-23T05:00:00-0500'), 'jobs', CUTOFF, NOW);
    expect(offset!.atMs).toBe(Date.parse('2026-11-23T10:00:00.000Z'));
    const market = parseSessionFailoverLine(marketRow(NOW_S - 3600, { trigger: 'quota-exhausted', target: 'devin' }), 'market', CUTOFF, NOW);
    expect(market).toMatchObject({ source: 'market', trigger: 'quota-exhausted', target: 'devin' });
    expect(market!.atMs).toBe(NOW - 3_600_000);
  });

  it('reads the event name through the ledger aliases', () => {
    for (const key of ['type', 'kind']) {
      const row = JSON.stringify({ ...advisory({ ts: '2026-11-23T10:00:00.000Z' }), event: undefined, [key]: 'session_handoff_advisory' });
      expect(parseSessionFailoverLine(row, 'jobs', CUTOFF, NOW)).not.toBeNull();
    }
  });

  it('skips foreign schemas, other events, bad triggers and malformed labels', () => {
    const base = { ts: '2026-11-23T10:00:00.000Z' };
    const bad = [
      JSON.stringify({ ...advisory(base), schema: 'session-failover.v2' }),
      JSON.stringify({ ...advisory(base), event: 'session_handoff' }),
      JSON.stringify(advisory({ ...base, trigger: 'provider-error' })),
      JSON.stringify(advisory({ ...base, job: 'bad job!' })),
      JSON.stringify(advisory({ ...base, lane: '' })),
      JSON.stringify(advisory({ ...base, lane: 'has space' })),
      'not json at all',
      '',
      JSON.stringify([1, 2, 3]),
      // The wrong journal's timestamp dialect never validates.
      jobsRow('2026-11-23T10:00:00.000Z').replace('"ts":"2026-11-23T10:00:00.000Z"', '"ts":1763916000'),
    ];
    for (const line of bad) {
      expect(parseSessionFailoverLine(line, 'jobs', CUTOFF, NOW), line.slice(0, 60)).toBeNull();
    }
    // A market row needs the epoch-seconds stamp, not an ISO string.
    expect(parseSessionFailoverLine(marketRow(1763916000).replace('"ts":1763916000', '"ts":"2026-11-23T10:00:00.000Z"'), 'market', CUTOFF, NOW)).toBeNull();
  });

  it('drops malformed or absent targets to null and skips out-of-window rows', () => {
    const badTarget = parseSessionFailoverLine(
      jobsRow('2026-11-23T10:00:00.000Z', { trigger: 'quota-exhausted', target: 'bad target!' }),
      'jobs', CUTOFF, NOW,
    );
    expect(badTarget).not.toBeNull();
    expect(badTarget!.target).toBeNull();
    expect(parseSessionFailoverLine(jobsRow('2026-11-10T10:00:00.000Z'), 'jobs', CUTOFF, NOW)).toBeNull();
    expect(parseSessionFailoverLine(jobsRow('2026-11-24T10:00:00.000Z'), 'jobs', CUTOFF, NOW)).toBeNull();
    expect(parseSessionFailoverLine(JSON.stringify(advisory({})), 'jobs', CUTOFF, NOW)).toBeNull();
  });
});

describe('parseSessionFailoverRows', () => {
  it('folds a mixed tail and counts only validated in-window rows', () => {
    const text = [
      jobsRow('2026-11-23T10:00:00.000Z', { job: 'RQ-A1' }),
      jobsRow('2026-11-22T10:00:00.000Z', { job: 'RQ-A2', lane: 'devin' }),
      marketRow(NOW_S - 7200, { job: 'RQ-A3', trigger: 'quota-exhausted', lane: 'devin', target: 'claude' }),
      jobsRow('2026-11-01T10:00:00.000Z', { job: 'RQ-OLD' }), // outside the 7-day window
      'garbage',
    ].join('\n');
    const jobs = parseSessionFailoverRows(text, 'jobs', CUTOFF, NOW);
    expect(jobs.map((r) => r.job)).toEqual(['RQ-A1', 'RQ-A2']);
    const market = parseSessionFailoverRows(text, 'market', CUTOFF, NOW);
    expect(market).toHaveLength(1);
    expect(market[0]).toMatchObject({ source: 'market', trigger: 'quota-exhausted', target: 'claude' });
  });
});

describe('foldSessionFailoverCells', () => {
  const T0 = Date.parse('2026-11-23T08:00:00.000Z');
  const DAY = 24 * 60 * 60 * 1000;

  it('groups by trigger and lane, counting rows but recurring on jobs and days', () => {
    const cells = foldSessionFailoverCells([
      record(T0, { job: 'RQ-A1' }),
      record(T0 + 60_000, { job: 'RQ-A1' }), // same job re-recorded — rows count, jobs do not
      record(T0 - DAY, { job: 'RQ-A2' }),
      record(T0, { job: 'RQ-A3', lane: 'devin' }),
      record(T0 - DAY, { job: 'RQ-A4', lane: 'devin', trigger: 'quota-exhausted', source: 'market', target: 'claude' }),
      record(T0, { job: 'RQ-A5', lane: 'devin', trigger: 'quota-exhausted', source: 'market', target: 'claude' }),
      record(T0 - DAY, { job: 'RQ-A6', lane: 'devin', trigger: 'quota-exhausted', source: 'market', target: 'codex' }),
    ]);
    const rate = cells.find((c) => c.trigger === 'rate-limit' && c.lane === 'claude')!;
    expect([rate.rows, rate.jobs, rate.days]).toEqual([3, 2, 2]);
    expect(rate.examples).toEqual(['RQ-A1', 'RQ-A2']);
    const quota = cells.find((c) => c.trigger === 'quota-exhausted')!;
    expect([quota.rows, quota.jobs, quota.days]).toEqual([3, 3, 2]);
    expect(quota.targets[0]).toEqual(['claude', 2]);
    expect(quota.sources).toEqual(['metrics/work-market.jsonl']);
    // devin's rate-limit cell has a single job — the fold keeps it; emitWorthy bars it downstream.
    const thin = cells.find((c) => c.trigger === 'rate-limit' && c.lane === 'devin')!;
    expect([thin.rows, thin.jobs, thin.days]).toEqual([1, 1, 1]);
  });

  it('folds sub-bar cells honestly — per-tick re-records count rows, not recurrence', () => {
    // Three rows but one job — the cell records them; the emit bar lives downstream.
    const oneJob = foldSessionFailoverCells([
      record(T0, { job: 'RQ-A1' }), record(T0 + 1, { job: 'RQ-A1' }), record(T0 - DAY, { job: 'RQ-A1' }),
    ]);
    expect(oneJob).toHaveLength(1);
    expect([oneJob[0]!.rows, oneJob[0]!.jobs, oneJob[0]!.days]).toEqual([3, 1, 2]);
    // Three jobs inside one UTC day.
    const oneDay = foldSessionFailoverCells([
      record(T0, { job: 'RQ-A1' }), record(T0 + 1, { job: 'RQ-A2' }), record(T0 + 2, { job: 'RQ-A3' }),
    ]);
    expect(oneDay).toHaveLength(1);
    expect([oneDay[0]!.jobs, oneDay[0]!.days]).toEqual([3, 1]);
    expect(SESSION_FAILOVER_MIN_JOBS).toBe(3);
    expect(SESSION_FAILOVER_MIN_DAYS).toBe(2);
  });

  it('marks saturated job samples as a lower bound and sorts by evidence', () => {
    const records: SessionFailoverRecord[] = [];
    for (let i = 0; i < 260; i += 1) {
      records.push(record(T0 - (i % 2) * DAY, { job: `RQ-J${i}`, lane: 'claude' }));
      records.push(record(T0 - (i % 2) * DAY, { job: `RQ-J${i}`, lane: 'devin' }));
    }
    const cells = foldSessionFailoverCells(records);
    expect(cells).toHaveLength(2);
    expect(cells[0]!.jobs).toBe(256);
    expect(cells[0]!.jobsCapped).toBe(true);
    expect(cells.every((c) => c.lowerBound)).toBe(false);
    const bounded = foldSessionFailoverCells(records.slice(0, 3), true);
    expect(bounded).toHaveLength(2);
    expect(bounded.every((c) => c.lowerBound)).toBe(true);
  });
});

describe('sessionFailoverBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
  const NOW_MS = Date.parse('2026-11-23T12:00:00.000Z');

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'session-failover-backlog-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  /** Write both journals under a scratch runs dir's metrics/. */
  async function journals(jobs: string[], market: string[], opts: { runs?: boolean } = {}): Promise<string> {
    const dir = opts.runs === true ? join(home, '.ashlr-runs') : join(home, 'runs');
    const metrics = join(dir, 'metrics');
    await mkdir(metrics, { recursive: true });
    await writeFile(join(metrics, 'jobs.jsonl'), jobs.join('\n') + '\n');
    await writeFile(join(metrics, 'work-market.jsonl'), market.join('\n') + '\n');
    return dir;
  }
  const iso = (minAgo: number): string => new Date(NOW_MS - minAgo * 60_000).toISOString();
  const epochS = (minAgo: number): number => (NOW_MS - minAgo * 60_000) / 1000;
  // 60/120 min ago share a day; 2000 min ago is >24h away — two guaranteed UTC days.
  const rateAdvisories = (lane: string, prefix: string): string[] => [
    jobsRow(iso(60), { job: `${prefix}-1`, lane }),
    jobsRow(iso(120), { job: `${prefix}-2`, lane }),
    jobsRow(iso(2000), { job: `${prefix}-3`, lane }),
  ];
  const quotaAdvisories = (lane: string, prefix: string): string[] => [
    marketRow(epochS(60), { job: `${prefix}-1`, lane, trigger: 'quota-exhausted', target: 'devin' }),
    marketRow(epochS(120), { job: `${prefix}-2`, lane, trigger: 'quota-exhausted', target: 'devin' }),
    marketRow(epochS(2000), { job: `${prefix}-3`, lane, trigger: 'quota-exhausted', target: 'claude' }),
  ];

  it('emits a rate-limit item for a lane whose sessions keep dying on walls', async () => {
    const runsDir = await journals(rateAdvisories('claude', 'RQ-A'), []);
    const items = await sessionFailoverBacklogItems({ repo: 'ashlrai/phantom', runsDir, now: new Date(NOW_MS) });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'session-failover' });
    expect(item!.id).toMatch(/^fleet-session-failover-[0-9a-f]{16}$/);
    expect(item!.title).toBe('Session failover keeps firing on claude: rate-limit');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item!.prompt).toContain('rate-limit');
    expect(item!.prompt).toContain('RQ-A-1');
    expect(item!.prompt).toContain('metrics/jobs.jsonl');
    expect(item!.prompt).toContain('session-failover.v1');
    expect(item!.prompt).toContain('no-change');
  });

  it('emits a quota-exhausted item quoting the market\'s chosen targets', async () => {
    const runsDir = await journals([], quotaAdvisories('devin', 'RQ-Q'));
    const items = await sessionFailoverBacklogItems({ repo: 'ashlrai/phantom', runsDir, now: new Date(NOW_MS) });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item!.title).toBe('Session failover keeps firing on devin: quota-exhausted');
    expect(item!.prompt).toContain('metrics/work-market.jsonl');
    expect(item!.prompt).toContain("'devin' ×2");
    expect(item!.prompt).toContain('quota-exhausted');
  });

  it('folds both journals into separate cells for the same lane', async () => {
    const runsDir = await journals(rateAdvisories('claude', 'RQ-A'), quotaAdvisories('claude', 'RQ-Q'));
    const items = await sessionFailoverBacklogItems({ repo: 'ashlrai/phantom', runsDir, now: new Date(NOW_MS) });
    expect(items).toHaveLength(2);
    expect(new Set(items.map((i) => i.id)).size).toBe(2);
    expect(items.map((i) => i.title).sort()).toEqual([
      'Session failover keeps firing on claude: quota-exhausted',
      'Session failover keeps firing on claude: rate-limit',
    ]);
  });

  it('never emits below the recurring bars or for malformed evidence', async () => {
    // Two jobs only — under the job bar.
    const two = await journals([
      jobsRow(iso(60), { job: 'RQ-A1', lane: 'claude' }),
      jobsRow(iso(2000), { job: 'RQ-A2', lane: 'claude' }),
    ], []);
    expect(await sessionFailoverBacklogItems({ repo: 'ashlrai/phantom', runsDir: two, now: new Date(NOW_MS) })).toEqual([]);
    // Three jobs inside one UTC day — under the day bar.
    const sameDay = await journals([
      jobsRow('2026-11-23T01:00:00.000Z', { job: 'RQ-A1', lane: 'claude' }),
      jobsRow('2026-11-23T05:00:00.000Z', { job: 'RQ-A2', lane: 'claude' }),
      jobsRow('2026-11-23T09:00:00.000Z', { job: 'RQ-A3', lane: 'claude' }),
    ], []);
    expect(await sessionFailoverBacklogItems({
      repo: 'ashlrai/phantom', runsDir: sameDay, now: new Date('2026-11-23T12:00:00.000Z'),
    })).toEqual([]);
    // One job re-recorded every tick — rows inflate, jobs do not.
    const spam = await journals([], [
      marketRow(epochS(60), { job: 'RQ-Q1', lane: 'devin', trigger: 'quota-exhausted', target: 'claude' }),
      marketRow(epochS(120), { job: 'RQ-Q1', lane: 'devin', trigger: 'quota-exhausted', target: 'claude' }),
      marketRow(epochS(2000), { job: 'RQ-Q1', lane: 'devin', trigger: 'quota-exhausted', target: 'claude' }),
    ]);
    expect(await sessionFailoverBacklogItems({ repo: 'ashlrai/phantom', runsDir: spam, now: new Date(NOW_MS) })).toEqual([]);
  });

  it('emits nothing for missing journals, another repository, or empty evidence', async () => {
    expect(await sessionFailoverBacklogItems({ repo: 'ashlrai/phantom', runsDir: join(home, 'no-such'), now: new Date(NOW_MS) })).toEqual([]);
    const runsDir = await journals(rateAdvisories('claude', 'RQ-A'), []);
    expect(await sessionFailoverBacklogItems({ repo: 'ashlrai/other', runsDir, now: new Date(NOW_MS) })).toEqual([]);
    expect(await sessionFailoverBacklogItems({ repo: 'AshlrAI/Phantom', runsDir, now: new Date(NOW_MS) })).toHaveLength(1);
    const empty = await journals([], []);
    expect(await sessionFailoverBacklogItems({ repo: 'ashlrai/phantom', runsDir: empty, now: new Date(NOW_MS) })).toEqual([]);
  });

  it('resolves the default journals under <runsDir>/metrics with env and option precedence', async () => {
    // Explicit runsDir wins.
    const runsDir = await journals(rateAdvisories('claude', 'RQ-A'), [], { runs: false });
    expect(await sessionFailoverBacklogItems({ repo: 'ashlrai/phantom', runsDir, now: new Date(NOW_MS) })).toHaveLength(1);
    // $ASHLR_RUNS_DIR wins over the ~/.ashlr-runs fallback.
    process.env.ASHLR_RUNS_DIR = runsDir;
    expect(await sessionFailoverBacklogItems({ repo: 'ashlrai/phantom', now: new Date(NOW_MS) })).toHaveLength(1);
    delete process.env.ASHLR_RUNS_DIR;
    // Fallback: <home>/.ashlr-runs/metrics/{jobs,work-market}.jsonl.
    await journals(rateAdvisories('claude', 'RQ-A'), [], { runs: true });
    const items = await sessionFailoverBacklogItems({ repo: 'ashlrai/phantom', homeDir: home, now: new Date(NOW_MS) });
    expect(items).toHaveLength(1);
  });

  it('states truncation as a lower bound in the prompt', async () => {
    const runsDir = join(home, 'runs');
    const metrics = join(runsDir, 'metrics');
    await mkdir(metrics, { recursive: true });
    // Pad first so the bounded tail keeps the advisory rows but flags truncation.
    const pad = 'x'.repeat(33 * 1024 * 1024);
    await writeFile(join(metrics, 'jobs.jsonl'), `${pad}\n${rateAdvisories('claude', 'RQ-A').join('\n')}\n`);
    await writeFile(join(metrics, 'work-market.jsonl'), '\n');
    const items = await sessionFailoverBacklogItems({ repo: 'ashlrai/phantom', runsDir, now: new Date(NOW_MS) });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('lower bound');
  });

  it('derives stable ids so a refresh re-adds nothing and honours the limit', async () => {
    const runsDir = await journals([...rateAdvisories('claude', 'RQ-A'), ...quotaAdvisories('devin', 'RQ-Q')], []);
    const opts = { repo: 'ashlrai/phantom', runsDir, now: new Date(NOW_MS) };
    const first = await sessionFailoverBacklogItems(opts);
    const second = await sessionFailoverBacklogItems(opts);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(first.length).toBeLessThanOrEqual(SESSION_FAILOVER_MAX_ITEMS);
    expect(await sessionFailoverBacklogItems({ ...opts, limit: 1 })).toHaveLength(1);
  });

  it('appends session-failover items through discovery and dedupes on refresh', async () => {
    // discoverBacklog reads the real clock — stamp the rows relative to now.
    const liveIso = (minAgo: number): string => new Date(Date.now() - minAgo * 60_000).toISOString();
    const liveEpochS = (minAgo: number): number => (Date.now() - minAgo * 60_000) / 1000;
    const liveRows = [
      jobsRow(liveIso(60), { job: 'RQ-L1', lane: 'claude' }),
      jobsRow(liveIso(120), { job: 'RQ-L2', lane: 'claude' }),
      jobsRow(liveIso(2000), { job: 'RQ-L3', lane: 'claude' }),
      marketRow(liveEpochS(60), { job: 'RQ-L4', lane: 'devin', trigger: 'quota-exhausted', target: 'claude' }),
      marketRow(liveEpochS(120), { job: 'RQ-L5', lane: 'devin', trigger: 'quota-exhausted', target: 'claude' }),
      marketRow(liveEpochS(2000), { job: 'RQ-L6', lane: 'devin', trigger: 'quota-exhausted', target: 'codex' }),
    ];
    const dir = join(home, '.ashlr-runs');
    await mkdir(join(dir, 'metrics'), { recursive: true });
    await writeFile(join(dir, 'metrics', 'jobs.jsonl'), liveRows.slice(0, 3).join('\n') + '\n');
    await writeFile(join(dir, 'metrics', 'work-market.jsonl'), liveRows.slice(3).join('\n') + '\n');
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    const failoverItems = first.items.filter((i) => i.id.startsWith('fleet-session-failover-'));
    expect(failoverItems).toHaveLength(2);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(failoverItems)).toBe(2);
    const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-session-failover-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-session-failover-'))).toHaveLength(2);
  });
});
