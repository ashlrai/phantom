import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CAP_BACKOFF_MAX_ITEMS,
  CAP_BACKOFF_MIN_ADJUSTMENTS,
  CAP_BACKOFF_MIN_DAYS,
  concurrencyCapBacklogItems,
  foldCapBackoffCells,
} from '../src/core/improve/concurrency-cap-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const HOUR = 3_600_000;
const J = (o: Record<string, unknown>): string => JSON.stringify(o);
const NOW = Date.now();
const ago = (hours: number): string => new Date(NOW - hours * HOUR).toISOString();

// Fixed UTC anchors keep the distinct-day assertions independent of the
// wall clock: D2/D1/D0 are three consecutive UTC dates, NOW_MS sits at
// D0 noon so every stamp below lands inside the 168h window.
const NOW_MS = Date.parse('2026-11-20T12:00:00.000Z');
const at = (day: 'D2' | 'D1' | 'D0', hhmm: string): string =>
  ({ D2: '2026-11-18', D1: '2026-11-19', D0: '2026-11-20' })[day] + `T${hhmm}:00.000Z`;

/** The eight signals concurrency.py's zones() emits, all ok unless overridden. */
const ZONES = (danger: string[] = [], warn: string[] = []): Record<string, string> => ({
  load: 'ok', memory_pressure: 'ok', mem_free: 'ok', swap: 'ok',
  disk: 'ok', procs: 'ok', fork: 'ok', rate_limit: 'ok',
  ...Object.fromEntries(danger.map((name) => [name, 'danger'])),
  ...Object.fromEntries(warn.map((name) => [name, 'warn'])),
});

/** A concurrency adjustment row in the producer's exact shape (dispatchd metric()). */
const capRow = (from: number, to: number, reason: string, zones: Record<string, string>, stamp: string, extra?: Record<string, unknown>): string =>
  J({ event: 'concurrency', from, to, reason, zones, ts: stamp, ...extra });

/** A backoff row whose reason suffix matches its danger zones, as the producer writes it. */
const backoffRow = (from: number, to: number, danger: string[], stamp: string, extra?: Record<string, unknown>): string =>
  capRow(from, to, `backoff ${danger.join(',')}`, ZONES(danger), stamp, extra);

describe('foldCapBackoffCells', () => {
  it('groups backoff rows by danger-zone signature with cap-depth stats', () => {
    const cells = foldCapBackoffCells([
      backoffRow(18, 14, ['load'], at('D2', '10:00')),
      backoffRow(14, 11, ['load'], at('D1', '09:00')),
      backoffRow(11, 9, ['load'], at('D0', '08:00')),
      backoffRow(18, 12, ['rate_limit'], at('D2', '11:00')),
    ].join('\n'), NOW_MS, 168 * HOUR);
    expect(cells).toHaveLength(2);
    const main = cells[0]!;
    expect(main.zones).toEqual(['load']);
    expect(main.adjustments).toBe(3);
    expect(main.days).toBe(3);
    expect(main.minTo).toBe(9);
    expect(main.maxDrop).toBe(4);
    expect(main.firstSeen).toBe(at('D2', '10:00'));
    expect(main.lastSeen).toBe(at('D0', '08:00'));
    expect(cells[1]!.zones).toEqual(['rate_limit']);
    expect(cells[1]!.adjustments).toBe(1);
  });

  it('keeps multi-zone signatures distinct and sorts zone names', () => {
    const cells = foldCapBackoffCells([
      backoffRow(18, 14, ['disk', 'load'], at('D2', '10:00')),
      backoffRow(14, 11, ['disk', 'load'], at('D1', '09:00')),
      backoffRow(11, 9, ['disk', 'load'], at('D0', '08:00')),
      backoffRow(18, 14, ['load'], at('D1', '10:00')),
      backoffRow(14, 11, ['load'], at('D0', '09:00')),
      backoffRow(11, 9, ['load'], at('D0', '10:00')),
    ].join('\n'), NOW_MS, 168 * HOUR);
    expect(cells).toHaveLength(2);
    expect(cells[0]!.zones).toEqual(['disk', 'load']);
    expect(cells[1]!.zones).toEqual(['load']);
  });

  it('never cells raise or bounds adjustments, however recurring', () => {
    const cells = foldCapBackoffCells([
      capRow(9, 11, 'raise headroom', ZONES(), at('D2', '10:00')),
      capRow(11, 13, 'raise headroom', ZONES(), at('D1', '09:00')),
      capRow(13, 15, 'raise headroom', ZONES(), at('D0', '08:00')),
      capRow(15, 12, 'bounds', ZONES(), at('D2', '11:00')),
      capRow(12, 10, 'bounds', ZONES(['load']), at('D1', '11:00')),
      capRow(10, 8, 'bounds', ZONES(), at('D0', '11:00')),
    ].join('\n'), NOW_MS, 168 * HOUR);
    expect(cells).toEqual([]);
  });

  it('drops malformed, out-of-contract and unplaceable rows', () => {
    const cells = foldCapBackoffCells([
      // Reason outside the closed vocabulary.
      capRow(18, 14, 'panic', ZONES(['load']), at('D1', '10:00')),
      capRow(18, 14, 'backoff', ZONES(['load']), at('D1', '10:00')),
      capRow(18, 14, 'backoff load,warp_drive', ZONES(['load']), at('D1', '10:00')),
      // Reason suffix disagrees with the zones map's danger set.
      capRow(18, 14, 'backoff load', ZONES(['load', 'disk']), at('D1', '10:00')),
      capRow(18, 14, 'backoff load,disk', ZONES(['load']), at('D1', '10:00')),
      capRow(18, 14, 'backoff load', ZONES(), at('D1', '10:00')),
      // Zones map outside the contract.
      capRow(18, 14, 'backoff load', { load: 'danger', warp_drive: 'ok' }, at('D1', '10:00')),
      capRow(18, 14, 'backoff load', { load: 'critical' }, at('D1', '10:00')),
      capRow(18, 14, 'backoff load', {}, at('D1', '10:00')),
      // Cap fields that are not distinct non-negative integers.
      capRow(14, 14, 'backoff load', ZONES(['load']), at('D1', '10:00')),
      capRow(-1, 4, 'backoff load', ZONES(['load']), at('D1', '10:00')),
      capRow(18.5, 14, 'backoff load', ZONES(['load']), at('D1', '10:00')),
      J({ event: 'concurrency', reason: 'backoff load', zones: ZONES(['load']), ts: at('D1', '10:00') }),
      // Non-concurrency events and unplaceable stamps never count.
      J({ event: 'finish', job: 'RQ-F', lane: 'codex', ts: at('D1', '10:00') }),
      backoffRow(18, 14, ['load'], 'not a date'),
      backoffRow(18, 14, ['load'], '2026-11-10T10:00:00.000Z'),
      backoffRow(18, 14, ['load'], '2026-11-21T10:00:00.000Z'),
      'not json at all',
      // Three valid in-window rows as the control: the drops above must not mask them.
      backoffRow(18, 14, ['load'], at('D2', '10:00')),
      backoffRow(14, 11, ['load'], at('D1', '09:00')),
      backoffRow(11, 9, ['load'], at('D0', '08:00')),
    ].join('\n'), NOW_MS, 168 * HOUR);
    expect(cells).toHaveLength(1);
    expect(cells[0]!.adjustments).toBe(3);
    expect(cells[0]!.minTo).toBe(9);
  });

  it('accepts the alias event-name spellings', () => {
    const cells = foldCapBackoffCells([
      J({ type: 'concurrency', from: 18, to: 14, reason: 'backoff load', zones: ZONES(['load']), ts: at('D2', '10:00') }),
      J({ kind: 'concurrency', from: 14, to: 11, reason: 'backoff load', zones: ZONES(['load']), ts: at('D1', '10:00') }),
      J({ event: 'concurrency', from: 11, to: 9, reason: 'backoff load', zones: ZONES(['load']), ts: at('D0', '09:00') }),
    ].join('\n'), NOW_MS, 168 * HOUR);
    expect(cells).toHaveLength(1);
    expect(cells[0]!.adjustments).toBe(3);
  });
});

describe('concurrencyCapBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'concurrency-cap-backlog-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  async function runsDir(name: string, ledger?: string[]): Promise<string> {
    const dir = join(home, name);
    await mkdir(join(dir, 'metrics'), { recursive: true });
    if (ledger !== undefined) await writeFile(join(dir, 'metrics', 'jobs.jsonl'), ledger.join('\n') + '\n');
    return dir;
  }

  it('emits one item for a recurring backoff cell and validates it', async () => {
    const dir = await runsDir('runs-hit', [
      backoffRow(18, 14, ['load'], ago(50)), backoffRow(14, 11, ['load'], ago(30)), backoffRow(11, 9, ['load'], ago(10)),
      backoffRow(18, 12, ['rate_limit'], ago(5)),
      J({ event: 'finish', job: 'RQ-F', lane: 'codex', ts: ago(5) }),
    ]);
    const items = await concurrencyCapBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW) });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'concurrency-cap' });
    expect(item!.id).toMatch(/^fleet-cap-backoff-[0-9a-f]{16}$/);
    expect(item!.title).toContain('load');
    expect(item!.title).toContain('backing off');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item!.prompt).toContain('concurrency');
    expect(item!.prompt).toContain('backoff');
    expect(item!.prompt).toContain('queue/concurrency.json');
    expect(item!.prompt).toContain('no-change');
  });

  it('emits one item per recurring danger-zone signature', async () => {
    const dir = await runsDir('runs-sigs', [
      backoffRow(18, 14, ['load'], ago(50)), backoffRow(14, 11, ['load'], ago(30)), backoffRow(11, 9, ['load'], ago(10)),
      backoffRow(18, 13, ['rate_limit'], ago(49)), backoffRow(13, 10, ['rate_limit'], ago(29)), backoffRow(10, 8, ['rate_limit'], ago(9)),
      backoffRow(18, 14, ['disk', 'load'], ago(48)), backoffRow(14, 11, ['disk', 'load'], ago(28)), backoffRow(11, 9, ['disk', 'load'], ago(8)),
    ]);
    const items = await concurrencyCapBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW) });
    expect(items).toHaveLength(3);
    expect(new Set(items.map((i) => i.id)).size).toBe(3);
    const prompts = items.map((i) => i.prompt).join('\n');
    expect(prompts).toContain('rate_limit');
    expect(prompts).toContain('disk');
    const rl = items.find((i) => i.prompt.includes('provider 429'))!;
    expect(rl.title).toContain('rate_limit');
  });

  it('emits nothing below the recurring bars of adjustments and days', async () => {
    // Three rows but all inside one UTC day: anchor `now` at UTC noon.
    const day = '2026-11-20';
    const noon = new Date(`${day}T12:00:00.000Z`);
    const sameDay = await runsDir('runs-sameday', [
      backoffRow(18, 14, ['load'], `${day}T06:00:00.000Z`),
      backoffRow(14, 11, ['load'], `${day}T07:00:00.000Z`),
      backoffRow(11, 9, ['load'], `${day}T08:00:00.000Z`),
    ]);
    expect(await concurrencyCapBacklogItems({ repo: 'ashlrai/phantom', runsDir: sameDay, now: noon })).toEqual([]);
    // Two adjustments across two days stays under the count bar.
    const sparse = await runsDir('runs-sparse', [
      backoffRow(18, 14, ['load'], ago(50)), backoffRow(14, 11, ['load'], ago(10)),
    ]);
    expect(await concurrencyCapBacklogItems({ repo: 'ashlrai/phantom', runsDir: sparse, now: new Date(NOW) })).toEqual([]);
    expect(CAP_BACKOFF_MIN_ADJUSTMENTS).toBeGreaterThanOrEqual(3);
    expect(CAP_BACKOFF_MIN_DAYS).toBeGreaterThanOrEqual(2);
  });

  it('emits nothing for a missing ledger or another repository', async () => {
    const empty = await runsDir('runs-empty');
    expect(await concurrencyCapBacklogItems({ repo: 'ashlrai/phantom', runsDir: empty, now: new Date(NOW) })).toEqual([]);
    expect(await concurrencyCapBacklogItems({ repo: 'ashlrai/phantom', runsDir: join(home, 'no-such'), now: new Date(NOW) })).toEqual([]);

    const dir = await runsDir('runs-repo', [
      backoffRow(18, 14, ['load'], ago(50)), backoffRow(14, 11, ['load'], ago(30)), backoffRow(11, 9, ['load'], ago(10)),
    ]);
    expect(await concurrencyCapBacklogItems({ repo: 'ashlrai/other', runsDir: dir, now: new Date(NOW) })).toEqual([]);
    expect(await concurrencyCapBacklogItems({ repo: 'AshlrAI/Phantom', runsDir: dir, now: new Date(NOW) })).toHaveLength(1);
  });

  it('derives stable ids so a refresh re-adds nothing', async () => {
    const dir = await runsDir('runs-stable', [
      backoffRow(18, 14, ['load'], ago(50)), backoffRow(14, 11, ['load'], ago(30)), backoffRow(11, 9, ['load'], ago(10)),
    ]);
    const opts = { repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW) };
    const first = await concurrencyCapBacklogItems(opts);
    const second = await concurrencyCapBacklogItems(opts);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
  });

  it('states a truncated tail as a lower bound in the prompt', async () => {
    const dir = await runsDir('runs-trunc', []);
    await writeFile(join(dir, 'metrics', 'jobs.jsonl'),
      'x'.repeat(32 * 1024) + '\n' + [
        backoffRow(18, 14, ['load'], ago(50)), backoffRow(14, 11, ['load'], ago(30)), backoffRow(11, 9, ['load'], ago(10)),
      ].join('\n') + '\n');
    const items = await concurrencyCapBacklogItems({
      repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW), ledgerLimit: 16 * 1024,
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('lower bound');
  });

  it('honours the item limit', async () => {
    const dir = await runsDir('runs-limit', [
      backoffRow(18, 14, ['load'], ago(50)), backoffRow(14, 11, ['load'], ago(30)), backoffRow(11, 9, ['load'], ago(10)),
      backoffRow(18, 13, ['rate_limit'], ago(49)), backoffRow(13, 10, ['rate_limit'], ago(29)), backoffRow(10, 8, ['rate_limit'], ago(9)),
      backoffRow(18, 14, ['fork'], ago(48)), backoffRow(14, 11, ['fork'], ago(28)), backoffRow(11, 9, ['fork'], ago(8)),
    ]);
    const all = await concurrencyCapBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW) });
    expect(all).toHaveLength(3);
    const limited = await concurrencyCapBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW), limit: 1 });
    expect(limited).toHaveLength(1);
    expect(CAP_BACKOFF_MAX_ITEMS).toBeGreaterThan(0);
  });

  it('appends cap-backoff items through discovery and dedupes on refresh', async () => {
    const runs = join(home, '.ashlr-runs');
    await mkdir(join(runs, 'metrics'), { recursive: true });
    await writeFile(join(runs, 'metrics', 'jobs.jsonl'), [
      backoffRow(18, 14, ['load'], ago(50)), backoffRow(14, 11, ['load'], ago(30)), backoffRow(11, 9, ['load'], ago(10)),
    ].join('\n') + '\n');
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    const capItems = first.items.filter((i) => i.id.startsWith('fleet-cap-backoff-'));
    expect(capItems).toHaveLength(1);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(capItems)).toBe(1);
    const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-cap-backoff-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-cap-backoff-'))).toHaveLength(1);
  });
});
