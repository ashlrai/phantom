import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { discoverBacklog } from '../src/core/improve/discover.js';
import {
  TELEMETRY_CAPTURE_MIN_ROWS,
  telemetryCaptureBacklogItems,
} from '../src/core/improve/telemetry-capture-backlog.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

let home: string;
let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
beforeEach(() => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
  delete process.env.ASHLR_HOME;
  delete process.env.ASHLR_RUNS_DIR;
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'improve-telcap-')));
  process.env.HOME = home;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(home, { recursive: true, force: true });
});

const NOW = new Date('2026-11-23T12:00:00Z');
const NOW_MS = NOW.getTime();
const at = (days: number): string => new Date(NOW_MS - days * 86400_000).toISOString();

const REPO = 'ashlrai/phantom';

let seq = 0;
/** One recordEvent v1 row under telemetry.ts's contract. */
const ev = (kind: string, daysAgo: number, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  v: 1, id: `evt-${++seq}`, ts: at(daysAgo), kind,
  sessionId: `sess-${seq}`, agent: 'devin', model: 'swe-2',
  ...over,
});

/** A decision row shaped like src/core/decide/options.ts's telemetryLog writes. */
const decision = (daysAgo: number): Record<string, unknown> =>
  ev('decision', daysAgo, {
    sessionId: 'decide', agent: 'decide',
    choice: 'a', options: 3, attempts: 1, confidence: 0.9, ms: 1200,
  });

const sessionStart = (daysAgo: number): Record<string, unknown> => ev('session.started', daysAgo);
const sessionEnd = (daysAgo: number): Record<string, unknown> =>
  ev('session.ended', daysAgo, { outcome: 'success', wallMs: 60_000 });
const usage = (daysAgo: number): Record<string, unknown> =>
  ev('usage', daysAgo, { inputTokens: 100, outputTokens: 50 });
const toolCalled = (daysAgo: number): Record<string, unknown> =>
  ev('tool.called', daysAgo, { tool: 'read', ok: true, ms: 5 });
const prMerged = (daysAgo: number): Record<string, unknown> =>
  ev('pr.merged', daysAgo, { pr: { repo: 'ashlrai/phantom', number: 1, deployedToProduction: true } });
const prRated = (daysAgo: number): Record<string, unknown> =>
  ev('pr.rated', daysAgo, { rater: 'llm-judge', rating: 4, pr: { repo: 'ashlrai/phantom', number: 1 } });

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

const decisionRows = (n: number): Record<string, unknown>[] =>
  Array.from({ length: n }, (_, i) => decision(i % 7));

describe('telemetryCaptureBacklogItems', () => {
  it('emits one item naming every absent family for a decision-only journal', async () => {
    writeJournal(decisionRows(TELEMETRY_CAPTURE_MIN_ROWS + 2));
    const items = await telemetryCaptureBacklogItems({ repo: REPO });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ priority: 3, repo: REPO, area: 'agent-quality' });
    expect(item.id).toMatch(/^telemetry-capture-[0-9a-f]{16}$/);
    expect(item.title).toContain('no runtime kinds');
    expect(item.prompt).toContain('events.jsonl');
    expect(item.prompt).toContain('session lifecycle');
    expect(item.prompt).toContain('usage accounting');
    expect(item.prompt).toContain('tool telemetry');
    expect(item.prompt).toContain('PR lifecycle');
    expect(item.prompt).toContain('PR ratings');
    expect(item.prompt).toContain('decision');
    expect(item.prompt).toContain('recordEvent');
    expect(item.prompt).toContain('phm decide');
    expect(item.prompt).toContain('gradeBatch');
    expect(item.prompt).toContain('pr-rating-sync');
    expect(item.prompt).toContain('auto-ingest');
    expect(item.prompt).toContain('no-change');
    expect(item.prompt).toContain('telemetryQualityBacklogItems');
  });

  it('emits nothing below the contract-valid row bar', async () => {
    writeJournal(decisionRows(TELEMETRY_CAPTURE_MIN_ROWS - 1));
    expect(await telemetryCaptureBacklogItems({ repo: REPO })).toEqual([]);
    writeJournal('');
    expect(await telemetryCaptureBacklogItems({ repo: REPO })).toEqual([]);
    writeJournal('not json\n{"kind":"bogus"}\n');
    expect(await telemetryCaptureBacklogItems({ repo: REPO })).toEqual([]);
  });

  it('emits nothing when every designed family has recorded rows', async () => {
    writeJournal([
      ...decisionRows(2),
      sessionStart(1), sessionEnd(1),
      usage(1), toolCalled(1),
      prMerged(1), prRated(1),
    ]);
    expect(await telemetryCaptureBacklogItems({ repo: REPO })).toEqual([]);
  });

  it('names only the absent families on partial coverage and re-ids the item', async () => {
    writeJournal([
      ...decisionRows(3),
      sessionStart(2), sessionEnd(1), usage(1),
    ]);
    const items = await telemetryCaptureBacklogItems({ repo: REPO });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.title).toContain('3 event kind families');
    // The absent-family enumeration names exactly the three zero-row families.
    expect(item.prompt).toContain('(tool telemetry; PR lifecycle; PR ratings)');
    // session/usage rows are present-kind context, named in the tally line.
    expect(item.prompt).toContain('session.started');
    const allAbsent = await (async () => {
      writeJournal(decisionRows(TELEMETRY_CAPTURE_MIN_ROWS));
      return telemetryCaptureBacklogItems({ repo: REPO });
    })();
    expect(allAbsent).toHaveLength(1);
    expect(allAbsent[0]!.id).not.toBe(item.id);
  });

  it('names the wired producers and gives every absent family its own guidance', async () => {
    writeJournal(decisionRows(TELEMETRY_CAPTURE_MIN_ROWS));
    const items = await telemetryCaptureBacklogItems({ repo: REPO });
    expect(items).toHaveLength(1);
    const prompt = items[0]!.prompt;
    // The evidence paragraph names the producers that have since landed.
    expect(prompt).toContain('session-telemetry-sync');
    expect(prompt).toContain('pr-telemetry-sync');
    expect(prompt).toContain('outside-pr-telemetry-sync');
    expect(prompt).toContain('tool-telemetry-sync');
    expect(prompt).toContain('session-lifecycle.ts');
    expect(prompt).toContain('pr-lifecycle.ts');
    expect(prompt).toContain('outside-pr-lifecycle.ts');
    expect(prompt).toContain('tool-lifecycle.ts');
    // Every designed family now names its wired producer — pr.rated's is
    // the pr-rating-sync off-tick job feeding gradeBatch, not a missing
    // caller.
    expect(prompt).toContain('pr-rating-sync');
    expect(prompt).toContain('rateMergedPrs');
    expect(prompt).toContain('phm metrics rate');
    expect(prompt).not.toContain('gradeBatch caller');
    expect(prompt).not.toContain('does not exist yet');
    expect(prompt).not.toContain('publish receipts carry no open timestamp');
    // One guidance bullet per absent family — all five here.
    expect(prompt.match(/^- /gm)).toHaveLength(5);
    expect(prompt).toContain('- session lifecycle:');
    expect(prompt).toContain('- usage accounting:');
    expect(prompt).toContain('- tool telemetry:');
    expect(prompt).toContain('- PR lifecycle:');
    expect(prompt).toContain('- PR ratings:');
  });

  it('scopes per-family guidance to the absent families only', async () => {
    writeJournal([
      ...decisionRows(3),
      sessionStart(2), sessionEnd(1), usage(1),
    ]);
    const items = await telemetryCaptureBacklogItems({ repo: REPO });
    expect(items).toHaveLength(1);
    const prompt = items[0]!.prompt;
    // tool telemetry, PR lifecycle and PR ratings are absent — three bullets.
    expect(prompt.match(/^- /gm)).toHaveLength(3);
    expect(prompt).toContain('- tool telemetry:');
    expect(prompt).toContain('- PR lifecycle:');
    expect(prompt).toContain('- PR ratings:');
    expect(prompt).not.toContain('- session lifecycle:');
    expect(prompt).not.toContain('- usage accounting:');
    // The wired-but-silent guidance still names the sync to check first.
    expect(prompt).toContain('daemon sync tick');
  });

  it('yields nothing for a missing journal, a non-fleet repo or a withheld read', async () => {
    writeJournal(decisionRows(TELEMETRY_CAPTURE_MIN_ROWS));
    expect(await telemetryCaptureBacklogItems({ repo: 'ashlrai/other' })).toEqual([]);
    expect(await telemetryCaptureBacklogItems({ repo: '' })).toEqual([]);
    expect(await telemetryCaptureBacklogItems({ repo: 'not-a-repo' })).toEqual([]);
    fs.rmSync(path.join(home, '.ashlr', 'metrics', 'events.jsonl'));
    expect(await telemetryCaptureBacklogItems({ repo: REPO })).toEqual([]);
    // Journal-health states belong to the sibling feed — this feed stays quiet.
    for (const state of ['unreadable', 'not-file', 'missing'] as const) {
      expect(await telemetryCaptureBacklogItems({ repo: REPO, journal: { state } })).toEqual([]);
    }
  });

  it('does not count contract-failing lines as kind evidence', async () => {
    writeJournal(journal([
      ...decisionRows(TELEMETRY_CAPTURE_MIN_ROWS),
      'garbage{',
      ev('pr.merged', 1, { agent: '' }),       // off-contract: empty agent
      ev('bogus.kind', 1),                      // off-contract: unknown kind
      JSON.stringify({ v: 1, id: 'x', ts: at(1), kind: 'pr.opened' }), // missing sessionId/agent
    ]));
    const items = await telemetryCaptureBacklogItems({ repo: REPO });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('4 journal line(s) failed the recordEvent contract');
    expect(items[0]!.prompt).toContain('PR lifecycle');
  });

  it('states a truncated tail as unknown-beyond-the-tail', async () => {
    const file = writeJournal(decisionRows(TELEMETRY_CAPTURE_MIN_ROWS));
    fs.writeFileSync(file, 'x'.repeat(17 * 1024 * 1024) + '\n' + fs.readFileSync(file, 'utf8'));
    const items = await telemetryCaptureBacklogItems({ repo: REPO });
    // The pad line fails the contract; the decision rows still clear the bar.
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('beyond the tail are unknown');
  });

  it('derives a stable id while the absent set is unchanged', async () => {
    writeJournal(decisionRows(TELEMETRY_CAPTURE_MIN_ROWS));
    const first = await telemetryCaptureBacklogItems({ repo: REPO });
    const second = await telemetryCaptureBacklogItems({ repo: REPO });
    expect(first).toHaveLength(1);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    writeJournal([...decisionRows(TELEMETRY_CAPTURE_MIN_ROWS), sessionStart(1), sessionEnd(1)]);
    const third = await telemetryCaptureBacklogItems({ repo: REPO });
    expect(third).toHaveLength(1);
    expect(third[0]!.id).not.toBe(first[0]!.id);
  });

  it('appends the capture item through discovery and dedupes on refresh', async () => {
    const now = Date.now();
    const realAt = (days: number): string => new Date(now - days * 86400_000).toISOString();
    writeJournal(Array.from({ length: TELEMETRY_CAPTURE_MIN_ROWS + 1 }, (_, i) => ({
      v: 1, id: `evt-r${i}`, ts: realAt(i % 5), kind: 'decision',
      sessionId: 'decide', agent: 'decide',
      choice: 'a', options: 2, attempts: 1, confidence: 0.8, ms: 900,
    })));
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog(REPO, { gh: greenGh });
    const captureItems = first.items.filter((i) => i.id.startsWith('telemetry-capture-'));
    expect(captureItems).toHaveLength(1);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(captureItems)).toBe(captureItems.length);
    const second = await discoverBacklog(REPO, { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('telemetry-capture-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('telemetry-capture-'))).toHaveLength(captureItems.length);
  });
});
