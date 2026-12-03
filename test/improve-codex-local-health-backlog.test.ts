import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CODEX_LOCAL_MIN_DAYS,
  CODEX_LOCAL_MIN_ROWS,
  CODEX_LOCAL_TAIL_BYTES,
  CODEX_LOCAL_WINDOW_HOURS,
  codexLocalHealthBacklogItems,
  codexLocalHealthCells,
  foldCodexLocalHealthEvents,
} from '../src/core/improve/codex-local-health-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const DAY = 86_400_000;
const NOW_MS = Date.parse('2026-12-01T12:00:00.000Z');
/** dispatch-events.log stamp `msAgo` milliseconds before NOW_MS, in the writer's 'YYYY-MM-DD HH:MM:SS' local-as-UTC shape. */
const stamp = (msAgo: number): string => new Date(NOW_MS - msAgo).toISOString().slice(0, 19).replace('T', ' ');

const ENDPOINT = 'http://127.0.0.1:8123/v1/models';

/** One codex-local health verdict line in the writer's shape (dispatchd.py _local_healthy → runs-root dispatch-events.log). */
function healthLine(endpoint: string, msAgo: number): string {
  return `${stamp(msAgo)} codex-local unhealthy (${endpoint}); codex-local jobs requeued this tick`;
}
const UNHEALTHY = (msAgo: number, endpoint = ENDPOINT) => healthLine(endpoint, msAgo);
const DRIFT = (body: string, msAgo: number) => `${stamp(msAgo)} ${body}`;
const LAUNCH = (job: string, lane: string, msAgo: number) =>
  `${stamp(msAgo)} LAUNCH ${job} ashlrai/phantom ${lane} mid`;

/**
 * n unhealthy rows spread across `days` distinct UTC days ending
 * today — the recurring shape a sustained backend outage produces
 * (the writer emits at most one row per tick).
 */
function unhealthySeries(rowsPerDay: number, days: number): string[] {
  const rows: string[] = [];
  for (let d = 0; d < days; d++) {
    for (let i = 0; i < rowsPerDay; i++) {
      rows.push(UNHEALTHY(d * DAY + i * 600_000));
    }
  }
  return rows;
}

describe('foldCodexLocalHealthEvents', () => {
  it('keeps only in-window codex-local family rows whose bodies parse under the pinned grammar', () => {
    const rows = [
      UNHEALTHY(3_600_000),
      UNHEALTHY(7_200_000, 'http://127.0.0.1:9999/v1/models'), // a different probed endpoint still parses — recorded verbatim
      UNHEALTHY(CODEX_LOCAL_WINDOW_HOURS * 3_600_000 + 3_600_000), // outside window
      UNHEALTHY(-3_600_000), // future timestamp
      `${stamp(3_600_000)} codex-local unhealthy`, // missing the parenthesized tail — drift
      `${stamp(3_600_000)} codex-local unhealthy (); codex-local jobs requeued this tick`, // empty endpoint — drift
      `${stamp(3_600_000)} codex-local unhealthy (http://x y); codex-local jobs requeued this tick`, // space inside parens — drift
      `${stamp(3_600_000)} codex-local unhealthy (${ENDPOINT}); codex-local jobs requeued`, // missing 'this tick' — drift
      `${stamp(3_600_000)} codex-local`, // bare family token, no trailing space — malformed
      `${stamp(3_600_000)} codex-local `, // family prefix with an empty body — malformed
      `${stamp(3_600_000)} codex-localfoo unhealthy (${ENDPOINT}); codex-local jobs requeued this tick`, // lookalike prefix — not the family, skipped
      `${stamp(3_600_000)} repo priority requests unavailable: OSError`, // the journal's other lowercase line — not this feed's evidence
      `${stamp(3_600_000)} SLOTS codex-local 4->2 disk gate halve`, // uppercase verb naming the lane — another feed's evidence
      `${stamp(3_600_000)} LAUNCH RQ-1 ashlrai/phantom codex-local fast`, // in-window codex-local launch — context
      `${stamp(3_600_000)} LAUNCH RQ-2 ashlrai/phantom claude mid`, // other lane — skipped
      `${stamp(3_600_000)} LAUNCH_GAVE_UP RQ-3 reason=x class=y attempts=1 (not requeued)`, // LAUNCH_ verb, not LAUNCH — skipped
      `${stamp(3_600_000)} LAUNCH RQ-4 ashlrai/phantom codex-local`, // missing tier — not the pinned launch shape
      'not an event line',
      `${stamp(3_600_000)} corrupt lowercase-kind`, // timestamped but outside every feed's family — skipped here
      '',
    ].join('\n');
    const fold = foldCodexLocalHealthEvents(rows, NOW_MS, CODEX_LOCAL_WINDOW_HOURS);

    const unhealthy = fold.cells.find((c) => c.cellKey === 'unhealthy');
    expect(unhealthy).toMatchObject({ kind: 'unhealthy', rows: 2, days: 1 });
    expect(unhealthy!.endpointDistinct).toBe(2);
    expect(unhealthy!.endpoints).toEqual([
      { endpoint: ENDPOINT, rows: 1 },
      { endpoint: 'http://127.0.0.1:9999/v1/models', rows: 1 },
    ]);
    expect(unhealthy!.samples).toEqual([]);
    expect(unhealthy!.firstSeen).not.toBeNull();
    expect(unhealthy!.lastSeen).not.toBeNull();

    // Drift lands in the single unrecognized cell, never a typed cell.
    const drift = fold.cells.find((c) => c.cellKey === 'fleet:unrecognized');
    expect(drift).toMatchObject({ kind: 'unrecognized', rows: 4 });
    expect(drift!.samples).toContain('codex-local unhealthy');
    expect(drift!.samples).toContain('codex-local unhealthy (); codex-local jobs requeued this tick');
    expect(drift!.endpoints).toEqual([]);

    // Launch context: only the well-formed codex-local LAUNCH counts.
    expect(fold.codexLocalLaunches).toBe(1);
    expect(fold.launchFirstSeen).not.toBeNull();
    expect(fold.launchLastSeen).not.toBeNull();
    // Two family rows with empty/bare bodies are malformed; the
    // lookalike and non-family rows are not this feed's accounting.
    expect(fold.malformedLines).toBe(2);
  });

  it('treats an empty endpoint and whitespace variants as drift, never as health', () => {
    const rows = [
      `${stamp(3_600_000)} codex-local unhealthy (${ENDPOINT} ); codex-local jobs requeued this tick`, // space before paren-close — drift
      `${stamp(3_700_000)} codex-local  unhealthy (${ENDPOINT}); codex-local jobs requeued this tick`, // double space — drift
      `${stamp(3_800_000)} codex-local unhealthy(${ENDPOINT}); codex-local jobs requeued this tick`, // missing space — drift
    ].join('\n');
    const fold = foldCodexLocalHealthEvents(rows, NOW_MS, CODEX_LOCAL_WINDOW_HOURS);
    expect(fold.cells.find((c) => c.cellKey === 'unhealthy')).toBeUndefined();
    expect(fold.cells.find((c) => c.cellKey === 'fleet:unrecognized')!.rows).toBe(3);
  });

  it('bounds drift samples and endpoint tallies and keeps first/last seen ISO bounds', () => {
    const rows = [
      `${stamp(9_000_000)} codex-local unhealthy-ish drift one`,
      `${stamp(3_600_000)} codex-local unhealthy-ish drift two`,
      `${stamp(3_700_000)} codex-local unhealthy-ish drift one`,
      ...Array.from({ length: 5 }, (_, i) => UNHEALTHY(4_000_000 + i * 1000, `http://127.0.0.1:${8000 + i}/v1/models`)),
    ];
    const fold = foldCodexLocalHealthEvents(rows.join('\n'), NOW_MS, CODEX_LOCAL_WINDOW_HOURS);
    const drift = fold.cells.find((c) => c.cellKey === 'fleet:unrecognized')!;
    expect(drift.rows).toBe(3);
    expect(drift.samples).toEqual(['codex-local unhealthy-ish drift one', 'codex-local unhealthy-ish drift two']);
    const unhealthy = fold.cells.find((c) => c.cellKey === 'unhealthy')!;
    expect(unhealthy.endpointDistinct).toBe(5);
    expect(unhealthy.endpoints).toHaveLength(3);
    expect(unhealthy.firstSeen! < unhealthy.lastSeen!).toBe(true);
  });
});

describe('codexLocalHealthCells', () => {
  it('emits the unhealthy cell on the recorded-verdict bar across distinct UTC days', () => {
    const rows = unhealthySeries(CODEX_LOCAL_MIN_ROWS, CODEX_LOCAL_MIN_DAYS);
    const cells = codexLocalHealthCells(foldCodexLocalHealthEvents(rows.join('\n'), NOW_MS, CODEX_LOCAL_WINDOW_HOURS));
    expect(cells.map((c) => c.cellKey)).toEqual(['unhealthy']);
  });

  it('does not emit a cell below the verdict or day bars', () => {
    // Under the verdict bar: two ticks is an ordinary blip.
    const few = [UNHEALTHY(3_600_000), UNHEALTHY(DAY + 100_000)];
    expect(codexLocalHealthCells(foldCodexLocalHealthEvents(few.join('\n'), NOW_MS, CODEX_LOCAL_WINDOW_HOURS))).toEqual([]);

    // Under the day bar: enough verdicts, one UTC day only — a single incident.
    const oneDay = unhealthySeries(CODEX_LOCAL_MIN_ROWS + 3, 1);
    expect(codexLocalHealthCells(foldCodexLocalHealthEvents(oneDay.join('\n'), NOW_MS, CODEX_LOCAL_WINDOW_HOURS))).toEqual([]);
  });

  it('emits the drift cell on the same bars and never emits launches alone', () => {
    const launchesOnly = [LAUNCH('RQ-1', 'codex-local', 3_600_000), LAUNCH('RQ-2', 'codex-local', DAY + 3_600_000)];
    expect(codexLocalHealthCells(foldCodexLocalHealthEvents(launchesOnly.join('\n'), NOW_MS, CODEX_LOCAL_WINDOW_HOURS))).toEqual([]);

    const rows = [
      ...unhealthySeries(CODEX_LOCAL_MIN_ROWS, CODEX_LOCAL_MIN_DAYS),
      ...Array.from({ length: CODEX_LOCAL_MIN_ROWS * CODEX_LOCAL_MIN_DAYS }, (_, i) =>
        DRIFT('codex-local unhealthy-ish drift', (i % CODEX_LOCAL_MIN_DAYS) * DAY + i * 60_000)),
    ];
    const cells = codexLocalHealthCells(foldCodexLocalHealthEvents(rows.join('\n'), NOW_MS, CODEX_LOCAL_WINDOW_HOURS));
    expect(cells.map((c) => c.cellKey).sort()).toEqual(['fleet:unrecognized', 'unhealthy']);
  });
});

describe('codexLocalHealthBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
  const NOW = new Date(NOW_MS);

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'codex-local-health-backlog-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  /** A runs dir whose root dispatch-events.log carries the given lines. */
  async function runsDir(name: string, rows: string[]): Promise<string> {
    const dir = join(home, name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'dispatch-events.log'), rows.join('\n') + '\n');
    return dir;
  }

  it('emits an item for unhealthy verdicts recurring across days and quotes the endpoint and launch context', async () => {
    const rows = [
      ...unhealthySeries(CODEX_LOCAL_MIN_ROWS, CODEX_LOCAL_MIN_DAYS),
      LAUNCH('RQ-1', 'codex-local', 3_700_000),
      LAUNCH('RQ-2', 'claude', 3_800_000),
    ];
    const dir = await runsDir('runs-unhealthy', rows);
    const items = await codexLocalHealthBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'codex-local-health' });
    expect(item!.id).toMatch(/^fleet-codex-local-health-[0-9a-f]{16}$/);
    expect(item!.title).toContain('loopback health probe');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item!.prompt).toContain('codex-local unhealthy');
    expect(item!.prompt).toContain('dispatch-events.log');
    expect(item!.prompt).toContain('_local_healthy');
    expect(item!.prompt).toContain(ENDPOINT);
    expect(item!.prompt).toContain('1 LAUNCH line(s)');
    expect(item!.prompt).toContain('lower bound');
    expect(item!.prompt).toContain('no-change');
    expect(item!.prompt).not.toContain('truncated at the bounded read');
  });

  it('says no codex-local launch was recorded when the window holds none', async () => {
    const rows = unhealthySeries(CODEX_LOCAL_MIN_ROWS, CODEX_LOCAL_MIN_DAYS);
    const dir = await runsDir('runs-dark', rows);
    const items = await codexLocalHealthBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('No LAUNCH line for the codex-local lane');
  });

  it('emits an item for codex-local drift recurring across days', async () => {
    const rows = Array.from({ length: CODEX_LOCAL_MIN_ROWS * CODEX_LOCAL_MIN_DAYS }, (_, i) =>
      DRIFT('codex-local unhealthy-ish drift', (i % CODEX_LOCAL_MIN_DAYS) * DAY + i * 60_000));
    const dir = await runsDir('runs-drift', rows);
    const items = await codexLocalHealthBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('outside the writer');
    expect(items[0]!.prompt).toContain('codex-local unhealthy-ish drift');
  });

  it('emits nothing for missing evidence, another repository, or below-bar patterns', async () => {
    expect(await codexLocalHealthBacklogItems({ repo: 'ashlrai/phantom', runsDir: join(home, 'nope'), now: NOW })).toEqual([]);
    const empty = await runsDir('runs-empty', []);
    expect(await codexLocalHealthBacklogItems({ repo: 'ashlrai/phantom', runsDir: empty, now: NOW })).toEqual([]);

    // A couple of verdicts is an ordinary blip, not a pattern.
    const quiet = [UNHEALTHY(3_600_000), UNHEALTHY(7_200_000)];
    const dirQuiet = await runsDir('runs-quiet', quiet);
    expect(await codexLocalHealthBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirQuiet, now: NOW })).toEqual([]);

    // Verdicts below the distinct-day bar.
    const oneDay = unhealthySeries(CODEX_LOCAL_MIN_ROWS + 2, 1);
    const dirOneDay = await runsDir('runs-oneday', oneDay);
    expect(await codexLocalHealthBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirOneDay, now: NOW })).toEqual([]);

    // Launches alone never emit — healthy ticks are not evidence.
    const launches = [LAUNCH('RQ-1', 'codex-local', 3_600_000), LAUNCH('RQ-2', 'codex-local', DAY + 3_600_000)];
    const dirLaunches = await runsDir('runs-launches', launches);
    expect(await codexLocalHealthBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirLaunches, now: NOW })).toEqual([]);

    expect(await codexLocalHealthBacklogItems({ repo: 'ashlrai/lexicon', runsDir: dirQuiet, now: NOW })).toEqual([]);
    expect(await codexLocalHealthBacklogItems({ repo: '', runsDir: dirQuiet, now: NOW })).toEqual([]);
  });

  it('states truncation as a lower bound in every prompt', async () => {
    // Drift rows carry no unconditional lower-bound phrasing, so the
    // phrase can only come from the truncation note itself.
    const rows = Array.from({ length: CODEX_LOCAL_MIN_ROWS * CODEX_LOCAL_MIN_DAYS }, (_, i) =>
      DRIFT('codex-local unhealthy-ish drift', (i % CODEX_LOCAL_MIN_DAYS) * DAY + i * 60_000));
    // Pad the journal past the 8 MiB tail so the read reports truncated.
    const pad = 'x'.repeat(CODEX_LOCAL_TAIL_BYTES + 1024);
    const dir = await runsDir('runs-trunc', []);
    await writeFile(join(dir, 'dispatch-events.log'), pad + '\n' + rows.join('\n') + '\n');
    const items = await codexLocalHealthBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((i) => i.prompt.includes('truncated at the bounded read'))).toBe(true);
  });

  it('derives stable ids so a refresh re-adds nothing and honours the limit', async () => {
    const rows = [
      ...unhealthySeries(CODEX_LOCAL_MIN_ROWS, CODEX_LOCAL_MIN_DAYS),
      ...Array.from({ length: CODEX_LOCAL_MIN_ROWS * CODEX_LOCAL_MIN_DAYS }, (_, i) =>
        DRIFT('codex-local unhealthy-ish drift', (i % CODEX_LOCAL_MIN_DAYS) * DAY + i * 60_000)),
    ];
    const dir = await runsDir('runs-stable', rows);
    const opts = { repo: 'ashlrai/phantom', runsDir: dir, now: NOW };
    const first = await codexLocalHealthBacklogItems(opts);
    const second = await codexLocalHealthBacklogItems(opts);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(first).toHaveLength(2);
    expect(first.every((i) => validBacklogItem(i) !== null)).toBe(true);
    const limited = await codexLocalHealthBacklogItems({ ...opts, limit: 1 });
    expect(limited).toHaveLength(1);
    expect(first.map((i) => i.id)).toContain(limited[0]!.id);
  });

  it('appends codex-local-health items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW_MS);
    try {
      const runs = join(home, '.ashlr-runs');
      await mkdir(runs, { recursive: true });
      await writeFile(join(runs, 'dispatch-events.log'), unhealthySeries(CODEX_LOCAL_MIN_ROWS, CODEX_LOCAL_MIN_DAYS).join('\n') + '\n');
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      const items = first.items.filter((i) => i.id.startsWith('fleet-codex-local-health-'));
      expect(items).toHaveLength(1);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(items)).toBe(1);
      const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-codex-local-health-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-codex-local-health-'))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
