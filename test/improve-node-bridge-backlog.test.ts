import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  NODE_BRIDGE_PASS_JOURNAL_SCHEMA,
  nodeBridgePassJournalPath,
  nodeBridgePassJournalRow,
  recordNodeBridgePass,
  type NodeBridgePassEvidence,
} from '../src/core/drive/nodes/bridge-pass-journal.js';
import { runConfiguredNodeBridge } from '../src/core/drive/nodes/ready-bridge-run.js';
import {
  foldNodeBridgeCells,
  NODE_BRIDGE_MAX_ITEMS,
  NODE_BRIDGE_MIN_DAYS,
  NODE_BRIDGE_RECURRING_PASSES,
  nodeBridgeBacklogItems,
  parseNodeBridgePassRows,
  type NodeBridgePassRecord,
} from '../src/core/improve/node-bridge-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const SCHEMA = NODE_BRIDGE_PASS_JOURNAL_SCHEMA;
const NOW = Date.parse('2026-11-23T12:00:00.000Z');
const CUTOFF = NOW - 7 * 24 * 60 * 60 * 1000;
const passRow = (at: string, o: Record<string, unknown> = {}): string => JSON.stringify({
  v: 1, schema: SCHEMA, at, mode: 'apply', inert: null, held: null,
  liveNodes: 1, rowsTotal: 2, offloaded: 0, claimed: 0, requeued: 0, completed: 0, lostRace: 0,
  reasons: {}, leases: {}, ...o,
});
const tally = (n: number, jobs: string[] = []): { n: number; jobs: string[] } => ({ n, jobs });
const record = (atMs: number, o: Partial<NodeBridgePassRecord> = {}): NodeBridgePassRecord => ({
  atMs, mode: 'apply', inert: null, held: null,
  reasons: new Map(), leases: new Map(), ...o,
});
const evidence = (o: Partial<NodeBridgePassEvidence> = {}): NodeBridgePassEvidence => ({
  mode: 'apply', inert: null, held: null, nodes: [{}, {}],
  rows: [
    { job: 'RQ-A1', offload: false, reasons: ['pack_inert', 'local_claim_present'] },
    { job: 'RQ-A2', offload: true, reasons: [] },
    { job: 'RQ-A3', offload: false, reasons: ['pack_inert'] },
  ],
  leases: [{ job: 'RQ-B1', action: 'hold-owner-mismatch' }],
  claimed: ['RQ-B1'], requeued: [], completed: [], lostRace: [], ...o,
});

describe('nodeBridgePassJournalRow', () => {
  it('folds a pass report into counts and bounded per-code tallies', () => {
    const row = nodeBridgePassJournalRow(evidence(), NOW)!;
    expect(row).not.toBeNull();
    expect(row.v).toBe(1);
    expect(row.schema).toBe(SCHEMA);
    expect(row.at).toBe(new Date(NOW).toISOString());
    expect(row.mode).toBe('apply');
    expect(row.inert).toBeNull();
    expect(row.held).toBeNull();
    expect(row.liveNodes).toBe(2);
    expect(row.rowsTotal).toBe(3);
    expect(row.offloaded).toBe(1);
    expect(row.claimed).toBe(1);
    // pack_inert appears on two row-decisions; jobs are first-seen, deduped, JID-shaped.
    expect(row.reasons['pack_inert']).toEqual({ n: 2, jobs: ['RQ-A1', 'RQ-A3'] });
    expect(row.reasons['local_claim_present']).toEqual({ n: 1, jobs: ['RQ-A1'] });
    expect(row.leases['hold-owner-mismatch']).toEqual({ n: 1, jobs: ['RQ-B1'] });
    expect(Object.keys(row.reasons)).toHaveLength(2);
    expect(Object.keys(row.leases)).toHaveLength(1);
  });

  it('passes inert/held codes through and dedupes repeated reasons within a row', () => {
    const row = nodeBridgePassJournalRow(evidence({
      mode: 'dry-run', inert: 'queue-absent', held: null,
      rows: [{ job: 'RQ-A1', offload: false, reasons: ['pack_inert', 'pack_inert', 'deadline'] }],
    }), NOW)!;
    expect(row.mode).toBe('dry-run');
    expect(row.inert).toBe('queue-absent');
    expect(row.reasons['pack_inert']!.n).toBe(1);
    expect(row.reasons['deadline']!.n).toBe(1);
  });

  it('drops malformed codes and non-job samples rather than guessing', () => {
    const row = nodeBridgePassJournalRow(evidence({
      inert: 'BAD CODE!', held: 'Also Bad',
      rows: [
        { job: 'not a job!', offload: false, reasons: ['pack_inert', 'Bad-Code', 'constructor'] },
        { job: 'RQ-A2', offload: false, reasons: ['pack_inert'] },
      ],
      leases: [{ job: 'weird job', action: 'wait' }, { job: 'RQ-B2', action: 'NOT_A_CODE' }],
    }), NOW)!;
    expect(row.inert).toBeNull();
    expect(row.held).toBeNull();
    // 'constructor' is lowercase-shaped: recorded as an own-property tally, never the prototype member.
    expect(row.reasons['constructor']).toEqual({ n: 1, jobs: [] });
    expect(typeof row.reasons['constructor']).toBe('object');
    expect(row.reasons['pack_inert']!.n).toBe(2);
    // The non-JID job id is never quoted as a sample.
    expect(row.reasons['pack_inert']!.jobs).toEqual(['RQ-A2']);
    expect(row.leases['wait']).toEqual({ n: 1, jobs: [] });
    expect(row.leases['NOT_A_CODE']).toBeUndefined();
  });

  it('returns null for a non-pass evidence or unusable timestamp', () => {
    expect(nodeBridgePassJournalRow(evidence({ mode: 'bogus' as never }), NOW)).toBeNull();
    expect(nodeBridgePassJournalRow(evidence(), Number.NaN)).toBeNull();
    expect(nodeBridgePassJournalRow(evidence(), Number.POSITIVE_INFINITY)).toBeNull();
  });
});

describe('recordNodeBridgePass', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'node-bridge-journal-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it('appends one schema row per pass under <runsRoot>/metrics/', async () => {
    const runsRoot = join(dir, 'runs');
    recordNodeBridgePass(evidence(), { runsRoot, now: NOW });
    recordNodeBridgePass(evidence({ inert: 'queue-absent' }), { runsRoot, now: NOW + 60_000 });
    const path = nodeBridgePassJournalPath(runsRoot);
    expect(path).toBe(join(runsRoot, 'metrics', 'node-bridge.jsonl'));
    const lines = (await readFile(path, 'utf8')).trim().split('\n');
    expect(lines).toHaveLength(2);
    const first = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(first['schema']).toBe(SCHEMA);
    expect(first['inert']).toBeNull();
    expect(((first['reasons'] as Record<string, { n: number }>)['pack_inert'])!.n).toBe(2);
    const second = JSON.parse(lines[1]!) as Record<string, unknown>;
    expect(second['inert']).toBe('queue-absent');
    expect(second['at']).toBe(new Date(NOW + 60_000).toISOString());
  });

  it('never throws on an unwritable path or bad evidence', async () => {
    const blocker = join(dir, 'blocker');
    await writeFile(blocker, 'x');
    expect(() => recordNodeBridgePass(evidence(), { path: join(blocker, 'journal.jsonl') })).not.toThrow();
    expect(() => recordNodeBridgePass(evidence({ mode: 'bogus' as never }), { path: join(dir, 'j.jsonl') })).not.toThrow();
    await expect(readFile(join(dir, 'j.jsonl'), 'utf8')).rejects.toThrow();
  });

  it('compacts the journal once it passes the byte bound, keeping newest rows', async () => {
    const path = join(dir, 'metrics', 'node-bridge.jsonl');
    await mkdir(join(dir, 'metrics'), { recursive: true });
    // Seed past the 2 MiB compaction trigger with well-formed older rows.
    const old = passRow('2026-11-20T00:00:00.000Z');
    const filler = 'x'.repeat(2_100_000);
    await writeFile(path, `${old}\n${JSON.stringify({ junk: filler })}\n`);
    recordNodeBridgePass(evidence(), { path, now: NOW });
    const text = await readFile(path, 'utf8');
    expect(text.length).toBeLessThan(1_700_000);
    const lines = text.trim().split('\n');
    expect(lines.at(-1)).toContain('"schema":"phantom.node-bridge-pass.v1"');
    // The junk line fails the row prefix check and is dropped by compaction.
    expect(lines.some((l) => l.includes('junk'))).toBe(false);
  });
});

describe('parseNodeBridgePassRows', () => {
  it('keeps only schema-valid in-window rows and filters tallies to known codes', () => {
    const rows = [
      passRow('2026-11-23T10:00:00.000Z', { inert: 'queue-absent', reasons: { pack_inert: tally(2, ['RQ-A1']), bogus_reason: tally(9) } }),
      passRow('2026-11-22T10:00:00.000Z', { held: 'deadline', leases: { 'hold-owner-mismatch': tally(1, ['RQ-B1']), bogus_action: tally(4) } }),
      // foreign schema / version / mode
      JSON.stringify({ v: 1, schema: 'other.v1', at: '2026-11-23T10:00:00.000Z', mode: 'apply' }),
      JSON.stringify({ v: 2, schema: SCHEMA, at: '2026-11-23T10:00:00.000Z', mode: 'apply' }),
      passRow('2026-11-23T10:00:00.000Z', { mode: 'sideways' }),
      // out of window / future / missing timestamp
      passRow('2026-11-10T10:00:00.000Z'),
      passRow('2026-11-24T10:00:00.000Z'),
      JSON.stringify({ v: 1, schema: SCHEMA, mode: 'apply' }),
      // corrupt count field and malformed codes
      passRow('2026-11-23T10:00:00.000Z', { liveNodes: 'many' }),
      passRow('2026-11-23T10:00:00.000Z', { inert: 'BAD CODE!' }),
      passRow('2026-11-23T10:00:00.000Z', { held: 42 }),
      // unknown-but-wellformed inert code: row kept, code carried for the fold
      passRow('2026-11-23T09:00:00.000Z', { inert: 'future-inert-code' }),
      'not json at all',
      '',
    ].join('\n');
    const parsed = parseNodeBridgePassRows(rows, CUTOFF, NOW);
    expect(parsed).toHaveLength(3);
    expect(parsed[0]!.inert).toBe('queue-absent');
    expect(parsed[0]!.reasons.get('pack_inert')).toEqual({ n: 2, jobs: ['RQ-A1'] });
    expect(parsed[0]!.reasons.has('bogus_reason')).toBe(false);
    expect(parsed[1]!.held).toBe('deadline');
    expect(parsed[1]!.leases.get('hold-owner-mismatch')).toEqual({ n: 1, jobs: ['RQ-B1'] });
    expect(parsed[1]!.leases.has('bogus_action')).toBe(false);
    expect(parsed[2]!.inert).toBe('future-inert-code');
  });

  it('drops malformed tally entries but keeps well-formed siblings', () => {
    const rows = [
      passRow('2026-11-23T10:00:00.000Z', {
        reasons: {
          pack_inert: tally(3, ['RQ-A1', 'bad job!', 'RQ-A2']),
          no_free_slot: { n: 0, jobs: [] },
          caps_missing: { n: 'x', jobs: [] },
          auth_missing: 'oops',
        },
      }),
    ].join('\n');
    const parsed = parseNodeBridgePassRows(rows, CUTOFF, NOW);
    expect(parsed).toHaveLength(1);
    const reasons = parsed[0]!.reasons;
    expect(reasons.get('pack_inert')).toEqual({ n: 3, jobs: ['RQ-A1', 'RQ-A2'] });
    expect(reasons.has('no_free_slot')).toBe(false);
    expect(reasons.has('caps_missing')).toBe(false);
    expect(reasons.has('auth_missing')).toBe(false);
  });
});

describe('foldNodeBridgeCells', () => {
  const T0 = Date.parse('2026-11-23T08:00:00.000Z');
  const DAY = 24 * 60 * 60 * 1000;

  it('groups by family and code, summing occurrences across passes', () => {
    const cells = foldNodeBridgeCells([
      record(T0, { inert: 'queue-absent' }),
      record(T0 + 60_000, { inert: 'queue-absent', held: null }),
      record(T0 - DAY, {
        reasons: new Map([['pack_inert', { n: 2, jobs: ['RQ-A1'] }]]),
        leases: new Map([['hold-owner-mismatch', { n: 1, jobs: ['RQ-B1'] }]]),
      }),
      record(T0, {
        reasons: new Map([['pack_inert', { n: 1, jobs: ['RQ-A2', 'RQ-A1'] }]]),
      }),
    ]);
    const inert = cells.find((c) => c.family === 'inert')!;
    expect([inert.code, inert.passes, inert.occurrences, inert.days]).toEqual(['queue-absent', 2, 2, 1]);
    const row = cells.find((c) => c.family === 'row')!;
    expect([row.code, row.passes, row.occurrences, row.days]).toEqual(['pack_inert', 2, 3, 2]);
    expect(row.jobs).toEqual(['RQ-A1', 'RQ-A2']);
    const lease = cells.find((c) => c.family === 'lease')!;
    expect([lease.code, lease.passes, lease.occurrences]).toEqual(['hold-owner-mismatch', 1, 1]);
    expect(lease.jobs).toEqual(['RQ-B1']);
  });
});

describe('nodeBridgeBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
  const NOW_MS = Date.now();
  const iso = (minAgo: number): string => new Date(NOW_MS - minAgo * 60_000).toISOString();

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'node-bridge-backlog-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  /** A scratch journal: rows at explicit paths or under a runs dir / home. */
  async function journal(name: string, rows: string[], opts: { runs?: boolean } = {}): Promise<string> {
    const dir = opts.runs === true ? join(home, '.ashlr-runs') : join(home, name);
    const metrics = join(dir, 'metrics');
    await mkdir(metrics, { recursive: true });
    const path = join(metrics, 'node-bridge.jsonl');
    await writeFile(path, rows.join('\n') + '\n');
    return path;
  }
  // 60/120 min ago share a day; 2000 min ago is >24h away — two guaranteed UTC days.
  const inertPasses = (code: string): string[] => [
    passRow(iso(60), { inert: code }), passRow(iso(120), { inert: code }), passRow(iso(2000), { inert: code }),
  ];

  it('emits an inert item for a recurring code spanning two UTC days', async () => {
    const path = await journal('j1', inertPasses('queue-absent'));
    const items = await nodeBridgeBacklogItems({ repo: 'ashlrai/phantom', journalPath: path, now: new Date(NOW_MS) });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'node-bridge' });
    expect(item!.id).toMatch(/^fleet-node-bridge-[0-9a-f]{16}$/);
    expect(item!.title).toBe('Node bridge passes keep reporting inert: queue-absent');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item!.prompt).toContain('queue-absent');
    expect(item!.prompt).toContain('queue/ready.tsv does not exist');
    expect(item!.prompt).toContain('node-bridge.jsonl');
    expect(item!.prompt).toContain('phantom.node-bridge-pass.v1');
    expect(item!.prompt).toContain('no-change');
  });

  it('emits held, row-reason and lease cells as separate items', async () => {
    const path = await journal('j2', [
      passRow(iso(60), { held: 'deadline' }),
      passRow(iso(120), { held: 'deadline' }),
      passRow(iso(2000), { held: 'deadline' }),
      passRow(iso(60), { reasons: { pack_inert: tally(2, ['RQ-A1', 'RQ-A2']) } }),
      passRow(iso(120), { reasons: { pack_inert: tally(1, ['RQ-A3']) } }),
      passRow(iso(2000), { reasons: { pack_inert: tally(1, ['RQ-A1']) } }),
      passRow(iso(60), { leases: { 'hold-owner-mismatch': tally(1, ['RQ-B1']) } }),
      passRow(iso(120), { leases: { 'hold-owner-mismatch': tally(1, ['RQ-B1']) } }),
      passRow(iso(2000), { leases: { 'hold-owner-mismatch': tally(1, ['RQ-B1']) } }),
    ]);
    const items = await nodeBridgeBacklogItems({ repo: 'ashlrai/phantom', journalPath: path, now: new Date(NOW_MS) });
    expect(items).toHaveLength(3);
    const titles = items.map((i) => i.title).sort();
    expect(titles).toEqual([
      'Node bridge apply passes keep being held: deadline',
      'Node bridge keeps refusing ready rows: pack_inert',
      'Node bridge offload leases keep holding: hold-owner-mismatch',
    ]);
    const rowItem = items.find((i) => i.title.includes('pack_inert'))!;
    expect(rowItem.prompt).toContain('RQ-A1');
    expect(rowItem.prompt).toContain('NODE_BRIDGE_WORKTREE_PACK_ENABLED');
    const leaseItem = items.find((i) => i.title.includes('hold-owner-mismatch'))!;
    expect(leaseItem.prompt).toContain('RQ-B1');
    expect(new Set(items.map((i) => i.id)).size).toBe(3);
  });

  it('never emits deliberate states, lifecycle aborts, quiet refusals or routine lease actions', async () => {
    const path = await journal('j3', [
      ...inertPasses('stopped'),
      ...inertPasses('bridge-disabled'),
      passRow(iso(60), { held: 'aborted' }), passRow(iso(120), { held: 'aborted' }), passRow(iso(2000), { held: 'aborted' }),
      passRow(iso(60), { reasons: { local_claim_present: tally(1), parked_row: tally(2), lane_not_remote: tally(1), data_class_exceeded: tally(1) } }),
      passRow(iso(120), { reasons: { local_claim_present: tally(1), parked_row: tally(2), lane_not_remote: tally(1), data_class_exceeded: tally(1) } }),
      passRow(iso(2000), { reasons: { local_claim_present: tally(1), parked_row: tally(2), lane_not_remote: tally(1), data_class_exceeded: tally(1) } }),
      passRow(iso(60), { leases: { wait: tally(2), requeue: tally(1), 'keep-completed': tally(1) } }),
      passRow(iso(120), { leases: { wait: tally(2), requeue: tally(1), 'keep-completed': tally(1) } }),
      passRow(iso(2000), { leases: { wait: tally(2), requeue: tally(1), 'keep-completed': tally(1) } }),
      // Unknown-but-wellformed codes are evidence, never emit-able.
      ...inertPasses('future-inert-code'),
    ]);
    expect(await nodeBridgeBacklogItems({ repo: 'ashlrai/phantom', journalPath: path, now: new Date(NOW_MS) })).toEqual([]);
  });

  it('emits nothing below the recurring bars of passes and days', async () => {
    // Two inert passes only — under the pass bar.
    const two = await journal('j4a', [passRow(iso(60), { inert: 'queue-absent' }), passRow(iso(120), { inert: 'queue-absent' })]);
    expect(await nodeBridgeBacklogItems({ repo: 'ashlrai/phantom', journalPath: two, now: new Date(NOW_MS) })).toEqual([]);
    // Three passes inside one UTC day — under the day bar. Fixed stamps guarantee one day.
    const sameDay = await journal('j4b', [
      passRow('2026-11-23T01:00:00.000Z', { inert: 'queue-absent' }),
      passRow('2026-11-23T05:00:00.000Z', { inert: 'queue-absent' }),
      passRow('2026-11-23T09:00:00.000Z', { inert: 'queue-absent' }),
    ]);
    expect(await nodeBridgeBacklogItems({
      repo: 'ashlrai/phantom', journalPath: sameDay, now: new Date('2026-11-23T12:00:00.000Z'),
    })).toEqual([]);
    expect(NODE_BRIDGE_RECURRING_PASSES).toBe(3);
    expect(NODE_BRIDGE_MIN_DAYS).toBe(2);
  });

  it('emits nothing for a missing journal or another repository', async () => {
    expect(await nodeBridgeBacklogItems({ repo: 'ashlrai/phantom', journalPath: join(home, 'no-such.jsonl'), now: new Date(NOW_MS) })).toEqual([]);
    const path = await journal('j5', inertPasses('queue-absent'));
    expect(await nodeBridgeBacklogItems({ repo: 'ashlrai/other', journalPath: path, now: new Date(NOW_MS) })).toEqual([]);
    expect(await nodeBridgeBacklogItems({ repo: 'AshlrAI/Phantom', journalPath: path, now: new Date(NOW_MS) })).toHaveLength(1);
  });

  it('resolves the default journal under <runsDir>/metrics with env and option precedence', async () => {
    // Explicit runsDir wins.
    const runsDir = join(home, 'custom-runs');
    await mkdir(join(runsDir, 'metrics'), { recursive: true });
    await writeFile(join(runsDir, 'metrics', 'node-bridge.jsonl'), inertPasses('queue-absent').join('\n') + '\n');
    expect(await nodeBridgeBacklogItems({ repo: 'ashlrai/phantom', runsDir, now: new Date(NOW_MS) })).toHaveLength(1);
    // $ASHLR_RUNS_DIR wins over the ~/.ashlr-runs fallback.
    process.env.ASHLR_RUNS_DIR = runsDir;
    expect(await nodeBridgeBacklogItems({ repo: 'ashlrai/phantom', now: new Date(NOW_MS) })).toHaveLength(1);
    delete process.env.ASHLR_RUNS_DIR;
    // Fallback: <home>/.ashlr-runs/metrics/node-bridge.jsonl.
    await journal('fallback', inertPasses('queue-absent'), { runs: true });
    const items = await nodeBridgeBacklogItems({ repo: 'ashlrai/phantom', homeDir: home, now: new Date(NOW_MS) });
    expect(items).toHaveLength(1);
  });

  it('states truncation as a lower bound in the prompt', async () => {
    const path = await journal('j6', inertPasses('queue-absent'));
    const pad = 'x'.repeat(4_300_000);
    await writeFile(path, pad + '\n' + inertPasses('queue-absent').join('\n') + '\n');
    const items = await nodeBridgeBacklogItems({ repo: 'ashlrai/phantom', journalPath: path, now: new Date(NOW_MS) });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('lower bound');
  });

  it('derives stable ids so a refresh re-adds nothing and honours the limit', async () => {
    const path = await journal('j7', inertPasses('queue-absent'));
    const opts = { repo: 'ashlrai/phantom', journalPath: path, now: new Date(NOW_MS) };
    const first = await nodeBridgeBacklogItems(opts);
    const second = await nodeBridgeBacklogItems(opts);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(first.length).toBeLessThanOrEqual(NODE_BRIDGE_MAX_ITEMS);
    expect(await nodeBridgeBacklogItems({ ...opts, limit: 1 })).toHaveLength(1);
  });

  it('appends node-bridge items through discovery and dedupes on refresh', async () => {
    const runsDir = join(home, '.ashlr-runs');
    await mkdir(join(runsDir, 'metrics'), { recursive: true });
    await writeFile(join(runsDir, 'metrics', 'node-bridge.jsonl'), inertPasses('queue-absent').join('\n') + '\n');
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    const bridgeItems = first.items.filter((i) => i.id.startsWith('fleet-node-bridge-'));
    expect(bridgeItems).toHaveLength(1);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(bridgeItems)).toBe(1);
    const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-node-bridge-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-node-bridge-'))).toHaveLength(1);
  });

  describe('configured-but-dark silence', () => {
    /** Rows old enough to be silent but carrying no adverse signal — isolates the silence item from content cells. */
    const quietStalePasses = (): string[] => [
      passRow(iso(1600)), passRow(iso(1700)), passRow(iso(1800)),
    ];
    async function bridgeConfig(): Promise<string> {
      const path = join(home, 'node-bridge.json');
      await writeFile(path, JSON.stringify({ enabled: true, owner: 'ashlrai' }));
      return path;
    }
    const alive = { daemonAlive: () => true };

    it('emits a silence item when the config exists, the journal is stale and the daemon is alive', async () => {
      const config = await bridgeConfig();
      const path = await journal('s1', quietStalePasses());
      const items = await nodeBridgeBacklogItems({
        repo: 'ashlrai/phantom', journalPath: path, bridgeConfigPath: config,
        now: new Date(NOW_MS), ...alive,
      });
      expect(items).toHaveLength(1);
      const [item] = items;
      expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'node-bridge' });
      expect(item!.id).toMatch(/^fleet-node-bridge-[0-9a-f]{16}$/);
      expect(item!.title).toBe('Node bridge pass journal has gone silent while configured');
      expect(validBacklogItem(item)).not.toBeNull();
      expect(item!.prompt).toContain('node-bridge.jsonl');
      expect(item!.prompt).toContain('phantom.node-bridge-pass.v1');
      expect(item!.prompt).toContain('node-bridge.json');
      expect(item!.prompt).toContain('daemon.json');
      expect(item!.prompt).toContain('no-change');
      // Stable id: a refresh re-derives the same item.
      const again = await nodeBridgeBacklogItems({
        repo: 'ashlrai/phantom', journalPath: path, bridgeConfigPath: config,
        now: new Date(NOW_MS), ...alive,
      });
      expect(again.map((i) => i.id)).toEqual(items.map((i) => i.id));
    });

    it('leads with the silence verdict ahead of content cells and honours the limit', async () => {
      const config = await bridgeConfig();
      // Fixed stamps: every row is past the silence bound yet the inert
      // signal still meets its own bars (three passes across two UTC days).
      const path = await journal('s2', [
        passRow('2026-11-21T01:00:00.000Z', { inert: 'queue-absent' }),
        passRow('2026-11-21T05:00:00.000Z', { inert: 'queue-absent' }),
        passRow('2026-11-22T01:00:00.000Z', { inert: 'queue-absent' }),
      ]);
      const now = new Date('2026-11-23T12:00:00.000Z');
      const items = await nodeBridgeBacklogItems({
        repo: 'ashlrai/phantom', journalPath: path, bridgeConfigPath: config,
        now, ...alive,
      });
      expect(items.length).toBeGreaterThanOrEqual(2);
      expect(items[0]!.title).toBe('Node bridge pass journal has gone silent while configured');
      expect(items.some((i) => i.title === 'Node bridge passes keep reporting inert: queue-absent')).toBe(true);
      expect(await nodeBridgeBacklogItems({
        repo: 'ashlrai/phantom', journalPath: path, bridgeConfigPath: config, limit: 1,
        now, ...alive,
      })).toHaveLength(1);
    });

    it('stays silent without the config file, with a fresh heartbeat, or with a dead daemon', async () => {
      const path = await journal('s3', quietStalePasses());
      // No config anywhere: designed absence even with stale rows and a live daemon.
      expect(await nodeBridgeBacklogItems({
        repo: 'ashlrai/phantom', journalPath: path, bridgeConfigPath: join(home, 'absent.json'),
        now: new Date(NOW_MS), ...alive,
      })).toEqual([]);
      // Config present but the newest heartbeat is inside the bound.
      const config = await bridgeConfig();
      const fresh = await journal('s4', [passRow(iso(30)), passRow(iso(1600))]);
      const freshItems = await nodeBridgeBacklogItems({
        repo: 'ashlrai/phantom', journalPath: fresh, bridgeConfigPath: config,
        now: new Date(NOW_MS), ...alive,
      });
      expect(freshItems.some((i) => i.title.includes('gone silent'))).toBe(false);
      // Config + stale journal but the daemon is not provably alive.
      expect(await nodeBridgeBacklogItems({
        repo: 'ashlrai/phantom', journalPath: path, bridgeConfigPath: config,
        now: new Date(NOW_MS), daemonAlive: () => false,
      })).toEqual([]);
    });

    it('never treats an empty or never-recorded journal as stale', async () => {
      const config = await bridgeConfig();
      const empty = await journal('s5', []);
      await writeFile(empty, '');
      expect(await nodeBridgeBacklogItems({
        repo: 'ashlrai/phantom', journalPath: empty, bridgeConfigPath: config,
        now: new Date(NOW_MS), ...alive,
      })).toEqual([]);
      // A missing journal is the same 'empty' — absence proves nothing.
      expect(await nodeBridgeBacklogItems({
        repo: 'ashlrai/phantom', journalPath: join(home, 'no-such.jsonl'), bridgeConfigPath: config,
        now: new Date(NOW_MS), ...alive,
      })).toEqual([]);
      // A journal of only foreign/corrupt rows recorded nothing on-contract.
      const foreign = await journal('s6', ['{"v":2,"schema":"other","at":"2026-01-01T00:00:00Z"}', 'not json']);
      expect(await nodeBridgeBacklogItems({
        repo: 'ashlrai/phantom', journalPath: foreign, bridgeConfigPath: config,
        now: new Date(NOW_MS), ...alive,
      })).toEqual([]);
    });

    it('suppresses the check when the journal cannot be read as a file', async () => {
      const config = await bridgeConfig();
      const dir = join(home, 'journal-dir');
      await mkdir(dir, { recursive: true });
      expect(await nodeBridgeBacklogItems({
        repo: 'ashlrai/phantom', journalPath: dir, bridgeConfigPath: config,
        now: new Date(NOW_MS), ...alive,
      })).toEqual([]);
    });

    it('honours a custom silence bound', async () => {
      const config = await bridgeConfig();
      // ~33h-old heartbeat: past the 24h default, inside a 48h bound.
      const path = await journal('s7', quietStalePasses());
      expect(await nodeBridgeBacklogItems({
        repo: 'ashlrai/phantom', journalPath: path, bridgeConfigPath: config, silenceHours: 48,
        now: new Date(NOW_MS), ...alive,
      })).toEqual([]);
      expect(await nodeBridgeBacklogItems({
        repo: 'ashlrai/phantom', journalPath: path, bridgeConfigPath: config, silenceHours: 24,
        now: new Date(NOW_MS), ...alive,
      })).toHaveLength(1);
    });

    it('reads daemon.json ticks[] for liveness when no override is given', async () => {
      const config = await bridgeConfig();
      const path = await journal('s8', quietStalePasses());
      const ashlrRoot = join(home, '.ashlr');
      await mkdir(ashlrRoot, { recursive: true });
      const tick = (minAgo: number) => ({ ts: new Date(NOW_MS - minAgo * 60_000).toISOString() });
      // A live daemon: newest tick inside the window with enough recent ticks.
      await writeFile(join(ashlrRoot, 'daemon.json'), JSON.stringify({ ticks: [tick(1), tick(6), tick(11), tick(16)] }));
      const live = await nodeBridgeBacklogItems({
        repo: 'ashlrai/phantom', journalPath: path, bridgeConfigPath: config, ashlrRoot,
        now: new Date(NOW_MS),
      });
      expect(live).toHaveLength(1);
      expect(live[0]!.title).toBe('Node bridge pass journal has gone silent while configured');
      // A daemon whose ticks all predate the alive window proves nothing.
      await writeFile(join(ashlrRoot, 'daemon.json'), JSON.stringify({ ticks: [tick(7 * 60), tick(7 * 60 + 5), tick(7 * 60 + 10)] }));
      expect(await nodeBridgeBacklogItems({
        repo: 'ashlrai/phantom', journalPath: path, bridgeConfigPath: config, ashlrRoot,
        now: new Date(NOW_MS),
      })).toEqual([]);
      // A just-restarted daemon (fewer than the due-proof ticks) reads not-yet-due.
      await writeFile(join(ashlrRoot, 'daemon.json'), JSON.stringify({ ticks: [tick(1), tick(6)] }));
      expect(await nodeBridgeBacklogItems({
        repo: 'ashlrai/phantom', journalPath: path, bridgeConfigPath: config, ashlrRoot,
        now: new Date(NOW_MS),
      })).toEqual([]);
    });
  });
});

describe('runConfiguredNodeBridge journaling', () => {
  let home: string;
  let runsDir: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    home = await mkdtemp(join(tmpdir(), 'node-bridge-run-'));
    runsDir = join(home, 'runs');
    process.env.HOME = home;
    process.env.ASHLR_HOME = join(home, '.ashlr');
    process.env.ASHLR_RUNS_DIR = runsDir;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  it('journals every completed pass under the host runsRoot metrics dir', async () => {
    // No node-bridge.json, no pool config, no nodes dir, no owner: the pass
    // is inert 'bridge-owner-unset' — but it still completes and journals.
    const report = await runConfiguredNodeBridge({ apply: false, now: NOW });
    expect(report.inert).toBe('bridge-owner-unset');
    expect(report.mode).toBe('dry-run');
    const path = nodeBridgePassJournalPath(runsDir);
    const lines = (await readFile(path, 'utf8')).trim().split('\n');
    expect(lines).toHaveLength(1);
    const row = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(row['schema']).toBe(SCHEMA);
    expect(row['mode']).toBe('dry-run');
    expect(row['inert']).toBe('bridge-owner-unset');
    expect(row['at']).toBe(new Date(NOW).toISOString());
    // An apply pass with the feature disabled journals its own inert code
    // (an owner is required for 'bridge-disabled' to surface — without one
    // runNodeBridge reports 'bridge-owner-unset' first).
    await runConfiguredNodeBridge({ apply: true, owner: 'test-owner', now: NOW + 60_000 });
    const second = JSON.parse((await readFile(path, 'utf8')).trim().split('\n')[1]!) as Record<string, unknown>;
    expect(second['mode']).toBe('apply');
    expect(second['inert']).toBe('bridge-disabled');
  });
});
