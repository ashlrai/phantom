import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  classifyDripMarkerJobs,
  foldPublishDripEvents,
  parseOpenPrsCache,
  publishDripBacklogItems,
  publishStateOf,
  PUBLISH_DRIP_SETTLED_MIN_JOBS,
  PUBLISH_DRIP_WAITING_FLOOD,
  PUBLISH_DRIP_WAITING_MIN_AGE_MS,
  PUBLISH_DRIP_WAITING_MIN_JOBS,
  type PublishDripJobFact,
} from '../src/core/improve/publish-drip-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const DAY = 86_400_000;
const NOW_MS = Date.parse('2026-12-01T12:00:00.000Z');
const NOW = new Date(NOW_MS);
/** dispatch-events.log stamp `msAgo` milliseconds before NOW_MS, in the writer's 'YYYY-MM-DD HH:MM:SS' local-as-UTC shape. */
const stamp = (msAgo: number): string => new Date(NOW_MS - msAgo).toISOString().slice(0, 19).replace('T', ' ');

/** One PHANTOM_DRIP line in the writer's shape (dispatchd.py → runs-root dispatch-events.log). */
function dripLine(job: string, msAgo: number, openPrs: number | 'None' = 412): string {
  return `${stamp(msAgo)} PHANTOM_DRIP hold ${job} open_prs=${openPrs}`;
}

let home: string;
let saved: Record<string, string | undefined>;
beforeEach(async () => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
  delete process.env.ASHLR_HOME;
  delete process.env.ASHLR_RUNS_DIR;
  home = await mkdtemp(join(tmpdir(), 'improve-publish-drip-'));
  process.env.HOME = home;
});
afterEach(async () => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  vi.restoreAllMocks();
  await rm(home, { recursive: true, force: true });
});

/** A runs dir with queue/run/ and an optional runs-root dispatch-events.log. */
async function runsDir(name: string, events: string[] = []): Promise<string> {
  const dir = join(home, name);
  await mkdir(join(dir, 'queue', 'run'), { recursive: true });
  if (events.length > 0) await writeFile(join(dir, 'dispatch-events.log'), events.join('\n') + '\n');
  return dir;
}

/** A .phdrip marker `ageMs` old under queue/run. */
async function marker(dir: string, job: string, ageMs = 0): Promise<void> {
  const path = join(dir, 'queue', 'run', `${job}.phdrip`);
  await writeFile(path, '');
  const at = new Date(NOW_MS - ageMs);
  await utimes(path, at, at);
}

/** A <job>.publish receipt carrying the given RESULT line (or none). */
async function publishReceipt(dir: string, job: string, result: string | null): Promise<void> {
  if (result === null) return;
  await writeFile(join(dir, `${job}.publish`), `noise\n${result}\n`);
}

/** A <job>.base record naming `wt` as the worktree (field 3, the reap-one.sh convention). */
async function baseRecord(dir: string, job: string, wt: string): Promise<void> {
  await writeFile(join(dir, `${job}.base`), `base-sha codex-bridge/${job} ${wt} devin\n`);
}

/** A queue/run/<job>.line record with repo in field 2 (the dispatcher's TSV). */
async function lineRecord(dir: string, job: string, repo = 'phantom'): Promise<void> {
  await writeFile(join(dir, 'queue', 'run', `${job}.line`), `${job}\t${repo}\tdevin\twork\t/home/prompt.md\n`);
}

/** A fake worktree directory. */
async function worktree(name: string): Promise<string> {
  const wt = join(home, 'wt', name);
  await mkdir(wt, { recursive: true });
  return wt;
}

/** One fully-wired waiting job: marker + no RESULT + live worktree + phantom .line. */
async function waitingJob(dir: string, job: string, ageMs: number): Promise<void> {
  const wt = await worktree(job);
  await marker(dir, job, ageMs);
  await baseRecord(dir, job, wt);
  await lineRecord(dir, job);
}

/** n waiting jobs, the first `aged` of them held at least a day. */
async function waitingSeries(dir: string, prefix: string, count: number, aged = 1, ageMs = PUBLISH_DRIP_WAITING_MIN_AGE_MS + 3_600_000): Promise<void> {
  for (let i = 0; i < count; i++) {
    await waitingJob(dir, `${prefix}-${String(i).padStart(2, '0')}`, i < aged ? ageMs : 3_600_000);
  }
}

describe('foldPublishDripEvents', () => {
  it('keeps valid rows around an invalid calendar date', () => {
    const a = dripLine('RQ-HELD-1', 3_600_000, 430);
    const b = dripLine('RQ-HELD-2', 7_200_000, 'None');
    const expected = foldPublishDripEvents([a, b].join('\n'), { nowMs: NOW_MS });
    const bad = '2026-13-01 12:00:00 PHANTOM_DRIP hold RQ-X open_prs=3';
    const actual = foldPublishDripEvents([a, bad, b].join('\n'), { nowMs: NOW_MS });
    expect(actual).toEqual(expected);
    expect(actual.jobs.has('RQ-X')).toBe(false);
  });

  it('keeps only in-window PHANTOM_DRIP holds whose bodies validate', () => {
    const text = [
      dripLine('RQ-HELD-1', 3_600_000, 430),
      dripLine('RQ-HELD-2', 7_200_000, 'None'),
      dripLine('RQ-HELD-1', 8 * DAY + DAY), // outside the 7-day window
      dripLine('RQ-HELD-1', -3_600_000), // future timestamp
      `${stamp(3_600_000)} PHANTOM_DRIP hold`, // body missing
      `${stamp(3_600_000)} PHANTOM_DRIP hold RQ-BAD open_prs=abc`, // bad count
      `${stamp(3_600_000)} PHANTOM_DRIP released RQ-X open_prs=1`, // wrong verb
      `${stamp(3_600_000)} REMAP RQ-X from=a to=b reason=r`, // other event kind
      'not an event line',
      '',
    ].join('\n');
    const cell = foldPublishDripEvents(text, { nowMs: NOW_MS });
    expect(cell.rows).toBe(2);
    expect(cell.jobs).toEqual(new Set(['RQ-HELD-1', 'RQ-HELD-2']));
    expect(cell.maxOpenPrs).toBe(430);
    // The 'None' row bumps unreadableCount; lastOpenPrs tracks the last recorded count.
    expect(cell.lastOpenPrs).toBe(430);
    expect(cell.unreadableCount).toBe(1);
    expect(cell.days.size).toBe(1);
  });

  it('tracks distinct UTC days, first/last seen and the largest recorded count', () => {
    const day1 = DAY + 3_600_000;
    const day2 = 3_600_000;
    const text = [
      dripLine('RQ-A', day1, 455),
      dripLine('RQ-B', day1 + 60_000, 390),
      dripLine('RQ-A', day2, 410),
    ].join('\n');
    const cell = foldPublishDripEvents(text, { nowMs: NOW_MS });
    expect(cell.rows).toBe(3);
    expect(cell.days.size).toBe(2);
    expect(cell.maxOpenPrs).toBe(455);
    expect(cell.lastOpenPrs).toBe(410);
    expect(cell.firstSeen).toBe(new Date(NOW_MS - day1 - 60_000).toISOString());
    expect(cell.lastSeen).toBe(new Date(NOW_MS - day2).toISOString());
  });
});

describe('publishStateOf', () => {
  it('classifies the last RESULT line like the writer', () => {
    expect(publishStateOf({ state: 'healthy', text: 'x\nRESULT PR https://github.com/ashlrai/phantom/pull/1 SENS=[]\n' })).toBe('pr');
    expect(publishStateOf({ state: 'healthy', text: 'RESULT EMPTY (dispatchd: no changes)\n' })).toBe('empty');
    expect(publishStateOf({ state: 'healthy', text: 'RESULT ARCHIVED abc123 10 base 2026-01-01T00:00:00+0000\n' })).toBe('archived');
    expect(publishStateOf({ state: 'healthy', text: 'RESULT ABORT no-wt\n' })).toBe('other');
    expect(publishStateOf({ state: 'healthy', text: 'RESULT HOLD upstream-merge-unconfirmed\n' })).toBe('other');
    expect(publishStateOf({ state: 'healthy', text: 'no result lines\n' })).toBe('none');
    expect(publishStateOf({ state: 'missing', text: '' })).toBe('none');
    expect(publishStateOf({ state: 'degraded', text: '' })).toBe('unreadable');
    // The LAST RESULT line decides: an earlier PR superseded by an ABORT is 'other'.
    expect(publishStateOf({ state: 'healthy', text: 'RESULT PR https://x/y/pull/1\nRESULT ABORT pr\n' })).toBe('other');
  });
});

describe('classifyDripMarkerJobs', () => {
  const fact = (over: Partial<PublishDripJobFact>): PublishDripJobFact => ({
    job: 'RQ-X', markerMs: NOW_MS, publish: 'none', worktree: 'present', repo: 'phantom', ...over,
  });

  it('sorts markers into waiting, settled, residue and unresolved honestly', () => {
    const cells = classifyDripMarkerJobs([
      fact({ job: 'RQ-WAIT' }),                                                        // waiting
      fact({ job: 'RQ-PR', publish: 'pr' }),                                           // settled
      fact({ job: 'RQ-EMPTY', publish: 'empty' }),                                     // settled
      fact({ job: 'RQ-ARCH', publish: 'archived' }),                                   // settled
      fact({ job: 'RQ-RES', publish: 'pr', worktree: 'absent' }),                      // residue
      fact({ job: 'RQ-VANISH', publish: 'none', worktree: 'absent' }),                 // vanished -> unresolved
      fact({ job: 'RQ-ABORT', publish: 'other' }),                                     // kept-path anomaly -> unresolved
      fact({ job: 'RQ-BADREAD', publish: 'unreadable' }),                              // unreadable -> unresolved
      fact({ job: 'RQ-NOBASE', worktree: 'unknown' }),                                 // unknown worktree -> unresolved
      fact({ job: 'RQ-OTHERREPO', repo: 'other' }),                                    // writer would not hold -> unresolved
    ]);
    expect(cells.waiting.map(f => f.job)).toEqual(['RQ-WAIT']);
    expect(cells.settled.map(f => f.job)).toEqual(['RQ-PR', 'RQ-EMPTY', 'RQ-ARCH']);
    expect(cells.residue).toBe(1);
    expect(cells.unresolved).toBe(5);
    expect(cells.unscanned).toBe(0);
  });
});

describe('parseOpenPrsCache', () => {
  it('parses the "<epoch> <n>" cache line and rejects everything else', () => {
    expect(parseOpenPrsCache(`${Math.floor(NOW_MS / 1000)} 437\n`)).toEqual({ count: 437, epochMs: Math.floor(NOW_MS / 1000) * 1000 });
    expect(parseOpenPrsCache('')).toBeNull();
    expect(parseOpenPrsCache('437\n')).toBeNull();
    expect(parseOpenPrsCache('abc 437\n')).toBeNull();
    expect(parseOpenPrsCache('1700000000 -4\n')).toBeNull();
    expect(parseOpenPrsCache('1700000000 4 extra\n')).toBeNull();
  });
});

describe('publishDripBacklogItems', () => {
  const opts = (dir: string) => ({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });

  it('emits a waiting item when finished jobs sit unpublished past the recurring bars', async () => {
    const dir = await runsDir('runs-waiting');
    await waitingSeries(dir, 'RQ-WAIT', PUBLISH_DRIP_WAITING_MIN_JOBS, 1);
    await publishReceipt(dir, 'RQ-WAIT-00', null);
    const items = await publishDripBacklogItems(opts(dir));
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'publish-drip' });
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item!.id).toMatch(/^publish-drip-[0-9a-f]{16}$/);
    expect(item!.title).toContain('publish drip');
    expect(item!.prompt).toContain('RQ-WAIT');
    expect(item!.prompt).toContain('phdrip');
    expect(item!.prompt).toContain('open-PR total is unknown');
    expect(item!.prompt).toContain('no-change');
  });

  it('stays quiet below the count-plus-age bar and emits on the flood bar alone', async () => {
    const quiet = await runsDir('runs-quiet');
    await waitingSeries(quiet, 'RQ-QUIET', PUBLISH_DRIP_WAITING_MIN_JOBS, 0);
    expect(await publishDripBacklogItems(opts(quiet))).toEqual([]);

    const flood = await runsDir('runs-flood');
    await waitingSeries(flood, 'RQ-FLOOD', PUBLISH_DRIP_WAITING_FLOOD, 0, 3_600_000);
    const items = await publishDripBacklogItems(opts(flood));
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain(`${PUBLISH_DRIP_WAITING_FLOOD} held`);
  });

  it('emits a settled item for published jobs whose worktrees the drip still holds', async () => {
    const dir = await runsDir('runs-settled');
    for (let i = 0; i < PUBLISH_DRIP_SETTLED_MIN_JOBS; i++) {
      const job = `RQ-SETTLED-${i}`;
      const wt = await worktree(job);
      await marker(dir, job, 2 * DAY);
      await baseRecord(dir, job, wt);
      await lineRecord(dir, job);
      await publishReceipt(dir, job, 'RESULT PR https://github.com/ashlrai/phantom/pull/900 SENS=[]');
    }
    const items = await publishDripBacklogItems(opts(dir));
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('worktrees held');
    expect(items[0]!.prompt).toContain('RESULT PR/EMPTY/ARCHIVED');
    expect(items[0]!.prompt).toContain('remove_wt');
  });

  it('treats markers on reaped jobs as residue and vanished jobs as unclassifiable', async () => {
    const dir = await runsDir('runs-residue');
    // Terminal publish + gone worktree -> residue, no item.
    const gone = join(home, 'wt', 'never-created');
    await marker(dir, 'RQ-GONE', 2 * DAY);
    await baseRecord(dir, 'RQ-GONE', gone);
    await lineRecord(dir, 'RQ-GONE');
    await publishReceipt(dir, 'RQ-GONE', 'RESULT EMPTY (dispatchd: no changes)');
    // No RESULT + gone worktree -> vanished mid-pipeline, unresolved, no item.
    await marker(dir, 'RQ-VANISHED', 2 * DAY);
    await baseRecord(dir, 'RQ-VANISHED', join(home, 'wt', 'also-gone'));
    await lineRecord(dir, 'RQ-VANISHED');
    // Non-terminal RESULT -> kept-path anomaly, unresolved.
    const wtLive = await worktree('RQ-ABORT');
    await marker(dir, 'RQ-ABORT', 2 * DAY);
    await baseRecord(dir, 'RQ-ABORT', wtLive);
    await lineRecord(dir, 'RQ-ABORT');
    await publishReceipt(dir, 'RQ-ABORT', 'RESULT ABORT no-wt');
    // Non-phantom repo -> the writer would not hold it, unresolved.
    const wtOther = await worktree('RQ-OTHER');
    await marker(dir, 'RQ-OTHER', 2 * DAY);
    await baseRecord(dir, 'RQ-OTHER', wtOther);
    await lineRecord(dir, 'RQ-OTHER', 'lexicon');
    // Three waiting jobs so the census is non-trivial but still below bar? No —
    // give it the full bar and assert the prompt's honest census instead.
    await waitingSeries(dir, 'RQ-WAIT', PUBLISH_DRIP_WAITING_MIN_JOBS, 1);
    const items = await publishDripBacklogItems(opts(dir));
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('1 stale residue');
    expect(items[0]!.prompt).toContain('3 unclassifiable');
  });

  it('emits an events item for recurring PHANTOM_DRIP holds across UTC days', async () => {
    const dir = await runsDir('runs-events', [
      dripLine('RQ-E1', DAY + 3_600_000, 450),
      dripLine('RQ-E2', DAY + 7_200_000, 'None'),
      dripLine('RQ-E1', 3_600_000, 430),
    ]);
    const items = await publishDripBacklogItems(opts(dir));
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item!.title).toContain('publish-drip holds keep recurring');
    expect(item!.prompt).toContain('PHANTOM_DRIP');
    expect(item!.prompt).toContain('open_prs up to 450');
    expect(item!.prompt).toContain('open_prs=None');
    expect(item!.prompt).toContain('dispatch-events.log');
  });

  it('emits nothing for missing evidence, another repository, or below-bar signals', async () => {
    expect(await publishDripBacklogItems({ repo: 'ashlrai/phantom', runsDir: join(home, 'nope'), now: NOW })).toEqual([]);
    const empty = await runsDir('runs-empty');
    expect(await publishDripBacklogItems(opts(empty))).toEqual([]);

    // Events below the rows-across-days bars: enough rows, one UTC day.
    const oneDayRows = [0, 1, 2].map(i => dripLine(`RQ-E${i}`, 3_600_000 + i * 60_000));
    const oneDay = await runsDir('runs-oneday', oneDayRows);
    expect(await publishDripBacklogItems(opts(oneDay))).toEqual([]);

    // Two settled markers below the pile-up bar.
    const few = await runsDir('runs-few');
    for (let i = 0; i < PUBLISH_DRIP_SETTLED_MIN_JOBS - 1; i++) {
      const job = `RQ-FEW-${i}`;
      const wt = await worktree(job);
      await marker(few, job, DAY);
      await baseRecord(few, job, wt);
      await lineRecord(few, job);
      await publishReceipt(few, job, 'RESULT EMPTY');
    }
    expect(await publishDripBacklogItems(opts(few))).toEqual([]);

    expect(await publishDripBacklogItems({ repo: 'ashlrai/lexicon', runsDir: oneDay, now: NOW })).toEqual([]);
    expect(await publishDripBacklogItems({ repo: '', runsDir: oneDay, now: NOW })).toEqual([]);
    // The bare 'phantom' label resolves to the fleet repo for gating; the
    // item then carries no repo override, same as every sibling feed.
    const bare = await runsDir('runs-bare', [
      dripLine('RQ-E1', DAY + 3_600_000, 450),
      dripLine('RQ-E1', 3_600_000, 430),
      dripLine('RQ-E2', 7_200_000, 420),
    ]);
    const bareItems = await publishDripBacklogItems({ repo: 'phantom', runsDir: bare, now: NOW });
    expect(bareItems).toHaveLength(1);
    expect(bareItems[0]!.repo).toBeUndefined();
  });

  it('quotes the phantom-open-prs cache as context and degrades it to unknown honestly', async () => {
    const dir = await runsDir('runs-cache');
    await waitingSeries(dir, 'RQ-WAIT', PUBLISH_DRIP_WAITING_MIN_JOBS, 1);
    await writeFile(join(dir, 'phantom-open-prs'), `${Math.floor((NOW_MS - 120_000) / 1000)} 455\n`);
    const items = await publishDripBacklogItems(opts(dir));
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('455 open PR(s)');
    expect(items[0]!.prompt).toContain('minutes old');

    const stale = await runsDir('runs-stale');
    await waitingSeries(stale, 'RQ-WAIT', PUBLISH_DRIP_WAITING_MIN_JOBS, 1);
    await writeFile(join(stale, 'phantom-open-prs'), `${Math.floor((NOW_MS - 5 * 3_600_000) / 1000)} 390\n`);
    const staleItems = await publishDripBacklogItems(opts(stale));
    expect(staleItems[0]!.prompt).toContain('390 open PR(s)');
    expect(staleItems[0]!.prompt).toContain('5h old');
  });

  it('states lower bounds when the marker detail pass hits its cap', async () => {
    const dir = await runsDir('runs-deep');
    // The three oldest markers get full waiting fixtures; the newest 257
    // stay bare (.base missing -> worktree 'unknown' -> unresolved). The
    // detail pass covers the oldest 256, so four markers go unscanned and
    // the emitted prompt must say the counts are a lower bound.
    await waitingSeries(dir, 'RQ-DEEP-OLD', PUBLISH_DRIP_WAITING_MIN_JOBS, PUBLISH_DRIP_WAITING_MIN_JOBS, 3 * DAY);
    for (let i = 0; i < 257; i++) {
      await marker(dir, `RQ-DEEP-NEW-${String(i).padStart(3, '0')}`, i * 1000);
    }
    const items = await publishDripBacklogItems(opts(dir));
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('lower bound');
  });

  it('derives stable ids so a refresh re-adds nothing and honours the limit', async () => {
    const dir = await runsDir('runs-stable', [
      dripLine('RQ-E1', DAY + 3_600_000, 450),
      dripLine('RQ-E1', 3_600_000, 430),
      dripLine('RQ-E2', 7_200_000, 420),
    ]);
    await waitingSeries(dir, 'RQ-WAIT', PUBLISH_DRIP_WAITING_MIN_JOBS, 1);
    const optsStable = opts(dir);
    const first = await publishDripBacklogItems(optsStable);
    const second = await publishDripBacklogItems(optsStable);
    expect(second.map(i => i.id)).toEqual(first.map(i => i.id));
    expect(first.length).toBeGreaterThanOrEqual(2); // waiting + events
    expect(first.every(i => validBacklogItem(i) !== null)).toBe(true);
    const limited = await publishDripBacklogItems({ ...optsStable, limit: 1 });
    expect(limited).toHaveLength(1);
    expect(first.map(i => i.id)).toContain(limited[0]!.id);
  });

  it('appends publish-drip items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW_MS);
    try {
      const runs = join(home, '.ashlr-runs');
      await mkdir(join(runs, 'queue', 'run'), { recursive: true });
      await writeFile(join(runs, 'dispatch-events.log'), [
        dripLine('RQ-E1', DAY + 3_600_000, 450),
        dripLine('RQ-E1', 3_600_000, 430),
        dripLine('RQ-E2', 7_200_000, 420),
      ].join('\n') + '\n');
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      const dripItems = first.items.filter(i => i.id.startsWith('publish-drip-'));
      expect(dripItems.length).toBeGreaterThanOrEqual(1);
      expect(dripItems.every(i => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(dripItems)).toBe(dripItems.length);
      const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter(i => i.id.startsWith('publish-drip-')))).toBe(0);
      expect(readUserBacklogItems().filter(i => i.id.startsWith('publish-drip-'))).toHaveLength(dripItems.length);
    } finally {
      vi.useRealTimers();
    }
  });
});
