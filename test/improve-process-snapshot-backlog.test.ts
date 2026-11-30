import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PROCESS_SNAPSHOT_FRESH_MS,
  parseProcessSnapshotDocument,
  parseStatusLastTick,
  processSnapshotBacklogItems,
} from '../src/core/improve/process-snapshot-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const MIN = 60_000;
/** The writer's own stamp shape: local 'YYYY-MM-DDTHH:MM:SS%z' — UTC here with a +0000 offset. */
const stamp = (ms: number): string => {
  const d = new Date(ms);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}T${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}+0000`;
};
const snapshotDoc = (ms: number, known: boolean, reason: string | null = null): string =>
  JSON.stringify({ observed_at: stamp(ms), known, reason }, null, 1);
const statusDoc = (ms: number): string =>
  JSON.stringify({ schema: 'dispatchd.status.v1', last_tick: stamp(ms), paused: null, lanes: {} }, null, 1);

describe('parseProcessSnapshotDocument', () => {
  it('validates the writer contract: boolean known, parseable observed_at, optional reason', () => {
    const ms = Date.parse('2026-11-28T19:26:38.000Z');
    expect(parseProcessSnapshotDocument(snapshotDoc(ms, true))).toEqual({ observedAtMs: ms, known: true, reason: null });
    const bad = parseProcessSnapshotDocument(snapshotDoc(ms, false, 'ps: command not found'));
    expect(bad).toMatchObject({ observedAtMs: ms, known: false, reason: 'ps: command not found' });
  });

  it('flattens, scrubs and caps recorded reason text', () => {
    const ms = Date.parse('2026-11-28T19:26:38.000Z');
    const doc = JSON.stringify({ observed_at: stamp(ms), known: false, reason: `line one\nline two ${'x'.repeat(400)}` });
    const parsed = parseProcessSnapshotDocument(doc);
    expect(parsed!.reason).not.toContain('\n');
    expect(parsed!.reason!.length).toBeLessThanOrEqual(200);
  });

  it('rejects off-contract shapes', () => {
    const ms = Date.parse('2026-11-28T19:26:38.000Z');
    expect(parseProcessSnapshotDocument('not json')).toBeNull();
    expect(parseProcessSnapshotDocument('[1,2]')).toBeNull();
    expect(parseProcessSnapshotDocument('{"observed_at":"' + stamp(ms) + '"}')).toBeNull(); // no known
    expect(parseProcessSnapshotDocument(JSON.stringify({ observed_at: stamp(ms), known: 'false' }))).toBeNull(); // string known
    expect(parseProcessSnapshotDocument(JSON.stringify({ observed_at: 'not a time', known: false }))).toBeNull();
    expect(parseProcessSnapshotDocument(JSON.stringify({ observed_at: stamp(ms), known: false, reason: 42 }))).not.toBeNull(); // reason off-type tolerated as absent
    expect(parseProcessSnapshotDocument(JSON.stringify({ observed_at: stamp(ms), known: false, reason: 42 }))!.reason).toBeNull();
  });
});

describe('parseStatusLastTick', () => {
  it('reads last_tick only from a dispatchd.status.v1 document', () => {
    const ms = Date.parse('2026-11-28T19:20:00.000Z');
    expect(parseStatusLastTick(statusDoc(ms))).toBe(ms);
    expect(parseStatusLastTick('{"schema":"other.v1","last_tick":"' + stamp(ms) + '"}')).toBeNull();
    expect(parseStatusLastTick('{"schema":"dispatchd.status.v1"}')).toBeNull();
    expect(parseStatusLastTick('garbage')).toBeNull();
  });
});

describe('processSnapshotBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
  const NOW = new Date('2026-11-28T12:00:00.000Z');
  const NOW_MS = NOW.getTime();

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'process-snapshot-backlog-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  /** A runs dir holding queue/process-snapshot.json (and optionally queue/status.json). */
  async function runsDir(name: string, snapshot?: string, status?: string): Promise<string> {
    const dir = join(home, name);
    await mkdir(join(dir, 'queue'), { recursive: true });
    if (snapshot !== undefined) await writeFile(join(dir, 'queue', 'process-snapshot.json'), snapshot);
    if (status !== undefined) await writeFile(join(dir, 'queue', 'status.json'), status);
    return dir;
  }

  it('emits one item on a fresh known:false verdict the status stamp cannot disprove', async () => {
    const observed = NOW_MS - 5 * MIN;
    const dir = await runsDir('runs-blind',
      snapshotDoc(observed, false, 'ps: command not found'),
      statusDoc(observed - 10 * MIN)); // last completed tick predates the failed one
    const items = await processSnapshotBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'process-snapshot' });
    expect(item.id).toMatch(/^fleet-process-snapshot-[0-9a-f]{16}$/);
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.title).toContain('process snapshot');
    expect(item.prompt).toContain('known=false');
    expect(item.prompt).toContain('process-snapshot.json');
    expect(item.prompt).toContain('status.json');
    expect(item.prompt).toContain('ps: command not found');
    expect(item.prompt).toContain('no-change');
  });

  it('emits when status.json is missing or unreadable — recovery unproven, said honestly', async () => {
    const observed = NOW_MS - 5 * MIN;
    const missing = await runsDir('runs-no-status', snapshotDoc(observed, false));
    const items = await processSnapshotBacklogItems({ repo: 'ashlrai/phantom', runsDir: missing, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('unverified');

    const bad = await runsDir('runs-bad-status', snapshotDoc(observed, false), 'not json');
    expect(await processSnapshotBacklogItems({ repo: 'ashlrai/phantom', runsDir: bad, now: NOW })).toHaveLength(1);
  });

  it('stays silent on a healthy verdict, a stale stamp, a future stamp, or proven recovery', async () => {
    // known:true is the healthy verdict.
    const healthy = await runsDir('runs-healthy', snapshotDoc(NOW_MS - 5 * MIN, true), statusDoc(NOW_MS - 5 * MIN));
    expect(await processSnapshotBacklogItems({ repo: 'ashlrai/phantom', runsDir: healthy, now: NOW })).toEqual([]);

    // observed_at older than the freshness bound: the writer stopped — a dead
    // dispatcher is a different failure the tick journals own.
    const stale = await runsDir('runs-stale',
      snapshotDoc(NOW_MS - PROCESS_SNAPSHOT_FRESH_MS - MIN, false), statusDoc(NOW_MS - PROCESS_SNAPSHOT_FRESH_MS - 2 * MIN));
    expect(await processSnapshotBacklogItems({ repo: 'ashlrai/phantom', runsDir: stale, now: NOW })).toEqual([]);

    // A stamp ahead of the clock is off-contract.
    const future = await runsDir('runs-future', snapshotDoc(NOW_MS + MIN, false));
    expect(await processSnapshotBacklogItems({ repo: 'ashlrai/phantom', runsDir: future, now: NOW })).toEqual([]);

    // status.json last_tick at or after the failed snapshot proves a later
    // tick completed — the blindness was transient and already recovered.
    const recovered = await runsDir('runs-recovered',
      snapshotDoc(NOW_MS - 5 * MIN, false), statusDoc(NOW_MS - 4 * MIN));
    expect(await processSnapshotBacklogItems({ repo: 'ashlrai/phantom', runsDir: recovered, now: NOW })).toEqual([]);
    const sameTick = await runsDir('runs-sametick',
      snapshotDoc(NOW_MS - 5 * MIN, false), statusDoc(NOW_MS - 5 * MIN));
    expect(await processSnapshotBacklogItems({ repo: 'ashlrai/phantom', runsDir: sameTick, now: NOW })).toEqual([]);
  });

  it('emits nothing for a missing or malformed snapshot, or another repository', async () => {
    expect(await processSnapshotBacklogItems({ repo: 'ashlrai/phantom', runsDir: join(home, 'no-such'), now: NOW })).toEqual([]);
    const malformed = await runsDir('runs-malformed', '{"observed_at":"oops","known":"yes"}');
    expect(await processSnapshotBacklogItems({ repo: 'ashlrai/phantom', runsDir: malformed, now: NOW })).toEqual([]);

    const dir = await runsDir('runs-repo', snapshotDoc(NOW_MS - 5 * MIN, false), statusDoc(NOW_MS - 10 * MIN));
    expect(await processSnapshotBacklogItems({ repo: 'ashlrai/other', runsDir: dir, now: NOW })).toEqual([]);
    expect(await processSnapshotBacklogItems({ repo: 'AshlrAI/Phantom', runsDir: dir, now: NOW })).toHaveLength(1);
  });

  it('honours path overrides and derives a stable id so a refresh re-adds nothing', async () => {
    const observed = NOW_MS - 5 * MIN;
    const snap = join(home, 'custom-snapshot.json');
    const stat = join(home, 'custom-status.json');
    await writeFile(snap, snapshotDoc(observed, false));
    await writeFile(stat, statusDoc(observed - 10 * MIN));
    const opts = { repo: 'ashlrai/phantom', snapshotPath: snap, statusPath: stat, now: NOW };
    const first = await processSnapshotBacklogItems(opts);
    const second = await processSnapshotBacklogItems(opts);
    expect(first).toHaveLength(1);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
  });

  it('appends the item through discovery and dedupes on refresh', async () => {
    // discoverBacklog reads the real clock: the snapshot must be fresh at
    // real now, and status.json's last_tick must predate it.
    const runs = join(home, '.ashlr-runs');
    await mkdir(join(runs, 'queue'), { recursive: true });
    const observed = Date.now() - 60_000;
    await writeFile(join(runs, 'queue', 'process-snapshot.json'), snapshotDoc(observed, false, 'ps: boom'));
    await writeFile(join(runs, 'queue', 'status.json'), statusDoc(observed - 120_000));
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    const snapItems = first.items.filter((i) => i.id.startsWith('fleet-process-snapshot-'));
    expect(snapItems).toHaveLength(1);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(snapItems)).toBe(1);
    const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-process-snapshot-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-process-snapshot-'))).toHaveLength(1);
  });
});
