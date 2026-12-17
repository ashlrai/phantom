import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BusEnvelope } from '../src/core/fleet/bus-envelope.js';
import {
  ORDER_RESULTS_OWED_MS,
  orderResultCells,
  orderResultsBacklogItems,
  type OwedOrderResult,
} from '../src/core/improve/order-results-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { validBacklogItem } from '../src/core/cloud/backlog.js';

const NOW_MS = Date.parse('2026-11-29T12:00:00.000Z');
const NOW = new Date(NOW_MS);
const DAY = 24 * 60 * 60 * 1000;

const ITEM_ID = 'slack-owner-fake-or-item';
const REQUEST_ID = createHash('sha256').update(JSON.stringify(['slack', ITEM_ID])).digest('hex');
const JOB_ID = 'RQ-FAKE-OR-1';
const PR_URL = 'https://github.com/ashlrai/phantom/pull/363';
const ORDER_AT = '2026-11-10 09:30';
const ENVELOPE: BusEnvelope = {
  id: ITEM_ID, from: 'mason', to: 'leader', priority: 'P0', ttl: 86_400_000,
  body: { kind: 'work' }, channel: 'slack', channel_ref: 'slack:TFAKE:CFAKE:1700000000.0001',
  sender: { agent_id: 'mason', vendor: 'phantom', human: true, team: true }, external: false,
};

const owed = (over: Partial<OwedOrderResult> = {}): OwedOrderResult => ({
  key: `${REQUEST_ID}:${JOB_ID}`,
  jobId: JOB_ID,
  orderAt: ORDER_AT,
  artifact: PR_URL,
  mergedAtMs: NOW_MS - 4 * DAY,
  ...over,
});
const sources = { inbox: 'healthy', prompts: 'healthy', publishes: 'healthy', queue: 'healthy' } as const;

describe('orderResultCells', () => {
  const ctx = { planned: 3, delivered: 1, written: 4, sources, nowMs: NOW_MS };

  it('emits the owed-receipts cell only at the stale bar', () => {
    // Fresh merge inside the grace window: silent.
    expect(orderResultCells([owed({ mergedAtMs: NOW_MS - 60_000 })], ctx)).toEqual([]);
    // Unknown merge stamp: silent — unknown stays unknown.
    expect(orderResultCells([owed({ mergedAtMs: null })], ctx)).toEqual([]);
    // Exactly at the grace bound is not past it: silent.
    expect(orderResultCells([owed({ mergedAtMs: NOW_MS - ORDER_RESULTS_OWED_MS })], ctx)).toEqual([]);
    // Past the bound: emits.
    const cells = orderResultCells([owed()], ctx);
    expect(cells).toHaveLength(1);
    expect(cells[0]!.kind).toBe('owed-receipts');
    expect(cells[0]!.stale).toBe(1);
    expect(cells[0]!.fresh).toBe(0);
    expect(cells[0]!.unknownAge).toBe(0);
    expect(cells[0]!.planned).toBe(3);
    expect(cells[0]!.delivered).toBe(1);
    expect(cells[0]!.written).toBe(4);
  });

  it('counts fresh and unknown-age owed receipts as context, never evidence', () => {
    const cells = orderResultCells([
      owed({ key: 'a', mergedAtMs: NOW_MS - 4 * DAY }),
      owed({ key: 'b', jobId: 'RQ-B', mergedAtMs: NOW_MS - 60_000 }),
      owed({ key: 'c', jobId: 'RQ-C', mergedAtMs: null }),
    ], ctx);
    expect(cells).toHaveLength(1);
    expect(cells[0]!.stale).toBe(1);
    expect(cells[0]!.fresh).toBe(1);
    expect(cells[0]!.unknownAge).toBe(1);
    // Oldest merge first in the quoted examples.
    expect(cells[0]!.examples.map((e) => e.key)).toEqual(['a']);
  });

  it('emits nothing for an empty owed set', () => {
    expect(orderResultCells([], ctx)).toEqual([]);
  });
});

describe('orderResultsBacklogItems', () => {
  let home: string;
  let runsDir: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'order-results-backlog-'));
    process.env.HOME = home;
    runsDir = join(home, '.ashlr-runs');
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    await rm(home, { recursive: true, force: true });
  });

  /** The full writer-side fixture: tagged Slack order → prompt citation →
   * merged job with a PR url → durable route → optional ledger rows. */
  const seed = async (opts: { mergedTs?: string | null; writtenKeys?: string[] } = {}) => {
    const { mergedTs = new Date(NOW_MS - 4 * DAY).toISOString(), writtenKeys = [] } = opts;
    await mkdir(join(runsDir, 'leader'), { recursive: true });
    await mkdir(join(runsDir, 'metrics'), { recursive: true });
    await mkdir(join(runsDir, 'queue'), { recursive: true });
    await writeFile(join(runsDir, 'leader', 'MASON-INBOX.md'),
      `\n## ${ORDER_AT} ET (Operator, slack) PRIORITY P0 [leader-network:${REQUEST_ID}]\nFake order-results feed order text.\n`);
    await writeFile(join(runsDir, `${JOB_ID}.prompt`),
      `Serves Mason's Nov 10 09:30 order — fake order-results feed test.\n`);
    const jobRow: Record<string, unknown> = { job: JOB_ID, state: 'MERGED', url: PR_URL };
    if (mergedTs !== null) jobRow['ts'] = mergedTs;
    await writeFile(join(runsDir, 'metrics', 'jobs.jsonl'), `${JSON.stringify(jobRow)}\n`);
    await writeFile(join(runsDir, 'leader', 'network-state.json'), JSON.stringify({
      version: 1, startedAt: 1, lastMasonAt: 1,
      routes: { [REQUEST_ID]: { channel: 'slack', recipient: 'UFAKEOWNER',
        channelRef: ENVELOPE.channel_ref, receivedAt: 1, inbox: true, bus: true,
        fingerprint: 'f'.repeat(64), message: ENVELOPE } },
      digests: {},
    }));
    if (writtenKeys.length > 0) {
      await writeFile(join(runsDir, 'queue', 'order-results.jsonl'),
        writtenKeys.map((key) => JSON.stringify({ key, status: 'written', itemId: ITEM_ID, jobId: JOB_ID,
          replyId: 'order-result-fake', artifact: PR_URL, at: new Date(NOW_MS - DAY).toISOString() })).join('\n') + '\n');
    }
  };

  it('emits items only for the fleet repository', async () => {
    await seed();
    expect(await orderResultsBacklogItems({ repo: 'ashlrai/other', now: NOW, runsDir })).toEqual([]);
    expect(await orderResultsBacklogItems({ repo: 'ashlrai/phantom', now: NOW, runsDir })).toHaveLength(1);
  });

  it('emits the owed-receipts item for a stale owed receipt and validates it', async () => {
    await seed();
    const items = await orderResultsBacklogItems({ repo: 'ashlrai/phantom', now: NOW, runsDir });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.id.startsWith('fleet-order-results-')).toBe(true);
    expect(item.area).toBe('order-results');
    expect(item.priority).toBe(3);
    expect(item.repo).toBe('ashlrai/phantom');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.prompt).toContain('queue/order-results.jsonl');
    expect(item.prompt).toContain('order-result-bridge.ts');
    expect(item.prompt).toContain(JOB_ID);
    expect(item.prompt).toContain(PR_URL);
    expect(item.prompt).toContain(ORDER_AT);
    // Dedupe identity never reaches the prompt.
    expect(item.prompt).not.toContain(REQUEST_ID);
    expect(item.prompt).not.toContain(ITEM_ID);
  });

  it('stays silent when the receipt was written, the merge is fresh, or the stamp is unknown', async () => {
    await seed({ writtenKeys: [`${REQUEST_ID}:${JOB_ID}`] });
    expect(await orderResultsBacklogItems({ repo: 'ashlrai/phantom', now: NOW, runsDir })).toEqual([]);
    await rm(join(runsDir, 'queue', 'order-results.jsonl'));
    await seed({ mergedTs: new Date(NOW_MS - 60_000).toISOString() });
    // Re-seed overwrote nothing the first seed needs; the fresh merge stays inside grace.
    expect(await orderResultsBacklogItems({ repo: 'ashlrai/phantom', now: NOW, runsDir })).toEqual([]);
    await seed({ mergedTs: null });
    expect(await orderResultsBacklogItems({ repo: 'ashlrai/phantom', now: NOW, runsDir })).toEqual([]);
  });

  it('stamps owed receipts from merge-evidence fields the second ledger dialect cannot fold', async () => {
    await seed();
    // A merge row whose only stamp is the snake_case merged_at field and
    // whose only link is pr_url: the trace's own merge fold proves the
    // merge and carries the stamp, where the retired second jobs.jsonl
    // pass (jobTimelines' event/phase dialect) saw no event and no
    // timestamp field, skipped the row, and reported the merge age as
    // unknown — silencing a receipt owed for days.
    await writeFile(join(runsDir, 'metrics', 'jobs.jsonl'),
      `${JSON.stringify({ job_id: JOB_ID, merged_at: new Date(NOW_MS - 4 * DAY).toISOString(), pr_url: PR_URL })}\n`);
    const items = await orderResultsBacklogItems({ repo: 'ashlrai/phantom', now: NOW, runsDir });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain(JOB_ID);
    expect(items[0]!.prompt).toContain(PR_URL);
  });

  it('emits nothing on a missing runs dir or an empty plan', async () => {
    expect(await orderResultsBacklogItems({ repo: 'ashlrai/phantom', now: NOW, runsDir: join(home, 'nope') })).toEqual([]);
    await mkdir(join(runsDir, 'leader'), { recursive: true });
    await mkdir(join(runsDir, 'metrics'), { recursive: true });
    await mkdir(join(runsDir, 'queue'), { recursive: true });
    // Inbox exists but carries no tagged slack order: nothing planned, nothing owed.
    await writeFile(join(runsDir, 'leader', 'MASON-INBOX.md'), '\n## 2026-11-10 09:30 ET (Operator, slack) PRIORITY P0\nUntagged order text.\n');
    await writeFile(join(runsDir, 'metrics', 'jobs.jsonl'), `${JSON.stringify({ job: JOB_ID, state: 'MERGED', url: PR_URL, ts: new Date(NOW_MS - 4 * DAY).toISOString() })}\n`);
    expect(await orderResultsBacklogItems({ repo: 'ashlrai/phantom', now: NOW, runsDir })).toEqual([]);
  });

  it('emits the ledger-unreadable cell when the dedupe ledger cannot be read while receipts are planned', async () => {
    await seed();
    // A directory at the ledger path reproduces the non-ENOENT read failure portably.
    await mkdir(join(runsDir, 'queue', 'order-results.jsonl'));
    const items = await orderResultsBacklogItems({ repo: 'ashlrai/phantom', now: NOW, runsDir });
    expect(items).toHaveLength(1);
    expect(items[0]!.id.startsWith('fleet-order-results-')).toBe(true);
    expect(items[0]!.prompt).toContain('dedupe ledger cannot be read');
    expect(validBacklogItem(items[0]!)).not.toBeNull();
  });
});

describe('discoverBacklog wiring', () => {
  it('folds owed order-results evidence into discovery for the fleet repo only', async () => {
    const home = await mkdtemp(join(tmpdir(), 'order-results-discover-'));
    const saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    try {
      delete process.env.ASHLR_HOME;
      delete process.env.ASHLR_RUNS_DIR;
      process.env.HOME = home;
      const runsDir = join(home, '.ashlr-runs');
      const jobRow = { job: JOB_ID, state: 'MERGED', url: PR_URL, ts: new Date(Date.now() - 4 * DAY).toISOString() };
      await mkdir(join(runsDir, 'leader'), { recursive: true });
      await mkdir(join(runsDir, 'metrics'), { recursive: true });
      await mkdir(join(runsDir, 'queue'), { recursive: true });
      await writeFile(join(runsDir, 'leader', 'MASON-INBOX.md'),
        `\n## ${ORDER_AT} ET (Operator, slack) PRIORITY P0 [leader-network:${REQUEST_ID}]\nFake order-results feed order text.\n`);
      await writeFile(join(runsDir, `${JOB_ID}.prompt`), `Serves Mason's Nov 10 09:30 order — fake feed test.\n`);
      await writeFile(join(runsDir, 'metrics', 'jobs.jsonl'), `${JSON.stringify(jobRow)}\n`);
      await writeFile(join(runsDir, 'leader', 'network-state.json'), JSON.stringify({
        version: 1, startedAt: 1, lastMasonAt: 1,
        routes: { [REQUEST_ID]: { channel: 'slack', recipient: 'UFAKEOWNER',
          channelRef: ENVELOPE.channel_ref, receivedAt: 1, inbox: true, bus: true,
          fingerprint: 'f'.repeat(64), message: ENVELOPE } },
        digests: {},
      }));
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const result = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      expect(result.items.some((i) => i.id.startsWith('fleet-order-results-'))).toBe(true);
      expect(result.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      const other = await discoverBacklog('ashlrai/other', { gh: greenGh });
      expect(other.items.some((i) => i.id.startsWith('fleet-order-results-'))).toBe(false);
    } finally {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      await rm(home, { recursive: true, force: true });
    }
  });
});
