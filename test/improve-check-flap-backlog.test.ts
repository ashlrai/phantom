import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CHECK_FLAP_MIN_FLAPS,
  CHECK_FLAP_WINDOW_MS,
  checkFlapBacklogItems,
  checkFlapRecurring,
  foldCheckFlapRows,
} from '../src/core/improve/check-flap-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

let home: string;
let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
beforeEach(() => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
  delete process.env.ASHLR_HOME;
  delete process.env.ASHLR_RUNS_DIR;
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'improve-checkflap-')));
  process.env.HOME = home;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(home, { recursive: true, force: true });
});

const NOW = new Date('2026-11-23T12:00:00Z');
const NOW_MS = NOW.getTime();
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const REPO = 'ashlrai/phantom';
const OTHER_REPO = 'ashlrai/lexicon';
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SHA_C = 'c'.repeat(40);
const SHA_D = 'd'.repeat(40);

const iso = (ms: number): string => new Date(ms).toISOString();
/** check_observed row in the merge-queue-loop writer's shape. */
const obs = (repo: string, pr: number, head: string, conclusion: string, atMs: number, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ repo, pr, type: 'check_observed', at: iso(atMs), head_sha: head, conclusion, ...extra });
/** checks_passed once-per-PR boundary row — also carries head_sha. */
const passed = (repo: string, pr: number, head: string, atMs: number): string =>
  JSON.stringify({ repo, pr, type: 'checks_passed', at: iso(atMs), head_sha: head });
/** An unrelated ledger row — valid merge-events vocabulary this fold does not read. */
const other = (repo: string, pr: number, atMs: number): string =>
  JSON.stringify({ repo, pr, type: 'queued', at: iso(atMs), head_sha: SHA_A });

const journal = (lines: string[]): string => lines.join('\n') + '\n';

/** Write merge-events.jsonl inside the temp runs dir. */
const writeJournal = (text: string): void => {
  const dir = path.join(home, '.ashlr-runs', 'metrics');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'merge-events.jsonl'), text);
};

/** Three flaps across three PRs on two days — the recurring shape. */
const recurringLines = (): string[] => [
  obs(REPO, 11, SHA_A, 'failure', NOW_MS - 5 * DAY_MS),
  obs(REPO, 11, SHA_A, 'pending', NOW_MS - 5 * DAY_MS + HOUR_MS),
  obs(REPO, 11, SHA_A, 'success', NOW_MS - 5 * DAY_MS + 2 * HOUR_MS),
  obs(REPO, 12, SHA_B, 'failure', NOW_MS - 3 * DAY_MS),
  passed(REPO, 12, SHA_B, NOW_MS - 3 * DAY_MS + HOUR_MS),
  obs(REPO, 13, SHA_C, 'failure', NOW_MS - DAY_MS),
  obs(REPO, 13, SHA_C, 'success', NOW_MS - DAY_MS + HOUR_MS),
];

describe('foldCheckFlapRows', () => {
  it('counts a flap only when a failure precedes a green on the same head', () => {
    const fold = foldCheckFlapRows(journal([
      // Flap 1: failure -> pending -> success on SHA_A.
      obs(REPO, 11, SHA_A, 'failure', NOW_MS - 5 * DAY_MS),
      obs(REPO, 11, SHA_A, 'pending', NOW_MS - 5 * DAY_MS + HOUR_MS),
      obs(REPO, 11, SHA_A, 'success', NOW_MS - 5 * DAY_MS + 2 * HOUR_MS),
      // Flap 2: failure -> checks_passed boundary on SHA_B.
      obs(REPO, 12, SHA_B, 'failure', NOW_MS - 3 * DAY_MS),
      passed(REPO, 12, SHA_B, NOW_MS - 3 * DAY_MS + HOUR_MS),
      // Not a flap: failure on SHA_C then success on a NEW head SHA_D — push-driven CI.
      obs(REPO, 13, SHA_C, 'failure', NOW_MS - 2 * DAY_MS),
      obs(REPO, 13, SHA_D, 'success', NOW_MS - 2 * DAY_MS + HOUR_MS),
      // Not a flap: green first, then failure, never green again on SHA_E-less head.
      obs(REPO, 14, 'e'.repeat(40), 'success', NOW_MS - DAY_MS),
      obs(REPO, 14, 'e'.repeat(40), 'failure', NOW_MS - DAY_MS + HOUR_MS),
      // Healthy path: success only.
      obs(REPO, 15, 'f'.repeat(40), 'success', NOW_MS - HOUR_MS),
      // Unrelated event types are skipped, never invalid.
      other(REPO, 11, NOW_MS - 4 * DAY_MS),
      JSON.stringify({ repo: REPO, pr: 11, type: 'merged', at: iso(NOW_MS - DAY_MS) }),
    ]), { nowMs: NOW_MS });
    expect(fold.invalidRows).toBe(0);
    // 9 check_observed (incl. the pending row) + 1 checks_passed, all in-window.
    expect(fold.rows).toBe(10);
    const cell = fold.cells.get(REPO.toLowerCase());
    expect(cell).toBeDefined();
    expect(cell!.flaps).toBe(2);
    expect([...cell!.prs].sort()).toEqual([11, 12]);
    expect(cell!.days.size).toBe(2);
    expect(cell!.failures).toBe(4); // PR11, PR12, PR13/14 heads' failures in window
    expect(cell!.examples.length).toBeGreaterThan(0);
  });

  it('rejects malformed JSON and off-contract rows of the read types, skips other types', () => {
    const fold = foldCheckFlapRows(journal([
      'not json',
      '[]',
      obs(REPO, 11, SHA_A, 'failure', NOW_MS - DAY_MS),
      // off-contract check_observed rows:
      obs(REPO, 11, 'not-a-sha!', 'failure', NOW_MS - DAY_MS), // bad head_sha
      obs(REPO, 11, SHA_A, 'bogus', NOW_MS - DAY_MS), // bad conclusion
      obs('no-slash-repo', 11, SHA_A, 'failure', NOW_MS - DAY_MS), // bad repo
      obs(REPO, 0, SHA_A, 'failure', NOW_MS - DAY_MS), // bad pr
      obs(REPO, 11, SHA_A, 'failure', NOW_MS - DAY_MS, { required: 'yes' }), // bad required
      // off-contract checks_passed: missing head_sha
      JSON.stringify({ repo: REPO, pr: 11, type: 'checks_passed', at: iso(NOW_MS - DAY_MS) }),
      // a queued row with garbage fields is not this fold's contract — skipped, not invalid
      JSON.stringify({ repo: '!!!', pr: -5, type: 'queued', at: 'garbage' }),
      // contract rows outside the window
      obs(REPO, 20, SHA_B, 'failure', NOW_MS - CHECK_FLAP_WINDOW_MS - DAY_MS),
      obs(REPO, 20, SHA_B, 'success', NOW_MS + 2 * HOUR_MS), // past skew
    ]), { nowMs: NOW_MS });
    // invalid: 'not json', '[]', 5 bad check_observed, 1 bad checks_passed = 8
    expect(fold.invalidRows).toBe(8);
    // in-window rows: the one good failure + 2 outside-window = rows counts only in-window
    expect(fold.rows).toBe(1);
    expect(fold.outsideWindow).toBe(2);
    expect(fold.cells.size).toBe(0); // a lone failure never flaps
  });

  it('dedupes exact-duplicate receipts — a repeated row cannot invent a flap', () => {
    const dup = obs(REPO, 11, SHA_A, 'failure', NOW_MS - DAY_MS);
    const fold = foldCheckFlapRows(journal([
      dup, dup, dup,
      obs(REPO, 11, SHA_A, 'success', NOW_MS - DAY_MS + HOUR_MS),
    ]), { nowMs: NOW_MS });
    const cell = fold.cells.get(REPO.toLowerCase());
    expect(cell!.flaps).toBe(1); // one flap, not three
    expect(cell!.failures).toBe(1);
  });

  it('attributes flaps per repository — another repo\'s rows never join the target', () => {
    const fold = foldCheckFlapRows(journal([
      ...recurringLines().map((l) => l.replaceAll(REPO, OTHER_REPO)),
      obs(REPO, 11, SHA_A, 'failure', NOW_MS - DAY_MS),
      obs(REPO, 11, SHA_A, 'success', NOW_MS - DAY_MS + HOUR_MS),
    ]), { nowMs: NOW_MS });
    const otherCell = fold.cells.get(OTHER_REPO.toLowerCase());
    const repoCell = fold.cells.get(REPO.toLowerCase());
    expect(otherCell!.flaps).toBe(3);
    expect(repoCell!.flaps).toBe(1);
    expect(repoCell!.prs.size).toBe(1);
  });
});

describe('checkFlapRecurring', () => {
  it('applies the flaps/PRs/days bars independently', () => {
    const base = { repo: REPO, repoKey: REPO.toLowerCase(), flaps: 0, prs: new Set<number>(), days: new Set<string>(), examples: [], failures: 0, observations: 0, firstMs: null, lastMs: null };
    expect(checkFlapRecurring({ ...base, flaps: CHECK_FLAP_MIN_FLAPS - 1, prs: new Set([1, 2]), days: new Set(['2026-11-22', '2026-11-23']) })).toBe(false);
    expect(checkFlapRecurring({ ...base, flaps: CHECK_FLAP_MIN_FLAPS, prs: new Set([1]), days: new Set(['2026-11-22', '2026-11-23']) })).toBe(false);
    expect(checkFlapRecurring({ ...base, flaps: CHECK_FLAP_MIN_FLAPS, prs: new Set([1, 2]), days: new Set(['2026-11-23']) })).toBe(false);
    expect(checkFlapRecurring({ ...base, flaps: CHECK_FLAP_MIN_FLAPS, prs: new Set([1, 2]), days: new Set(['2026-11-22', '2026-11-23']) })).toBe(true);
  });
});

describe('checkFlapBacklogItems', () => {
  it('emits nothing for a missing journal or a non-repo target', async () => {
    expect(await checkFlapBacklogItems({ repo: REPO, now: NOW })).toEqual([]);
    writeJournal(journal(recurringLines()));
    expect(await checkFlapBacklogItems({ repo: '', now: NOW })).toEqual([]);
    expect(await checkFlapBacklogItems({ repo: 'not a repo', now: NOW })).toEqual([]);
    // A repo the ledger never names emits nothing.
    expect(await checkFlapBacklogItems({ repo: OTHER_REPO, now: NOW })).toEqual([]);
  });

  it('emits nothing below the recurring bars', async () => {
    // Three flaps but all on ONE PR — not recurring across pull requests.
    writeJournal(journal([
      obs(REPO, 11, SHA_A, 'failure', NOW_MS - 5 * DAY_MS),
      obs(REPO, 11, SHA_A, 'success', NOW_MS - 5 * DAY_MS + HOUR_MS),
      obs(REPO, 11, SHA_B, 'failure', NOW_MS - 3 * DAY_MS),
      obs(REPO, 11, SHA_B, 'success', NOW_MS - 3 * DAY_MS + HOUR_MS),
      obs(REPO, 11, SHA_C, 'failure', NOW_MS - DAY_MS),
      obs(REPO, 11, SHA_C, 'success', NOW_MS - DAY_MS + HOUR_MS),
    ]));
    expect(await checkFlapBacklogItems({ repo: REPO, now: NOW })).toEqual([]);
  });

  it('emits one item at the recurring bars with the recorded evidence', async () => {
    writeJournal(journal(recurringLines()));
    const items = await checkFlapBacklogItems({ repo: REPO, now: NOW });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item).toMatchObject({ area: 'check-flap', priority: 3, repo: REPO });
    expect(item.id).toMatch(/^check-flap-[0-9a-f]{16}$/);
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.prompt).toContain('3 same-head recovery(s)');
    expect(item.prompt).toContain('3 distinct pull request(s)');
    expect(item.prompt).toContain('merge-events.jsonl');
    expect(item.prompt).toContain('ci-flakes.ts');
    expect(item.prompt).toContain('no-change');
  });

  it('states a truncated tail as a recorded floor', async () => {
    writeJournal(journal(recurringLines()));
    const items = await checkFlapBacklogItems({
      repo: REPO, now: NOW,
      readTail: async () => ({ state: 'read', text: journal(recurringLines()), truncated: true }),
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('bounded tail');
    expect(items[0]!.prompt).toContain('lower bound');
  });

  it('appends check-flap items through discovery and dedupes on refresh', async () => {
    // discoverBacklog anchors the window on the real clock, so these rows
    // are stamped relative to Date.now() rather than the fixed NOW_MS.
    const realNow = Date.now();
    const at = (d: number, h = 0): number => realNow - d * DAY_MS + h * HOUR_MS;
    writeJournal(journal([
      obs(REPO, 11, SHA_A, 'failure', at(5)),
      obs(REPO, 11, SHA_A, 'success', at(5, 2)),
      obs(REPO, 12, SHA_B, 'failure', at(3)),
      passed(REPO, 12, SHA_B, at(3, 1)),
      obs(REPO, 13, SHA_C, 'failure', at(1)),
      obs(REPO, 13, SHA_C, 'success', at(1, 1)),
    ]));
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog(REPO, { gh: greenGh });
    const mine = first.items.filter((i) => i.id.startsWith('check-flap-'));
    expect(mine).toHaveLength(1);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(mine)).toBe(1);
    const second = await discoverBacklog(REPO, { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('check-flap-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('check-flap-'))).toHaveLength(1);
  });
});
