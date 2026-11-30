import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { discoverBacklog } from '../src/core/improve/discover.js';
import {
  stagedDrainBacklogItems,
  stagedDrainCells,
  foldStagedDrainRows,
  parseStagedDrainLog,
  STAGED_DRAIN_MIN_DAYS,
  STAGED_DRAIN_MIN_ROWS,
  STAGED_DRAIN_WINDOW_MS,
} from '../src/core/improve/staged-drain-backlog.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

let home: string;
let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
beforeEach(() => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
  delete process.env.ASHLR_HOME;
  delete process.env.ASHLR_RUNS_DIR;
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'improve-staged-drain-')));
  process.env.HOME = home;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(home, { recursive: true, force: true });
});

const NOW = new Date('2026-11-23T12:00:00Z');
const pad = (n: number): string => String(n).padStart(2, '0');
/** staged-drain.out.log's local timestamp `days` before NOW (fractional hours via `hours`). */
const stamp = (days: number, hours = 0): string => {
  const d = new Date(NOW.getTime() - days * 86400_000 + hours * 3600_000);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

const REPO = 'ashlrai/phantom';

/** One staged-drain.out.log line at `days` before NOW — the writer's `<local-ts> STAGED_DRAIN <msg>` shape. */
const line = (days: number, body: string, hours = 0): string => `${stamp(days, hours)} STAGED_DRAIN ${body}`;
const rowFail = (days: number, job: string, route: string, reason: string, hours = 0): string =>
  line(days, `row=1 job=${job} outcome=failed route=${route} reason=${reason}`, hours);

const logText = (lines: string[]): string => `${lines.join('\n')}\n`;

const writeLog = (content: string | string[]): string => {
  const dir = path.join(home, 'runs', 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'staged-drain.out.log');
  fs.writeFileSync(file, Array.isArray(content) ? logText(content) : content);
  return file;
};

/** n rows for one body spread across `days` distinct UTC days ending yesterday. */
const series = (make: (days: number, hours: number) => string, days: number, perDay = 1): string[] => {
  const rows: string[] = [];
  for (let d = 1; d <= days; d++) {
    for (let i = 0; i < perDay; i++) rows.push(make(d, i * 2));
  }
  return rows;
};

describe('parseStagedDrainLog', () => {
  it('parses every pinned adverse kind and drops everything else', () => {
    const rows = parseStagedDrainLog(logText([
      'not a stamped line',
      stamp(1) + ' STAGED_DRAIN staged=0 drain=idle',
      stamp(1) + ' STAGED_DRAIN queued=3 threshold=50 drain=proceed staged=2',
      stamp(1) + ' STAGED_DRAIN queued=3 threshold=50 drain=proceed staged=2 dry-run',
      stamp(1) + ' STAGED_DRAIN planned=2 skipped=1',
      stamp(1) + ' STAGED_DRAIN done=1 failed=0 skipped=1',
      stamp(1) + ' STAGED_DRAIN row=1 job=J-1 outcome=done route=publish',
      stamp(1) + ' STAGED_DRAIN row=2 job=J-2 outcome=skipped route=parked',
      stamp(1) + ' STAGED_DRAIN row=3 job=J-3 outcome=skipped route=terminal',
      stamp(1) + ' STAGED_DRAIN row=4 job=J-4 outcome=plan route=handoff reason=sensitive-path',
      stamp(1) + ' STAGED_DRAIN read=failed drain=hold',
      stamp(1) + ' STAGED_DRAIN poll=failed drain=hold',
      stamp(1) + ' STAGED_DRAIN lock=unavailable drain=hold',
      stamp(1) + ' STAGED_DRAIN lock=busy drain=hold',
      stamp(1) + ' STAGED_DRAIN queued=52 threshold=50 drain=hold staged=3',
      stamp(1) + ' STAGED_DRAIN queued=50 threshold=50 drain=hold staged=0',
      stamp(1) + ' STAGED_DRAIN write=failed',
      stamp(1) + ' STAGED_DRAIN row=9 outcome=skipped reason=malformed',
      stamp(1) + ' STAGED_DRAIN row=2 job=J-2 outcome=failed route=none reason=bad-job',
      stamp(1) + ' STAGED_DRAIN row=3 job=J-3 outcome=failed route=none reason=repo-not-allowlisted',
      stamp(1) + ' STAGED_DRAIN row=4 job=J-4 outcome=failed route=none reason=bad-base',
      stamp(1) + ' STAGED_DRAIN row=5 job=J-5 outcome=failed route=none reason=paths-unavailable',
      stamp(1) + ' STAGED_DRAIN row=6 job=J-6 outcome=failed route=handoff reason=scrub-hit',
      stamp(1) + ' STAGED_DRAIN row=7 job=J-7 outcome=failed route=handoff reason=wt-unavailable',
      stamp(1) + ' STAGED_DRAIN row=8 job=J-8 outcome=failed route=publish reason=publish-exit-1',
      stamp(1) + ' STAGED_DRAIN row=9 job=J-9 outcome=failed route=publish reason=publish-timeout',
      // off-contract variants — dropped, never guessed:
      stamp(1) + ' STAGED_DRAIN row=1 job=J outcome=failed route=bogus reason=x',
      stamp(1) + ' STAGED_DRAIN row=1 job=J outcome=failed route=none reason=bogus',
      stamp(1) + ' STAGED_DRAIN row=1 job=J outcome=failed route=handoff reason=bogus',
      stamp(1) + ' STAGED_DRAIN row=1 job=J outcome=failed',
      stamp(1) + ' STAGED_DRAIN row=1 job=J outcome=weird route=x reason=y',
      stamp(1) + ' STAGED_DRAIN row=1 outcome=skipped reason=malformed extra',
      '2026-13-40 99:99:99 STAGED_DRAIN poll=failed drain=hold',
      'poll=failed drain=hold',
    ]));
    expect(rows.map((r) => `${r.kind}${r.facet !== null ? `:${r.facet}` : ''}`)).toEqual([
      'read-failed', 'poll-failed', 'lock-held:unavailable', 'lock-held:busy',
      'queue-saturated', 'write-failed', 'row-malformed',
      'row-invalid', 'row-invalid', 'row-invalid', 'row-invalid',
      'row-failed:handoff', 'row-failed:handoff',
      'row-failed:publish', 'row-failed:publish',
    ]);
    expect(rows[11]).toMatchObject({ subject: 'J-6', facet: 'handoff', detail: 'scrub-hit' });
    expect(rows[12]).toMatchObject({ subject: 'J-7', facet: 'handoff', detail: 'wt-unavailable' });
    expect(rows[13]).toMatchObject({ subject: 'J-8', facet: 'publish', detail: 'publish-exit-1' });
    expect(rows[14]).toMatchObject({ subject: 'J-9', facet: 'publish', detail: 'publish-timeout' });
    expect(rows[10]).toMatchObject({ subject: 'J-5', facet: null, detail: 'paths-unavailable' });
    expect(rows[6]).toMatchObject({ subject: null, detail: null });
  });

  it('drops rows with unparseable timestamps', () => {
    const rows = parseStagedDrainLog(logText([
      '2026-13-40 99:99:99 STAGED_DRAIN poll=failed drain=hold',
      stamp(1) + ' STAGED_DRAIN poll=failed drain=hold',
    ]));
    expect(rows).toHaveLength(1);
  });
});

describe('foldStagedDrainRows', () => {
  it('splits row-failed by route and lock-held by lock state', () => {
    const fold = foldStagedDrainRows(parseStagedDrainLog(logText([
      rowFail(1, 'J-A', 'handoff', 'scrub-hit'),
      rowFail(2, 'J-B', 'handoff', 'empty'),
      rowFail(3, 'J-C', 'handoff', 'commit-failed'),
      rowFail(1, 'J-D', 'publish', 'publish-timeout'),
      rowFail(2, 'J-E', 'publish', 'publisher-unavailable'),
      rowFail(3, 'J-F', 'publish', 'publish-exit-2'),
      line(1, 'lock=busy drain=hold'),
      line(2, 'lock=busy drain=hold'),
      line(3, 'lock=busy drain=hold'),
      line(1, 'lock=unavailable drain=hold'),
      line(2, 'lock=unavailable drain=hold'),
      line(3, 'lock=unavailable drain=hold'),
    ])), NOW.getTime());
    const cells = stagedDrainCells(fold);
    expect(cells.map((c) => `${c.kind}:${c.facet ?? ''}`)).toEqual([
      'lock-held:busy', 'lock-held:unavailable', 'row-failed:handoff', 'row-failed:publish',
    ]);
    const handoff = cells.find((c) => c.facet === 'handoff')!;
    expect(handoff.jobs.size).toBe(3);
    expect(handoff.details).toEqual(['scrub-hit', 'empty', 'commit-failed']);
    const publish = cells.find((c) => c.facet === 'publish')!;
    expect(publish.details).toEqual(['publish-timeout', 'publisher-unavailable', 'publish-exit-2']);
  });

  it('drops rows outside the window and past the future skew', () => {
    const old = STAGED_DRAIN_WINDOW_MS / 86_400_000 + 1;
    const fold = foldStagedDrainRows(parseStagedDrainLog(logText([
      ...series((d) => line(d, 'poll=failed drain=hold'), 3),
      ...series((d) => line(old + d, 'read=failed drain=hold'), 3),
      ...series((d) => line(-d, 'write=failed'), 3),
    ])), NOW.getTime());
    const cells = stagedDrainCells(fold);
    expect(cells.map((c) => c.kind)).toEqual(['poll-failed']);
  });
});

describe('stagedDrainBacklogItems', () => {
  it('turns recurring row failures into one aggregated item per route', async () => {
    const items = await stagedDrainBacklogItems({
      repo: REPO, now: NOW,
      logPath: writeLog([
        ...series((d) => rowFail(d, `J-PUB-${d}`, 'publish', 'publish-timeout'), 3),
        ...series((d) => rowFail(d, `J-HO-${d}`, 'handoff', 'scrub-hit'), 3),
      ]),
    });
    expect(items).toHaveLength(2);
    const publish = items.find((i) => i.id.includes('row-failed-publish'))!;
    const handoff = items.find((i) => i.id.includes('row-failed-handoff'))!;
    expect(publish.id).toMatch(/^staged-drain-row-failed-publish-[0-9a-f]{16}$/);
    expect(validBacklogItem(publish)).not.toBeNull();
    expect(publish).toMatchObject({ priority: 3, repo: REPO, area: 'staged-drain' });
    expect(publish.title).toContain('publish');
    expect(publish.prompt).toContain('staged-drain.out.log');
    expect(publish.prompt).toContain('staged-pushes.tsv');
    expect(publish.prompt).toContain('publish.sh');
    expect(publish.prompt).toContain('3 adverse row(s)');
    expect(publish.prompt).toContain('distinct job(s)');
    expect(publish.prompt).toContain("'publish-timeout'");
    expect(publish.prompt).toContain('no-change');
    expect(handoff.prompt).toContain("'scrub-hit'");
    expect(handoff.prompt).toContain('scrub.pl');
  });

  it('folds hold and persistence kinds with their recorded facets', async () => {
    const items = await stagedDrainBacklogItems({
      repo: REPO, now: NOW,
      logPath: writeLog([
        ...series((d) => line(d, 'poll=failed drain=hold'), 3),
        ...series((d) => line(d, 'read=failed drain=hold'), 3),
        ...series((d) => line(d, 'lock=busy drain=hold'), 3),
        ...series((d) => line(d, 'queued=55 threshold=50 drain=hold staged=4'), 3),
        ...series((d) => line(d, 'write=failed'), 3),
        ...series((d) => line(d, 'row=1 outcome=skipped reason=malformed'), 3),
        ...series((d) => rowFail(d, `J-${d}`, 'none', 'bad-job'), 3),
      ]),
    });
    // route=none reason=bad-job parses as a row-invalid cell, not row-failed.
    expect(items).toHaveLength(7);
    const ids = items.map((i) => i.id);
    expect(ids.some((id) => id.includes('poll-failed'))).toBe(true);
    expect(ids.some((id) => id.includes('read-failed'))).toBe(true);
    expect(ids.some((id) => id.includes('lock-held-busy'))).toBe(true);
    expect(ids.some((id) => id.includes('queue-saturated'))).toBe(true);
    expect(ids.some((id) => id.includes('write-failed'))).toBe(true);
    expect(ids.some((id) => id.includes('row-malformed'))).toBe(true);
    expect(ids.some((id) => id.includes('row-invalid'))).toBe(true);
    const lock = items.find((i) => i.id.includes('lock-held-busy'))!;
    expect(lock.prompt).toContain('lock=busy');
    expect(lock.prompt).toContain('PUBLISH_TIMEOUT');
    const invalid = items.find((i) => i.id.includes('row-invalid'))!;
    expect(invalid.prompt).toContain("'bad-job'");
    expect(invalid.prompt).toContain('route_plan()');
  });

  it('keeps cells quiet below the row or day bar', async () => {
    const few = await stagedDrainBacklogItems({
      repo: REPO, now: NOW,
      logPath: writeLog([
        rowFail(1, 'J-A', 'publish', 'publish-timeout'), rowFail(3, 'J-B', 'publish', 'publish-timeout'),
      ]),
    });
    expect(few).toEqual([]);
    const oneDay = await stagedDrainBacklogItems({
      repo: REPO, now: NOW,
      logPath: writeLog([
        rowFail(1, 'J-A', 'publish', 'publish-timeout'),
        rowFail(1, 'J-B', 'publish', 'publish-timeout', 2),
        rowFail(1, 'J-C', 'publish', 'publish-timeout', 4),
      ]),
    });
    expect(oneDay).toEqual([]);
    expect(STAGED_DRAIN_MIN_ROWS).toBe(3);
    expect(STAGED_DRAIN_MIN_DAYS).toBe(2);
  });

  it('never folds healthy tick vocabulary', async () => {
    const items = await stagedDrainBacklogItems({
      repo: REPO, now: NOW,
      logPath: writeLog([
        ...series((d) => line(d, 'staged=0 drain=idle'), 4),
        ...series((d) => line(d, 'queued=10 threshold=50 drain=proceed staged=2'), 4),
        ...series((d) => line(d, 'done=2 failed=0 skipped=1'), 4),
        ...series((d) => line(d, 'row=1 job=J outcome=done route=publish'), 4),
        ...series((d) => line(d, 'row=1 job=J outcome=skipped route=parked'), 4),
        ...series((d) => line(d, 'row=1 job=J outcome=skipped route=terminal'), 4),
        ...series((d) => line(d, 'row=1 job=J outcome=plan route=handoff reason=sensitive-path'), 4),
        ...series((d) => line(d, 'row=1 job=J outcome=failed route=none reason=bogus'), 4),
      ]),
    });
    expect(items).toEqual([]);
  });

  it('emits only for the fleet repository', async () => {
    const file = writeLog(series((d) => line(d, 'poll=failed drain=hold'), 3));
    expect(await stagedDrainBacklogItems({ repo: 'ashlrai/lexicon', logPath: file, now: NOW })).toEqual([]);
    expect(await stagedDrainBacklogItems({ repo: '', logPath: file, now: NOW })).toEqual([]);
    const items = await stagedDrainBacklogItems({ repo: 'AshlrAI/Phantom', logPath: file, now: NOW });
    expect(items.length).toBeGreaterThan(0);
    expect(items[0]).toMatchObject({ repo: 'AshlrAI/Phantom' });
  });

  it('yields nothing for a missing or unreadable log', async () => {
    expect(await stagedDrainBacklogItems({ repo: REPO, logPath: path.join(home, 'no-such.log'), now: NOW })).toEqual([]);
    const dir = path.join(home, 'runs', 'logs');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'staged-drain.out.log'), 'garbage\nnot stamped\n');
    expect(await stagedDrainBacklogItems({ repo: REPO, now: NOW })).toEqual([]);
  });

  it('derives stable ids so a refresh re-adds nothing', async () => {
    const file = writeLog(series((d) => line(d, 'poll=failed drain=hold'), 3));
    const first = await stagedDrainBacklogItems({ repo: REPO, logPath: file, now: NOW });
    const second = await stagedDrainBacklogItems({ repo: REPO, logPath: file, now: NOW });
    expect(first.length).toBeGreaterThan(0);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
  });

  it('drops off-contract reasons rather than quoting them into a prompt', async () => {
    const token = `ghp_${'a'.repeat(36)}`;
    const items = await stagedDrainBacklogItems({
      repo: REPO, now: NOW,
      logPath: writeLog(series((d) => line(d, `row=1 job=J-${d} outcome=failed route=publish reason=${token}`), 3)),
    });
    expect(items).toEqual([]);
  });

  it('reads the default staged-drain.out.log under the runs dir logs/', async () => {
    process.env.ASHLR_RUNS_DIR = path.join(home, 'runs');
    writeLog(series((d) => line(d, 'poll=failed drain=hold'), 3));
    const items = await stagedDrainBacklogItems({ repo: REPO, now: NOW });
    expect(items).toHaveLength(1);
  });

  it('honours the item limit', async () => {
    const rows = [
      ...series((d) => line(d, 'poll=failed drain=hold'), 3),
      ...series((d) => line(d, 'read=failed drain=hold'), 3),
      ...series((d) => line(d, 'write=failed'), 3),
      ...series((d) => rowFail(d, `J-${d}`, 'publish', 'publish-timeout'), 3),
    ];
    const all = await stagedDrainBacklogItems({ repo: REPO, logPath: writeLog(rows), now: NOW });
    expect(all.length).toBe(4);
    const one = await stagedDrainBacklogItems({ repo: REPO, logPath: writeLog(rows), now: NOW, limit: 1 });
    expect(one).toHaveLength(1);
    expect(one[0]!.id).toBe(all[0]!.id);
  });

  it('appends staged-drain items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    try {
      process.env.ASHLR_RUNS_DIR = path.join(home, 'runs');
      writeLog(series((d) => line(d, 'poll=failed drain=hold'), 3));
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog(REPO, { gh: greenGh });
      const drain = first.items.filter((i) => i.id.startsWith('staged-drain-'));
      expect(drain.length).toBeGreaterThan(0);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(drain)).toBe(drain.length);
      const second = await discoverBacklog(REPO, { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('staged-drain-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('staged-drain-'))).toHaveLength(drain.length);
    } finally {
      vi.useRealTimers();
    }
  });
});
