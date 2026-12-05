import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { discoverBacklog } from '../src/core/improve/discover.js';
import {
  TELEMETRY_FIELD_MIN_SCORED,
  telemetryFieldBacklogItems,
} from '../src/core/improve/telemetry-field-backlog.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

let home: string;
let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
beforeEach(() => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
  delete process.env.ASHLR_HOME;
  delete process.env.ASHLR_RUNS_DIR;
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'improve-telfield-')));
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

/** Every consumed optional PrRef field stamped — the full-coverage row.
 * coverageDelta rides along as accepted-but-untracked schema: no reader
 * consumes it since quality()'s coverage term was retired. */
const FULL_PR = {
  repo: 'ashlrai/phantom', deployedToProduction: true,
  additions: 12, deletions: 3, diffLines: 15,
  areas: ['src/core'], userFacing: true, risk: 'low',
  ciPassedFirstTry: true, followUpFixes: 0, reviewFindings: 0,
  coverageDelta: 4,
};

/** A deployed pr.merged row for PR `n` with the given pr overrides. */
const scoredMerge = (n: number, daysAgo: number, pr: Record<string, unknown> = {}): Record<string, unknown> =>
  ev('pr.merged', daysAgo, { pr: { repo: 'ashlrai/phantom', number: n, deployedToProduction: true, ...pr } });

const scoredRows = (n: number, pr: Record<string, unknown> = {}): Record<string, unknown>[] =>
  Array.from({ length: n }, (_, i) => scoredMerge(i + 1, i % 7, pr));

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

describe('telemetryFieldBacklogItems', () => {
  it('emits one item naming every unrecorded scored field for bare scored merges', async () => {
    writeJournal(scoredRows(TELEMETRY_FIELD_MIN_SCORED));
    const items = await telemetryFieldBacklogItems({ repo: REPO });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ priority: 3, repo: REPO, area: 'agent-quality' });
    expect(item.id).toMatch(/^telemetry-field-[0-9a-f]{16}$/);
    expect(item.prompt).toContain('events.jsonl');
    expect(item.prompt).toContain('reviewFindings');
    expect(item.prompt).toContain('significance()');
    expect(item.prompt).toContain('quality()');
    expect(item.prompt).toContain('pr-lifecycle.ts');
    expect(item.prompt).toContain('outside-pr-lifecycle.ts');
    expect(item.prompt).toContain('dead scored schema');
    // coverageDelta left the consumed set when its dead scored term was
    // retired — the prompt may name it in the resolved-case prose but it
    // is never reported as an absent scored field.
    expect(item.prompt).not.toContain('- coverageDelta (');
    expect(item.prompt).toContain('no-change');
  });

  it('emits nothing below the scored-merge bar', async () => {
    writeJournal(scoredRows(TELEMETRY_FIELD_MIN_SCORED - 1));
    expect(await telemetryFieldBacklogItems({ repo: REPO })).toEqual([]);
    // Non-deployed merges are not the scored population.
    writeJournal(scoredRows(TELEMETRY_FIELD_MIN_SCORED).map((r) => ({
      ...r,
      pr: { ...(r['pr'] as Record<string, unknown>), deployedToProduction: false },
    })));
    expect(await telemetryFieldBacklogItems({ repo: REPO })).toEqual([]);
    writeJournal('');
    expect(await telemetryFieldBacklogItems({ repo: REPO })).toEqual([]);
  });

  it('emits nothing when every consumed field appears on at least one scored merge', async () => {
    writeJournal(scoredRows(TELEMETRY_FIELD_MIN_SCORED, FULL_PR));
    expect(await telemetryFieldBacklogItems({ repo: REPO })).toEqual([]);
  });

  it('names only the absent fields and counts presence across the scored set', async () => {
    // Four bare merges plus one fully-stamped merge: every field is
    // present somewhere, so nothing emits.
    writeJournal([...scoredRows(TELEMETRY_FIELD_MIN_SCORED - 1), scoredMerge(99, 1, FULL_PR)]);
    expect(await telemetryFieldBacklogItems({ repo: REPO })).toEqual([]);
    // Drop diffLines from the stamped row: it is the only absent field.
    const { diffLines: _drop, ...withoutDiffLines } = FULL_PR;
    writeJournal([...scoredRows(TELEMETRY_FIELD_MIN_SCORED - 1), scoredMerge(99, 1, withoutDiffLines)]);
    const items = await telemetryFieldBacklogItems({ repo: REPO });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('- diffLines (');
    expect(items[0]!.prompt).not.toContain('- additions (');
    expect(items[0]!.prompt).not.toContain('- risk (');
    expect(items[0]!.prompt).not.toContain('- coverageDelta (');
  });

  it('dedupes replayed merge receipts per PR toward the scored bar', async () => {
    // Five receipts but only two distinct PRs — below the bar.
    const rows = [1, 2, 1, 2, 1].map((n, i) => scoredMerge(n, i % 7));
    writeJournal(rows);
    expect(await telemetryFieldBacklogItems({ repo: REPO })).toEqual([]);
    // Add three more distinct PRs to clear the bar.
    writeJournal([...rows, scoredMerge(3, 1), scoredMerge(4, 2), scoredMerge(5, 3)]);
    const items = await telemetryFieldBacklogItems({ repo: REPO });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain(`${TELEMETRY_FIELD_MIN_SCORED} scored merge(s)`);
  });

  it('does not count pr.opened, pr.reverted or pr.rated rows toward the scored population', async () => {
    writeJournal([
      ...scoredRows(TELEMETRY_FIELD_MIN_SCORED - 1),
      ev('pr.opened', 1, { pr: { repo: 'ashlrai/phantom', number: 50 } }),
      ev('pr.reverted', 1, { pr: { repo: 'ashlrai/phantom', number: 51, deployedToProduction: true } }),
      ev('pr.rated', 1, { rater: 'llm-judge', rating: 4, pr: { repo: 'ashlrai/phantom', number: 52, deployedToProduction: true } }),
      ev('pr.merged', 1, { pr: { repo: 'ashlrai/phantom', number: 53 } }), // not deployed
    ]);
    expect(await telemetryFieldBacklogItems({ repo: REPO })).toEqual([]);
  });

  it('treats an empty areas array as unrecorded', async () => {
    const pr = { ...FULL_PR, areas: [] };
    writeJournal(scoredRows(TELEMETRY_FIELD_MIN_SCORED, pr));
    const items = await telemetryFieldBacklogItems({ repo: REPO });
    expect(items).toHaveLength(1);
    // The guidance bullet names the absent field; the evidence text's
    // producer prose mentions 'areas' regardless, so match the bullet.
    expect(items[0]!.prompt).toContain('- areas (');
    expect(items[0]!.prompt).not.toContain('- coverageDelta (');
  });

  it('yields nothing for a missing journal, a non-fleet repo or a withheld read', async () => {
    writeJournal(scoredRows(TELEMETRY_FIELD_MIN_SCORED));
    expect(await telemetryFieldBacklogItems({ repo: 'ashlrai/other' })).toEqual([]);
    expect(await telemetryFieldBacklogItems({ repo: '' })).toEqual([]);
    expect(await telemetryFieldBacklogItems({ repo: 'not-a-repo' })).toEqual([]);
    fs.rmSync(path.join(home, '.ashlr', 'metrics', 'events.jsonl'));
    expect(await telemetryFieldBacklogItems({ repo: REPO })).toEqual([]);
    // Journal-health states belong to the sibling feed — this feed stays quiet.
    for (const state of ['unreadable', 'not-file', 'missing'] as const) {
      expect(await telemetryFieldBacklogItems({ repo: REPO, journal: { state } })).toEqual([]);
    }
  });

  it('does not count contract-failing lines as scored evidence', async () => {
    writeJournal(journal([
      ...scoredRows(TELEMETRY_FIELD_MIN_SCORED - 1),
      'garbage{',
      ev('pr.merged', 1, { agent: '' }),                    // off-contract: empty agent
      ev('bogus.kind', 1),                                   // off-contract: unknown kind
      JSON.stringify({ v: 1, id: 'x', ts: at(1), kind: 'pr.merged' }), // missing sessionId/agent
      ev('pr.merged', 1, { pr: { repo: 'ashlrai/phantom', number: 60, deployedToProduction: true, coverageDelta: 101 } }), // off-contract: |delta| > 100
    ]));
    expect(await telemetryFieldBacklogItems({ repo: REPO })).toEqual([]);
  });

  it('states a truncated tail as unknown-beyond-the-tail', async () => {
    const file = writeJournal(scoredRows(TELEMETRY_FIELD_MIN_SCORED));
    fs.writeFileSync(file, 'x'.repeat(17 * 1024 * 1024) + '\n' + fs.readFileSync(file, 'utf8'));
    const items = await telemetryFieldBacklogItems({ repo: REPO });
    // The pad line fails the contract; the scored rows still clear the bar.
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('beyond the tail are unknown');
  });

  it('derives a stable id while the absent set is unchanged', async () => {
    writeJournal(scoredRows(TELEMETRY_FIELD_MIN_SCORED));
    const first = await telemetryFieldBacklogItems({ repo: REPO });
    const second = await telemetryFieldBacklogItems({ repo: REPO });
    expect(first).toHaveLength(1);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    const { diffLines: _d, ...withoutDiffLines } = FULL_PR;
    writeJournal([...scoredRows(TELEMETRY_FIELD_MIN_SCORED - 1), scoredMerge(99, 1, withoutDiffLines)]);
    const third = await telemetryFieldBacklogItems({ repo: REPO });
    expect(third).toHaveLength(1);
    expect(third[0]!.id).not.toBe(first[0]!.id);
  });

  it('appends the field item through discovery and dedupes on refresh', async () => {
    const now = Date.now();
    const realAt = (days: number): string => new Date(now - days * 86400_000).toISOString();
    writeJournal(scoredRows(TELEMETRY_FIELD_MIN_SCORED).map((r, i) => ({
      ...r, id: `evt-f${i}`, ts: realAt(i % 5),
    })));
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog(REPO, { gh: greenGh });
    const fieldItems = first.items.filter((i) => i.id.startsWith('telemetry-field-'));
    expect(fieldItems).toHaveLength(1);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(fieldItems)).toBe(fieldItems.length);
    const second = await discoverBacklog(REPO, { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('telemetry-field-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('telemetry-field-'))).toHaveLength(fieldItems.length);
  });
});
