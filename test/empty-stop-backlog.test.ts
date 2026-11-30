import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  EMPTY_APPLY_STALL_MS,
  EMPTY_STOP_MIN_APPLY_TICKS,
  EMPTY_STOP_STATE_MAX_BYTES,
  foldEmptyStopCells,
  parseEmptyStopState,
  emptyStopBacklogItems,
} from '../src/core/improve/empty-stop-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const NOW_MS = Date.parse('2026-12-01T12:00:00.000Z');
const STATE = 'queue/empty-family-actions.json';
const JOURNAL = 'queue/self-tick.jsonl';
const HOUR_MS = 3_600_000;

let home: string;
let saved: Record<string, string | undefined>;
beforeEach(async () => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
  delete process.env.ASHLR_HOME;
  delete process.env.ASHLR_RUNS_DIR;
  home = await mkdtemp(join(tmpdir(), 'improve-emptystop-'));
  process.env.HOME = home;
});
afterEach(async () => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  await rm(home, { recursive: true, force: true });
});

const record = (atMs: number, mode = 'apply'): string =>
  JSON.stringify({
    schema: 'fleet.self-tick-record.v1',
    startedAt: new Date(atMs).toISOString(),
    finishedAt: new Date(atMs).toISOString(),
    at: new Date(atMs).toISOString(),
    mode,
    state: 'ran',
    familyStops: null,
    hooks: [],
    failedSteps: [],
  });

/** Apply-mode ticks at the given offsets (hours) before NOW_MS, oldest first. */
const ticksAt = (...hoursAgo: number[]): string[] =>
  hoursAgo.map((h) => record(NOW_MS - h * HOUR_MS)).reverse();

const stateJson = (lastRunMs: number | null, entries: unknown[] = []): string =>
  JSON.stringify({ schema: 'jobs.empty.actions.v1', last_run_ms: lastRunMs, entries });

const entry = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  family: 'RQ-FOO*', lane: 'codex', action: 'stop', ids: ['RQ-FOO1'], until: Math.floor(NOW_MS / 1000) + 3600, reason: '4of5-empty_auth_failed', ...over,
});

async function runsDir(): Promise<string> {
  const dir = join(home, '.ashlr-runs');
  await mkdir(join(dir, 'queue'), { recursive: true });
  return dir;
}
async function putState(text: string | null): Promise<void> {
  const dir = await runsDir();
  if (text !== null) await writeFile(join(dir, STATE), text);
}
async function putJournal(lines: string[]): Promise<void> {
  const dir = await runsDir();
  await writeFile(join(dir, JOURNAL), lines.length ? `${lines.join('\n')}\n` : '');
}

const opts = { repo: 'ashlrai/phantom', now: new Date(NOW_MS), readOff: async () => false };

describe('parseEmptyStopState', () => {
  it('accepts the writer contract and drops off-contract entries honestly', () => {
    const good = entry();
    const state = parseEmptyStopState(stateJson(NOW_MS - 1000, [good, { family: 'x' }, 'junk', entry({ action: 'reroute', ids: [] })]));
    expect(state).not.toBeNull();
    expect(state!.lastRunMs).toBe(NOW_MS - 1000);
    expect(state!.entries).toHaveLength(2);
    expect(state!.invalidEntries).toBe(2);
    expect(state!.entries[1]!.action).toBe('reroute');
  });
  it('rejects invalid JSON, foreign schemas and non-array entries as corrupt', () => {
    expect(parseEmptyStopState('not json')).toBeNull();
    expect(parseEmptyStopState('{"schema":"other","entries":[]}')).toBeNull();
    expect(parseEmptyStopState('{"schema":"jobs.empty.actions.v1","entries":{}}')).toBeNull();
    expect(parseEmptyStopState('null')).toBeNull();
  });
  it('keeps last_run_ms null when absent or non-numeric', () => {
    expect(parseEmptyStopState(stateJson(null))!.lastRunMs).toBeNull();
    expect(parseEmptyStopState('{"schema":"jobs.empty.actions.v1","last_run_ms":"soon","entries":[]}')!.lastRunMs).toBeNull();
  });
});

describe('foldEmptyStopCells', () => {
  const tick = (hoursAgo: number) => ({ atMs: NOW_MS - hoursAgo * HOUR_MS, mode: 'apply' });
  const recentTicks = [tick(5), tick(4), tick(1)];

  it('emits state-missing only on repeated recent apply ticks', () => {
    expect(foldEmptyStopCells({ state: 'missing', applyTicks: recentTicks, nowMs: NOW_MS })).toHaveLength(1);
    const cell = foldEmptyStopCells({ state: 'missing', applyTicks: recentTicks, nowMs: NOW_MS })[0]!;
    expect(cell.kind).toBe('state-missing');
    expect(cell.applyTicks).toBe(EMPTY_STOP_MIN_APPLY_TICKS + 1);
    // One recent tick is not repeated failure.
    expect(foldEmptyStopCells({ state: 'missing', applyTicks: [tick(1)], nowMs: NOW_MS })).toHaveLength(0);
    // Ticks outside the recent window do not prove the stage runs now.
    expect(foldEmptyStopCells({ state: 'missing', applyTicks: [tick(7), tick(6.5)], nowMs: NOW_MS })).toHaveLength(0);
  });

  it('emits state-corrupt on the same repeated-attempt bar', () => {
    const cells = foldEmptyStopCells({ state: 'corrupt', applyTicks: recentTicks, nowMs: NOW_MS });
    expect(cells.map((c) => c.kind)).toEqual(['state-corrupt']);
    expect(foldEmptyStopCells({ state: 'corrupt', applyTicks: [tick(1)], nowMs: NOW_MS })).toHaveLength(0);
  });

  it('emits apply-stalled only past the stall bar with repeated missed commits', () => {
    const stale = NOW_MS - EMPTY_APPLY_STALL_MS - HOUR_MS; // last commit 4h ago
    const state = parseEmptyStopState(stateJson(stale, [entry({ until: Math.floor(stale / 1000) - 10 })]))!;
    // The hourly gate re-opens at last_run+1h = now-3h: ticks at -3.5h predate
    // it, the -2.5h and -1h records are the two missed commits.
    const cells = foldEmptyStopCells({ state, applyTicks: [tick(3.5), tick(2.5), tick(1)], nowMs: NOW_MS });
    expect(cells.map((c) => c.kind)).toEqual(['apply-stalled']);
    expect(cells[0]!.missedCommits).toBe(2);
    expect(cells[0]!.lastRunMs).toBe(stale);
    expect(cells[0]!.expiredEntries).toBe(1);
    // A fresh commit is healthy.
    const fresh = parseEmptyStopState(stateJson(NOW_MS - 30 * 60_000))!;
    expect(foldEmptyStopCells({ state: fresh, applyTicks: recentTicks, nowMs: NOW_MS })).toHaveLength(0);
    // Stale but no tick past the gate boundary stays quiet.
    expect(foldEmptyStopCells({ state, applyTicks: [tick(3.5), tick(3.2)], nowMs: NOW_MS })).toHaveLength(0);
    // A single missed commit is not yet repeated failure.
    expect(foldEmptyStopCells({ state, applyTicks: [tick(2.5), tick(3.5)], nowMs: NOW_MS })).toHaveLength(0);
  });

  it('stays quiet without recent apply ticks, a null last_run_ms, or a missing journal', () => {
    const stale = NOW_MS - EMPTY_APPLY_STALL_MS - HOUR_MS;
    const state = parseEmptyStopState(stateJson(stale))!;
    expect(foldEmptyStopCells({ state, applyTicks: [tick(7), tick(6.5)], nowMs: NOW_MS })).toHaveLength(0);
    const neverRan = parseEmptyStopState(stateJson(null))!;
    expect(foldEmptyStopCells({ state: neverRan, applyTicks: recentTicks, nowMs: NOW_MS })).toHaveLength(0);
    expect(foldEmptyStopCells({ state: 'missing', applyTicks: [], nowMs: NOW_MS })).toHaveLength(0);
  });
});

describe('emptyStopBacklogItems', () => {
  it('emits stable items for each wedge kind with prompts and metadata', async () => {
    await putState(stateJson(NOW_MS - EMPTY_APPLY_STALL_MS - HOUR_MS, [entry()]));
    await putJournal(ticksAt(5, 4, 3.5, 2.5, 1));
    const items = await emptyStopBacklogItems(opts);
    expect(items.map((i) => i.id)).toEqual(['emptystop-apply-stalled']);
    const item = items[0]!;
    expect(item.area).toBe('empty-stop');
    expect(item.priority).toBe(3);
    expect(item.repo).toBe('ashlrai/phantom');
    expect(item.title).toContain('has not committed');
    expect(item.prompt).toContain('empty-family-actions.json');
    expect(item.prompt).toContain('empty_stop.off');
    expect(validBacklogItem(item)).not.toBeNull();
    // Corrupt and missing variants.
    await putState('{"schema":"jobs.empty.actions.v1","entries":');
    const corrupt = await emptyStopBacklogItems(opts);
    expect(corrupt.map((i) => i.id)).toEqual(['emptystop-state-corrupt']);
    expect(corrupt[0]!.prompt).toContain("action record unknown");
    await rm(join(home, '.ashlr-runs', STATE));
    const missing = await emptyStopBacklogItems(opts);
    expect(missing.map((i) => i.id)).toEqual(['emptystop-state-missing']);
    expect(missing[0]!.prompt).toContain('never created');
  });

  it('suppresses every cell on the kill switch, a healthy record, or a non-fleet repo', async () => {
    await putState('{bad json');
    await putJournal(ticksAt(5, 4, 1));
    expect(await emptyStopBacklogItems({ ...opts, readOff: async () => true })).toHaveLength(0);
    expect(await emptyStopBacklogItems({ ...opts, repo: 'someone/else' })).toHaveLength(0);
    await putState(stateJson(NOW_MS - 30 * 60_000));
    expect(await emptyStopBacklogItems(opts)).toHaveLength(0);
  });

  it('yields nothing without the self-tick journal, on dry-run ticks only, or on an unreadable state', async () => {
    await putState('{bad json');
    // No journal at all: stage health unverifiable.
    expect(await emptyStopBacklogItems(opts)).toHaveLength(0);
    await putJournal(ticksAt(5, 4, 1).map(() => record(NOW_MS - 2 * HOUR_MS, 'dry-run')));
    expect(await emptyStopBacklogItems(opts)).toHaveLength(0);
    // Oversized state file reads degraded → quiet.
    const dir = await runsDir();
    await writeFile(join(dir, STATE), 'x'.repeat(EMPTY_STOP_STATE_MAX_BYTES + 1));
    await putJournal(ticksAt(5, 4, 1));
    expect(await emptyStopBacklogItems(opts)).toHaveLength(0);
  });

  it('derives stable ids so a refresh re-adds nothing and discovery dedupes', async () => {
    await putState(stateJson(NOW_MS - EMPTY_APPLY_STALL_MS - HOUR_MS));
    await putJournal(ticksAt(5, 4, 3.5, 2.5, 1));
    const first = await emptyStopBacklogItems(opts);
    const second = await emptyStopBacklogItems(opts);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(appendUserBacklogItems(first)).toBe(1);
    expect(appendUserBacklogItems(second)).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('emptystop-'))).toHaveLength(1);
  });

  it('appends empty-stop items through discovery', async () => {
    const dir = await runsDir();
    const dayAgo = (hours: number): number => Date.now() - hours * HOUR_MS;
    await writeFile(join(dir, STATE), stateJson(dayAgo(5)));
    await writeFile(join(dir, JOURNAL), [5, 4, 3.5, 2.5, 1].map((h) => record(dayAgo(h))).join('\n') + '\n');
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const found = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    const items = found.items.filter((i) => i.id.startsWith('emptystop-'));
    expect(items.map((i) => i.id)).toEqual(['emptystop-apply-stalled']);
    expect(items.every((i) => validBacklogItem(i) !== null)).toBe(true);
  });
});
