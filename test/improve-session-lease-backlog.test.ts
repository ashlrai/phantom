import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  foldSessionPoolEvents,
  SESSION_LEASE_BACKLOG_MAX_ITEMS,
  SESSION_LEASE_JOB_MIN_EXPIRIES,
  SESSION_LEASE_JOB_MAX_ITEMS,
  SESSION_LEASE_MIN_DAYS,
  SESSION_LEASE_MIN_EXPIRIES,
  selectSessionLeaseCells,
  sessionLeaseBacklogItems,
  sessionLeaseJobKey,
} from '../src/core/improve/session-lease-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const J = (o: Record<string, unknown>): string => JSON.stringify(o);
const SP = (o: Record<string, unknown>): string => J({ schema: 'fleet.session-pool.v1', ...o });
const D = (day: string, hms = '10:00:00.000Z'): string => `${day}T${hms}`;

/** One session's rows: start, one launch, one finish, stop. */
function sessionRows(sessionId: string, jobId: string | null, finishOutcome: 'completed' | 'lease-expiry', ts: string): string[] {
  const rows = [
    SP({ ts, sessionId, event: 'session_start', context: 0 }),
    SP({ ts, sessionId, event: 'launch', context: 0, job: `${sessionId}:1`, ...(jobId ? { jobId } : {}) }),
    SP({ ts, sessionId, event: 'finish', context: 0, job: `${sessionId}:1`, ...(jobId ? { jobId } : {}), outcome: finishOutcome }),
    SP({ ts, sessionId, event: 'session_stop', context: 0 }),
  ];
  return rows;
}

/** `count` lease-expiry sessions spread across `days` UTC days, as row strings. */
function expiryRows(count: number, days: string[], jobPrefix = 'RQ-LEASE'): string[] {
  const rows: string[] = [];
  for (let i = 0; i < count; i++) {
    const day = days[i % days.length]!;
    rows.push(...sessionRows(`sess-${i + 1}`, `ready:${jobPrefix}-${i + 1}:${i + 1}`, 'lease-expiry', D(day)));
  }
  return rows;
}

function expiryLedger(count: number, days: string[], jobPrefix = 'RQ-LEASE'): string {
  return expiryRows(count, days, jobPrefix).join('\n') + '\n';
}

describe('sessionLeaseJobKey', () => {
  it('normalizes ready attempt ids to the logical job and keeps other ids', () => {
    expect(sessionLeaseJobKey('ready:RQ-FOO-1:3')).toBe('RQ-FOO-1');
    expect(sessionLeaseJobKey('ready:RQ-FOO-1:12')).toBe('RQ-FOO-1');
    expect(sessionLeaseJobKey('ready:RQ-FOO-1')).toBe('ready:RQ-FOO-1');
    expect(sessionLeaseJobKey('plain-job-id')).toBe('plain-job-id');
  });
});

describe('foldSessionPoolEvents', () => {
  it('counts session-pool rows and buckets lease expiries by UTC day and logical job', () => {
    const text = [
      ...sessionRows('s1', 'ready:RQ-A:1', 'lease-expiry', D('2026-01-01')),
      ...sessionRows('s2', 'ready:RQ-A:2', 'lease-expiry', D('2026-01-02')),
      ...sessionRows('s3', 'ready:RQ-B:1', 'completed', D('2026-01-02')),
      // Foreign schemas and malformed lines never count.
      J({ schema: 'other.v1', ts: D('2026-01-03'), event: 'finish', outcome: 'lease-expiry' }),
      '{not json',
      SP({ ts: 'not-a-date', sessionId: 's4', event: 'finish', outcome: 'lease-expiry' }),
      '',
    ].join('\n');
    const fold = foldSessionPoolEvents(text);
    expect(fold.sessions).toBe(3);
    expect(fold.launches).toBe(3);
    expect(fold.finishes).toBe(3);
    expect(fold.expiries).toBe(2);
    expect(fold.expiryDays).toEqual(['2026-01-01', '2026-01-02']);
    expect(fold.jobs).toEqual([
      { job: 'RQ-A', expiries: 2, days: ['2026-01-01', '2026-01-02'] },
    ]);
  });

  it('counts a lease-expiry finish without a jobId toward the fleet totals only', () => {
    const fold = foldSessionPoolEvents(sessionRows('s1', null, 'lease-expiry', D('2026-01-01')).join('\n'));
    expect(fold.expiries).toBe(1);
    expect(fold.jobs).toEqual([]);
  });
});

describe('selectSessionLeaseCells', () => {
  it('emits the pool cell only at the fleet bars plus the material share', () => {
    // 3 expiries on 2 days, all finishes expired: share 100%.
    const fold = foldSessionPoolEvents(expiryLedger(SESSION_LEASE_MIN_EXPIRIES, ['2026-01-01', '2026-01-02']));
    const cells = selectSessionLeaseCells(fold);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({ kind: 'pool', expiries: 3, finishes: 3, sessions: 3, lowerBound: false });
    expect(cells[0]!.days).toHaveLength(SESSION_LEASE_MIN_DAYS);
  });

  it('suppresses the pool cell below the expiry, day or share bars', () => {
    const few = foldSessionPoolEvents(expiryLedger(SESSION_LEASE_MIN_EXPIRIES - 1, ['2026-01-01', '2026-01-02']));
    expect(selectSessionLeaseCells(few)).toEqual([]);
    const oneDay = foldSessionPoolEvents(expiryLedger(3, ['2026-01-01']));
    expect(selectSessionLeaseCells(oneDay)).toEqual([]);
    // 3 expiries on 2 days but diluted under the share bar: 30 completions
    // leave 3/33 ≈ 9% of finishes, below the 10% material-share bar.
    const rows = [
      ...expiryRows(3, ['2026-01-01', '2026-01-02'], 'RQ-DILUTE'),
      ...Array.from({ length: 30 }, (_, i) =>
        sessionRows(`c${i + 1}`, `ready:RQ-OK-${i + 1}:1`, 'completed', D('2026-01-03'))).flat(),
    ];
    const dilute = foldSessionPoolEvents(rows.join('\n'));
    expect(dilute.expiries).toBe(3);
    expect(dilute.finishes).toBe(33);
    expect(selectSessionLeaseCells(dilute)).toEqual([]);
  });

  it('emits a job cell on its own recurrence bars even when the pool share fails', () => {
    // One poison job lease-expiring twice on two days; completions keep the fleet share under the bar.
    const rows = [
      ...sessionRows('p1', 'ready:RQ-POISON:1', 'lease-expiry', D('2026-01-01')),
      ...sessionRows('p2', 'ready:RQ-POISON:2', 'lease-expiry', D('2026-01-02')),
      ...sessionRows('c1', 'ready:RQ-OK:1', 'completed', D('2026-01-02')),
      ...sessionRows('c2', 'ready:RQ-OK:2', 'completed', D('2026-01-02')),
      ...sessionRows('c3', 'ready:RQ-OK:3', 'completed', D('2026-01-02')),
      ...sessionRows('c4', 'ready:RQ-OK:4', 'completed', D('2026-01-02')),
      ...sessionRows('c5', 'ready:RQ-OK:5', 'completed', D('2026-01-02')),
      ...sessionRows('c6', 'ready:RQ-OK:6', 'completed', D('2026-01-02')),
      ...sessionRows('c7', 'ready:RQ-OK:7', 'completed', D('2026-01-02')),
      ...sessionRows('c8', 'ready:RQ-OK:8', 'completed', D('2026-01-02')),
      ...sessionRows('c9', 'ready:RQ-OK:9', 'completed', D('2026-01-02')),
      ...sessionRows('c10', 'ready:RQ-OK:10', 'completed', D('2026-01-02')),
    ];
    const fold = foldSessionPoolEvents(rows.join('\n'));
    const cells = selectSessionLeaseCells(fold);
    // expiries=2 < pool bar; share 2/12 also fails — but the job cell stands on its own.
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({ kind: 'job', job: 'RQ-POISON', expiries: SESSION_LEASE_JOB_MIN_EXPIRIES });
    expect(cells[0]!.days).toEqual(['2026-01-01', '2026-01-02']);
  });
});

describe('sessionLeaseBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'session-lease-backlog-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  async function runsDir(name: string, text?: string): Promise<string> {
    const dir = join(home, name);
    await mkdir(join(dir, 'metrics'), { recursive: true });
    if (text !== undefined) await writeFile(join(dir, 'metrics', 'jobs.jsonl'), text);
    return dir;
  }

  it('emits the pool item at the bars and validates it', async () => {
    const dir = await runsDir('runs-full', expiryLedger(3, ['2026-01-01', '2026-01-02']));
    const items = await sessionLeaseBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.id).toMatch(/^fleet-sessionlease-[0-9a-f]{16}$/);
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'session-pool' });
    expect(item.title).toContain('session-pool');
    for (const s of [
      'lease-expiry', '2026-01-01', '2026-01-02', '3 lease-expiry', '100%',
      'session-pool.ts', 'session-pool-host.ts', 'drive/nodes', 'no-change',
    ]) expect(item.prompt).toContain(s);
  });

  it('emits a job item for a recurring poison job and dedupes its id across refreshes', async () => {
    const rows = [
      ...sessionRows('p1', 'ready:RQ-POISON:1', 'lease-expiry', D('2026-01-01')),
      ...sessionRows('p2', 'ready:RQ-POISON:2', 'lease-expiry', D('2026-01-02')),
      ...sessionRows('p3', 'ready:RQ-POISON:3', 'lease-expiry', D('2026-01-03')),
    ];
    const dir = await runsDir('runs-poison', rows.join('\n') + '\n');
    const items = await sessionLeaseBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir });
    // Pool cell (3 expiries, 3 days, 100% share) plus the job cell.
    expect(items).toHaveLength(2);
    const job = items.find((i) => i.prompt.includes('RQ-POISON'))!;
    expect(job).toBeDefined();
    expect(job.title).toContain('RQ-POISON');
    expect(job.prompt).toContain('poison pill');
    expect(job.prompt).toContain('taskTimeoutMs');
    const again = await sessionLeaseBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir });
    expect(again.map((i) => i.id)).toEqual(items.map((i) => i.id));
  });

  it('emits nothing below the bars, for a quiet ledger, or for another repository', async () => {
    const few = await runsDir('runs-few', expiryLedger(2, ['2026-01-01', '2026-01-02']));
    expect(await sessionLeaseBacklogItems({ repo: 'ashlrai/phantom', runsDir: few })).toEqual([]);
    const oneDay = await runsDir('runs-one-day', expiryLedger(4, ['2026-01-01']));
    expect(await sessionLeaseBacklogItems({ repo: 'ashlrai/phantom', runsDir: oneDay })).toEqual([]);
    // Completions only: no lease-expiry evidence at all.
    const clean = await runsDir('runs-clean', sessionRows('c1', 'ready:RQ-OK:1', 'completed', D('2026-01-01')).join('\n'));
    expect(await sessionLeaseBacklogItems({ repo: 'ashlrai/phantom', runsDir: clean })).toEqual([]);
    expect(await sessionLeaseBacklogItems({ repo: 'ashlrai/phantom', runsDir: join(home, 'no-such') })).toEqual([]);

    const dir = await runsDir('runs-repo', expiryLedger(3, ['2026-01-01', '2026-01-02']));
    expect(await sessionLeaseBacklogItems({ repo: 'ashlrai/other', runsDir: dir })).toEqual([]);
    expect(await sessionLeaseBacklogItems({ repo: 'another-owner/phantom', runsDir: dir })).toEqual([]);
    expect(await sessionLeaseBacklogItems({ repo: 'AshlrAI/Phantom', runsDir: dir })).toHaveLength(1);
  });

  it('states truncation as a lower bound in the prompt', async () => {
    const dir = await runsDir('runs-trunc');
    const pad = 'x'.repeat(17 * 1024 * 1024);
    await writeFile(join(dir, 'metrics', 'jobs.jsonl'), pad + '\n' + expiryLedger(3, ['2026-01-01', '2026-01-02']));
    const items = await sessionLeaseBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir });
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((i) => i.prompt.includes('lower bound'))).toBe(true);
  });

  it('honors the item limit and caps job cells', async () => {
    // Five poison jobs plus pool-level churn.
    const rows: string[] = [];
    for (let j = 0; j < SESSION_LEASE_JOB_MAX_ITEMS + 1; j++) {
      for (let a = 1; a <= 2; a++) {
        rows.push(...sessionRows(`j${j}s${a}`, `ready:RQ-P${j}:${a}`, 'lease-expiry', D(a === 1 ? '2026-01-01' : '2026-01-02')));
      }
    }
    const dir = await runsDir('runs-jobs', rows.join('\n') + '\n');
    const items = await sessionLeaseBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir });
    expect(items.length).toBeLessThanOrEqual(SESSION_LEASE_BACKLOG_MAX_ITEMS);
    const limited = await sessionLeaseBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, limit: 2 });
    expect(limited).toHaveLength(2);
  });

  it('appends session-lease items through discovery and dedupes on refresh', async () => {
    const runs = join(home, '.ashlr-runs');
    await mkdir(join(runs, 'metrics'), { recursive: true });
    await writeFile(join(runs, 'metrics', 'jobs.jsonl'), expiryLedger(3, ['2026-01-01', '2026-01-02']));
    const savedRuns = process.env.ASHLR_RUNS_DIR;
    process.env.ASHLR_RUNS_DIR = runs;
    try {
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      const items = first.items.filter((i) => i.id.startsWith('fleet-sessionlease-'));
      expect(items).toHaveLength(1);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(items)).toBe(1);
      const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-sessionlease-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-sessionlease-'))).toHaveLength(1);
    } finally {
      if (savedRuns === undefined) delete process.env.ASHLR_RUNS_DIR;
      else process.env.ASHLR_RUNS_DIR = savedRuns;
    }
  });
});
