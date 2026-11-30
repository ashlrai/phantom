import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { discoverBacklog } from '../src/core/improve/discover.js';
import {
  foldNodeCapacityRows,
  nodeCapacityBacklogItems,
  nodeCapacityCells,
  parseNodeCapacityLedger,
  NODE_CAPACITY_MIN_DAYS,
  NODE_CAPACITY_MIN_SAMPLES,
  NODE_CAPACITY_WINDOW_MS,
} from '../src/core/improve/node-capacity-backlog.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

let home: string;
let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
beforeEach(() => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
  delete process.env.ASHLR_HOME;
  delete process.env.ASHLR_RUNS_DIR;
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'improve-node-capacity-')));
  process.env.HOME = home;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(home, { recursive: true, force: true });
});

const NOW = new Date('2026-11-23T12:00:00Z');
/** Sampler `ts` `days` before NOW (fractional hours via `hours`), ISO with offset like the writer's. */
const stamp = (days: number, hours = 0): string =>
  new Date(NOW.getTime() - days * 86400_000 + hours * 3600_000).toISOString();

const REPO = 'ashlrai/phantom';

/** One healthy ashlr.node-capacity/v1 row `days` before NOW. */
const row = (days: number, hours = 0, over: Record<string, unknown> = {}, host = 'macbook-pro'): string =>
  JSON.stringify({
    schema: 'ashlr.node-capacity/v1',
    ts: stamp(days, hours),
    host,
    hostname: 'MacBook-Pro-2.local',
    os: { family: 'darwin', version: '27.2.1', arch: 'arm64' },
    cpu_count: 18,
    mem_total_mb: 131072,
    load1: 10, load5: 9, load15: 8,
    swap_used_mb: 1000, swap_total_mb: 4096,
    mem_free_pct: 60, mem_pressure_pct: 40,
    running_sessions: 2, running_sessions_local: 1,
    running_by_lane: { devin: 1 },
    slot_target_total: 30, slot_hard_cap_total: 200,
    status_age_s: 5, status_stale: false, dispatchd_paused: null,
    sessions_per_gb: 0.01,
    pause_events: 0, pause_causes: {}, pause_local_events: 0, pause_active: [],
    memguard_log_offset: 1000,
    os_specific: { darwin: { kern_memorystatus_vm_pressure_level: 1, memory_pressure_level_text: 'normal' } },
    sample_ms: 120,
    ...over,
  });

const ledgerText = (rows: string[]): string => `${rows.join('\n')}\n`;

const writeLedger = (content: string | string[]): string => {
  const dir = path.join(home, 'runs', 'ledger');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'node-capacity.jsonl');
  fs.writeFileSync(file, Array.isArray(content) ? ledgerText(content) : content);
  return file;
};

/** n rows for one verdict spread across `days` distinct UTC days ending yesterday. */
const series = (make: (days: number, hours: number) => string, days: number, perDay = 1): string[] => {
  const rows: string[] = [];
  for (let d = 1; d <= days; d++) {
    for (let i = 0; i < perDay; i++) rows.push(make(d, i * 2));
  }
  return rows;
};

describe('parseNodeCapacityLedger', () => {
  it('parses schema-tagged rows and drops everything else', () => {
    const rows = parseNodeCapacityLedger(ledgerText([
      'not json at all',
      '{}',
      JSON.stringify({ schema: 'other/v9', ts: stamp(1) }),
      JSON.stringify({ schema: 'ashlr.node-capacity/v1' }),
      JSON.stringify({ schema: 'ashlr.node-capacity/v1', ts: 'not-a-date' }),
      row(1),
      row(2, 0, { status_stale: true, status_age_s: 700 }),
      row(3, 0, { pause_active: ['PAUSE', 'PAUSE_LOCAL', 'bad name!', 42], pause_causes: { disk: 2, 'bad key!': 1, mem_free: 'x' } }),
    ]));
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({ host: 'macbook-pro', statusStale: false, pauseFiles: [] });
    expect(rows[1]).toMatchObject({ statusStale: true, statusAgeS: 700 });
    expect(rows[2]!.pauseFiles).toEqual(['PAUSE', 'PAUSE_LOCAL']);
    expect(rows[2]!.pauseCauses).toEqual([{ cause: 'disk', tokens: 2 }]);
  });

  it('validates verdict fields structurally', () => {
    const [r] = parseNodeCapacityLedger(ledgerText([
      row(1, 0, {
        status_stale: 'yes', status_age_s: -4, dispatchd_paused: true,
        pause_events: 3.5, pause_local_events: 2,
        running_sessions: 'many', slot_target_total: 30, slot_hard_cap_total: 200,
        os_specific: { darwin: { kern_memorystatus_vm_pressure_level: 4 } },
      }),
    ]));
    expect(r).toMatchObject({
      statusStale: null, statusAgeS: null, dispatchdPaused: 'true',
      pauseEvents: 3.5, pauseLocalEvents: 2,
      runningSessions: null, slotTargetTotal: 30, slotHardCapTotal: 200,
      osMemCritical: true,
    });
  });
});

describe('foldNodeCapacityRows', () => {
  it('keys cells per verdict, pause sub-key and host', () => {
    const fold = foldNodeCapacityRows(parseNodeCapacityLedger(ledgerText([
      row(1, 0, { status_stale: true, status_age_s: 700 }),
      row(2, 0, { status_stale: true, status_age_s: 900 }),
      row(1, 0, { status_stale: true, status_age_s: 800 }, 'other-host'),
      row(1, 0, { pause_active: ['PAUSE'] }),
      row(2, 0, { pause_active: ['PAUSE'], pause_causes: { disk: 1 }, pause_events: 1 }),
      row(1, 0, { pause_causes: { mem_free: 1 }, pause_events: 1 }),
      row(1, 0, { running_sessions: 35 }),
      row(2, 0, { running_sessions: 210, slot_hard_cap_total: 200 }),
      row(1, 0, { os_specific: { darwin: { kern_memorystatus_vm_pressure_level: 4 } } }),
    ])), NOW.getTime());
    const keys = [...fold.cells.keys()].sort();
    expect(keys).toEqual([
      'memguard-pause@macbook-pro',
      'os-mem-critical@macbook-pro',
      'pause-cause:disk@macbook-pro',
      'pause-cause:mem_free@macbook-pro',
      'pause-file:PAUSE@macbook-pro',
      'slots-hard-cap@macbook-pro',
      'slots-over-target@macbook-pro',
      'status-stale@macbook-pro',
      'status-stale@other-host',
    ]);
    const stale = fold.cells.get('status-stale@macbook-pro')!;
    expect(stale.peakStatusAgeS).toBe(900);
    const disk = fold.cells.get('pause-cause:disk@macbook-pro')!;
    expect(disk.tokens).toBe(1);
    const slots = fold.cells.get('slots-hard-cap@macbook-pro')!;
    expect(slots.peakRunning).toBe(210);
    expect(slots.peakBound).toBe(200);
  });

  it('drops rows outside the window and past the future skew', () => {
    const old = NODE_CAPACITY_WINDOW_MS / 86_400_000 + 1;
    const fold = foldNodeCapacityRows(parseNodeCapacityLedger(ledgerText([
      row(1, 0, { status_stale: true }), row(2, 0, { status_stale: true }), row(3, 0, { status_stale: true }),
      row(old, 0, { pause_active: ['PAUSE'] }), row(old + 1, 0, { pause_active: ['PAUSE'] }), row(old + 2, 0, { pause_active: ['PAUSE'] }),
      row(-1, 0, { running_sessions: 35 }), row(-2, 0, { running_sessions: 35 }), row(-4, 0, { running_sessions: 35 }),
    ])), NOW.getTime());
    const cells = nodeCapacityCells(fold);
    expect(cells.map((c) => `${c.kind}@${c.host}`)).toEqual(['status-stale@macbook-pro']);
  });
});

describe('nodeCapacityBacklogItems', () => {
  it('turns recurring status.json staleness into one item', async () => {
    const items = await nodeCapacityBacklogItems({
      repo: REPO, now: NOW, ledgerPath: writeLedger([
        ...series((d, h) => row(d, h, { status_stale: true, status_age_s: 700 + h * 60 }), 3),
      ]),
    });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.id).toMatch(/^node-capacity-status-stale-macbook-pro-[0-9a-f]{16}$/);
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ priority: 3, repo: REPO, area: 'node-capacity' });
    expect(item.title).toContain('stale');
    expect(item.title).toContain('macbook-pro');
    expect(item.prompt).toContain('node-capacity.jsonl');
    expect(item.prompt).toContain('status_age_s');
    expect(item.prompt).toContain('3 adverse sample(s)');
    expect(item.prompt).toContain('no-change');
  });

  it('emits separate items per verdict kind', async () => {
    const items = await nodeCapacityBacklogItems({
      repo: REPO, now: NOW, ledgerPath: writeLedger([
        ...series((d) => row(d, 0, { status_stale: null, status_age_s: null, running_sessions: null, running_sessions_local: null, running_by_lane: {}, slot_target_total: null, slot_hard_cap_total: null, dispatchd_paused: null }), 3),
        ...series((d) => row(d, 0, { dispatchd_paused: '2026-11-28 22:00 mem_free=9% swap_growth=100/min' }), 3),
        ...series((d) => row(d, 0, { pause_active: ['PAUSE'], pause_events: 1, pause_causes: { disk: 1 } }), 3),
        ...series((d) => row(d, 0, { pause_local_events: 1 }), 3),
        ...series((d) => row(d, 0, { running_sessions: 35 }), 3),
        ...series((d) => row(d, 0, { running_sessions: 210 }), 3),
        ...series((d, h) => row(d, h, { os_specific: { darwin: { kern_memorystatus_vm_pressure_level: 4, memory_pressure_level_text: 'critical' } } }), 3),
      ]), limit: 25,
    });
    // status-unreadable, dispatchd-paused, pause-file:PAUSE, memguard-pause,
    // pause-cause:disk, memguard-pause-local, slots-over-target,
    // slots-hard-cap, os-mem-critical — nine distinct verdict cells.
    expect(items).toHaveLength(9);
    const ids = items.map((i) => i.id);
    expect(ids.some((id) => id.includes('status-unreadable'))).toBe(true);
    expect(ids.some((id) => id.includes('dispatchd-paused'))).toBe(true);
    expect(ids.some((id) => id.includes('pause-file-pause-macbook-pro'))).toBe(true);
    expect(ids.some((id) => id.includes('memguard-pause-macbook-pro'))).toBe(true);
    expect(ids.some((id) => id.includes('pause-cause-disk'))).toBe(true);
    expect(ids.some((id) => id.includes('memguard-pause-local'))).toBe(true);
    expect(ids.some((id) => id.includes('slots-over-target'))).toBe(true);
    expect(ids.some((id) => id.includes('slots-hard-cap'))).toBe(true);
    expect(ids.some((id) => id.includes('os-mem-critical'))).toBe(true);
    const paused = items.find((i) => i.id.includes('dispatchd-paused'))!;
    expect(paused.prompt).toContain('mem_free=9%');
    const cause = items.find((i) => i.id.includes('pause-cause-disk'))!;
    expect(cause.prompt).toContain("'disk'");
    expect(cause.prompt).toContain('pause=[k=v');
  });

  it('keeps cells quiet below the sample or day bar', async () => {
    const few = await nodeCapacityBacklogItems({
      repo: REPO, now: NOW, ledgerPath: writeLedger([
        row(1, 0, { status_stale: true }), row(3, 0, { status_stale: true }),
      ]),
    });
    expect(few).toEqual([]);
    const oneDay = await nodeCapacityBacklogItems({
      repo: REPO, now: NOW, ledgerPath: writeLedger([
        row(1, 0, { status_stale: true }), row(1, 2, { status_stale: true }), row(1, 4, { status_stale: true }),
      ]),
    });
    expect(oneDay).toEqual([]);
    expect(NODE_CAPACITY_MIN_SAMPLES).toBe(3);
    expect(NODE_CAPACITY_MIN_DAYS).toBe(2);
  });

  it('never folds healthy rows or unrelated signals', async () => {
    const items = await nodeCapacityBacklogItems({
      repo: REPO, now: NOW, ledgerPath: writeLedger([
        ...series((d, h) => row(d, h), 4),
        ...series((d) => row(d, 0, { mem_free_pct: 5, mem_pressure_pct: 95, swap_used_mb: 40000, load1: 200 }), 3),
        ...series((d) => row(d, 0, { sample_ms: 60000, sessions_per_gb: 9.9 }), 3),
      ]),
    });
    expect(items).toEqual([]);
  });

  it('emits only for the fleet repository', async () => {
    const file = writeLedger(series((d) => row(d, 0, { status_stale: true }), 3));
    expect(await nodeCapacityBacklogItems({ repo: 'ashlrai/lexicon', ledgerPath: file, now: NOW })).toEqual([]);
    expect(await nodeCapacityBacklogItems({ repo: '', ledgerPath: file, now: NOW })).toEqual([]);
    const items = await nodeCapacityBacklogItems({ repo: 'AshlrAI/Phantom', ledgerPath: file, now: NOW });
    expect(items.length).toBeGreaterThan(0);
    expect(items[0]).toMatchObject({ repo: 'AshlrAI/Phantom' });
  });

  it('yields nothing for a missing, unreadable or empty ledger', async () => {
    expect(await nodeCapacityBacklogItems({ repo: REPO, ledgerPath: path.join(home, 'no-such.jsonl'), now: NOW })).toEqual([]);
    const dir = path.join(home, 'runs', 'ledger');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'node-capacity.jsonl'), 'garbage\n{"schema":"x"}\n');
    expect(await nodeCapacityBacklogItems({ repo: REPO, now: NOW })).toEqual([]);
  });

  it('derives stable ids so a refresh re-adds nothing', async () => {
    const file = writeLedger(series((d) => row(d, 0, { status_stale: true }), 3));
    const first = await nodeCapacityBacklogItems({ repo: REPO, ledgerPath: file, now: NOW });
    const second = await nodeCapacityBacklogItems({ repo: REPO, ledgerPath: file, now: NOW });
    expect(first.length).toBeGreaterThan(0);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
  });

  it('scrubs secret-shaped text out of recorded reasons before it reaches a prompt', async () => {
    const token = `ghp_${'a'.repeat(36)}`;
    const items = await nodeCapacityBacklogItems({
      repo: REPO, now: NOW,
      ledgerPath: writeLedger(series((d) => row(d, 0, { dispatchd_paused: `2026-11-28 22:00 held ${token}` }), 3)),
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).not.toContain(token);
    expect(items[0]!.prompt).toContain('[REDACTED]');
  });

  it('keys cells by recorded host so a second host never merges into the first', async () => {
    const items = await nodeCapacityBacklogItems({
      repo: REPO, now: NOW,
      ledgerPath: writeLedger([
        ...series((d) => row(d, 0, { status_stale: true }, 'macbook-pro'), 3),
        ...series((d) => row(d, 0, { status_stale: true }, 'studio-mini'), 3),
      ]),
    });
    expect(items).toHaveLength(2);
    expect(items.map((i) => i.id).join(' ')).toContain('macbook-pro');
    expect(items.map((i) => i.id).join(' ')).toContain('studio-mini');
  });

  it('reads the default ledger under the runs dir', async () => {
    process.env.ASHLR_RUNS_DIR = path.join(home, 'runs');
    writeLedger(series((d) => row(d, 0, { status_stale: true }), 3));
    const items = await nodeCapacityBacklogItems({ repo: REPO, now: NOW });
    expect(items).toHaveLength(1);
  });

  it('honours the item limit', async () => {
    const rows = [
      ...series((d) => row(d, 0, { status_stale: true }), 3),
      ...series((d) => row(d, 0, { pause_active: ['PAUSE'], pause_events: 1, pause_causes: { disk: 1 } }), 3),
      ...series((d) => row(d, 0, { pause_local_events: 1 }), 3),
      ...series((d) => row(d, 0, { running_sessions: 210 }), 3),
    ];
    const all = await nodeCapacityBacklogItems({ repo: REPO, ledgerPath: writeLedger(rows), now: NOW });
    expect(all.length).toBeGreaterThanOrEqual(4);
    const one = await nodeCapacityBacklogItems({ repo: REPO, ledgerPath: writeLedger(rows), now: NOW, limit: 1 });
    expect(one).toHaveLength(1);
    expect(one[0]!.id).toBe(all[0]!.id);
  });

  it('appends node-capacity items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    try {
      process.env.ASHLR_RUNS_DIR = path.join(home, 'runs');
      writeLedger(series((d) => row(d, 0, { status_stale: true }), 3));
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog(REPO, { gh: greenGh });
      const capacity = first.items.filter((i) => i.id.startsWith('node-capacity-'));
      expect(capacity.length).toBeGreaterThan(0);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(capacity)).toBe(capacity.length);
      const second = await discoverBacklog(REPO, { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('node-capacity-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('node-capacity-'))).toHaveLength(capacity.length);
    } finally {
      vi.useRealTimers();
    }
  });
});

