import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { discoverBacklog } from '../src/core/improve/discover.js';
import {
  grokbotWatchBacklogItems,
  grokbotWatchCells,
  foldGrokbotWatchRows,
  parseGrokbotWatchLog,
  GROKBOT_WATCH_MIN_DAYS,
  GROKBOT_WATCH_MIN_ROWS,
  GROKBOT_WATCH_WINDOW_MS,
} from '../src/core/improve/grokbot-watch-backlog.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

let home: string;
let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
beforeEach(() => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
  delete process.env.ASHLR_HOME;
  delete process.env.ASHLR_RUNS_DIR;
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'improve-grokbot-watch-')));
  process.env.HOME = home;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(home, { recursive: true, force: true });
});

const NOW = new Date('2026-11-23T12:00:00Z');
const pad = (n: number): string => String(n).padStart(2, '0');
/** grokbot-changelog-watch.out.log's local timestamp `days` before NOW (fractional hours via `hours`). */
const stamp = (days: number, hours = 0): string => {
  const d = new Date(NOW.getTime() - days * 86400_000 + hours * 3600_000);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

const REPO = 'ashlrai/phantom';

/** One grokbot-changelog-watch.out.log line at `days` before NOW — the writer's `<local-ts> GROKBOT_WATCH <msg>` shape. */
const line = (days: number, body: string, hours = 0): string => `${stamp(days, hours)} GROKBOT_WATCH ${body}`;

const logText = (lines: string[]): string => `${lines.join('\n')}\n`;

const writeLog = (content: string | string[]): string => {
  const dir = path.join(home, 'runs', 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'grokbot-changelog-watch.out.log');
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

describe('parseGrokbotWatchLog', () => {
  it('parses every pinned adverse kind and drops everything else', () => {
    const rows = parseGrokbotWatchLog(logText([
      'not a stamped line',
      stamp(1) + ' GROKBOT_WATCH changelog rss items=12',
      stamp(1) + ' GROKBOT_WATCH changelog rss unparseable, falling back to html',
      stamp(1) + ' GROKBOT_WATCH changelog rss fetch failed, falling back to html',
      stamp(1) + ' GROKBOT_WATCH changelog html entries=4',
      stamp(1) + ' GROKBOT_WATCH changelog html fetch failed',
      stamp(1) + ' GROKBOT_WATCH docs index fetch failed',
      stamp(1) + ' GROKBOT_WATCH docs pages=37',
      stamp(1) + ' GROKBOT_WATCH docs pages without .md skipped=2',
      stamp(1) + ' GROKBOT_WATCH candidates=50 seen=10 initialized=True',
      stamp(1) + ' GROKBOT_WATCH mode=filed candidates=50 deduped=10 new=3 filed=3 deferred=0',
      stamp(1) + ' GROKBOT_WATCH mode=baseline-seeded candidates=50 deduped=0 new=50 filed=0 deferred=0',
      stamp(1) + ' GROKBOT_WATCH mode=dry-run candidates=50 deduped=10 new=3 filed=0 deferred=2',
      stamp(1) + ' GROKBOT_WATCH all sources failed; nothing filed',
      // off-contract variants — dropped, never guessed:
      stamp(1) + ' GROKBOT_WATCH docs pages without .md skipped=',
      stamp(1) + ' GROKBOT_WATCH docs pages without .md skipped=abc',
      stamp(1) + ' GROKBOT_WATCH docs pages without .md skipped=2 extra',
      stamp(1) + ' GROKBOT_WATCH all sources failed',
      stamp(1) + ' GROKBOT_WATCH all sources failed; nothing filed extra',
      stamp(1) + ' GROKBOT_WATCH changelog html fetch failed now',
      '2026-13-40 99:99:99 GROKBOT_WATCH all sources failed; nothing filed',
      'all sources failed; nothing filed',
    ]));
    expect(rows.map((r) => `${r.kind}${r.detail !== null ? `:${r.detail}` : ''}`)).toEqual([
      'rss-degraded', 'rss-degraded', 'changelog-fetch-failed', 'docs-fetch-failed',
      'docs-pages-skipped:skipped=2', 'all-sources-failed',
    ]);
  });

  it('drops rows with unparseable timestamps', () => {
    const rows = parseGrokbotWatchLog(logText([
      '2026-13-40 99:99:99 GROKBOT_WATCH all sources failed; nothing filed',
      stamp(1) + ' GROKBOT_WATCH all sources failed; nothing filed',
    ]));
    expect(rows).toHaveLength(1);
  });
});

describe('foldGrokbotWatchRows', () => {
  it('aggregates rows into per-kind cells', () => {
    const fold = foldGrokbotWatchRows(parseGrokbotWatchLog(logText([
      ...series((d) => line(d, 'changelog rss fetch failed, falling back to html'), 3),
      ...series((d) => line(d, 'docs pages without .md skipped=4'), 3),
      ...series((d) => line(d, 'all sources failed; nothing filed'), 3),
    ])), NOW.getTime());
    const cells = grokbotWatchCells(fold);
    expect(cells.map((c) => c.kind)).toEqual([
      'all-sources-failed', 'docs-pages-skipped', 'rss-degraded',
    ]);
    const skipped = cells.find((c) => c.kind === 'docs-pages-skipped')!;
    expect(skipped.details).toEqual(['skipped=4']);
  });

  it('drops rows outside the window and past the future skew', () => {
    const old = GROKBOT_WATCH_WINDOW_MS / 86_400_000 + 1;
    const fold = foldGrokbotWatchRows(parseGrokbotWatchLog(logText([
      ...series((d) => line(d, 'docs index fetch failed'), 3),
      ...series((d) => line(old + d, 'changelog html fetch failed'), 3),
      ...series((d) => line(-d, 'all sources failed; nothing filed'), 3),
    ])), NOW.getTime());
    const cells = grokbotWatchCells(fold);
    expect(cells.map((c) => c.kind)).toEqual(['docs-fetch-failed']);
  });
});

describe('grokbotWatchBacklogItems', () => {
  it('turns recurring adverse kinds into one item each', async () => {
    const items = await grokbotWatchBacklogItems({
      repo: REPO, now: NOW,
      logPath: writeLog([
        ...series((d) => line(d, 'all sources failed; nothing filed'), 3),
        ...series((d) => line(d, 'changelog html fetch failed'), 3),
        ...series((d) => line(d, 'docs index fetch failed'), 3),
        ...series((d) => line(d, 'changelog rss unparseable, falling back to html'), 3),
        ...series((d) => line(d, 'docs pages without .md skipped=5'), 3),
      ]),
    });
    expect(items).toHaveLength(5);
    const ids = items.map((i) => i.id);
    expect(ids.some((id) => id.includes('all-sources-failed'))).toBe(true);
    expect(ids.some((id) => id.includes('changelog-fetch-failed'))).toBe(true);
    expect(ids.some((id) => id.includes('docs-fetch-failed'))).toBe(true);
    expect(ids.some((id) => id.includes('rss-degraded'))).toBe(true);
    expect(ids.some((id) => id.includes('docs-pages-skipped'))).toBe(true);
    for (const item of items) {
      expect(item.id).toMatch(/^grokbot-watch-[a-z-]+-[0-9a-f]{16}$/);
      expect(validBacklogItem(item)).not.toBeNull();
      expect(item).toMatchObject({ priority: 3, repo: REPO, area: 'grokbot-watch' });
      expect(item.prompt).toContain('grokbot-changelog-watch.out.log');
      expect(item.prompt).toContain('grokbot_changelog_watch.py');
      expect(item.prompt).toContain('3 adverse row(s)');
      expect(item.prompt).toContain('no-change');
    }
    const all = items.find((i) => i.id.includes('all-sources-failed'))!;
    expect(all.prompt).toContain('x.ai');
    const rss = items.find((i) => i.id.includes('rss-degraded'))!;
    expect(rss.prompt).toContain('HTML fallback');
    const skipped = items.find((i) => i.id.includes('docs-pages-skipped'))!;
    expect(skipped.prompt).toContain("'skipped=5'");
  });

  it('keeps cells quiet below the row or day bar', async () => {
    const few = await grokbotWatchBacklogItems({
      repo: REPO, now: NOW,
      logPath: writeLog([
        line(1, 'docs index fetch failed'), line(3, 'docs index fetch failed'),
      ]),
    });
    expect(few).toEqual([]);
    const oneDay = await grokbotWatchBacklogItems({
      repo: REPO, now: NOW,
      logPath: writeLog([
        line(1, 'docs index fetch failed'),
        line(1, 'docs index fetch failed', 2),
        line(1, 'docs index fetch failed', 4),
      ]),
    });
    expect(oneDay).toEqual([]);
    expect(GROKBOT_WATCH_MIN_ROWS).toBe(3);
    expect(GROKBOT_WATCH_MIN_DAYS).toBe(2);
  });

  it('never folds healthy tick vocabulary', async () => {
    const items = await grokbotWatchBacklogItems({
      repo: REPO, now: NOW,
      logPath: writeLog([
        ...series((d) => line(d, 'changelog rss items=12'), 4),
        ...series((d) => line(d, 'changelog html entries=4'), 4),
        ...series((d) => line(d, 'docs pages=37'), 4),
        ...series((d) => line(d, 'candidates=50 seen=10 initialized=True'), 4),
        ...series((d) => line(d, 'mode=filed candidates=50 deduped=10 new=3 filed=3 deferred=0'), 4),
        ...series((d) => line(d, 'mode=baseline-seeded candidates=50 deduped=0 new=50 filed=0 deferred=0'), 4),
        ...series((d) => line(d, 'mode=dry-run candidates=50 deduped=10 new=3 filed=0 deferred=2'), 4),
      ]),
    });
    expect(items).toEqual([]);
  });

  it('emits only for the fleet repository', async () => {
    const file = writeLog(series((d) => line(d, 'docs index fetch failed'), 3));
    expect(await grokbotWatchBacklogItems({ repo: 'ashlrai/lexicon', logPath: file, now: NOW })).toEqual([]);
    expect(await grokbotWatchBacklogItems({ repo: '', logPath: file, now: NOW })).toEqual([]);
    const items = await grokbotWatchBacklogItems({ repo: 'AshlrAI/Phantom', logPath: file, now: NOW });
    expect(items.length).toBeGreaterThan(0);
    expect(items[0]).toMatchObject({ repo: 'AshlrAI/Phantom' });
  });

  it('yields nothing for a missing or unreadable log', async () => {
    expect(await grokbotWatchBacklogItems({ repo: REPO, logPath: path.join(home, 'no-such.log'), now: NOW })).toEqual([]);
    const dir = path.join(home, 'runs', 'logs');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'grokbot-changelog-watch.out.log'), 'garbage\nnot stamped\n');
    expect(await grokbotWatchBacklogItems({ repo: REPO, now: NOW })).toEqual([]);
  });

  it('derives stable ids so a refresh re-adds nothing', async () => {
    const file = writeLog(series((d) => line(d, 'docs index fetch failed'), 3));
    const first = await grokbotWatchBacklogItems({ repo: REPO, logPath: file, now: NOW });
    const second = await grokbotWatchBacklogItems({ repo: REPO, logPath: file, now: NOW });
    expect(first.length).toBeGreaterThan(0);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
  });

  it('reads the default grokbot-changelog-watch.out.log under the runs dir logs/', async () => {
    process.env.ASHLR_RUNS_DIR = path.join(home, 'runs');
    writeLog(series((d) => line(d, 'docs index fetch failed'), 3));
    const items = await grokbotWatchBacklogItems({ repo: REPO, now: NOW });
    expect(items).toHaveLength(1);
  });

  it('honours the item limit', async () => {
    const rows = [
      ...series((d) => line(d, 'all sources failed; nothing filed'), 3),
      ...series((d) => line(d, 'docs index fetch failed'), 3),
      ...series((d) => line(d, 'changelog html fetch failed'), 3),
      ...series((d) => line(d, 'docs pages without .md skipped=2'), 3),
    ];
    const all = await grokbotWatchBacklogItems({ repo: REPO, logPath: writeLog(rows), now: NOW });
    expect(all.length).toBe(4);
    const one = await grokbotWatchBacklogItems({ repo: REPO, logPath: writeLog(rows), now: NOW, limit: 1 });
    expect(one).toHaveLength(1);
    expect(one[0]!.id).toBe(all[0]!.id);
  });

  it('appends grokbot-watch items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    try {
      process.env.ASHLR_RUNS_DIR = path.join(home, 'runs');
      writeLog(series((d) => line(d, 'docs index fetch failed'), 3));
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog(REPO, { gh: greenGh });
      const watch = first.items.filter((i) => i.id.startsWith('grokbot-watch-'));
      expect(watch.length).toBeGreaterThan(0);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(watch)).toBe(watch.length);
      const second = await discoverBacklog(REPO, { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('grokbot-watch-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('grokbot-watch-'))).toHaveLength(watch.length);
    } finally {
      vi.useRealTimers();
    }
  });
});
