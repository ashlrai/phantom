import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  PASS_JOURNAL_CADENCE_BACKLOG_MAX_ITEMS,
  PASS_JOURNAL_CADENCE_DAEMON_ALIVE_HOURS,
  PASS_JOURNAL_CADENCE_SILENCE_HOURS,
  PASS_JOURNAL_CADENCE_WATCHED,
  passJournalCadenceBacklogItems,
} from '../src/core/improve/pass-journal-cadence-backlog.js';

const HOUR = 3_600_000;

/** Fixed reference instant; fixture timestamps are ISO-8601 UTC like the writer's. */
const NOW_MS = Date.parse('2026-11-23T12:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();

let runsDir = '';
let ashlrRoot = '';

beforeEach(async () => {
  runsDir = await mkdtemp(join(tmpdir(), 'phm-pass-cad-'));
  ashlrRoot = await mkdtemp(join(tmpdir(), 'phm-pass-cad-root-'));
});

afterEach(async () => {
  await rm(runsDir, { recursive: true, force: true });
  await rm(ashlrRoot, { recursive: true, force: true });
});

async function writeJournal(name: string, rows: readonly unknown[]): Promise<void> {
  const path = join(runsDir, 'metrics', name);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, rows.map((r) => `${JSON.stringify(r)}\n`).join(''), 'utf8');
}

/** One pass row in the writer's {v:1, at, ...} shape — pass and pass-error rows share it. */
function passRow(atMs: number): Record<string, unknown> {
  return { v: 1, at: iso(atMs), state: 'ok' };
}

/** A small watch list so tests write only the journals they exercise. */
const WATCH = ['improve-alpha.jsonl', 'improve-beta.jsonl', 'improve-gamma.jsonl'] as const;

/** The gates every call needs to reach the staleness verdict: armed, unheld, daemon alive. */
function openGates() {
  return { selfImprove: () => true, held: () => false, daemonAlive: () => true };
}

describe('passJournalCadenceBacklogItems', () => {
  it('emits nothing when no watched journal exists — no pass may ever have completed', async () => {
    const items = await passJournalCadenceBacklogItems({
      repo: 'ashlrai/phantom', runsDir, ashlrRoot, watched: WATCH, now: new Date(NOW_MS), ...openGates(),
    });
    expect(items).toEqual([]);
  });

  it('emits nothing while every established journal is inside the silence bound', async () => {
    for (const name of WATCH) await writeJournal(name, [passRow(NOW_MS - 2 * HOUR), passRow(NOW_MS - 30 * HOUR)]);
    const items = await passJournalCadenceBacklogItems({
      repo: 'ashlrai/phantom', runsDir, ashlrRoot, watched: WATCH, now: new Date(NOW_MS), ...openGates(),
    });
    expect(items).toEqual([]);
  });

  it('emits one per-journal item for a stale journal while a sibling stays fresh', async () => {
    await writeJournal('improve-alpha.jsonl', [passRow(NOW_MS - (PASS_JOURNAL_CADENCE_SILENCE_HOURS + 1) * HOUR)]);
    await writeJournal('improve-beta.jsonl', [passRow(NOW_MS - 2 * HOUR)]);
    const items = await passJournalCadenceBacklogItems({
      repo: 'ashlrai/phantom', runsDir, ashlrRoot, watched: WATCH, now: new Date(NOW_MS), ...openGates(),
    });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.area).toBe('improve-pass-cadence');
    expect(item.priority).toBe(3);
    expect(item.repo).toBe('ashlrai/phantom');
    expect(item.title).toContain('alpha');
    expect(item.title.length).toBeLessThanOrEqual(200);
    expect(item.prompt).toContain('improve-alpha.jsonl');
    expect(item.prompt).toContain('sibling');
    // The id is a constant per-journal hash: a refresh re-derives it.
    const again = await passJournalCadenceBacklogItems({
      repo: 'ashlrai/phantom', runsDir, ashlrRoot, watched: WATCH, now: new Date(NOW_MS + HOUR), ...openGates(),
    });
    expect(again.map((i) => i.id)).toEqual([item.id]);
  });

  it('emits one item per stale journal when several passes go dark while siblings heartbeat', async () => {
    await writeJournal('improve-alpha.jsonl', [passRow(NOW_MS - 30 * HOUR)]);
    await writeJournal('improve-beta.jsonl', [passRow(NOW_MS - 30 * HOUR)]);
    await writeJournal('improve-gamma.jsonl', [passRow(NOW_MS - 2 * HOUR)]);
    const items = await passJournalCadenceBacklogItems({
      repo: 'ashlrai/phantom', runsDir, ashlrRoot, watched: WATCH, now: new Date(NOW_MS), ...openGates(),
    });
    expect(items).toHaveLength(2);
    expect(new Set(items.map((i) => i.id)).size).toBe(2);
    expect(items.every((i) => i.prompt.includes('sibling'))).toBe(true);
  });

  it('emits a single aggregate item when every established journal is dark and the daemon is alive', async () => {
    for (const name of WATCH) await writeJournal(name, [passRow(NOW_MS - 30 * HOUR)]);
    const items = await passJournalCadenceBacklogItems({
      repo: 'ashlrai/phantom', runsDir, ashlrRoot, watched: WATCH, now: new Date(NOW_MS), ...openGates(),
    });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.title).toContain('3 self-improvement pass journals');
    expect(item.prompt).toContain('improve-alpha.jsonl');
    expect(item.prompt).toContain('improve-beta.jsonl');
    expect(item.prompt).toContain('improve-gamma.jsonl');
    expect(item.prompt).toContain('daemon.json');
  });

  it('suppresses the all-dark item when the daemon is not provably alive', async () => {
    for (const name of WATCH) await writeJournal(name, [passRow(NOW_MS - 30 * HOUR)]);
    const items = await passJournalCadenceBacklogItems({
      repo: 'ashlrai/phantom', runsDir, ashlrRoot, watched: WATCH, now: new Date(NOW_MS),
      selfImprove: () => true, held: () => false, daemonAlive: () => false,
    });
    expect(items).toEqual([]);
  });

  it('still flags a stale journal on daemon liveness even with no fresh sibling, via the state read', async () => {
    // Only one journal exists and it is stale; daemon.json proves the daemon alive.
    await writeJournal('improve-alpha.jsonl', [passRow(NOW_MS - 30 * HOUR)]);
    // Write a daemon.json with enough recent ticks to have run a pass cycle.
    const ticks = Array.from({ length: 25 }, (_, i) => ({ ts: iso(NOW_MS - (i + 1) * 5 * 60 * 1000) }));
    await writeFile(join(ashlrRoot, 'daemon.json'), JSON.stringify({ ticks }), 'utf8');
    const items = await passJournalCadenceBacklogItems({
      repo: 'ashlrai/phantom', runsDir, ashlrRoot, watched: WATCH, now: new Date(NOW_MS),
      selfImprove: () => true, held: () => false,
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('alpha');
  });

  it('suppresses the all-dark item when daemon.json shows too few recent ticks (just restarted)', async () => {
    for (const name of WATCH) await writeJournal(name, [passRow(NOW_MS - 30 * HOUR)]);
    const ticks = Array.from({ length: 3 }, (_, i) => ({ ts: iso(NOW_MS - (i + 1) * 5 * 60 * 1000) }));
    await writeFile(join(ashlrRoot, 'daemon.json'), JSON.stringify({ ticks }), 'utf8');
    const items = await passJournalCadenceBacklogItems({
      repo: 'ashlrai/phantom', runsDir, ashlrRoot, watched: WATCH, now: new Date(NOW_MS),
      selfImprove: () => true, held: () => false,
    });
    expect(items).toEqual([]);
  });

  it('suppresses every item when self-improvement is not armed — deliberate silence', async () => {
    await writeJournal('improve-alpha.jsonl', [passRow(NOW_MS - 30 * HOUR)]);
    await writeJournal('improve-beta.jsonl', [passRow(NOW_MS - 2 * HOUR)]);
    const items = await passJournalCadenceBacklogItems({
      repo: 'ashlrai/phantom', runsDir, ashlrRoot, watched: WATCH, now: new Date(NOW_MS),
      selfImprove: () => false, held: () => false, daemonAlive: () => true,
    });
    expect(items).toEqual([]);
  });

  it('suppresses every item while a dispatch hold is active, sync or async', async () => {
    await writeJournal('improve-alpha.jsonl', [passRow(NOW_MS - 30 * HOUR)]);
    await writeJournal('improve-beta.jsonl', [passRow(NOW_MS - 2 * HOUR)]);
    for (const held of [() => true, async () => true]) {
      const items = await passJournalCadenceBacklogItems({
        repo: 'ashlrai/phantom', runsDir, ashlrRoot, watched: WATCH, now: new Date(NOW_MS),
        selfImprove: () => true, held, daemonAlive: () => true,
      });
      expect(items).toEqual([]);
    }
  });

  it('emits nothing for an unreadable or non-file journal — the sibling feed owns that signal', async () => {
    await mkdir(join(runsDir, 'metrics', 'improve-alpha.jsonl'), { recursive: true });
    await writeJournal('improve-beta.jsonl', [passRow(NOW_MS - 2 * HOUR)]);
    const items = await passJournalCadenceBacklogItems({
      repo: 'ashlrai/phantom', runsDir, ashlrRoot, watched: WATCH, now: new Date(NOW_MS), ...openGates(),
    });
    expect(items).toEqual([]);
  });

  it('emits nothing when no watched journal carries a valid pass stamp', async () => {
    await writeJournal('improve-alpha.jsonl', ['not json', '{"v":2,"at":"x"}', '{"v":1}', '{"v":1,"at":"not-a-date"}']);
    await writeJournal('improve-beta.jsonl', [passRow(NOW_MS - 2 * HOUR)]);
    const items = await passJournalCadenceBacklogItems({
      repo: 'ashlrai/phantom', runsDir, ashlrRoot, watched: WATCH, now: new Date(NOW_MS), ...openGates(),
    });
    expect(items).toEqual([]);
  });

  it('treats future-dated rows as fresh, never as stall evidence', async () => {
    await writeJournal('improve-alpha.jsonl', [passRow(NOW_MS + 48 * HOUR)]);
    await writeJournal('improve-beta.jsonl', [passRow(NOW_MS - 30 * HOUR)]);
    // alpha is future-dated (fresh), beta is stale → beta alone flags via the partial path.
    const items = await passJournalCadenceBacklogItems({
      repo: 'ashlrai/phantom', runsDir, ashlrRoot, watched: WATCH, now: new Date(NOW_MS), ...openGates(),
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('improve-beta.jsonl');
  });

  it('honours a custom silence bound', async () => {
    await writeJournal('improve-alpha.jsonl', [passRow(NOW_MS - 2 * HOUR)]);
    await writeJournal('improve-beta.jsonl', [passRow(NOW_MS - 2 * HOUR)]);
    const tight = await passJournalCadenceBacklogItems({
      repo: 'ashlrai/phantom', runsDir, ashlrRoot, watched: WATCH, now: new Date(NOW_MS),
      silenceHours: 1, ...openGates(),
    });
    expect(tight).toHaveLength(1); // cohort dark, daemon alive → aggregate
    const loose = await passJournalCadenceBacklogItems({
      repo: 'ashlrai/phantom', runsDir, ashlrRoot, watched: WATCH, now: new Date(NOW_MS),
      silenceHours: 3, ...openGates(),
    });
    expect(loose).toEqual([]);
  });

  it('emits only for the fleet repository', async () => {
    await writeJournal('improve-alpha.jsonl', [passRow(NOW_MS - 30 * HOUR)]);
    await writeJournal('improve-beta.jsonl', [passRow(NOW_MS - 2 * HOUR)]);
    const items = await passJournalCadenceBacklogItems({
      repo: 'someone/else', runsDir, ashlrRoot, watched: WATCH, now: new Date(NOW_MS), ...openGates(),
    });
    expect(items).toEqual([]);
  });

  it('caps emitted items at the configured limit', async () => {
    for (const name of WATCH) await writeJournal(name, [passRow(NOW_MS - 30 * HOUR)]);
    await writeJournal('improve-delta.jsonl', [passRow(NOW_MS - 2 * HOUR)]);
    const watched = [...WATCH, 'improve-delta.jsonl'];
    // alpha/beta/gamma stale, delta fresh → per-journal path, capped at 2.
    const items = await passJournalCadenceBacklogItems({
      repo: 'ashlrai/phantom', runsDir, ashlrRoot, watched, now: new Date(NOW_MS),
      limit: 2, ...openGates(),
    });
    expect(items).toHaveLength(2);
    expect(items.length).toBeLessThanOrEqual(PASS_JOURNAL_CADENCE_BACKLOG_MAX_ITEMS);
  });
});

describe('PASS_JOURNAL_CADENCE_WATCHED', () => {
  it('excludes journals owned by other feeds, non-selfImprove producers and non-heartbeat passes', () => {
    const watched = PASS_JOURNAL_CADENCE_WATCHED.join('\n');
    // Already covered by dedicated cadence feeds.
    for (const excluded of [
      'improve-discovery.jsonl',
      'improve-outcome-syncs.jsonl',
      'improve-revert-syncs.jsonl',
      'improve-scheduled-syncs.jsonl',
      'improve-launch-passes.jsonl',
      'improve-outside-pr-syncs.jsonl',
      'improve-cloud-refresh.jsonl',
    ]) {
      expect(watched).not.toContain(excluded);
    }
    // Not selfImprove-gated or on-demand.
    for (const excluded of [
      'improve-swapout-sync.jsonl',
      'improve-eval-prs-export.jsonl',
      'improve-ci-baseline.jsonl',
    ]) {
      expect(watched).not.toContain(excluded);
    }
    // Feature-gated or non-heartbeat producers.
    for (const excluded of [
      'improve-model-race.jsonl',
      'improve-judge-playbook-sync.jsonl',
      'improve-post-merge-stability.jsonl',
      'improve-invent.jsonl',
    ]) {
      expect(watched).not.toContain(excluded);
    }
    // Every watched journal is a metrics/improve-*.jsonl pass journal.
    for (const name of PASS_JOURNAL_CADENCE_WATCHED) {
      expect(name).toMatch(/^improve-[a-z0-9-]+\.jsonl$/);
    }
  });
});
