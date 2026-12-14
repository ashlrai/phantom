import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  foldSelfAwareWorkCells,
  foldSelfAwareWorkKeys,
  parseSelfAwareOutboxJournal,
  parseSelfAwareOutboxRow,
  parseSelfAwareWorkJournal,
  parseSelfAwareWorkRow,
  SELF_AWARE_WORK_CHURN_MIN,
  SELF_AWARE_WORK_EMPTY_MIN,
  SELF_AWARE_WORK_MAX_ITEMS,
  SELF_AWARE_WORK_MIN_DAYS,
  SELF_AWARE_WORK_UNLAUNCHED_MIN,
  SELF_AWARE_WORK_WINDOW_HOURS,
  selfAwareWorkBacklogItems,
} from '../src/core/improve/self-aware-work-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const HOUR = 3_600_000;
const MIN = 60_000;
const J = (o: Record<string, unknown>): string => JSON.stringify(o);
const NOW_MS = Date.parse('2026-11-28T12:00:00.000Z');
const CUTOFF = NOW_MS - SELF_AWARE_WORK_WINDOW_HOURS * HOUR;
const iso = (ms: number): string => new Date(ms).toISOString();
// The discovery test reads the real clock, so it moves this base to Date.now().
const clock = { now: NOW_MS };
const ts = (minAgo: number): string => iso(clock.now - minAgo * MIN);

const laneRow = (key: string, event: string, detail: string, minAgo: number): string =>
  J({ ts: ts(minAgo), key, event, detail });
const queued = (key: string, minAgo: number, reopened = false): string => laneRow(key, 'queued', reopened ? 'reopened' : '', minAgo);
const launched = (key: string, lane: string, minAgo: number): string => laneRow(key, 'launched', lane, minAgo);
const endedEmpty = (key: string, minAgo: number): string => laneRow(key, 'ended', 'EMPTY', minAgo);
const endedOther = (key: string, detail: string, minAgo: number): string => laneRow(key, 'ended', detail, minAgo);
const closedRow = (key: string, detail: string, minAgo: number): string => laneRow(key, 'closed', detail, minAgo);
const requeued = (key: string, minAgo: number): string => laneRow(key, 'requeued', '', minAgo);
const outboxRow = (key: string, minAgo: number, extra: Record<string, unknown> = {}): string =>
  J({ ts: ts(minAgo), rq: `RQ-SELFAWARE-${key.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`, key, owner: 'Core', bus_file: `/bus/core/INCIDENT-${key}.md`, summary: `summary for ${key}`, evidence: { k: 1 }, source: 'self_aware.py', ...extra });

describe('parseSelfAwareWorkRow', () => {
  it('keeps lifecycle rows and rejects malformed, unknown-event and out-of-window lines', () => {
    const inside = parseSelfAwareWorkRow(JSON.parse(laneRow('d-claude-e36ccd03', 'queued', 'reopened', 60)), CUTOFF, NOW_MS);
    expect(inside).toMatchObject({ event: 'queued', key: 'd-claude-e36ccd03', detail: 'reopened' });
    for (const ev of ['queued', 'launched', 'done', 'ended', 'closed', 'requeued', 'report']) {
      expect(parseSelfAwareWorkRow({ ts: ts(30), key: 'e-load-27c06532', event: ev, detail: '' }, CUTOFF, NOW_MS)).not.toBeNull();
    }
    // Missing/empty key, unknown event, bad or absent ts, out-of-window and future rows.
    expect(parseSelfAwareWorkRow({ ts: ts(30), event: 'queued', detail: '' }, CUTOFF, NOW_MS)).toBeNull();
    expect(parseSelfAwareWorkRow({ ts: ts(30), key: '  ', event: 'queued', detail: '' }, CUTOFF, NOW_MS)).toBeNull();
    expect(parseSelfAwareWorkRow({ ts: ts(30), key: 'd:x', event: 'bogus', detail: '' }, CUTOFF, NOW_MS)).toBeNull();
    expect(parseSelfAwareWorkRow({ key: 'd:x', event: 'queued', detail: '' }, CUTOFF, NOW_MS)).toBeNull();
    expect(parseSelfAwareWorkRow({ ts: 'not a date', key: 'd:x', event: 'queued', detail: '' }, CUTOFF, NOW_MS)).toBeNull();
    expect(parseSelfAwareWorkRow(JSON.parse(laneRow('d:x-aaaaaaaa', 'queued', '', 400 * 24 * 60)), CUTOFF, NOW_MS)).toBeNull();
    expect(parseSelfAwareWorkRow(JSON.parse(laneRow('d:x-aaaaaaaa', 'queued', '', -30)), CUTOFF, NOW_MS)).toBeNull();
    expect(parseSelfAwareWorkRow(null, CUTOFF, NOW_MS)).toBeNull();
    expect(parseSelfAwareWorkRow('x', CUTOFF, NOW_MS)).toBeNull();
  });
});

describe('parseSelfAwareWorkJournal', () => {
  it('counts non-contract and malformed lines as invalid, never guessed', () => {
    const text = [
      laneRow('d-claude-e36ccd03', 'queued', '', 60),
      laneRow('d-claude-e36ccd03', 'launched', 'codex-personal', 50),
      'not json',
      '',
      J({ ts: ts(40), key: 'd:x', event: 'bogus' }),
      laneRow('d-claude-e36ccd03', 'ended', 'EMPTY', 30),
    ].join('\n');
    const { events, invalidRows } = parseSelfAwareWorkJournal(text, CUTOFF, NOW_MS);
    expect(events).toHaveLength(3);
    expect(invalidRows).toBe(2);
  });
});

describe('parseSelfAwareOutboxRow / parseSelfAwareOutboxJournal', () => {
  it('validates rows, truncates slugs to the lane-key width and keeps the newest per slug', () => {
    const entry = parseSelfAwareOutboxRow(JSON.parse(outboxRow('d:claude', 60, { summary: 'lane claude: 9 queued' })), NOW_MS);
    expect(entry).toMatchObject({ slug: 'd-claude', key: 'd:claude', rq: 'RQ-SELFAWARE-D_CLAUDE', owner: 'Core', summary: 'lane claude: 9 queued' });
    expect(parseSelfAwareOutboxRow({ ts: ts(60) }, NOW_MS)).toBeNull();
    expect(parseSelfAwareOutboxRow({ ts: 'bad', key: 'd:x' }, NOW_MS)).toBeNull();
    expect(parseSelfAwareOutboxRow(JSON.parse(outboxRow('d:x', -60)), NOW_MS)).toBeNull(); // future

    // The g-class reason text slugifies past 55 chars; the lane key keeps the truncated form.
    const longKey = 'g:v3.30.51:cadence rate limit: last publish 3093s ago; skip';
    const { entries } = parseSelfAwareOutboxJournal(
      [outboxRow(longKey, 500, { summary: 'older' }), outboxRow(longKey, 60, { summary: 'newer' }), outboxRow('d:claude', 30)].join('\n'),
      NOW_MS,
    );
    expect(entries).toHaveLength(2);
    const g = entries.find((e) => e.key === longKey)!;
    expect(g.slug).toBe('g-v3-30-51-cadence-rate-limit-last-publish-3093s-ago-sk');
    expect(g.slug).toHaveLength(55);
    expect(g.summary).toBe('newer');
  });
});

describe('foldSelfAwareWorkKeys', () => {
  const ev = (row: string) => parseSelfAwareWorkRow(JSON.parse(row), CUTOFF, NOW_MS)!;
  const outboxMap = (rows: string[]) => {
    const m = new Map();
    for (const e of parseSelfAwareOutboxJournal(rows.join('\n'), NOW_MS).entries) m.set(e.slug, e);
    return m;
  };

  it('folds each key\'s lifecycle verbatim and joins the outbox summary', () => {
    const keys = foldSelfAwareWorkKeys([
      ev(queued('d-claude-e36ccd03', 3000)),
      ev(queued('d-claude-e36ccd03', 2000, true)),
      ev(queued('d-claude-e36ccd03', 1900, true)),
      ev(launched('d-claude-e36ccd03', 'codex-personal', 1800)),
      ev(requeued('d-claude-e36ccd03', 1700)),
      ev(launched('d-claude-e36ccd03', 'claude', 1600)),
      ev(endedEmpty('d-claude-e36ccd03', 1500)),
      ev(closedRow('d-claude-e36ccd03', 'resolved', 100)),
      ev(queued('b-exit-ai-ashlr-reader1-1-f0931f4a', 2500)),
      ev(endedOther('b-exit-ai-ashlr-reader1-1-f0931f4a', 'ABORT', 2400)),
      ev(laneRow('c-36c73f838728748bac1220b87620b059faddde65-1e3511a4', 'report', 'DETECTED', 1000)),
      ev(laneRow('c-36c73f838728748bac1220b87620b059faddde65-1e3511a4', 'report', 'UNVERIFIABLE', 900)),
    ], outboxMap([outboxRow('d:claude', 2500, { summary: 'lane claude: 95 queued, 0 running' })]));

    const claude = keys.find((k) => k.key === 'd-claude-e36ccd03')!;
    expect(claude).toMatchObject({
      cls: 'lane-stall', slug: 'd-claude',
      queuedNew: 1, queuedReopened: 2, launched: 2, requeued: 1,
      endedEmpty: 1, donePr: 0, closedResolved: 1,
      rq: 'RQ-SELFAWARE-D_CLAUDE', summary: 'lane claude: 95 queued, 0 running', owner: 'Core',
      reportDetail: null,
    });
    expect(claude.launchedLanes).toEqual(['claude', 'codex-personal']);
    expect(claude.queuedDays.length).toBeGreaterThanOrEqual(2);
    expect(claude.emptyDays).toEqual(['2026-11-27']);

    const reader = keys.find((k) => k.key.startsWith('b-exit-'))!;
    expect(reader.cls).toBe('launchd-exit');
    expect(reader.endedOther).toBe(1);
    expect(reader.summary).toBeNull(); // no outbox row for this slug

    const hash = keys.find((k) => k.cls === 'install-hash')!;
    expect(hash).toMatchObject({ reports: 2, reportDetail: 'UNVERIFIABLE', launched: 0, queuedNew: 0 });
  });

  it('joins outbox summaries through the 55-char slug truncation', () => {
    const laneKey = 'g-v3-30-51-cadence-rate-limit-last-publish-3093s-ago-sk-0123abcd';
    const keys = foldSelfAwareWorkKeys(
      [ev(laneRow(laneKey, 'queued', '', 100)), ev(laneRow(laneKey, 'ended', 'EMPTY', 50))],
      outboxMap([outboxRow('g:v3.30.51:cadence rate limit: last publish 3093s ago; skip', 200, { summary: 'release-autorun holding v3.30.51' })]),
    );
    expect(keys[0]!.summary).toBe('release-autorun holding v3.30.51');
    expect(keys[0]!.cls).toBe('release-autorun');
  });
});

describe('foldSelfAwareWorkCells', () => {
  const ev = (row: string) => parseSelfAwareWorkRow(JSON.parse(row), CUTOFF, NOW_MS)!;
  const keysOf = (rows: string[]) => foldSelfAwareWorkKeys(rows.map(ev));

  it('aggregates per class with signal day spans and never-launched detection', () => {
    const rows = [
      // lane-stall: 3 EMPTY endings across 2 UTC days on one key.
      queued('d-claude-e36ccd03', 3000), launched('d-claude-e36ccd03', 'codex-personal', 2900), endedEmpty('d-claude-e36ccd03', 2800),
      endedEmpty('d-claude-e36ccd03', 200), // same key, second day -> class emptyDays = 2
      endedEmpty('d-gemini-78cf3161', 2500), // second key's EMPTY on day 1
      // release-draft: 3 keys queued on different days, never launched.
      queued('a-phantom-v3-30-36-045a3e7a', 3000), closedRow('a-phantom-v3-30-36-045a3e7a', 'resolved', 2900),
      queued('a-phantom-v3-30-40-46db3008', 2000), closedRow('a-phantom-v3-30-40-46db3008', 'superseded', 1900),
      queued('a-phantom-v3-30-41-5c9e9e9b', 500), closedRow('a-phantom-v3-30-41-5c9e9e9b', 'resolved', 400),
      // one launched draft key so the class still has launches.
      queued('a-phantom-v3-30-42-7d5ffdff', 3000), launched('a-phantom-v3-30-42-7d5ffdff', 'claude', 2900), endedOther('a-phantom-v3-30-42-7d5ffdff', 'ABORT', 2800),
    ];
    const cells = foldSelfAwareWorkCells(keysOf(rows));
    const stall = cells.find((c) => c.cls === 'lane-stall')!;
    expect(stall).toMatchObject({ endedEmpty: 3, emptyDays: 2, launched: 1, keys: 2 });
    expect(stall.topEmpty.map((k) => k.key)).toContain('d-claude-e36ccd03');
    const draft = cells.find((c) => c.cls === 'release-draft')!;
    expect(draft).toMatchObject({ neverLaunchedKeys: 3, launched: 1, closedSuperseded: 1 });
    expect(draft.unlaunchedSample).toHaveLength(3);
    expect(draft.unlaunchedDays).toBeGreaterThanOrEqual(SELF_AWARE_WORK_MIN_DAYS);
  });
});

describe('selfAwareWorkBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
  const NOW = new Date(NOW_MS);

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'self-aware-work-backlog-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    clock.now = NOW_MS;
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  /** A runs dir with ledger/incident-lane.jsonl (and optionally rq-outbox.jsonl) written from the given lines. */
  async function runsDir(name: string, laneLines: string[], outboxLines: string[] = []): Promise<string> {
    const dir = join(home, name);
    await mkdir(join(dir, 'ledger'), { recursive: true });
    await writeFile(join(dir, 'ledger', 'incident-lane.jsonl'), laneLines.join('\n') + '\n');
    if (outboxLines.length > 0) await writeFile(join(dir, 'ledger', 'rq-outbox.jsonl'), outboxLines.join('\n') + '\n');
    return dir;
  }

  it('emits an empty-outcome item for a class whose launches keep finishing EMPTY', async () => {
    const dir = await runsDir('runs-empty', [
      queued('b-exit-ai-ashlr-reader1-1-f0931f4a', 3000), launched('b-exit-ai-ashlr-reader1-1-f0931f4a', 'codex-personal', 2900), endedEmpty('b-exit-ai-ashlr-reader1-1-f0931f4a', 2800),
      queued('b-exit-ai-ashlr-reader1-1-f0931f4a', 2500, true), launched('b-exit-ai-ashlr-reader1-1-f0931f4a', 'codex-personal', 2400), endedEmpty('b-exit-ai-ashlr-reader1-1-f0931f4a', 2300),
      endedEmpty('b-exit-ai-ashlr-oversight-1-111fa92e', 200),
    ], [
      outboxRow('b:exit:ai.ashlr.reader1:1', 2600, { summary: 'launchd ai.ashlr.reader1 last exit code 1' }),
    ]);
    const items = await selfAwareWorkBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'self-aware-work' });
    expect(item!.id).toMatch(/^fleet-self-aware-work-[0-9a-f]{16}$/);
    expect(item!.title).toContain("'launchd-exit'");
    expect(item!.title).toContain('EMPTY');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item!.prompt).toContain('incident-lane.jsonl');
    expect(item!.prompt).toContain('rq-outbox.jsonl');
    expect(item!.prompt).toContain('launchd ai.ashlr.reader1 last exit code 1');
    expect(item!.prompt).toContain('no-change');
    expect(item!.prompt).toContain('ended EMPTY=3');
    expect(SELF_AWARE_WORK_EMPTY_MIN).toBe(3);
    expect(SELF_AWARE_WORK_MIN_DAYS).toBe(2);
  });

  it('emits a churn item for a class whose work keeps re-minting across days', async () => {
    const rows: string[] = [];
    // 21 reopens on one d- key across two UTC days (~11-26 and ~11-27).
    for (let i = 0; i < 11; i++) rows.push(queued('d-claude-e36ccd03', 3000 - i * 30, true));
    for (let i = 0; i < 10; i++) rows.push(queued('d-claude-e36ccd03', 2000 - i * 30, true));
    const dir = await runsDir('runs-churn', rows);
    const items = await selfAwareWorkBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain("'lane-stall'");
    expect(items[0]!.title).toContain('re-minting');
    expect(items[0]!.prompt).toContain('queued reopened=21');
    expect(items[0]!.prompt).toContain('d-claude-e36ccd03');
    expect(SELF_AWARE_WORK_CHURN_MIN).toBe(20);
  });

  it('emits an unlaunched item for a class whose minted keys never launch', async () => {
    const dir = await runsDir('runs-unlaunched', [
      queued('a-phantom-v3-30-36-045a3e7a', 3000), closedRow('a-phantom-v3-30-36-045a3e7a', 'resolved', 2900),
      queued('a-phantom-v3-30-40-46db3008', 2000), closedRow('a-phantom-v3-30-40-46db3008', 'superseded', 1900),
      queued('a-phantom-v3-30-41-5c9e9e9b', 500), closedRow('a-phantom-v3-30-41-5c9e9e9b', 'resolved', 400),
      queued('g-v3-30-36-audit-absent-will-look-again-7a4d673b', 100), // different class — stays under its own bar
    ]);
    const items = await selfAwareWorkBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain("'release-draft'");
    expect(items[0]!.title).toContain('never launches');
    expect(items[0]!.prompt).toContain('3 incident key(s)');
    expect(items[0]!.prompt).toContain("zero 'launched' rows");
    expect(SELF_AWARE_WORK_UNLAUNCHED_MIN).toBe(3);
  });

  it('emits nothing below the bars, for a missing lane journal, or another repository', async () => {
    const thin = await runsDir('runs-thin', [
      queued('d-claude-e36ccd03', 60), launched('d-claude-e36ccd03', 'codex-personal', 50), endedEmpty('d-claude-e36ccd03', 40),
    ]);
    expect(await selfAwareWorkBacklogItems({ repo: 'ashlrai/phantom', runsDir: thin, now: NOW })).toEqual([]);
    expect(await selfAwareWorkBacklogItems({ repo: 'ashlrai/phantom', runsDir: join(home, 'no-such'), now: NOW })).toEqual([]);

    const dir = await runsDir('runs-repo', [
      queued('d-claude-e36ccd03', 3000), launched('d-claude-e36ccd03', 'codex-personal', 2900), endedEmpty('d-claude-e36ccd03', 2800),
      endedEmpty('d-claude-e36ccd03', 200), endedEmpty('d-claude-e36ccd03', 100),
    ]);
    expect(await selfAwareWorkBacklogItems({ repo: 'ashlrai/other', runsDir: dir, now: NOW })).toEqual([]);
    expect(await selfAwareWorkBacklogItems({ repo: 'AshlrAI/Phantom', runsDir: dir, now: NOW })).toHaveLength(1);
  });

  it('still emits without rq-outbox.jsonl and quotes no summary', async () => {
    const dir = await runsDir('runs-no-outbox', [
      queued('d-claude-e36ccd03', 3000), launched('d-claude-e36ccd03', 'codex-personal', 2900), endedEmpty('d-claude-e36ccd03', 2800),
      endedEmpty('d-claude-e36ccd03', 200), endedEmpty('d-claude-e36ccd03', 100),
    ]);
    const items = await selfAwareWorkBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).not.toContain('lane claude:');
  });

  it('states truncation as a lower bound in the prompt', async () => {
    const dir = await runsDir('runs-trunc', [
      queued('d-claude-e36ccd03', 3000), launched('d-claude-e36ccd03', 'codex-personal', 2900), endedEmpty('d-claude-e36ccd03', 2800),
      endedEmpty('d-claude-e36ccd03', 200), endedEmpty('d-claude-e36ccd03', 100),
    ]);
    const pad = 'x'.repeat(5 * 1024 * 1024);
    await writeFile(join(dir, 'ledger', 'incident-lane.jsonl'), pad + '\n' + [
      queued('d-claude-e36ccd03', 3000), launched('d-claude-e36ccd03', 'codex-personal', 2900), endedEmpty('d-claude-e36ccd03', 2800),
      endedEmpty('d-claude-e36ccd03', 200), endedEmpty('d-claude-e36ccd03', 100),
    ].join('\n') + '\n');
    const items = await selfAwareWorkBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('lower bound');
  });

  it('derives stable ids so a refresh re-adds nothing and honours the limit', async () => {
    const dir = await runsDir('runs-stable', [
      queued('d-claude-e36ccd03', 3000), launched('d-claude-e36ccd03', 'codex-personal', 2900), endedEmpty('d-claude-e36ccd03', 2800),
      endedEmpty('d-claude-e36ccd03', 200), endedEmpty('d-claude-e36ccd03', 100),
      queued('b-exit-ai-ashlr-reader1-1-f0931f4a', 2500), launched('b-exit-ai-ashlr-reader1-1-f0931f4a', 'claude', 2400), endedEmpty('b-exit-ai-ashlr-reader1-1-f0931f4a', 2300),
      endedEmpty('b-exit-ai-ashlr-reader1-1-f0931f4a', 150), endedEmpty('b-exit-ai-ashlr-reader1-1-f0931f4a', 90),
      queued('a-phantom-v3-30-36-045a3e7a', 3000), queued('a-phantom-v3-30-40-46db3008', 2000), queued('a-phantom-v3-30-41-5c9e9e9b', 500),
    ]);
    const opts = { repo: 'ashlrai/phantom', runsDir: dir, now: NOW };
    const first = await selfAwareWorkBacklogItems(opts);
    const second = await selfAwareWorkBacklogItems(opts);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(first.length).toBeGreaterThan(1);
    expect(first.length).toBeLessThanOrEqual(SELF_AWARE_WORK_MAX_ITEMS);
    expect(await selfAwareWorkBacklogItems({ ...opts, limit: 1 })).toHaveLength(1);
  });

  it('appends self-aware work items through discovery and dedupes on refresh', async () => {
    clock.now = Date.now();
    const runs = join(home, '.ashlr-runs');
    await mkdir(join(runs, 'ledger'), { recursive: true });
    await writeFile(join(runs, 'ledger', 'incident-lane.jsonl'), [
      queued('d-claude-e36ccd03', 3000), launched('d-claude-e36ccd03', 'codex-personal', 2900), endedEmpty('d-claude-e36ccd03', 2800),
      endedEmpty('d-claude-e36ccd03', 200), endedEmpty('d-claude-e36ccd03', 100),
    ].join('\n') + '\n');
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    const mine = first.items.filter((i) => i.id.startsWith('fleet-self-aware-work-'));
    expect(mine).toHaveLength(1);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(mine)).toBe(1);
    const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-self-aware-work-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-self-aware-work-'))).toHaveLength(1);
  });
});
