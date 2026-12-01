import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  actionIntentCells,
  actionIntentsBacklogItems,
  FLEET_ACT_MIN_DAYS,
  FLEET_ACT_MIN_INTENTS,
  FLEET_ACT_VOLUME_MIN_DAYS,
  FLEET_ACT_VOLUME_MIN_INTENTS,
  FLEET_ACT_WINDOW_MS,
  foldActionJournal,
} from '../src/core/improve/action-intents-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const J = (o: Record<string, unknown>): string => JSON.stringify(o);

/** Fixed evaluation instant; fixture `at` stamps are ISO like recordFleetAction writes. */
const NOW_MS = Date.parse('2026-11-30T12:00:00.000Z');
/** ISO timestamp `msAgo` milliseconds before NOW_MS. */
const iso = (msAgo: number): string => new Date(NOW_MS - msAgo).toISOString();

/** Deterministic uuid-shaped ids — the writer emits randomUUID(), the fold only checks the shape. */
let seq = 0;
const nextId = (): string => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;

/** One action-intent row in the producer's shape; spec keys override the defaults. */
function intentRow(atIso: string, spec: Record<string, unknown> = {}): string {
  return J({
    v: 1,
    id: nextId(),
    at: atIso,
    verb: 'kill',
    target: '/h/.ashlr/router-queue',
    dryRun: true,
    status: 'intent',
    ...spec,
  });
}

/** n intents for one verb spread across `days` distinct UTC days, `perDay` each. */
function verbSeries(verb: string, days: number, perDay: number, spec: Record<string, unknown> = {}): string[] {
  const rows: string[] = [];
  for (let d = 0; d < days; d++) {
    for (let i = 0; i < perDay; i++) {
      rows.push(intentRow(iso(d * DAY + i * HOUR), { verb, ...spec }));
    }
  }
  return rows;
}

const ROOTS = { queueRoot: '/h/.ashlr/router-queue', leaderRoot: '/h/.ashlr/vision/leader' };

describe('foldActionJournal', () => {
  it('keeps only in-window contract-valid intent rows', () => {
    const rows = [
      intentRow(iso(0)),
      intentRow(iso(HOUR), { verb: 'pause', target: '/h/.ashlr/vision/leader' }),
      // Off-contract envelopes — each counts invalid, never guessed.
      J({ ...JSON.parse(intentRow(iso(0))), v: 2 }),
      J({ ...JSON.parse(intentRow(iso(0))), id: 'not-a-uuid' }),
      intentRow(iso(0), { verb: 'explode' }),
      intentRow(iso(0), { target: 'relative/path' }),
      intentRow(iso(0), { target: '/etc/passwd' }),
      intentRow(iso(0), { target: '/h/.ashlr/other' }),
      intentRow(iso(0), { target: '/h/.ashlr/router-queue-evil' }),
      J({ ...JSON.parse(intentRow(iso(0))), dryRun: false }),
      J({ ...JSON.parse(intentRow(iso(0))), status: 'applied' }),
      intentRow('not a date'),
      intentRow(iso(0), { at: new Date(-1).toISOString() }),
      'not json {"v":1',
      '',
      // Out-of-window and beyond the +300 s skew: skipped as non-evidence, not invalid.
      intentRow(iso(FLEET_ACT_WINDOW_MS + 10_000)),
      intentRow(new Date(NOW_MS + 600_000).toISOString()),
    ].join('\n');
    const fold = foldActionJournal(rows, NOW_MS, FLEET_ACT_WINDOW_MS, ROOTS);
    expect(fold.records).toBe(2);
    // Twelve contract failures count invalid; the two out-of-window/future
    // rows are skipped silently. '/h/.ashlr/router-queue-evil' fails
    // confinement — a sibling prefix, not a descendant, of the queue root.
    expect(fold.invalidRows).toBe(12);
    expect(fold.verbs.get('kill')?.intents).toBe(1);
    expect(fold.verbs.get('pause')?.intents).toBe(1);
    expect(fold.days.size).toBe(1);
  });

  it('accepts targets at the roots and inside them, and labels them relative', () => {
    const rows = [
      intentRow(iso(0), { target: '/h/.ashlr/router-queue' }),
      intentRow(iso(HOUR), { target: '/h/.ashlr/router-queue/jobs/RQ-1' }),
      intentRow(iso(2 * HOUR), { verb: 'pause', target: '/h/.ashlr/vision/leader' }),
      intentRow(iso(3 * HOUR), { verb: 'pause', target: '/h/.ashlr/vision/leader/memo.md' }),
      // '..' escapes refuse confinement exactly like the writer's within().
      intentRow(iso(4 * HOUR), { target: '/h/.ashlr/router-queue/../secret' }),
    ].join('\n');
    const fold = foldActionJournal(rows, NOW_MS, FLEET_ACT_WINDOW_MS, ROOTS);
    // relative() normalizes '..' — '/h/.ashlr/router-queue/../secret' resolves
    // to '/h/.ashlr/secret', outside both roots, so it is invalid.
    expect(fold.records).toBe(4);
    expect(fold.invalidRows).toBe(1);
    const kill = fold.verbs.get('kill')!;
    expect([...kill.targets.keys()].sort()).toEqual(['router-queue', 'router-queue/jobs/RQ-1']);
    const pause = fold.verbs.get('pause')!;
    expect([...pause.targets.keys()].sort()).toEqual(['vision/leader', 'vision/leader/memo.md']);
  });
});

describe('actionIntentCells', () => {
  it('emits a verb cell only at the intent and day bars', () => {
    // Below the intent bar: 2 days × 1 = 2 intents < 3.
    const few = foldActionJournal(
      verbSeries('kill', FLEET_ACT_MIN_DAYS, FLEET_ACT_MIN_INTENTS - 2).join('\n'),
      NOW_MS, FLEET_ACT_WINDOW_MS, ROOTS);
    expect(few.verbs.get('kill')!.intents).toBe(2);
    expect(actionIntentCells(few)).toEqual([]);

    // Enough intents but one day only — a burst, not a pattern.
    const oneDay = foldActionJournal(
      verbSeries('kill', 1, FLEET_ACT_MIN_INTENTS + 2).join('\n'),
      NOW_MS, FLEET_ACT_WINDOW_MS, ROOTS);
    expect(oneDay.verbs.get('kill')!.days.size).toBe(1);
    expect(actionIntentCells(oneDay)).toEqual([]);

    // At the bar: 2 days × 2 per day = 4 intents ≥ 3 across 2 days.
    const atBar = foldActionJournal(
      verbSeries('kill', FLEET_ACT_MIN_DAYS, 2).join('\n'),
      NOW_MS, FLEET_ACT_WINDOW_MS, ROOTS);
    const cells = actionIntentCells(atBar);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({ kind: 'verb', verb: 'kill', intents: 4 });
    expect(cells[0]!.days).toHaveLength(FLEET_ACT_MIN_DAYS);
    expect(cells[0]!.lowerBound).toBe(false);
  });

  it('emits the volume cell only at its own stricter bar, alongside any verb cells', () => {
    // Diffuse churn no single verb shows: 6 intents across 3 days with
    // every verb under the 3-intent bar — kill 2/2d, pause 2/2d (day0+day2),
    // reassign 1, set-slot 1 → total 6 ≥ 5, days 3 ≥ 3, no verb cell.
    const diffuse = [
      intentRow(iso(0), { verb: 'kill' }),
      intentRow(iso(DAY), { verb: 'kill' }),
      intentRow(iso(0), { verb: 'pause' }),
      intentRow(iso(2 * DAY), { verb: 'pause' }),
      intentRow(iso(DAY), { verb: 'reassign' }),
      intentRow(iso(2 * DAY), { verb: 'set-slot' }),
    ].join('\n');
    const fold = foldActionJournal(diffuse, NOW_MS, FLEET_ACT_WINDOW_MS, ROOTS);
    expect(fold.records).toBe(FLEET_ACT_VOLUME_MIN_INTENTS + 1);
    for (const cell of fold.verbs.values()) {
      expect(cell.intents).toBeLessThan(FLEET_ACT_MIN_INTENTS);
    }
    const cells = actionIntentCells(fold);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({ kind: 'volume', verb: null, intents: 6 });
    expect(cells[0]!.days).toHaveLength(FLEET_ACT_VOLUME_MIN_DAYS);
    expect(cells[0]!.verbsSeen.sort()).toEqual(['kill', 'pause', 'reassign', 'set-slot']);

    // Below the volume bar: same shape minus one intent and a day.
    const thin = [
      intentRow(iso(0), { verb: 'kill' }),
      intentRow(iso(DAY), { verb: 'pause' }),
      intentRow(iso(0), { verb: 'reassign' }),
      intentRow(iso(DAY), { verb: 'set-slot' }),
    ].join('\n');
    const thinFold = foldActionJournal(thin, NOW_MS, FLEET_ACT_WINDOW_MS, ROOTS);
    expect(actionIntentCells(thinFold)).toEqual([]);

    // A recurring verb coexists with the volume cell when both bars hold.
    const both = [
      ...verbSeries('kill', FLEET_ACT_MIN_DAYS, 2),
      intentRow(iso(2 * DAY), { verb: 'pause' }),
      intentRow(iso(3 * DAY), { verb: 'reassign' }),
    ].join('\n');
    const bothFold = foldActionJournal(both, NOW_MS, FLEET_ACT_WINDOW_MS, ROOTS);
    const bothCells = actionIntentCells(bothFold);
    expect(bothCells.map((c) => c.kind).sort()).toEqual(['verb', 'volume']);
    expect(bothCells.find((c) => c.kind === 'verb')!.verb).toBe('kill');
  });
});

describe('actionIntentsBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
  let journal: string;

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'action-intents-backlog-'));
    process.env.HOME = home;
    const queueDir = join(home, '.ashlr', 'router-queue');
    await mkdir(queueDir, { recursive: true });
    journal = join(queueDir, 'actions.jsonl');
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  /** Rows whose targets sit under this fixture home's real confinement roots. */
  const localRow = (atIso: string, spec: Record<string, unknown> = {}): string =>
    intentRow(atIso, { target: join(home, '.ashlr', 'router-queue'), ...spec });

  it('emits an item for a recurring per-verb cell', async () => {
    const rows = verbSeries('kill', FLEET_ACT_MIN_DAYS, 2).map((r) =>
      // Rewrite the fixture target onto this home's queue root.
      J({ ...JSON.parse(r), target: join(home, '.ashlr', 'router-queue') }));
    await writeFile(journal, rows.join('\n') + '\n');
    const items = await actionIntentsBacklogItems({ repo: 'ashlrai/phantom', homeDir: home, now: new Date(NOW_MS) });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'fleet-act' });
    expect(item.id).toMatch(/^fleet-act-[0-9a-f]{16}$/);
    expect(item.title).toContain('kill');
    expect(item.prompt).toContain('actions.jsonl');
    expect(item.prompt).toContain('proposal');
    expect(item.prompt).toContain('router-queue');
    expect(item.prompt).toContain('no-change');
    expect(item.prompt).not.toContain(home);
    expect(item.prompt).not.toContain('lower bound');
  });

  it('emits the volume item for diffuse cross-verb churn', async () => {
    const rows = [
      localRow(iso(0), { verb: 'kill' }),
      localRow(iso(DAY), { verb: 'kill' }),
      localRow(iso(0), { verb: 'pause' }),
      localRow(iso(2 * DAY), { verb: 'pause', target: join(home, '.ashlr', 'vision', 'leader') }),
      localRow(iso(DAY), { verb: 'reassign' }),
      localRow(iso(2 * DAY), { verb: 'set-slot' }),
    ];
    await writeFile(journal, rows.join('\n') + '\n');
    const items = await actionIntentsBacklogItems({ repo: 'ashlrai/phantom', homeDir: home, now: new Date(NOW_MS) });
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('cross-verb');
    expect(items[0]!.prompt).toContain('vision/leader');
  });

  it('emits nothing for missing evidence, another repository, or below-bar journals', async () => {
    // Missing file entirely.
    await rm(journal, { force: true });
    expect(await actionIntentsBacklogItems({ repo: 'ashlrai/phantom', homeDir: home, now: new Date(NOW_MS) })).toEqual([]);

    // A journal directory instead of a file.
    await rm(journal, { force: true });
    await mkdir(journal, { recursive: true });
    expect(await actionIntentsBacklogItems({ repo: 'ashlrai/phantom', homeDir: home, now: new Date(NOW_MS) })).toEqual([]);
    await rm(journal, { recursive: true, force: true });

    // One-off burst: 5 intents but a single UTC day — under both day bars.
    await writeFile(journal, verbSeries('kill', 1, 5).map((r) =>
      J({ ...JSON.parse(r), target: join(home, '.ashlr', 'router-queue') })).join('\n') + '\n');
    expect(await actionIntentsBacklogItems({ repo: 'ashlrai/phantom', homeDir: home, now: new Date(NOW_MS) })).toEqual([]);

    // Recurring but for another repository — fleet machinery only.
    const recurring = verbSeries('kill', FLEET_ACT_MIN_DAYS, 2).map((r) =>
      J({ ...JSON.parse(r), target: join(home, '.ashlr', 'router-queue') }));
    await writeFile(journal, recurring.join('\n') + '\n');
    expect(await actionIntentsBacklogItems({ repo: 'ashlrai/lexicon', homeDir: home, now: new Date(NOW_MS) })).toEqual([]);
    expect(await actionIntentsBacklogItems({ repo: '', homeDir: home, now: new Date(NOW_MS) })).toEqual([]);
  });

  it('derives stable ids and honours the limit', async () => {
    const rows = verbSeries('kill', FLEET_ACT_MIN_DAYS, 3).map((r) =>
      J({ ...JSON.parse(r), target: join(home, '.ashlr', 'router-queue') }));
    await writeFile(journal, rows.join('\n') + '\n');
    const opts = { repo: 'ashlrai/phantom', homeDir: home, now: new Date(NOW_MS) };
    const first = await actionIntentsBacklogItems(opts);
    const second = await actionIntentsBacklogItems(opts);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(first).toHaveLength(1);
    const limited = await actionIntentsBacklogItems({ ...opts, limit: 1 });
    expect(limited).toHaveLength(1);
    expect(first.map((i) => i.id)).toContain(limited[0]!.id);
  });

  it('states a truncated tail as a lower bound', async () => {
    // ~6500 intents × ~190 bytes/row exceeds the 1 MiB tail bound, so the
    // retained window is a strict suffix — counts become a lower bound.
    const target = join(home, '.ashlr', 'router-queue');
    const lines: string[] = [];
    for (let i = 0; i < 6500; i++) {
      lines.push(J({
        v: 1, id: nextId(), at: iso((i % 2) * DAY), verb: 'kill',
        target, dryRun: true, status: 'intent',
      }));
    }
    await writeFile(journal, lines.join('\n') + '\n');
    const items = await actionIntentsBacklogItems({ repo: 'ashlrai/phantom', homeDir: home, now: new Date(NOW_MS) });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('lower bound');
  });

  it('appends fleet-act items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW_MS);
    try {
      const rows = verbSeries('kill', FLEET_ACT_MIN_DAYS, 2).map((r) =>
        J({ ...JSON.parse(r), target: join(home, '.ashlr', 'router-queue') }));
      await writeFile(journal, rows.join('\n') + '\n');
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      const actItems = first.items.filter((i) => i.id.startsWith('fleet-act-'));
      expect(actItems.length).toBeGreaterThanOrEqual(1);
      expect(actItems.every((i) => i.area === 'fleet-act')).toBe(true);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(actItems)).toBe(actItems.length);
      const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-act-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-act-'))).toHaveLength(actItems.length);
    } finally {
      vi.useRealTimers();
    }
  });
});
