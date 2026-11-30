/**
 * sessionGuidanceBacklogItems — the session-guidance store's
 * queued-forever messages as self-improvement backlog items. The feed
 * folds listSessionGuidance's bounded session set plus a per-session
 * readSessionGuidance deep read into per-strategy cells at the
 * three-message / two-UTC-day bars, quotes the terminal-acked
 * comparison set, marks unreadable session files and the 50-session
 * list cap as lower bounds, emits a source-health item when the
 * directory itself is unreadable, and stays silent on a missing
 * store. Hermetic: the read seams are injected for unit cases; one
 * suite writes the real guidance files under a temp runs dir.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  foldSessionGuidanceCells,
  SESSION_GUIDANCE_MAX_ITEMS,
  SESSION_GUIDANCE_MIN_DAYS,
  SESSION_GUIDANCE_MIN_MESSAGES,
  sessionGuidanceBacklogItems,
  type QueuedGuidanceMessage,
} from '../src/core/improve/session-guidance-backlog.js';
import { validBacklogItem } from '../src/core/cloud/backlog.js';
import { GUIDANCE_DIR, type FleetGuidanceListV1, type FleetSessionGuidanceReadV1, type SessionGuidanceEntry } from '../src/core/fleet/session-guidance.js';

const NOW = Date.parse('2026-11-29T12:00:00.000Z');
const DAY = 86_400_000;
const iso = (msAgo: number): string => new Date(NOW - msAgo).toISOString();

const queued = (
  job: string,
  over: Partial<QueuedGuidanceMessage> = {},
): QueuedGuidanceMessage => ({
  job,
  id: `g-${job}`,
  at: iso(2 * DAY),
  atMs: NOW - 2 * DAY,
  strategy: 'requeue',
  lane: 'devin',
  source: 'fleet-console',
  truncated: false,
  ...over,
});

const entry = (
  id: string,
  state: SessionGuidanceEntry['state'],
  over: Partial<SessionGuidanceEntry> = {},
): SessionGuidanceEntry => ({
  id,
  at: iso(2 * DAY),
  source: 'fleet-console',
  lane: 'devin',
  tier: 'work',
  strategy: 'requeue',
  text: `fake ${id}`,
  truncated: false,
  state,
  turn: state === 'delivered' ? 3 : null,
  requeueTo: state === 'requeued' ? 'RQ-PHX-NEXT' : null,
  ackAt: state === 'queued' ? null : iso(DAY),
  ...over,
});

const session = (job: string, pending: number | null) => ({
  job,
  lane: 'devin',
  strategy: 'requeue' as const,
  pending,
  latest: null,
});

const listRead = (sourceState: FleetGuidanceListV1['sourceState'], sessions: ReturnType<typeof session>[] = []): FleetGuidanceListV1 =>
  ({ v: 1, generatedAt: iso(0), sourceState, sessions });

const readResult = (
  job: string,
  sourceState: FleetSessionGuidanceReadV1['sourceState'],
  entries: SessionGuidanceEntry[] = [],
): FleetSessionGuidanceReadV1 => ({
  v: 1, job, generatedAt: iso(0), sourceState,
  lane: 'devin', strategy: 'requeue', pending: entries.filter((e) => e.state === 'queued').length,
  entries, orphanAcks: 0, invalidAcks: 0,
});

const deps = (over: {
  list?: FleetGuidanceListV1;
  reads?: Record<string, FleetSessionGuidanceReadV1>;
  readError?: Error;
} = {}) => ({
  repo: 'ashlrai/phantom',
  now: new Date(NOW),
  listGuidance: async () => over.list ?? listRead('missing'),
  readGuidance: async (job: string) => {
    if (over.readError) throw over.readError;
    return over.reads?.[job] ?? readResult(job, 'missing');
  },
});

describe('foldSessionGuidanceCells', () => {
  it('groups queued messages by strategy with jobs, days and seen bounds', () => {
    const cells = foldSessionGuidanceCells([
      queued('RQ-PHX-A-1', { strategy: 'requeue', at: iso(5 * DAY), atMs: NOW - 5 * DAY }),
      queued('RQ-PHX-A-2', { strategy: 'requeue', at: iso(4 * DAY), atMs: NOW - 4 * DAY, lane: null }),
      queued('RQ-PHX-B-1', { strategy: 'requeue', at: iso(3 * DAY), atMs: NOW - 3 * DAY, source: 'ops-label' }),
      queued('RQ-PHX-C-1', { strategy: 'resume', at: iso(6 * DAY), atMs: NOW - 6 * DAY }),
      queued('RQ-PHX-C-2', { strategy: 'resume', at: 'not-a-time', atMs: null }),
    ], new Map([['requeue', 2], ['resume', 0]]));
    expect(cells.map((c) => [c.strategy, c.messages, c.jobs, c.days.length])).toEqual([
      ['requeue', 3, 3, 3],
      ['resume', 2, 2, 1],
    ]);
    const requeue = cells[0]!;
    expect(requeue.resolvedSameStrategy).toBe(2);
    expect(requeue.lanes).toEqual([{ text: 'devin', count: 2 }, { text: 'unknown', count: 1 }]);
    expect(requeue.sources).toEqual([{ text: 'fleet-console', count: 2 }, { text: 'ops-label', count: 1 }]);
    expect(requeue.firstSeen).toBe(new Date(NOW - 5 * DAY).toISOString());
    expect(requeue.lastSeen).toBe(new Date(NOW - 3 * DAY).toISOString());
    expect(requeue.jobIds).toEqual(['RQ-PHX-B-1', 'RQ-PHX-A-2', 'RQ-PHX-A-1']);
    const resume = cells[1]!;
    expect(resume.resolvedSameStrategy).toBe(0);
    expect(resume.days).toEqual([new Date(NOW - 6 * DAY).toISOString().slice(0, 10)]);
  });

  it('counts unparseable record times as messages but never as days or seen bounds', () => {
    const cells = foldSessionGuidanceCells([
      queued('RQ-PHX-A-1', { at: 'garbage', atMs: null }),
      queued('RQ-PHX-A-2', { at: iso(DAY), atMs: NOW - DAY }),
      queued('RQ-PHX-A-3', { at: iso(2 * DAY), atMs: NOW - 2 * DAY }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]!.messages).toBe(3);
    expect(cells[0]!.days).toHaveLength(2);
    expect(cells[0]!.firstSeen).toBe(new Date(NOW - 2 * DAY).toISOString());
  });

  it('marks truncated messages and propagates the lower-bound flag', () => {
    const cells = foldSessionGuidanceCells([
      queued('RQ-PHX-A-1', { truncated: true }),
      queued('RQ-PHX-A-2'),
      queued('RQ-PHX-A-3'),
    ], new Map(), true);
    expect(cells[0]!.truncatedMessages).toBe(1);
    expect(cells[0]!.lowerBound).toBe(true);
  });

  it('drops job ids that fail the store job-id shape from examples and job counts', () => {
    const cells = foldSessionGuidanceCells([
      queued('../escape', {}),
      queued('a/b', {}),
      queued('RQ-PHX-A-1', {}),
    ]);
    expect(cells[0]!.jobs).toBe(1);
    expect(cells[0]!.jobIds).toEqual(['RQ-PHX-A-1']);
  });
});

describe('sessionGuidanceBacklogItems', () => {
  it('emits nothing for a non-fleet repository or a missing store', async () => {
    expect(await sessionGuidanceBacklogItems({ ...deps({ list: listRead('missing') }), repo: 'someone/else' })).toEqual([]);
    expect(await sessionGuidanceBacklogItems(deps({ list: listRead('missing') }))).toEqual([]);
    expect(await sessionGuidanceBacklogItems(deps({ list: listRead('healthy', []) }))).toEqual([]);
  });

  it('emits one source-health item when the directory read is degraded', async () => {
    const items = await sessionGuidanceBacklogItems(deps({ list: listRead('degraded') }));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ area: 'session-guidance', priority: 2, repo: 'ashlrai/phantom' });
    expect(items[0]!.id).toMatch(/^session-guidance-source-[0-9a-f]{16}$/);
    expect(items[0]!.prompt).toContain('degraded');
    expect(validBacklogItem(items[0]!)).not.toBeNull();
  });

  it('folds queued entries into a per-strategy cell at the recurring bars', async () => {
    const list = listRead('healthy', [
      session('RQ-PHX-A-1', 2),
      session('RQ-PHX-A-2', 1),
    ]);
    const reads: Record<string, FleetSessionGuidanceReadV1> = {
      'RQ-PHX-A-1': readResult('RQ-PHX-A-1', 'healthy', [
        entry('g-1', 'queued', { at: iso(5 * DAY), strategy: 'requeue', lane: 'devin' }),
        entry('g-2', 'queued', { at: iso(4 * DAY), strategy: 'requeue', lane: 'devin' }),
        entry('g-3', 'delivered', { at: iso(6 * DAY), strategy: 'requeue', lane: 'devin' }),
      ]),
      'RQ-PHX-A-2': readResult('RQ-PHX-A-2', 'healthy', [
        entry('g-4', 'queued', { at: iso(3 * DAY), strategy: 'requeue', lane: 'local' }),
      ]),
    };
    const items = await sessionGuidanceBacklogItems(deps({ list, reads }));
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item).toMatchObject({ area: 'session-guidance', priority: 3, repo: 'ashlrai/phantom' });
    expect(item.id).toMatch(/^session-guidance-[0-9a-f]{16}$/);
    expect(item.title).toContain('requeue');
    expect(item.prompt).toContain('3 guidance message(s) across 2 session file(s)');
    expect(item.prompt).toContain('3 distinct UTC day(s)');
    expect(item.prompt).toContain("'requeue' message(s) on the deep-read sessions DID reach a terminal ack");
    expect(item.prompt).toContain('Example session ids: RQ-PHX-A-2, RQ-PHX-A-1');
    expect(validBacklogItem(item)).not.toBeNull();
  });

  it('stays silent below the recurring bars', async () => {
    // Two messages is under the message bar even across two days.
    const thin = listRead('healthy', [session('RQ-PHX-A-1', 2)]);
    const thinReads = {
      'RQ-PHX-A-1': readResult('RQ-PHX-A-1', 'healthy', [
        entry('g-1', 'queued', { at: iso(5 * DAY) }),
        entry('g-2', 'queued', { at: iso(4 * DAY) }),
      ]),
    };
    expect(await sessionGuidanceBacklogItems(deps({ list: thin, reads: thinReads }))).toEqual([]);

    // Three messages on one day is under the day bar.
    const oneDay = listRead('healthy', [session('RQ-PHX-A-1', 3)]);
    const oneDayReads = {
      'RQ-PHX-A-1': readResult('RQ-PHX-A-1', 'healthy', [
        entry('g-1', 'queued', { at: iso(DAY) }),
        entry('g-2', 'queued', { at: iso(DAY - 3_600_000) }),
        entry('g-3', 'queued', { at: iso(DAY - 7_200_000) }),
      ]),
    };
    expect(await sessionGuidanceBacklogItems(deps({ list: oneDay, reads: oneDayReads }))).toEqual([]);

    // Three messages with unparseable timestamps span zero days.
    const undated = listRead('healthy', [session('RQ-PHX-A-1', 3)]);
    const undatedReads = {
      'RQ-PHX-A-1': readResult('RQ-PHX-A-1', 'healthy', [
        entry('g-1', 'queued', { at: 'garbage' }),
        entry('g-2', 'queued', { at: 'also-garbage' }),
        entry('g-3', 'queued', { at: '' }),
      ]),
    };
    expect(await sessionGuidanceBacklogItems(deps({ list: undated, reads: undatedReads }))).toEqual([]);
  });

  it('never deep-reads sessions whose pending count is zero', async () => {
    const list = listRead('healthy', [session('RQ-PHX-A-1', 0), session('RQ-PHX-A-2', 2)]);
    const seen: string[] = [];
    const items = await sessionGuidanceBacklogItems({
      ...deps({
        list,
        reads: {
          'RQ-PHX-A-2': readResult('RQ-PHX-A-2', 'healthy', [
            entry('g-1', 'queued', { at: iso(5 * DAY) }),
            entry('g-2', 'queued', { at: iso(4 * DAY) }),
            entry('g-3', 'queued', { at: iso(3 * DAY) }),
          ]),
        },
      }),
      readGuidance: async (job: string) => {
        seen.push(job);
        return readResult(job, 'healthy', [
          entry('g-1', 'queued', { at: iso(5 * DAY) }),
          entry('g-2', 'queued', { at: iso(4 * DAY) }),
          entry('g-3', 'queued', { at: iso(3 * DAY) }),
        ]);
      },
    });
    expect(seen).toEqual(['RQ-PHX-A-2']);
    expect(items).toHaveLength(1);
  });

  it('marks unreadable session files as a lower bound in the prompt', async () => {
    const list = listRead('healthy', [
      session('RQ-PHX-A-1', null),
      session('RQ-PHX-A-2', 3),
    ]);
    const reads = {
      'RQ-PHX-A-2': readResult('RQ-PHX-A-2', 'healthy', [
        entry('g-1', 'queued', { at: iso(5 * DAY) }),
        entry('g-2', 'queued', { at: iso(4 * DAY) }),
        entry('g-3', 'queued', { at: iso(3 * DAY) }),
      ]),
    };
    const items = await sessionGuidanceBacklogItems(deps({ list, reads }));
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('lower bound');
  });

  it('marks the 50-session list cap as a lower bound', async () => {
    const sessions = Array.from({ length: 50 }, (_, i) => session(`RQ-PHX-S-${String(i).padStart(2, '0')}`, 0));
    sessions[49] = session('RQ-PHX-S-49', 3);
    const list = listRead('healthy', sessions);
    const reads = {
      'RQ-PHX-S-49': readResult('RQ-PHX-S-49', 'healthy', [
        entry('g-1', 'queued', { at: iso(5 * DAY) }),
        entry('g-2', 'queued', { at: iso(4 * DAY) }),
        entry('g-3', 'queued', { at: iso(3 * DAY) }),
      ]),
    };
    const items = await sessionGuidanceBacklogItems(deps({ list, reads }));
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('at most 50 session files');
    expect(items[0]!.prompt).toContain('lower bound');
  });

  it('splits cells per strategy and resolves the kind mechanism for the prompt', async () => {
    const list = listRead('healthy', [session('RQ-PHX-A-1', 3), session('RQ-PHX-A-2', 3)]);
    const reads = {
      'RQ-PHX-A-1': readResult('RQ-PHX-A-1', 'healthy', [
        entry('g-1', 'queued', { at: iso(5 * DAY), strategy: 'requeue' }),
        entry('g-2', 'queued', { at: iso(4 * DAY), strategy: 'requeue' }),
        entry('g-3', 'queued', { at: iso(6 * DAY), strategy: 'resume', lane: 'codex-local' }),
      ]),
      'RQ-PHX-A-2': readResult('RQ-PHX-A-2', 'healthy', [
        entry('g-4', 'queued', { at: iso(3 * DAY), strategy: 'resume', lane: 'codex-local' }),
        entry('g-5', 'queued', { at: iso(2 * DAY), strategy: 'resume', lane: 'codex-local' }),
        entry('g-6', 'queued', { at: iso(DAY), strategy: 'requeue' }),
      ]),
    };
    const items = await sessionGuidanceBacklogItems(deps({ list, reads }));
    expect(items).toHaveLength(2);
    const resume = items.find((i) => i.title.includes('(resume)'))!;
    const requeue = items.find((i) => i.title.includes('(requeue)'))!;
    // Both cells carry three messages; the tie sorts on strategy name.
    expect(items[0]).toBe(requeue);
    expect(items[1]).toBe(resume);
    expect(resume.prompt).toContain("'resume' delivery path");
    expect(resume.prompt).toContain('codex resume');
    expect(requeue.prompt).toContain('3 guidance message(s)');
  });

  it('survives a throwing deep read by yielding no items', async () => {
    const list = listRead('healthy', [session('RQ-PHX-A-1', 3)]);
    const items = await sessionGuidanceBacklogItems(deps({ list, readError: new Error('boom') }));
    expect(items).toEqual([]);
  });

  it('survives a throwing list read by yielding no items', async () => {
    const items = await sessionGuidanceBacklogItems({
      repo: 'ashlrai/phantom',
      now: new Date(NOW),
      listGuidance: async () => { throw new Error('boom'); },
    });
    expect(items).toEqual([]);
  });

  it('derives stable dedup ids across refreshes', async () => {
    const list = listRead('healthy', [session('RQ-PHX-A-1', 3)]);
    const reads = {
      'RQ-PHX-A-1': readResult('RQ-PHX-A-1', 'healthy', [
        entry('g-1', 'queued', { at: iso(5 * DAY) }),
        entry('g-2', 'queued', { at: iso(4 * DAY) }),
        entry('g-3', 'queued', { at: iso(3 * DAY) }),
      ]),
    };
    const first = await sessionGuidanceBacklogItems(deps({ list, reads }));
    const second = await sessionGuidanceBacklogItems(deps({ list, reads }));
    expect(first.map((i) => i.id)).toEqual(second.map((i) => i.id));
  });

  it('honors the item limit', async () => {
    const list = listRead('healthy', [
      session('RQ-PHX-A-1', 3), session('RQ-PHX-A-2', 3),
      session('RQ-PHX-A-3', 3), session('RQ-PHX-A-4', 3),
    ]);
    const reads: Record<string, FleetSessionGuidanceReadV1> = {};
    for (const [i, job] of ['RQ-PHX-A-1', 'RQ-PHX-A-2', 'RQ-PHX-A-3', 'RQ-PHX-A-4'].entries()) {
      const kind = (['requeue', 'resume', 'resume-followup', 'stream-json-inject'] as const)[i]!;
      reads[job] = readResult(job, 'healthy', [
        entry(`g-${i}a`, 'queued', { at: iso(5 * DAY), strategy: kind }),
        entry(`g-${i}b`, 'queued', { at: iso(4 * DAY), strategy: kind }),
        entry(`g-${i}c`, 'queued', { at: iso(3 * DAY), strategy: kind }),
      ]);
    }
    const items = await sessionGuidanceBacklogItems({ ...deps({ list, reads }), limit: 2 });
    expect(items).toHaveLength(2);
    expect(items.length).toBeLessThanOrEqual(SESSION_GUIDANCE_MAX_ITEMS);
    expect(SESSION_GUIDANCE_MIN_MESSAGES).toBe(3);
    expect(SESSION_GUIDANCE_MIN_DAYS).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Real store: the actual guidance files under a temp runs dir
// ---------------------------------------------------------------------------

let runsDir: string;

const guidanceLine = (job: string, id: string, at: string, strategy = 'requeue', lane = 'devin') =>
  JSON.stringify({ v: 1, type: 'guidance', id, job, at, source: 'fleet-console', lane, tier: 'work', strategy, text: `note ${id}`, truncated: false });
const ackLine = (id: string, at: string, state = 'delivered') =>
  JSON.stringify({ v: 1, type: 'ack', id, at, state, ...(state === 'delivered' ? { turn: 2 } : { to: 'RQ-PHX-NEXT' }) });

beforeEach(async () => {
  runsDir = await mkdtemp(join(tmpdir(), 'guidance-backlog-'));
});
afterEach(async () => { await rm(runsDir, { recursive: true, force: true }); });

async function writeGuidance(job: string, lines: string[]): Promise<void> {
  const dir = join(runsDir, GUIDANCE_DIR);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${job}.jsonl`), lines.join('\n') + '\n');
}

describe('sessionGuidanceBacklogItems over the real store', () => {
  it('folds real queued files and ignores acked messages', async () => {
    await writeGuidance('RQ-PHX-REAL-1', [
      guidanceLine('RQ-PHX-REAL-1', 'g-1', iso(5 * DAY)),
      guidanceLine('RQ-PHX-REAL-1', 'g-2', iso(4 * DAY)),
      ackLine('g-2', iso(4 * DAY)),
      guidanceLine('RQ-PHX-REAL-1', 'g-3', iso(3 * DAY)),
    ]);
    await writeGuidance('RQ-PHX-REAL-2', [
      guidanceLine('RQ-PHX-REAL-2', 'g-4', iso(2 * DAY), 'resume', 'codex-local'),
    ]);
    // Only two queued 'requeue' messages remain (g-1, g-3) — under the bar.
    // The 'resume' cell has one — under the bar. Nothing emits.
    expect(await sessionGuidanceBacklogItems({ repo: 'ashlrai/phantom', runsDir, now: new Date(NOW) })).toEqual([]);

    await writeGuidance('RQ-PHX-REAL-3', [
      guidanceLine('RQ-PHX-REAL-3', 'g-5', iso(DAY), 'requeue', 'local'),
    ]);
    // Now 'requeue' has g-1, g-3, g-5 across 5→1 days: three messages, four
    // distinct UTC days — emits one cell.
    const items = await sessionGuidanceBacklogItems({ repo: 'ashlrai/phantom', runsDir, now: new Date(NOW) });
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('requeue');
    expect(items[0]!.prompt).toContain('3 guidance message(s)');
    expect(items[0]!.prompt).toContain('RQ-PHX-REAL-3');
    expect(items[0]!.prompt).toContain("DID reach a terminal ack");
  });

  it('reports a missing guidance directory as clean', async () => {
    const missing = join(runsDir, 'no-such-runs');
    expect(await sessionGuidanceBacklogItems({ repo: 'ashlrai/phantom', runsDir: missing, now: new Date(NOW) })).toEqual([]);
  });
});
