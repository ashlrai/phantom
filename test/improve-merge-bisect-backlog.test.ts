import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { etStamp, gateTimeRow, redMasterRow } from '../src/core/fleet/merge-bisect.js';
import {
  foldGateTimeRows,
  foldRedMasterRows,
  gateRegression,
  MERGE_BISECT_BACKLOG_MAX_ITEMS,
  MERGE_BISECT_GATE_REGRESSION_FLOOR_SECONDS,
  MERGE_BISECT_GATE_SLOW_SECONDS,
  MERGE_BISECT_OPEN_GRACE_MS,
  MERGE_BISECT_TAIL_BYTES,
  MERGE_BISECT_WINDOW_DAYS,
  mergeBisectBacklogItems,
  parseGateTimesText,
  parseMergeBisectEtStamp,
  parseRedMasterText,
  readRedMasterBreakageIndex,
  redMasterBreakageKeys,
  redMasterFollowUpFixCounts,
  type GateTimeRow,
  type RedMasterRow,
} from '../src/core/improve/merge-bisect-backlog.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

let home: string;
let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
beforeEach(() => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
  delete process.env.ASHLR_HOME;
  delete process.env.ASHLR_RUNS_DIR;
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'improve-mbisect-')));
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
const SHA = 'a'.repeat(40);

/** Journal lines through the writers' own row functions — contract-faithful by construction. */
const gateLine = (atMs: number, pr: number, seconds: number): string => gateTimeRow({ atMs, pr, seconds }).trim();
const redLine = (detectedMs: number, over: {
  culpritSha?: string | null; culpritPr?: number | null; fixPr?: number | null; fixedMs?: number | null;
} = {}): string => redMasterRow({
  detectedMs,
  culpritSha: over.culpritSha === undefined ? SHA : over.culpritSha,
  culpritPr: over.culpritPr === undefined ? 100 : over.culpritPr,
  fixPr: over.fixPr === undefined ? null : over.fixPr,
  fixedMs: over.fixedMs === undefined ? null : over.fixedMs,
}).trim();

const journal = (lines: string[]): string => lines.join('\n') + '\n';

/** Write both journals inside the temp runs dir; either may be omitted. */
const writeJournals = (opts: { gate?: string[] | string; red?: string[] | string } = {}): void => {
  const dir = path.join(home, '.ashlr-runs', 'metrics');
  fs.mkdirSync(dir, { recursive: true });
  if (opts.gate !== undefined) {
    fs.writeFileSync(path.join(dir, 'gate-times.jsonl'), Array.isArray(opts.gate) ? journal(opts.gate) : opts.gate);
  }
  if (opts.red !== undefined) {
    fs.writeFileSync(path.join(dir, 'red-master.jsonl'), Array.isArray(opts.red) ? journal(opts.red) : opts.red);
  }
};

const toGateRows = (lines: string[]): GateTimeRow[] => parseGateTimesText(journal(lines)).rows;
const toRedRows = (lines: string[]): RedMasterRow[] => parseRedMasterText(journal(lines)).rows;

describe('parseMergeBisectEtStamp', () => {
  it('converts the writer\'s EST and EDT stamps through their named offsets', () => {
    // November is EST (UTC-5): wall 01:36 -> 06:36 UTC.
    expect(parseMergeBisectEtStamp('2026-11-16 01:36:00 EST')).toBe(Date.UTC(2026, 10, 16, 6, 36, 0));
    // July is EDT (UTC-4): wall 01:36 -> 05:36 UTC.
    expect(parseMergeBisectEtStamp('2026-07-16 01:36:00 EDT')).toBe(Date.UTC(2026, 6, 16, 5, 36, 0));
    // Round-trips the writer's own output.
    const ms = Date.UTC(2026, 10, 16, 6, 36, 0);
    expect(parseMergeBisectEtStamp(etStamp(ms))).toBe(ms);
  });

  it('rejects non-writer spellings and impossible dates', () => {
    for (const bad of [
      'not a stamp', '2026-11-16T01:36:00Z', '2026-11-16 01:36:00', '2026-11-16 01:36:00 PST',
      '2026-11-16 01:36:00 est', '2026-13-16 01:36:00 EST', '2026-02-30 01:36:00 EST',
      '2026-11-16 25:36:00 EST', '', 42, null, undefined,
    ]) {
      expect(parseMergeBisectEtStamp(bad)).toBeNull();
    }
  });
});

describe('parseGateTimesText', () => {
  it('keeps contract rows and counts malformed or off-contract lines', () => {
    const atMs = NOW_MS - DAY_MS;
    const { rows, invalidRows } = parseGateTimesText(journal([
      'not json',
      gateLine(atMs, 6259, 51.04),
      // off-contract rows:
      '{"et":"2026-11-22 07:00:00 EST","pr":1}',
      '{"et":"2026-11-22 07:00:00 EST","pr":1,"seconds":"x"}',
      '{"et":"2026-11-22 07:00:00 EST","pr":-1,"seconds":5}',
      '{"et":"2026-11-22 07:00:00 EST","pr":1.5,"seconds":5}',
      '{"et":"2026-11-22 07:00:00 PST","pr":1,"seconds":5}',
      '{"et":"2026-13-22 07:00:00 EST","pr":1,"seconds":5}',
      '{"pr":1,"seconds":5}',
      '[]',
      '42',
    ]));
    expect(rows).toHaveLength(1);
    expect(invalidRows).toBe(10);
    expect(rows[0]).toMatchObject({ pr: 6259, seconds: 51 });
    expect(rows[0]!.atMs).toBe(atMs);
  });
});

describe('parseRedMasterText', () => {
  it('keeps resolved and unresolved contract rows', () => {
    const detected = NOW_MS - 2 * DAY_MS;
    const { rows, invalidRows } = parseRedMasterText(journal([
      redLine(detected, { fixPr: 200, fixedMs: detected + 2 * HOUR_MS }),
      redLine(detected - HOUR_MS, { culpritPr: 101, culpritSha: 'b'.repeat(40) }),
      // a fix recorded without culprit attribution is still contract:
      redLine(detected - 2 * HOUR_MS, { culpritSha: null, culpritPr: null, fixPr: 201, fixedMs: detected - HOUR_MS }),
    ]));
    expect(invalidRows).toBe(0);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({ culpritPr: 100, fixPr: 200, fixedMs: detected + 2 * HOUR_MS });
    expect(rows[0]!.minutesToFix).toBeCloseTo(120);
    expect(rows[1]).toMatchObject({ fixedMs: null, minutesToFix: null, fixPr: null });
    expect(rows[2]).toMatchObject({ culpritSha: null, culpritPr: null });
  });

  it('rejects rows that split the writer\'s fix-field invariant or carry off-contract fields', () => {
    const detected = NOW_MS - DAY_MS;
    const { rows, invalidRows } = parseRedMasterText(journal([
      'not json',
      // fixed_et set but minutes_to_fix null — the writer never splits them:
      `{"detected_et":${JSON.stringify(etStamp(detected))},"culprit_sha":null,"culprit_pr":null,"fix_pr":null,"fixed_et":${JSON.stringify(etStamp(detected + HOUR_MS))},"minutes_to_fix":null}`,
      // minutes_to_fix set but fixed_et null:
      `{"detected_et":${JSON.stringify(etStamp(detected))},"culprit_sha":null,"culprit_pr":null,"fix_pr":null,"fixed_et":null,"minutes_to_fix":30}`,
      // bad detected stamp:
      `{"detected_et":"garbage","culprit_sha":null,"culprit_pr":null,"fix_pr":null,"fixed_et":null,"minutes_to_fix":null}`,
      // bad sha shape:
      `{"detected_et":${JSON.stringify(etStamp(detected))},"culprit_sha":"not-a-sha!","culprit_pr":null,"fix_pr":null,"fixed_et":null,"minutes_to_fix":null}`,
      // non-integer culprit pr:
      `{"detected_et":${JSON.stringify(etStamp(detected))},"culprit_sha":null,"culprit_pr":1.5,"fix_pr":null,"fixed_et":null,"minutes_to_fix":null}`,
      // negative fix span:
      `{"detected_et":${JSON.stringify(etStamp(detected))},"culprit_sha":null,"culprit_pr":null,"fix_pr":1,"fixed_et":${JSON.stringify(etStamp(detected + HOUR_MS))},"minutes_to_fix":-5}`,
      // missing minutes_to_fix key entirely:
      `{"detected_et":${JSON.stringify(etStamp(detected))},"culprit_sha":null,"culprit_pr":null,"fix_pr":null,"fixed_et":null}`,
    ]));
    expect(rows).toHaveLength(0);
    expect(invalidRows).toBe(8);
  });
});

describe('redMasterBreakageKeys', () => {
  it('resolves every contract-valid culprit PR under both hub repository labels', () => {
    const detected = NOW_MS - 2 * DAY_MS;
    const keys = redMasterBreakageKeys(journal([
      // Resolved incident — the merge still broke main, so the culprit keys.
      redLine(detected, { culpritPr: 100, fixPr: 200, fixedMs: detected + 2 * HOUR_MS }),
      // Unresolved incident — same breakage evidence, fix still in flight.
      redLine(detected - HOUR_MS, { culpritPr: 101, culpritSha: 'b'.repeat(40) }),
      // Unattributed incident contributes nothing.
      redLine(detected - 2 * HOUR_MS, { culpritSha: null, culpritPr: null, fixPr: 201, fixedMs: detected - HOUR_MS }),
      // Off-contract lines never mint keys.
      'not json',
      `{"detected_et":"garbage","culprit_sha":null,"culprit_pr":77,"fix_pr":null,"fixed_et":null,"minutes_to_fix":null}`,
    ]));
    expect([...keys].sort()).toEqual([
      'ashlrai/ashlr-hub#100', 'ashlrai/ashlr-hub#101',
      'ashlrai/phantom#100', 'ashlrai/phantom#101',
    ]);
  });

  it('returns an empty set for missing evidence shapes', () => {
    expect(redMasterBreakageKeys('').size).toBe(0);
    expect(redMasterBreakageKeys('not json\n').size).toBe(0);
    // A journal with rows but no culprit attribution yields no keys.
    const detected = NOW_MS - DAY_MS;
    expect(redMasterBreakageKeys(journal([
      redLine(detected, { culpritSha: null, culpritPr: null }),
    ])).size).toBe(0);
  });
});

describe('readRedMasterBreakageIndex', () => {
  const journalPath = (): string => path.join(home, '.ashlr-runs', 'metrics', 'red-master.jsonl');

  it('reports missing for an absent journal and unreadable for a non-file path', () => {
    expect(readRedMasterBreakageIndex(journalPath())).toEqual({ state: 'missing', byPr: new Map() });
    // A directory at the journal path exists but cannot be read as a file.
    fs.mkdirSync(journalPath(), { recursive: true });
    const idx = readRedMasterBreakageIndex(journalPath());
    expect(idx.state).toBe('unreadable');
    expect(idx.byPr.size).toBe(0);
  });

  it('maps each contract culprit to its commit under both hub labels, newest row winning', () => {
    const detected = NOW_MS - 2 * DAY_MS;
    writeJournals({
      red: [
        // Resolved incident — the merge still broke main, so the culprit keys.
        redLine(detected, { culpritPr: 100, culpritSha: 'b'.repeat(40), fixPr: 200, fixedMs: detected + HOUR_MS }),
        // A later row for the same PR re-attributes the culprit commit.
        redLine(detected - HOUR_MS, { culpritPr: 100, culpritSha: 'c'.repeat(40) }),
        // A culprit PR without an exact 40-hex sha is absent evidence —
        // the outcome ledger's observed-event contract needs the commit,
        // so the row never mints a key here (redMasterBreakageKeys still
        // counts the breakage set-wide).
        redLine(detected - 2 * HOUR_MS, { culpritPr: 101, culpritSha: 'abc123' }),
        // No culprit PR: nothing to join.
        redLine(detected - 3 * HOUR_MS, { culpritSha: null, culpritPr: null }),
      ],
    });
    const idx = readRedMasterBreakageIndex(journalPath());
    expect(idx.state).toBe('read');
    expect(idx.byPr.get('ashlrai/phantom#100')).toBe('c'.repeat(40));
    expect(idx.byPr.get('ashlrai/ashlr-hub#100')).toBe('c'.repeat(40));
    expect(idx.byPr.has('ashlrai/phantom#101')).toBe(false);
    expect(idx.byPr.has('ashlrai/ashlr-hub#101')).toBe(false);
    expect(idx.byPr.size).toBe(2);
  });

  it('reads only the bounded tail — culprits beyond it are absent evidence', () => {
    // 50 sequential incidents; a small maxBytes keeps only the newest rows.
    const lines = Array.from({ length: 50 }, (_, i) =>
      redLine(NOW_MS - i * HOUR_MS, { culpritPr: 200 + i, culpritSha: String(i).padStart(40, '0') }));
    writeJournals({ red: lines });
    const idx = readRedMasterBreakageIndex(journalPath(), 600);
    expect(idx.state).toBe('read');
    expect(idx.byPr.has('ashlrai/phantom#200')).toBe(false);
    expect(idx.byPr.get('ashlrai/phantom#249')).toBe(String(49).padStart(40, '0'));
    expect(idx.byPr.get('ashlrai/ashlr-hub#249')).toBe(String(49).padStart(40, '0'));
  });
});

describe('redMasterFollowUpFixCounts', () => {
  it('counts each resolved incident once per culprit PR under both hub labels', () => {
    const detected = NOW_MS - 3 * DAY_MS;
    const counts = redMasterFollowUpFixCounts(journal([
      // Two resolved incidents naming PR 100 — two recorded fixes.
      redLine(detected, { culpritPr: 100, fixPr: 200, fixedMs: detected + HOUR_MS }),
      redLine(detected - DAY_MS, { culpritPr: 100, fixPr: 201, fixedMs: detected - DAY_MS + 2 * HOUR_MS }),
      // One resolved incident naming PR 101.
      redLine(detected - 2 * DAY_MS, { culpritPr: 101, fixPr: 202, fixedMs: detected - DAY_MS }),
      // Unresolved incident — breakage evidence, not a recorded fix.
      redLine(detected - 3 * DAY_MS, { culpritPr: 102 }),
      // Resolved but unattributed — no culprit to credit.
      redLine(detected - 4 * DAY_MS, { culpritSha: null, culpritPr: null, fixPr: 203, fixedMs: detected - 3 * DAY_MS }),
      // Off-contract lines never count.
      'not json',
    ]));
    expect(counts.get('ashlrai/phantom#100')).toBe(2);
    expect(counts.get('ashlrai/ashlr-hub#100')).toBe(2);
    expect(counts.get('ashlrai/phantom#101')).toBe(1);
    expect(counts.get('ashlrai/ashlr-hub#101')).toBe(1);
    expect(counts.has('ashlrai/phantom#102')).toBe(false);
    expect(counts.size).toBe(4);
  });

  it('keeps the last row per incident — a re-recorded fix never double-counts and an unresolved last row retracts', () => {
    const detected = NOW_MS - 2 * DAY_MS;
    const counts = redMasterFollowUpFixCounts(journal([
      // Same incident detected unresolved, then resolved — one fix, once.
      redLine(detected, { culpritPr: 100 }),
      redLine(detected, { culpritPr: 100, fixPr: 200, fixedMs: detected + HOUR_MS }),
      // Same incident resolved twice under the same key — still one.
      redLine(detected - DAY_MS, { culpritPr: 101, fixPr: 201, fixedMs: detected - DAY_MS + HOUR_MS }),
      redLine(detected - DAY_MS, { culpritPr: 101, fixPr: 202, fixedMs: detected - DAY_MS + 2 * HOUR_MS }),
      // Resolved then a later unresolved row for the same key — retracted.
      redLine(detected - 2 * DAY_MS, { culpritPr: 102, fixPr: 203, fixedMs: detected - DAY_MS }),
      redLine(detected - 2 * DAY_MS, { culpritPr: 102 }),
    ]));
    expect(counts.get('ashlrai/phantom#100')).toBe(1);
    expect(counts.get('ashlrai/phantom#101')).toBe(1);
    expect(counts.has('ashlrai/phantom#102')).toBe(false);
    expect(counts.size).toBe(4);
  });

  it('returns an empty map for missing or off-contract evidence', () => {
    expect(redMasterFollowUpFixCounts('').size).toBe(0);
    expect(redMasterFollowUpFixCounts('not json\n').size).toBe(0);
    const detected = NOW_MS - DAY_MS;
    expect(redMasterFollowUpFixCounts(journal([
      redLine(detected, { culpritPr: 100 }),
    ])).size).toBe(0);
  });
});

describe('foldRedMasterRows', () => {
  it('groups rows into incidents with the last row per key standing', () => {
    const detected = NOW_MS - 3 * DAY_MS;
    const cell = foldRedMasterRows(toRedRows([
      // Same incident detected, then a later fix row under the same key resolves it.
      redLine(detected, { culpritPr: 100 }),
      redLine(detected, { culpritPr: 100, fixPr: 200, fixedMs: detected + HOUR_MS }),
      // A different detection is a different incident even for the same culprit.
      redLine(detected - DAY_MS, { culpritPr: 100 }),
      // Unattributed incident.
      redLine(detected - 2 * DAY_MS, { culpritSha: null, culpritPr: null }),
    ]), { nowMs: NOW_MS });
    expect(cell.incidents).toBe(3);
    expect(cell.resolved).toBe(1);
    expect(cell.open).toHaveLength(2);
    expect(cell.fixMinutes).toEqual([60]);
    expect(cell.culpritPrs).toEqual([100]);
    expect(cell.fixPrs).toEqual([200]);
  });

  it('counts an incident open only past the grace window with no recorded fix', () => {
    const cell = foldRedMasterRows(toRedRows([
      // Fresh detection, no fix yet — a fix in flight, not a stale one.
      redLine(NOW_MS - HOUR_MS, { culpritPr: 101 }),
      // Past grace, still no fix.
      redLine(NOW_MS - MERGE_BISECT_OPEN_GRACE_MS - HOUR_MS, { culpritPr: 102 }),
      // Exactly at the grace bound counts as open (detectedMs <= openBeforeMs).
      redLine(NOW_MS - MERGE_BISECT_OPEN_GRACE_MS, { culpritPr: 103 }),
      // Past grace but resolved — not open.
      redLine(NOW_MS - 2 * DAY_MS, { culpritPr: 104, fixPr: 300, fixedMs: NOW_MS - DAY_MS }),
    ]), { nowMs: NOW_MS });
    expect(cell.incidents).toBe(4);
    expect(cell.open.map((i) => i.culpritPr).sort()).toEqual([102, 103]);
    expect(cell.resolved).toBe(1);
  });

  it('windows on detected_et and drops future-dated evidence', () => {
    const cell = foldRedMasterRows(toRedRows([
      redLine(NOW_MS - (MERGE_BISECT_WINDOW_DAYS + 1) * DAY_MS, { culpritPr: 1, fixPr: 2, fixedMs: NOW_MS - 30 * DAY_MS }),
      redLine(NOW_MS - 5 * DAY_MS, { culpritPr: 3, fixPr: 4, fixedMs: NOW_MS - 4 * DAY_MS }),
      redLine(NOW_MS + HOUR_MS, { culpritPr: 5 }), // beyond skew: excluded
      redLine(NOW_MS + 2 * HOUR_MS, { culpritPr: 6 }), // beyond skew: excluded
    ]), { nowMs: NOW_MS });
    expect(cell.incidents).toBe(1);
    expect(cell.resolved).toBe(1);
  });
});

describe('foldGateTimeRows + gateRegression', () => {
  const gateAt = (daysAgo: number, hourOffset = 0): number => NOW_MS - daysAgo * DAY_MS + hourOffset * HOUR_MS;

  it('folds percentiles, slow counts and distinct days', () => {
    const cell = foldGateTimeRows(toGateRows([
      gateLine(gateAt(20), 1, 300), gateLine(gateAt(20, 2), 2, 600), gateLine(gateAt(10), 3, 1200),
      gateLine(gateAt(2), 4, MERGE_BISECT_GATE_SLOW_SECONDS + 1),
      gateLine(gateAt(1), 4, MERGE_BISECT_GATE_SLOW_SECONDS + 100), // same PR, second slow gate
      gateLine(gateAt(1, 3), 5, 700),
    ]), { nowMs: NOW_MS });
    expect(cell.samples).toBe(6);
    expect(cell.days).toBe(4);
    expect(cell.p50Seconds).toBe(700);
    expect(cell.maxSeconds).toBe(MERGE_BISECT_GATE_SLOW_SECONDS + 100);
    expect(cell.slowCount).toBe(2);
    expect(cell.slowPrs).toEqual([4]);
    expect(cell.firstSeen).not.toBeNull();
    expect(cell.lastSeen).not.toBeNull();
  });

  it('claims a regression only on enough samples, a doubled p95 and the floor', () => {
    // Early half (days 16-29 ago): five 10-minute gates. Late half (days 1-14 ago): five 40-minute gates.
    const early = [16, 18, 20, 22, 24].map((d) => gateLine(gateAt(d), 10 + d, 600));
    const late = [2, 4, 6, 8, 10].map((d) => gateLine(gateAt(d), 30 + d, 2400));
    const regressed = foldGateTimeRows(toGateRows([...early, ...late]), { nowMs: NOW_MS });
    expect(gateRegression(regressed)).toBe(true);
    expect(regressed.earlyP95Seconds).toBe(600);
    expect(regressed.lateP95Seconds).toBe(2400);

    // Same shape but under the floor: 300s -> 700s doubles yet stays under 900s.
    const tiny = foldGateTimeRows(toGateRows([
      ...[16, 18, 20, 22, 24].map((d) => gateLine(gateAt(d), 50 + d, 300)),
      ...[2, 4, 6, 8, 10].map((d) => gateLine(gateAt(d), 60 + d, 700)),
    ]), { nowMs: NOW_MS });
    expect(gateRegression(tiny)).toBe(false);
    expect(tiny.lateP95Seconds).toBeLessThan(MERGE_BISECT_GATE_REGRESSION_FLOOR_SECONDS);

    // Doubled but thin late half: four samples cannot claim a regression.
    const thin = foldGateTimeRows(toGateRows([
      ...early,
      ...[2, 4, 6, 8].map((d) => gateLine(gateAt(d), 70 + d, 2400)),
    ]), { nowMs: NOW_MS });
    expect(gateRegression(thin)).toBe(false);

    // Flat latency: no regression.
    const flat = foldGateTimeRows(toGateRows([
      ...[16, 18, 20, 22, 24].map((d) => gateLine(gateAt(d), 80 + d, 900)),
      ...[2, 4, 6, 8, 10].map((d) => gateLine(gateAt(d), 90 + d, 950)),
    ]), { nowMs: NOW_MS });
    expect(gateRegression(flat)).toBe(false);
  });
});

describe('mergeBisectBacklogItems', () => {
  it('emits nothing for a missing journal pair or a non-fleet repository', async () => {
    expect(await mergeBisectBacklogItems({ repo: REPO, now: NOW })).toEqual([]);
    writeJournals({
      red: [redLine(NOW_MS - 2 * DAY_MS, { culpritPr: 1 })],
      gate: [gateLine(NOW_MS - DAY_MS, 1, 5000)],
    });
    expect(await mergeBisectBacklogItems({ repo: OTHER_REPO, now: NOW })).toEqual([]);
    expect(await mergeBisectBacklogItems({ repo: '', now: NOW })).toEqual([]);
    // The fleet repo by bare name also counts (last path segment).
    const bare = await mergeBisectBacklogItems({ repo: 'phantom', now: NOW });
    expect(bare.length).toBeGreaterThan(0);
  });

  it('emits an open-incident item for unresolved rows past the grace window', async () => {
    writeJournals({
      red: [
        redLine(NOW_MS - 2 * DAY_MS, { culpritPr: 42, culpritSha: 'c'.repeat(40) }),
        redLine(NOW_MS - HOUR_MS, { culpritPr: 43 }), // fresh: fix in flight
      ],
    });
    const items = await mergeBisectBacklogItems({ repo: REPO, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ area: 'red-master', priority: 1 });
    expect(items[0]!.id).toMatch(/^merge-bisect-redmaster-open-[0-9a-f]{16}$/);
    expect(items[0]!.prompt).toContain('culprit PR #42');
    expect(items[0]!.prompt).toContain('no fix_pr or fixed_et recorded');
    expect(items[0]!.prompt).not.toContain('#43');
    expect(items[0]!.repo).toBe(REPO);
  });

  it('emits a recurring item only at the incidents-and-days bars', async () => {
    // Three incidents on ONE day: not recurring.
    writeJournals({
      red: [
        redLine(NOW_MS - 2 * DAY_MS, { culpritPr: 1, fixPr: 10, fixedMs: NOW_MS - DAY_MS }),
        redLine(NOW_MS - 2 * DAY_MS + HOUR_MS, { culpritPr: 2, fixPr: 11, fixedMs: NOW_MS - DAY_MS }),
        redLine(NOW_MS - 2 * DAY_MS + 2 * HOUR_MS, { culpritPr: 3, fixPr: 12, fixedMs: NOW_MS - DAY_MS }),
      ],
    });
    expect(await mergeBisectBacklogItems({ repo: REPO, now: NOW })).toEqual([]);

    // Three incidents across two days, all resolved: recurring.
    writeJournals({
      red: [
        redLine(NOW_MS - 5 * DAY_MS, { culpritPr: 1, fixPr: 10, fixedMs: NOW_MS - 4 * DAY_MS }),
        redLine(NOW_MS - 3 * DAY_MS, { culpritPr: 2, fixPr: 11, fixedMs: NOW_MS - 2 * DAY_MS }),
        redLine(NOW_MS - DAY_MS, { culpritPr: 3, fixPr: 12, fixedMs: NOW_MS - HOUR_MS }),
      ],
    });
    const items = await mergeBisectBacklogItems({ repo: REPO, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ area: 'red-master', priority: 2 });
    expect(items[0]!.id).toMatch(/^merge-bisect-redmaster-recurring-[0-9a-f]{16}$/);
    expect(items[0]!.prompt).toContain('3 distinct red-master incident(s)');
    expect(items[0]!.prompt).toContain('Culprit PRs recorded: 1, 2, 3');
  });

  it('emits slow-gate and regression items independently', async () => {
    const slow = [1, 2, 3].map((d) => gateLine(NOW_MS - d * DAY_MS, d, MERGE_BISECT_GATE_SLOW_SECONDS + 60));
    writeJournals({ gate: slow });
    let items = await mergeBisectBacklogItems({ repo: REPO, now: NOW });
    expect(items.map((i) => i.id)).toEqual([
      expect.stringMatching(/^merge-bisect-gate-slow-[0-9a-f]{16}$/),
    ]);
    expect(items[0]).toMatchObject({ area: 'merge-gate', priority: 3 });

    // Regression shape without slow gates: early 10m x5, late 40m x5.
    const early = [16, 18, 20, 22, 24].map((d) => gateLine(NOW_MS - d * DAY_MS, 40 + d, 600));
    const late = [2, 4, 6, 8, 10].map((d) => gateLine(NOW_MS - d * DAY_MS, 50 + d, 2400));
    writeJournals({ gate: [...early, ...late] });
    items = await mergeBisectBacklogItems({ repo: REPO, now: NOW });
    expect(items.map((i) => i.id)).toEqual([
      expect.stringMatching(/^merge-bisect-gate-regression-[0-9a-f]{16}$/),
    ]);
    expect(items[0]!.prompt).toContain('more than doubled');
  });

  it('folds whichever journal exists and states truncation as a recorded floor', async () => {
    // Only the red-master journal exists.
    writeJournals({ red: [redLine(NOW_MS - 2 * DAY_MS, { culpritPr: 7 })] });
    const items = await mergeBisectBacklogItems({ repo: REPO, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toMatch(/^merge-bisect-redmaster-open-/);

    // Invalid lines mark the fold a lower bound.
    writeJournals({
      red: [redLine(NOW_MS - 2 * DAY_MS, { culpritPr: 7 }), 'not json'],
    });
    const floored = await mergeBisectBacklogItems({ repo: REPO, now: NOW });
    expect(floored[0]!.prompt).toContain('recorded floor');
  });

  it('derives stable ids so a refresh re-derives the same items and honors the limit', async () => {
    writeJournals({
      red: [
        redLine(NOW_MS - 5 * DAY_MS, { culpritPr: 1, fixPr: 10, fixedMs: NOW_MS - 4 * DAY_MS }),
        redLine(NOW_MS - 3 * DAY_MS, { culpritPr: 2 }),
        redLine(NOW_MS - DAY_MS, { culpritPr: 3, fixPr: 12, fixedMs: NOW_MS - HOUR_MS }),
      ],
      gate: [1, 2, 3].map((d) => gateLine(NOW_MS - d * DAY_MS, d, MERGE_BISECT_GATE_SLOW_SECONDS + 60)),
    });
    const first = await mergeBisectBacklogItems({ repo: REPO, now: NOW });
    const second = await mergeBisectBacklogItems({ repo: REPO, now: NOW });
    expect(first.length).toBeGreaterThan(1);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(first.length).toBeLessThanOrEqual(MERGE_BISECT_BACKLOG_MAX_ITEMS);
    const limited = await mergeBisectBacklogItems({ repo: REPO, now: NOW, limit: 1 });
    expect(limited).toHaveLength(1);
    expect(first.every((i) => validBacklogItem(i) !== null)).toBe(true);
  });

  it('states a truncated tail as a recorded floor in the prompt', async () => {
    const file = path.join(home, '.ashlr-runs', 'metrics', 'red-master.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const row = redLine(NOW_MS - 2 * DAY_MS, { culpritPr: 9 });
    fs.writeFileSync(file, 'x'.repeat(MERGE_BISECT_TAIL_BYTES + 1024) + '\n' + row + '\n');
    const items = await mergeBisectBacklogItems({ repo: REPO, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('recorded floor');
  });

  it('appends merge-bisect items through discovery and dedupes on refresh', async () => {
    // discoverBacklog calls the feed with the real clock, so stamp rows
    // relative to now — inside the window and past the open grace.
    const now = Date.now();
    writeJournals({
      red: [redLine(now - 2 * DAY_MS, { culpritPr: 55 })],
      gate: [1, 2, 3].map((d) => gateLine(now - d * DAY_MS, 70 + d, MERGE_BISECT_GATE_SLOW_SECONDS + 30)),
    });
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog(REPO, { gh: greenGh });
    const mine = first.items.filter((i) => i.id.startsWith('merge-bisect-'));
    expect(mine.length).toBeGreaterThan(0);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(mine)).toBe(mine.length);
    const second = await discoverBacklog(REPO, { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('merge-bisect-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('merge-bisect-'))).toHaveLength(mine.length);
  });
});
