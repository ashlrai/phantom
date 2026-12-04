import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { discoverBacklog } from '../src/core/improve/discover.js';
import {
  foldTelemetryQualityEvents,
  parseTelemetryQualityText,
  TELEMETRY_QUALITY_BACKLOG_MAX_ITEMS,
  telemetryQualityBacklogItems,
} from '../src/core/improve/telemetry-quality-backlog.js';
import type { TelemetryEvent } from '../src/core/metrics/telemetry.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

let home: string;
let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
beforeEach(() => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
  delete process.env.ASHLR_HOME;
  delete process.env.ASHLR_RUNS_DIR;
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'improve-telqual-')));
  process.env.HOME = home;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(home, { recursive: true, force: true });
});

const NOW = new Date('2026-11-23T12:00:00Z');
const NOW_MS = NOW.getTime();
/** ISO timestamp `days` before NOW. */
const at = (days: number): string => new Date(NOW_MS - days * 86400_000).toISOString();

const REPO = 'ashlrai/phantom';
const PR_REPO = 'ashlrai/phantom';

let seq = 0;
/** One recordEvent v1 row under telemetry.ts's contract. */
const ev = (kind: string, daysAgo: number, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  v: 1, id: `evt-${++seq}`, ts: at(daysAgo), kind,
  sessionId: `sess-${seq}`, agent: 'devin', model: 'swe-2',
  ...over,
});

/** A production-deployed merge row for agent `agent` on PR `number`. */
const merged = (agent: string, number: number, daysAgo: number, pr: Record<string, unknown> = {}): Record<string, unknown> =>
  ev('pr.merged', daysAgo, {
    agent, pr: { repo: PR_REPO, number, deployedToProduction: true, ...pr },
  });

const rated = (agent: string, number: number, rating: number, daysAgo: number): Record<string, unknown> =>
  ev('pr.rated', daysAgo, { agent, rater: 'llm-judge', rating, pr: { repo: PR_REPO, number } });

const reverted = (agent: string, number: number, daysAgo: number): Record<string, unknown> =>
  ev('pr.reverted', daysAgo, { agent, pr: { repo: PR_REPO, number } });

const journal = (rows: Array<Record<string, unknown> | string>): string =>
  rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n';

/** Write the telemetry journal inside the temp Phantom home's metrics dir. */
const writeJournal = (rows: Array<Record<string, unknown> | string> | string): string => {
  const dir = path.join(home, '.ashlr', 'metrics');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'events.jsonl');
  fs.writeFileSync(file, typeof rows === 'string' ? rows : journal(rows));
  return file;
};

const LOW_QUALITY_PR = { ciPassedFirstTry: false, followUpFixes: 3 };

describe('parseTelemetryQualityText', () => {
  it('keeps contract rows and counts malformed or off-contract lines', () => {
    const good = merged('devin', 1, 1);
    const { events, invalidRows } = parseTelemetryQualityText(journal([
      'not json',
      good,
      // off-contract rows:
      '{"kind":"pr.merged"}',
      ev('bogus.kind', 1),
      ev('pr.merged', 1, { agent: '' }),
      ev('pr.merged', 1, { sessionId: 7 }),
      ev('pr.merged', 1, { unexpected: 'key' }),
      ev('pr.rated', 1, { rater: 'llm-judge', rating: 6, pr: { repo: PR_REPO, number: 2 } }),
      ev('pr.merged', 1, { pr: { repo: 'not a repo', number: 3 } }),
      ev('pr.merged', 1, { pr: { repo: PR_REPO, number: 4, bogus: 1 } }),
      ev('usage', 1, { inputTokens: -1, outputTokens: 2 }),
      { v: 2, id: 'x', ts: at(1), kind: 'session.started', sessionId: 's', agent: 'a' },
    ]));
    expect(invalidRows).toBe(11);
    expect(events).toHaveLength(1);
    expect(events[0]!.kind).toBe('pr.merged');
    expect(events[0]!.id).toBe(good['id']);
  });

  it('accepts pr rows carrying the recorded diffLines churn total', () => {
    const { events, invalidRows } = parseTelemetryQualityText(journal([
      merged('devin', 1, 1, { diffLines: 240, files: 7 }),
      merged('devin', 2, 1, { diffLines: -3 }),
      merged('devin', 3, 1, { diffLines: 1.5 }),
    ]));
    expect(invalidRows).toBe(2);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: 'pr.merged', pr: { diffLines: 240, files: 7 } });
  });

  it('accepts usage rows carrying the recorded split or total and rejects measure-less rows', () => {
    const { events, invalidRows } = parseTelemetryQualityText(journal([
      ev('usage', 1, { inputTokens: 10, outputTokens: 2 }),
      ev('usage', 1, { totalTokens: 900 }),
      ev('usage', 1, { totalTokens: 900, inputTokens: 5 }),
      ev('usage', 1),
      ev('usage', 1, { inputTokens: 5 }),
      ev('usage', 1, { totalTokens: -2 }),
    ]));
    expect(invalidRows).toBe(3);
    expect(events).toHaveLength(3);
    expect(events.every((e) => e.kind === 'usage')).toBe(true);
  });
});

describe('foldTelemetryQualityEvents', () => {
  const parse = (rows: Array<Record<string, unknown>>): TelemetryEvent[] =>
    parseTelemetryQualityText(journal(rows)).events;

  it('folds in-window shipped merges per agent and skips out-of-window rows', () => {
    const events = parse([
      merged('devin', 1, 5, LOW_QUALITY_PR),
      merged('devin', 2, 4, LOW_QUALITY_PR),
      merged('devin', 3, 3, LOW_QUALITY_PR),
      merged('devin', 4, 30, LOW_QUALITY_PR), // outside the 7-day window
      merged('claude', 5, 1, { ciPassedFirstTry: true }),
      merged('claude', 6, 2, { ciPassedFirstTry: true }),
      merged('claude', 7, 3, { ciPassedFirstTry: true }),
    ]);
    const fold = foldTelemetryQualityEvents(events, { nowMs: NOW_MS });
    expect(fold.events).toBe(6);
    expect(fold.skippedRows).toBe(1);
    expect(fold.cells).toHaveLength(2);
    const devin = fold.cells.find((c) => c.agent === 'devin')!;
    expect(devin.shipped).toBe(3);
    expect(devin.days.size).toBe(3);
    // 0.75 base − 0.45 follow-up fixes, no first-try bonus: 0.30 each.
    expect(devin.qualitySum).toBeCloseTo(0.9, 5);
    const claude = fold.cells.find((c) => c.agent === 'claude')!;
    expect(claude.shipped).toBe(3);
    // 0.75 + 0.1 first-try CI green.
    expect(claude.qualitySum).toBeCloseTo(2.55, 5);
  });

  it('joins ratings and reverts onto shipped PRs and dedupes replays', () => {
    const events = parse([
      merged('devin', 1, 5, LOW_QUALITY_PR),
      rated('devin', 1, 1, 4),       // rating 1 → quality blend → ~0.21
      merged('devin', 1, 5, LOW_QUALITY_PR), // replayed merge row, different id
      reverted('devin', 2, 4),
      merged('devin', 2, 4, LOW_QUALITY_PR), // reverted → quality 0
      merged('devin', 3, 3, LOW_QUALITY_PR), // ~0.30
    ]);
    const fold = foldTelemetryQualityEvents(events, { nowMs: NOW_MS });
    const devin = fold.cells.find((c) => c.agent === 'devin')!;
    expect(devin.shipped).toBe(3); // PR #1 counted once despite the replay
    expect(devin.reverted).toBe(1);
    expect(devin.ratings).toBe(1);
    // #1: 0.7*0.30 + 0.3*0 = 0.21; #2: 0; #3: 0.30 → sum ≈ 0.51
    expect(devin.qualitySum).toBeCloseTo(0.51, 2);
  });

  it('totals recorded reviewFindings without letting them move the quality score', () => {
    const events = parse([
      merged('devin', 1, 5, { ...LOW_QUALITY_PR, reviewFindings: 4 }),
      merged('devin', 2, 4, { ...LOW_QUALITY_PR, reviewFindings: 0 }),
      merged('devin', 3, 3, LOW_QUALITY_PR),
      merged('claude', 4, 2, { ciPassedFirstTry: true, reviewFindings: 9 }),
    ]);
    const fold = foldTelemetryQualityEvents(events, { nowMs: NOW_MS });
    const devin = fold.cells.find((c) => c.agent === 'devin')!;
    expect(devin.reviewFindings).toBe(4);
    // reviewFindings is recorded review evidence, not a quality() input —
    // the same merges without it score identically (0.30 each).
    expect(devin.qualitySum).toBeCloseTo(0.9, 5);
    const claude = fold.cells.find((c) => c.agent === 'claude')!;
    expect(claude.reviewFindings).toBe(9);
    expect(claude.qualitySum).toBeCloseTo(0.85, 5);
  });

  it('does not count merges without deployedToProduction or same-id replays', () => {
    const events = parse([
      merged('devin', 1, 5, { ...LOW_QUALITY_PR, deployedToProduction: false }),
      merged('devin', 2, 4, LOW_QUALITY_PR),
      merged('devin', 3, 3, LOW_QUALITY_PR),
      merged('devin', 4, 2, LOW_QUALITY_PR),
    ]);
    // Force a same-id replay of the day-3 merge.
    const replay = { ...(events[2] as unknown as Record<string, unknown>) };
    events.push(replay as unknown as TelemetryEvent);
    const fold = foldTelemetryQualityEvents(events, { nowMs: NOW_MS });
    const devin = fold.cells.find((c) => c.agent === 'devin')!;
    expect(devin.shipped).toBe(3); // #1 undeployed, replay not double-counted
  });
});

describe('telemetryQualityBacklogItems', () => {
  it('emits an item for an agent whose shipped PRs keep measuring low', async () => {
    writeJournal([
      merged('devin', 1, 5, LOW_QUALITY_PR),
      merged('devin', 2, 4, LOW_QUALITY_PR),
      merged('devin', 3, 3, LOW_QUALITY_PR),
      merged('devin', 4, 30, LOW_QUALITY_PR), // outside window — not folded
      merged('claude', 5, 1, { ciPassedFirstTry: true }),
      merged('claude', 6, 2, { ciPassedFirstTry: true }),
      merged('claude', 7, 1, { ciPassedFirstTry: true }),
    ]);
    const items = await telemetryQualityBacklogItems({ repo: REPO, now: NOW });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ priority: 2, repo: REPO, area: 'agent-quality' });
    expect(item.id).toMatch(/^telemetry-quality-[0-9a-f]{16}$/);
    expect(item.title).toContain('devin');
    expect(item.title).toContain('low-quality');
    expect(item.prompt).toContain('production-shipped');
    expect(item.prompt).toContain('events.jsonl');
    expect(item.prompt).toContain('3 production-shipped');
    expect(item.prompt).toContain('distinct UTC days');
    expect(item.prompt).toContain('no-change');
    expect(item.prompt).toContain('autoDiscover');
    expect(item.prompt).toContain('scoring.ts');
  });

  it('emits nothing below the recurring bars or for healthy agents', async () => {
    // Only two shipped PRs — below MIN_SHIPPED.
    writeJournal([merged('devin', 1, 5, LOW_QUALITY_PR), merged('devin', 2, 4, LOW_QUALITY_PR)]);
    expect(await telemetryQualityBacklogItems({ repo: REPO, now: NOW })).toEqual([]);
    // Three shipped but all on one UTC day — below MIN_DAYS.
    writeJournal([
      merged('devin', 1, 0, LOW_QUALITY_PR),
      merged('devin', 2, 0, LOW_QUALITY_PR),
      merged('devin', 3, 0, LOW_QUALITY_PR),
    ]);
    expect(await telemetryQualityBacklogItems({ repo: REPO, now: NOW })).toEqual([]);
    // Three shipped across days but healthy quality.
    writeJournal([
      merged('devin', 1, 5, { ciPassedFirstTry: true }),
      merged('devin', 2, 4, { ciPassedFirstTry: true }),
      merged('devin', 3, 3, { ciPassedFirstTry: true }),
    ]);
    expect(await telemetryQualityBacklogItems({ repo: REPO, now: NOW })).toEqual([]);
    // Empty journal.
    writeJournal('');
    expect(await telemetryQualityBacklogItems({ repo: REPO, now: NOW })).toEqual([]);
  });

  it('quotes recorded review findings in the adverse detail', async () => {
    writeJournal([
      merged('devin', 1, 5, { ciPassedFirstTry: false, followUpFixes: 3, reviewFindings: 6 }),
      merged('devin', 2, 4, { ciPassedFirstTry: false, followUpFixes: 3, reviewFindings: 2 }),
      merged('devin', 3, 3, { ciPassedFirstTry: false, followUpFixes: 3 }),
    ]);
    const items = await telemetryQualityBacklogItems({ repo: REPO, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('8 recorded review finding(s) by the Devin review gate');
  });

  it('yields nothing when no journal exists or the repo is not the fleet repo', async () => {
    writeJournal([merged('devin', 1, 5, LOW_QUALITY_PR), merged('devin', 2, 4, LOW_QUALITY_PR), merged('devin', 3, 3, LOW_QUALITY_PR)]);
    expect(await telemetryQualityBacklogItems({ repo: 'ashlrai/other', now: NOW })).toEqual([]);
    expect(await telemetryQualityBacklogItems({ repo: '', now: NOW })).toEqual([]);
    expect(await telemetryQualityBacklogItems({ repo: 'not-a-repo', now: NOW })).toEqual([]);
    fs.rmSync(path.join(home, '.ashlr', 'metrics', 'events.jsonl'));
    expect(await telemetryQualityBacklogItems({ repo: REPO, now: NOW })).toEqual([]);
  });

  it('emits a journal-health item when the path exists but is not a regular file', async () => {
    const dir = path.join(home, '.ashlr', 'metrics');
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(path.join(dir, 'events.jsonl')); // a directory squats on the journal path
    const items = await telemetryQualityBacklogItems({ repo: REPO, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ id: 'telemetry-quality-journal', priority: 3, area: 'agent-quality' });
    expect(validBacklogItem(items[0]!)).not.toBeNull();
    expect(items[0]!.prompt).toContain('not-file');
    expect(items[0]!.prompt).toContain('no-change');
  });

  it('emits a corrupt-lines item at three contract failures inside the retained tail', async () => {
    writeJournal(journal([
      'not json',
      '{"kind":"bogus"}',
      merged('devin', 1, 5, LOW_QUALITY_PR),
      merged('devin', 2, 4, LOW_QUALITY_PR),
      merged('devin', 3, 3, LOW_QUALITY_PR),
      'garbage{',
    ]));
    const items = await telemetryQualityBacklogItems({ repo: REPO, now: NOW });
    expect(items).toHaveLength(2);
    const corrupt = items.find((i) => i.id === 'telemetry-quality-corrupt')!;
    expect(corrupt.priority).toBe(3);
    expect(corrupt.prompt).toContain('3 line(s)');
    const agent = items.find((i) => i.id !== 'telemetry-quality-corrupt')!;
    expect(agent.id).toMatch(/^telemetry-quality-[0-9a-f]{16}$/);
    expect(items.every((i) => validBacklogItem(i) !== null)).toBe(true);
  });

  it('states truncation as a lower bound in the prompt', async () => {
    const file = writeJournal([
      merged('devin', 1, 5, LOW_QUALITY_PR),
      merged('devin', 2, 4, LOW_QUALITY_PR),
      merged('devin', 3, 3, LOW_QUALITY_PR),
    ]);
    // Pad past the 16 MiB tail so the read reports truncated.
    fs.writeFileSync(file, 'x'.repeat(17 * 1024 * 1024) + '\n' + fs.readFileSync(file, 'utf8'));
    const items = await telemetryQualityBacklogItems({ repo: REPO, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('lower bound');
  });

  it('derives stable ids so a refresh re-adds nothing', async () => {
    const rows = [merged('devin', 1, 5, LOW_QUALITY_PR), merged('devin', 2, 4, LOW_QUALITY_PR), merged('devin', 3, 3, LOW_QUALITY_PR)];
    writeJournal(rows);
    const first = await telemetryQualityBacklogItems({ repo: REPO, now: NOW });
    const second = await telemetryQualityBacklogItems({ repo: REPO, now: NOW });
    expect(first.length).toBeGreaterThan(0);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    writeJournal([...rows, merged('devin', 4, 2, LOW_QUALITY_PR)]);
    const third = await telemetryQualityBacklogItems({ repo: REPO, now: NOW });
    expect(third.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(first.length).toBeLessThanOrEqual(TELEMETRY_QUALITY_BACKLOG_MAX_ITEMS);
  });

  it('appends telemetry-quality items through discovery and dedupes on refresh', async () => {
    // discoverBacklog calls the feed with the real clock, so stamp rows
    // relative to now — two distinct UTC days inside the window.
    const now = Date.now();
    const realAt = (days: number): string => new Date(now - days * 86400_000).toISOString();
    const realMerged = (number: number, daysAgo: number): Record<string, unknown> => ({
      v: 1, id: `evt-d${number}`, ts: realAt(daysAgo), kind: 'pr.merged',
      sessionId: `sess-d${number}`, agent: 'devin', model: 'swe-2',
      pr: { repo: PR_REPO, number, deployedToProduction: true, ciPassedFirstTry: false, followUpFixes: 3 },
    });
    writeJournal([realMerged(1, 1), realMerged(2, 2), realMerged(3, 1)]);
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog(REPO, { gh: greenGh });
    const qualityItems = first.items.filter((i) => i.id.startsWith('telemetry-quality-'));
    expect(qualityItems.length).toBeGreaterThan(0);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(qualityItems)).toBe(qualityItems.length);
    const second = await discoverBacklog(REPO, { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('telemetry-quality-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('telemetry-quality-'))).toHaveLength(qualityItems.length);
  });
});
