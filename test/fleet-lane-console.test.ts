/**
 * RQ-PHANTOM-ENG-CONSOLE — fleet.lanes.v1 engineering-console projection.
 *
 * Contract:
 *   - parseReadyTsv reads header-form, key=value and positional queue exports;
 *     rows that cannot name their pool are dropped, never guessed.
 *   - queue.v1.json is authoritative for live jobs; its READY counts are the
 *     queue-depth fallback when ready.tsv is absent.
 *   - jobs.jsonl merge transitions count per lane inside the trailing window;
 *     a `job` id with no `pool` resolves through the queue's job→pool map.
 *   - The budget ledger is the preferred credit source; the usage journal
 *     fills pools the ledger has never observed.
 *   - Every missing/corrupt input degrades only its own slice — the snapshot
 *     never throws, never fabricates zeros without evidence.
 *   - `phm fleet lanes [--json] --queue-dir <abs>` runs against the fixture
 *     and GET /api/fleet/lanes serves the same projection on loopback.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import * as http from 'node:http';

import {
  getFleetLaneSnapshot,
  launchQuotaSpent,
  parseJobsJsonl,
  parseQueueV1Document,
  parseReadyTsv,
  parseUsageJournals,
  type FleetLaneSnapshot,
} from '../src/core/fleet/lane-console.js';
import { cmdFleet, formatFleetLanes } from '../src/cli/fleet-entry.js';
import { makeCfg } from './helpers/h1-fixture.js';
import { readAuthHeaders, startServer } from './helpers/authenticated-web-server.js';

const FIXTURE_QUEUE = resolve('test/fixtures/fleet-lanes/queue');
const ANCHOR = new Date('2026-10-28T02:00:00Z');
const fixtureOptions = { queueDir: FIXTURE_QUEUE, usageLogPaths: [join(FIXTURE_QUEUE, 'usage-readings.jsonl')], now: () => ANCHOR } as const;

let scratch: string;
let openHandles: Array<{ close(): Promise<void> }>;

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'fleet-lanes-'));
  openHandles = [];
});

afterEach(async () => {
  for (const h of openHandles) {
    try { await h.close(); } catch { /* ignore */ }
  }
  vi.restoreAllMocks();
  await rm(scratch, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// parseReadyTsv
// ---------------------------------------------------------------------------

describe('parseReadyTsv', () => {
  it('reads the header-form fixture rows', () => {
    const text = [
      '# comment lines are skipped',
      'id\tstatus\tpool\ttier\trepo\tpriority\tat',
      'RQ-1\tREADY\tdevin\twork\tphantom\tP1\t2026-10-28T01:00:00Z',
      'RQ-2\tCLAIMED\tcodex-cmp\twork\tphantom\tP0\t2026-10-28T01:05:00Z',
      '',
    ].join('\n');
    const { rows, dropped } = parseReadyTsv(text);
    expect(dropped).toBe(0);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ id: 'RQ-1', status: 'READY', pool: 'devin', repo: 'phantom', at: '2026-10-28T01:00:00Z' });
    expect(rows[1]).toMatchObject({ id: 'RQ-2', status: 'CLAIMED', pool: 'codex-cmp' });
  });

  it('reads key=value rows and upcases status', () => {
    const { rows, dropped } = parseReadyTsv(
      'id=RQ-9\tpool=devin\tstatus=pr-open\trepo=phantom\tat=2026-10-28T01:30:00Z\n',
    );
    expect(dropped).toBe(0);
    expect(rows[0]).toMatchObject({ id: 'RQ-9', pool: 'devin', status: 'PR-OPEN' });
  });

  it('reads positional rows with and without a leading status', () => {
    const { rows, dropped } = parseReadyTsv(
      'READY\tRQ-1\tdevin\twork\tphantom\tP1 fix the thing\n' +
      'RQ-2\tcodex-cmp\twork\tphantom\tP2 another job\n',
    );
    expect(dropped).toBe(0);
    expect(rows[0]).toMatchObject({ id: 'RQ-1', status: 'READY', pool: 'devin' });
    // No status column → the row is a queue row by definition (READY).
    expect(rows[1]).toMatchObject({ id: 'RQ-2', status: 'READY', pool: 'codex-cmp' });
  });

  it('drops rows that cannot name a lane instead of guessing', () => {
    const { rows, dropped } = parseReadyTsv(
      'READY\tRQ-1\tdevin\n' +           // good
      'READY\tRQ-2\tnot a lane!\n' +     // pool fails LANE_ID
      'RQ-3\n' +                        // id only, no pool
      'garbage row with spaces\n',      // unsplittable junk
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.pool).toBe('devin');
    expect(dropped).toBe(3);
  });

  it('reads the dispatcherd job/repo/lane/tier/prompt dialect natively', () => {
    // The live dispatcher's ready.tsv order is job, repo, lane hint, tier,
    // prompt-path — not the generic export's id/pool/tier/repo/title. Repo
    // names must never surface as lanes.
    const { rows, dropped } = parseReadyTsv([
      'RQ-PHX-A\tphantom\tclaude\tmid\t/Users/x/prompts/a.md',
      'RQ-PHX-B\tweyv\tcodex-personal\twork\t/Users/x/prompts/b.md\t{"preferred_lane":"codex-personal"}',
      'RQ-PHX-C\tphantom\tclaude\tbet:frontier\tprompts/c.md',
    ].join('\n'));
    expect(dropped).toBe(0);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({ id: 'RQ-PHX-A', status: 'READY', pool: 'claude', tier: 'mid', repo: 'phantom' });
    expect(rows[1]).toMatchObject({ id: 'RQ-PHX-B', status: 'READY', pool: 'codex-personal', tier: 'work', repo: 'weyv' });
    expect(rows[1]!.title).toBe('/Users/x/prompts/b.md'); // requirements cell is not title text
    expect(rows[2]).toMatchObject({ id: 'RQ-PHX-C', status: 'READY', pool: 'claude', tier: 'bet:frontier', repo: 'phantom' });
    expect(rows.map(r => r.pool)).not.toContain('phantom');
    expect(rows.map(r => r.pool)).not.toContain('weyv');
  });

  it('reads both PARKED encodings of the dispatcher dialect', () => {
    const { rows, dropped } = parseReadyTsv([
      // Lane-column parked: job repo PARKED-<reason>.<lane> tier prompt.
      'RQ-PARK-A\tphantom\tPARKED-DEP.claude\twork\t/Users/x/prompts/a.md',
      'RQ-PARK-B\tphantom\tPARKED-BYHAND.codex-local\tmid\tprompts/b.md',
      // Status-first parked: PARKED-<reason>.<lane> job lane tier repo prompt [requirements].
      'PARKED-DEP.codex-personal\tRQ-PARK-C\tcodex-personal\twork\tphantom\t/Users/x/prompts/c.md\t{"needs":["git"]}',
      // Dotted spelling seen in older queue exports.
      'RQ-PARK-D\tphantom\tPARKED.devin\twork\t/fake/prompt',
    ].join('\n'));
    expect(dropped).toBe(0);
    expect(rows).toHaveLength(4);
    expect(rows[0]).toMatchObject({ id: 'RQ-PARK-A', status: 'PARKED-DEP.CLAUDE', pool: 'claude', tier: 'work', repo: 'phantom' });
    expect(rows[1]).toMatchObject({ id: 'RQ-PARK-B', status: 'PARKED-BYHAND.CODEX-LOCAL', pool: 'codex-local', tier: 'mid' });
    expect(rows[2]).toMatchObject({ id: 'RQ-PARK-C', status: 'PARKED-DEP.CODEX-PERSONAL', pool: 'codex-personal', tier: 'work', repo: 'phantom' });
    expect(rows[3]).toMatchObject({ id: 'RQ-PARK-D', status: 'PARKED.DEVIN', pool: 'devin', tier: 'work' });
    // Parked rows are not READY — they cannot inflate queue depth.
    expect(rows.every(r => r.status !== 'READY')).toBe(true);
  });

  it('flags a parse the row bound cut short as truncated', () => {
    const ready = (n: number) => Array.from({ length: n }, (_, i) =>
      `RQ-PHX-T${String(i).padStart(6, '0')}\tphantom\tclaude\twork\t/p/${i}.md`).join('\n');
    const parsed = parseReadyTsv(`${ready(50_001)}\n`);
    expect(parsed.rows).toHaveLength(50_000);
    expect(parsed.truncated).toBe(true);
    // Exactly at the bound is whole; a tail of blanks and comments adds nothing.
    expect(parseReadyTsv(`${ready(50_000)}\n# tail\n\n`).truncated).toBe(false);
  });

  it('counts lane-open dispatcher rows as unhinted instead of guessing a lane', () => {
    // An empty lane cell is the market's open hint (work_market.requirements
    // maps fields[2] or None). The generic positional reader used to steal
    // these rows and surface the repo name as a lane. The requirements'
    // preferred_lane is the only honest lane left; a row naming none is
    // lane-open work, counted as unhinted. Rows the market itself rejects —
    // an invalid preferred_lane, an invalid spec-less lane cell, or a repo
    // cell dispatchd's ok-check refuses (`"/" not in f[1]`) — are
    // invalid_requirements: dropped dead work, never open supply.
    const { rows, dropped, invalid, unhinted, unhintedRows } = parseReadyTsv([
      'RQ-OPEN-A\tphantom\t\twork\t/Users/x/prompts/a.md',
      'RQ-OPEN-B\tashlrai/phantom\t\tmid\tprompts/b.md\t{"preferred_lane":null}',
      'RQ-OPEN-C\tphantom\t\tfrontier\tprompts/c.md\t{"preferred_lane":"claude"}',
      'RQ-OPEN-D\tphantom\t\twork\tprompts/d.md\t{"preferred_lane":"CLAUDE!"}',
      'RQ-OPEN-E\tphantom\tnot a lane!\twork\tprompts/e.md',
    ].join('\n'));
    expect(dropped).toBe(3);
    expect(invalid).toBe(3);
    expect(unhinted).toBe(1);
    // Lane-open rows keep their validated id, repo and tier for supply counts; the
    // row that resolved a preferred_lane and the invalid rows are not among them.
    expect(unhintedRows).toEqual([
      { id: 'RQ-OPEN-A', repo: 'phantom', tier: 'work' },
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: 'RQ-OPEN-C', status: 'READY', pool: 'claude', tier: 'frontier', repo: 'phantom' });
    expect(rows.map(r => r.pool)).not.toContain('phantom');
    expect(rows.map(r => r.pool)).not.toContain('ashlrai/phantom');
  });

  it('counts lane-open status-first READY rows as unhinted, never dropped', () => {
    // The tolerant export dialect `fleet sessions` reads — READY job lane
    // tier repo prompt — puts the lane in the same column the status-first
    // parked dialect uses. An empty lane cell is lane-open supply: the
    // generic positional reader used to drop it for naming no lane while
    // its named-lane twin counted as a row. Malformed rows still drop.
    const { rows, dropped, invalid, unhinted, unhintedRows } = parseReadyTsv([
      'READY\tRQ-SF-OPEN\t\twork\tphantom\tprompts/open.md',
      'READY\tRQ-SF-LANE\tcodex-local\tmid\tweyv\tP1 titled work',
      'READY\tRQ-SF-BAD\t\twork\tphantom',              // no prompt cell
      'READY\tnot a job!\t\twork\tphantom\tprompts/x.md', // bad job id
      'DONE\tRQ-SF-DONE\t\twork\tphantom\tprompts/done.md', // not waiting supply
      'READY\tRQ-SF-EXTRA\t\tfast\tphantom\tprompts/e.md\twith a trailing cell',
    ].join('\n'));
    expect(dropped).toBe(3);
    expect(invalid).toBe(0);
    expect(unhinted).toBe(2);
    expect(unhintedRows).toEqual([
      { id: 'RQ-SF-OPEN', repo: 'phantom', tier: 'work' },
      { id: 'RQ-SF-EXTRA', repo: 'phantom', tier: 'fast' },
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: 'RQ-SF-LANE', status: 'READY', pool: 'codex-local', tier: 'mid', repo: 'weyv' });
  });

  it('dedupes a lane-open status-first READY row against a hinted row for the same job', () => {
    // uniqueReady keeps the first valid READY occurrence of each job ID in
    // file order, hinted or lane-open — the same rule the dispatcher open
    // rows already follow.
    const { rows, unhinted, unhintedRows } = parseReadyTsv([
      'READY\tRQ-SF-DUP\t\twork\tphantom\tprompts/open.md',
      'RQ-SF-DUP\tphantom\tclaude\twork\tprompts/hinted.md',
      'READY\tRQ-SF-DUP2\tclaude\twork\tphantom\tprompts/hinted-first.md',
      'READY\tRQ-SF-DUP2\t\twork\tphantom\tprompts/open-second.md',
    ].join('\n'), null, true);
    expect(unhinted).toBe(1);
    expect(unhintedRows).toEqual([{ id: 'RQ-SF-DUP', repo: 'phantom', tier: 'work' }]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: 'RQ-SF-DUP2', status: 'READY', pool: 'claude' });
  });

  it('counts slash-repo dispatcher rows as invalid dead work, never supply', () => {
    // dispatchd's ok-check requires `"/" not in f[1]`: the repo cell names a
    // checkout under ~/Projects/ashlrai, so an owner/name spelling can never
    // launch — the same invalid verdict readyMarketLine gives the market
    // readers. The row is dead in every requirements shape: spec-less,
    // spec'd, lane-open, and enveloped (the ok-check precedes the envelope).
    const routerQueue = '- READY RQ-SLASH-ENV (P1, preferred_lane=claude): an envelope cannot rescue a dead repo';
    const { rows, dropped, invalid, unhinted, unhintedRows } = parseReadyTsv([
      'RQ-SLASH-A\towner/repo\tclaude\twork\tprompts/a.md',
      'RQ-SLASH-B\towner/repo\tclaude\twork\tprompts/b.md\t{"preferred_lane":"claude"}',
      'RQ-SLASH-C\towner/repo\t\twork\tprompts/c.md',
      'RQ-SLASH-ENV\towner/repo\tdevin\twork\tprompts/d.md',
      'RQ-SLASH-D\towner/repo/deep\tclaude\tmid\tprompts/e.md',
    ].join('\n'), routerQueue);
    expect(dropped).toBe(5);
    expect(invalid).toBe(5);
    expect(unhinted).toBe(0);
    expect(unhintedRows).toEqual([]);
    expect(rows).toHaveLength(0);
  });

  it('resolves the requirements preferred_lane ahead of the lane cell like the market', () => {
    // work_market.requirements setdefaults preferred_lane from the lane cell
    // only when the spec does not name one: restock's sixth column is
    // authoritative, explicit null reopens the row to any lane, and a spec
    // without the key leaves the legacy lane-cell hint in place.
    const { rows, dropped, invalid, unhinted, unhintedRows } = parseReadyTsv([
      'RQ-SPEC-A\tphantom\tdevin\twork\tprompts/a.md\t{"preferred_lane":"claude"}',
      'RQ-SPEC-B\tphantom\tdevin\twork\tprompts/b.md\t{"preferred_lane":null}',
      'RQ-SPEC-C\tphantom\tdevin\twork\tprompts/c.md\t{"needs":["git"]}',
      'RQ-SPEC-D\tphantom\tdevin\twork\tprompts/d.md\t{"preferred_lane":"CLAUDE!"}',
      'RQ-SPEC-E\tphantom\tdevin\twork\tprompts/e.md\tnot json',
    ].join('\n'));
    expect(dropped).toBe(2);
    expect(invalid).toBe(2);
    expect(unhinted).toBe(1);
    expect(unhintedRows).toEqual([{ id: 'RQ-SPEC-B', repo: 'phantom', tier: 'work' }]);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ id: 'RQ-SPEC-A', status: 'READY', pool: 'claude', tier: 'work', repo: 'phantom' });
    expect(rows[1]).toMatchObject({ id: 'RQ-SPEC-C', status: 'READY', pool: 'devin', tier: 'work', repo: 'phantom' });
  });

  it('resolves spec-less rows through router-queue envelopes like the market', () => {
    // dispatchd's routed pass replaces a five-column row's requirements with
    // the matching router-queue.md `(attrs)` envelope wholesale and writes it
    // into the requirements cell before launch: its preferred_lane (or lane/
    // pool attr) beats the lane column — which is never consulted, so a bad
    // lane cell cannot reject an enveloped row — an envelope naming no lane
    // is open supply, and a malformed spec is invalid_requirements — never
    // supply.
    const routerQueue = [
      '- READY phantom RQ-ENV-A (preferred_lane=claude): hinted work',
      '- READY phantom RQ-ENV-B (P2): no lane named, open supply',
      '- READY phantom RQ-ENV-C (lane=devin): lane attr fallback',
      '- READY phantom RQ-ENV-D (): no lane named',
      '- READY phantom RQ-ENV-E (preferred_lane=CLAUDE!): bad spec',
      '- READY phantom RQ-ENV-G (preferred_lane=claude): fills an empty cell',
      '- READY phantom RQ-ENV-H (preferred_lane=claude): bad lane cell is never read',
      '- READY phantom RQ-OTHER (preferred_lane=zai): a different job',
    ].join('\n');
    const { rows, dropped, invalid, unhinted, unhintedRows } = parseReadyTsv([
      'RQ-ENV-A\tphantom\tcodex\twork\tprompts/a.md',
      'RQ-ENV-B\tphantom\tcodex\twork\tprompts/b.md',
      'RQ-ENV-C\tphantom\tcodex\twork\tprompts/c.md',
      'RQ-ENV-D\tphantom\tcodex\twork\tprompts/d.md',
      'RQ-ENV-E\tphantom\tcodex\twork\tprompts/e.md',
      'RQ-ENV-G\tphantom\t\twork\tprompts/g.md',
      'RQ-ENV-H\tphantom\tnot a lane!\twork\tprompts/h.md',
      'RQ-PLAIN\tphantom\tcodex\twork\tprompts/f.md',
      'RQ-SPEC-F\tphantom\tcodex\twork\tprompts/i.md\t{"preferred_lane":"zai"}',
    ].join('\n'), routerQueue);
    expect(dropped).toBe(1);
    expect(invalid).toBe(1);
    expect(unhinted).toBe(2);
    expect(unhintedRows).toEqual([
      { id: 'RQ-ENV-B', repo: 'phantom', tier: 'work' },
      { id: 'RQ-ENV-D', repo: 'phantom', tier: 'work' },
    ]);
    expect(rows).toHaveLength(6);
    expect(rows[0]).toMatchObject({ id: 'RQ-ENV-A', status: 'READY', pool: 'claude', tier: 'work', repo: 'phantom' });
    expect(rows[1]).toMatchObject({ id: 'RQ-ENV-C', status: 'READY', pool: 'devin', tier: 'work' });
    expect(rows[2]).toMatchObject({ id: 'RQ-ENV-G', status: 'READY', pool: 'claude', tier: 'work' });
    // The envelope's preferred_lane applies past the malformed lane cell.
    expect(rows[3]).toMatchObject({ id: 'RQ-ENV-H', status: 'READY', pool: 'claude', tier: 'work' });
    // No envelope match: the lane column still decides, and a requirements
    // cell on a six-column row wins over any envelope.
    expect(rows[4]).toMatchObject({ id: 'RQ-PLAIN', status: 'READY', pool: 'codex', tier: 'work' });
    expect(rows[5]).toMatchObject({ id: 'RQ-SPEC-F', status: 'READY', pool: 'zai', tier: 'work' });
    expect(rows.map(r => r.pool)).not.toContain('codex-personal');
  });

  it('keeps generic positional rows on the generic contract', () => {
    // A row whose third cell is not a queue tier stays on the generic
    // id/pool/tier/repo/title reading — the dialect never steals it.
    const { rows, dropped } = parseReadyTsv(
      'RQ-2\tcodex-cmp\twork\tphantom\tP2 another job\n' +
      'FAKE-DEAD-01\tdevin\tmid\tfake/repo\tFake deferred job\n',
    );
    expect(dropped).toBe(0);
    expect(rows[0]).toMatchObject({ id: 'RQ-2', status: 'READY', pool: 'codex-cmp', tier: 'work', repo: 'phantom' });
    expect(rows[1]).toMatchObject({ id: 'FAKE-DEAD-01', status: 'READY', pool: 'devin', tier: 'mid', repo: 'fake/repo' });
  });
});

// ---------------------------------------------------------------------------
// parseQueueV1Document
// ---------------------------------------------------------------------------

describe('parseQueueV1Document', () => {
  it('counts live and ready per pool and maps job ids to pools', () => {
    const doc = JSON.stringify({
      schema: 'queue.v1',
      jobs: [
        { id: 'RQ-1', status: 'READY', pool: 'devin' },
        { id: 'RQ-2', status: 'CLAIMED', pool: 'devin' },
        { id: 'RQ-3', status: 'PR-OPEN', pool: 'codex-cmp' },
        { id: 'RQ-4', status: 'DONE', pool: 'local-omlx' },
      ],
    });
    const read = parseQueueV1Document(doc);
    expect(read.jobs).toBe(4);
    expect(read.live.get('devin')).toBe(1);
    expect(read.live.get('codex-cmp')).toBe(1);
    expect(read.ready.get('devin')).toBe(1);
    expect(read.live.has('local-omlx')).toBe(false); // DONE is terminal, not live
    expect(read.jobPool.get('RQ-3')).toBe('codex-cmp');
  });

  it('rejects a non-queue.v1 document and malformed jobs', () => {
    expect(() => parseQueueV1Document('{"schema":"other","jobs":[]}')).toThrow();
    expect(() => parseQueueV1Document('{"schema":"queue.v1","jobs":[{"id":"RQ-1","status":"READY","pool":"bad pool!"}]}')).toThrow();
    expect(() => parseQueueV1Document('not json')).toThrow();
  });
});

// ---------------------------------------------------------------------------
// parseJobsJsonl
// ---------------------------------------------------------------------------

describe('parseJobsJsonl', () => {
  it('marks merge transitions and leaves non-merges false', () => {
    const { events, dropped } = parseJobsJsonl([
      '{"job":"RQ-1","pool":"devin","to":"LAND","at":"2026-10-28T01:40:00Z"}',
      '{"job":"RQ-2","pool":"devin","to":"FAILED","at":"2026-10-28T01:41:00Z"}',
      '{"job":"RQ-3","event":"pr-merge","at":"2026-10-28T01:42:00Z"}',
      '{"job":"RQ-4","status":"merged","at":"2026-10-28T01:43:00Z"}',
      '{"job":"RQ-5","landed":true,"at":"2026-10-28T01:44:00Z"}',
      'not json at all',
    ].join('\n'));
    expect(dropped).toBe(1);
    expect(events).toHaveLength(5);
    expect(events.map(e => e.merge)).toEqual([true, false, true, true, true]);
    expect(events[2]!.pool).toBeNull(); // pool unresolved here — the snapshot layer maps it
  });
  it('reads the job_id spelling from the jobs-ledger dialect', () => {
    const { events, dropped } = parseJobsJsonl('{"job_id":"RQ-9","pool":"devin","to":"LAND","at":"2026-10-28T01:40:00Z"}');
    expect(dropped).toBe(0);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ job: 'RQ-9', merge: true });
  });
});

// ---------------------------------------------------------------------------
// parseUsageJournals
// ---------------------------------------------------------------------------

describe('parseUsageJournals', () => {
  it('keeps the newest row per pool across journals', () => {
    const older = '{"pool":"devin","pctUsed":90,"writtenAt":"2026-10-28T00:00:00Z"}';
    const newer = '{"pool":"devin","pctUsed":36,"writtenAt":"2026-10-28T01:50:00Z"}';
    const { latest, dropped } = parseUsageJournals([older, newer]);
    expect(dropped).toBe(0);
    expect(latest.get('devin')!.pctUsed).toBe(36);
  });

  it('parses status-only rows with null pctUsed and counts malformed lines', () => {
    const { latest, dropped } = parseUsageJournals([
      '{"pool":"terra@cmp","pctUsed":null,"fetchedAt":"2026-10-28T01:50:00Z"}',
      '{"pool":"devin","pctUsed":150,"fetchedAt":"2026-10-28T01:50:00Z"}', // out of range → null
      '{"noPool":true}',
      'broken',
    ]);
    expect(latest.get('terra@cmp')!.pctUsed).toBeNull();
    expect(latest.get('devin')!.pctUsed).toBeNull();
    expect(dropped).toBe(2);
  });
});

describe('launchQuotaSpent', () => {
  it('mirrors the launch gate: min(remaining_pct, credits_remaining) at zero spends the lane', () => {
    // credits_remaining 0 spends the lane even with most of the week left —
    // and the gate applies no freshness gate of its own.
    expect(launchQuotaSpent({ weekly_used_pct: 24, credits_remaining: 0, stale: true })).toBe(true);
    expect(launchQuotaSpent({ weekly_used_pct: 100 })).toBe(true);
    expect(launchQuotaSpent({ weekly_used_pct: 150 })).toBe(true);
    expect(launchQuotaSpent({ credits_remaining: 0 })).toBe(true);
    expect(launchQuotaSpent({ weekly_used_pct: 24, credits_remaining: 5 })).toBe(false);
    expect(launchQuotaSpent({ weekly_used_pct: 24 })).toBe(false);
    expect(launchQuotaSpent({ credits_remaining: 0.5 })).toBe(false);
  });

  it('keeps unknown unknown: missing or non-numeric readings never spend the lane', () => {
    expect(launchQuotaSpent(null)).toBe(false);
    expect(launchQuotaSpent({})).toBe(false);
    expect(launchQuotaSpent({ weekly_used_pct: '24', credits_remaining: '0' })).toBe(false);
    expect(launchQuotaSpent({ weekly_used_pct: Number.NaN, credits_remaining: null })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// getFleetLaneSnapshot against the committed fixture (anchor 2026-10-28T02:00Z)
// ---------------------------------------------------------------------------

describe('getFleetLaneSnapshot (fixture)', () => {
  it('degrades the queue source and nulls lane depth when ready.tsv exceeds the parser row bound', async () => {
    const dir = join(scratch, 'queue');
    await mkdir(dir, { recursive: true });
    // 50,000 claude rows fill the bound; the devin row past it is never seen,
    // so no devin lane may appear and every queue-derived count stays unknown.
    const ready = [
      ...Array.from({ length: 50_000 }, (_, i) => `RQ-PHX-T${String(i).padStart(6, '0')}\tphantom\tclaude\twork\t/p/${i}.md`),
      'RQ-PHX-PAST\tphantom\tdevin\twork\t/p/past.md',
    ].join('\n');
    await writeFile(join(dir, 'ready.tsv'), ready);
    const snapshot = await getFleetLaneSnapshot({
      queueDir: dir, budgetsDir: join(scratch, 'budgets'), usageLogPaths: [], now: () => ANCHOR,
    });
    expect(snapshot.sources.queue).toMatchObject({ state: 'degraded', truncated: true });
    // Lanes may still be rostered, but no queue-derived depth may be reported
    // from a parse that never saw the tail.
    expect(snapshot.lanes.every(l => l.queueDepth === null)).toBe(true);
  });

  it('counts unique PR outcomes by event time across observations and queue rows', async () => {
    const dir = join(scratch, 'queue');
    await mkdir(dir, { recursive: true });
    const url = (n: number) => `https://github.com/ashlrai/phantom/pull/${n}`;
    const rows = [
      { jobId: 'j1', pool: 'codex-personal', outcome: 'MERGED', prUrl: url(1), ts: '2026-10-29T04:37:00Z', reconciledAt: '2026-10-29T07:00:00Z' },
      { jobId: 'j1', pool: 'codex-personal', status: 'MERGED', pr: url(1) + '/', ts: '2026-10-29T00:37:00-04:00' },
      { jobId: 'other', pool: 'codex-personal', outcome: 'MERGED', prUrl: url(1).toUpperCase(), ts: '2026-10-29T04:37:00Z' },
      { jobId: 'j2', pool: 'codex-personal', outcome: 'MERGED', prUrl: url(2), ts: '2026-10-28T23:59:00-05:00' },
      { jobId: 'j2', pool: 'codex-personal', outcome: 'MERGED', prUrl: url(8), ts: '2026-10-29T05:00:00Z' },
      { jobId: 'j3', pool: 'codex-personal', outcome: 'MERGED', prUrl: url(3), ts: '2026-10-29T04:00:00Z' },
      { jobId: 'old', pool: 'codex-personal', outcome: 'MERGED', prUrl: url(4), ts: '2026-10-29T03:59:59Z', reconciledAt: '2026-10-29T04:59:00Z' },
      { jobId: 'future', pool: 'codex-personal', outcome: 'MERGED', prUrl: url(5), ts: '2026-10-29T05:00:01Z' },
      { jobId: 'naive', pool: 'codex-personal', outcome: 'MERGED', prUrl: url(6), ts: '2026-10-29T04:59:00' },
      { jobId: 'closed', pool: 'codex-personal', outcome: 'CLOSED', prUrl: url(7), ts: '2026-10-29T04:59:00Z' },
      { job: 'legacy', pool: 'codex-personal', to: 'LAND', at: '2026-10-29T04:45:00Z' },
      { job: 'legacy', pool: 'codex-personal', event: 'pr-merge', at: '2026-10-29T04:45:00Z' },
      { job: 'late-write', pool: 'devin', outcome: 'MERGED', ts: '2026-10-29T05:05:00Z', mergedAt: '2026-10-29T04:50:00Z' },
      { job: 'backfill', pool: 'claude', outcome: 'MERGED', ts: '2026-10-29T04:55:00Z', mergedAt: '2026-10-29T03:50:00Z' },
      { job: 'bad-merge-time', pool: 'devin', outcome: 'MERGED', ts: '2026-10-29T04:56:00Z', mergedAt: 'invalid' },
    ];
    await writeFile(join(dir, 'jobs.jsonl'), rows.map(row => JSON.stringify(row)).join('\n'));
    await writeFile(join(dir, 'ready.tsv'), [
      'id\tstatus\tpool\tat',
      'j1\tLAND\tcodex-personal\t2026-10-29T04:37:00Z',
      'legacy\tLAND\tcodex-personal\t2026-10-29T04:45:00Z',
    ].join('\n'));
    const snapshot = await getFleetLaneSnapshot({
      queueDir: dir, budgetsDir: join(scratch, 'budgets'), usageLogPaths: [],
      now: () => new Date('2026-10-29T05:00:00Z'),
    });
    expect(snapshot.lanes.find(l => l.lane === 'codex-personal')!.mergesPerHour).toBe(5);
    expect(snapshot.lanes.find(l => l.lane === 'devin')!.mergesPerHour).toBe(2);
    expect(snapshot.lanes.find(l => l.lane === 'claude')!.mergesPerHour).toBe(0);
  });

  it('keeps usable merge evidence when matching receipts have future merge times', async () => {
    const dir = join(scratch, 'queue');
    await mkdir(dir, { recursive: true });
    const pr = 'https://github.com/ashlrai/phantom/pull/42';
    const at = '2026-10-28T01:50:00Z';
    const future = '2026-10-28T02:00:01Z';
    const rows = [
      { job: 'future-pr', pr, pool: 'claude', outcome: 'MERGED', at, mergedAt: future },
      { job: 'legacy-pr', pr, pool: 'devin', outcome: 'MERGED', at },
      { job: 'legacy-job', pool: 'claude', outcome: 'MERGED', at, mergedAt: future },
      { job: 'old-job', pool: 'claude', outcome: 'MERGED', at, mergedAt: '2026-10-28T00:59:59Z' },
      { job: 'attributed-job', pool: 'claude', outcome: 'MERGED', at, mergedAt: future },
      { job: 'attributed-job', pool: 'devin', outcome: 'MERGED', at },
      { job: 'attributed-job', outcome: 'MERGED', mergedAt: at },
    ];
    await writeFile(join(dir, 'jobs.jsonl'), rows.map(row => JSON.stringify(row)).join('\n'));
    await writeFile(join(dir, 'ready.tsv'), [
      'id\tstatus\tpool\tat',
      `legacy-job\tLAND\tcodex-personal\t${at}`,
      `old-job\tLAND\tcodex-personal\t${at}`,
    ].join('\n'));
    const snapshot = await getFleetLaneSnapshot({
      queueDir: dir, budgetsDir: join(scratch, 'budgets'), usageLogPaths: [], now: () => ANCHOR,
    });
    expect(snapshot.lanes.find(l => l.lane === 'devin')?.mergesPerHour).toBe(2);
    expect(snapshot.lanes.find(l => l.lane === 'codex-personal')?.mergesPerHour).toBe(1);
    expect(snapshot.lanes.find(l => l.lane === 'claude')?.mergesPerHour).toBe(0);
  });

  it('attributes a lane-less merge without borrowing lane evidence from future events', async () => {
    const dir = join(scratch, 'queue');
    await mkdir(dir, { recursive: true });
    const at = '2026-10-28T01:50:00Z';
    const future = '2026-10-28T02:00:01Z';
    const rows = [
      { job: 'known-lane', lane: 'devin', event: 'launch', at },
      { job: 'known-lane', outcome: 'MERGED', mergedAt: at },
      { job: 'known-lane', lane: 'claude', event: 'launch', at: future },
      { job: 'unknown-lane', outcome: 'MERGED', mergedAt: at },
      { job: 'unknown-lane', lane: 'claude', outcome: 'MERGED', at, mergedAt: future },
    ];
    await writeFile(join(dir, 'jobs.jsonl'), rows.map(row => JSON.stringify(row)).join('\n'));
    const snapshot = await getFleetLaneSnapshot({
      queueDir: dir, budgetsDir: join(scratch, 'budgets'), usageLogPaths: [], now: () => ANCHOR,
    });
    expect(snapshot.lanes.find(l => l.lane === 'devin')?.mergesPerHour).toBe(1);
    expect(snapshot.lanes.find(l => l.lane === 'claude')?.mergesPerHour).toBe(0);
  });

  it('finds recent event timestamps before a large backfilled ledger tail', async () => {
    const dir = join(scratch, 'queue');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'jobs.jsonl'), [
      JSON.stringify({ jobId: 'recent', pool: 'devin', outcome: 'MERGED', ts: '2026-10-28T01:59:00Z' }),
      JSON.stringify({ jobId: 'old', pool: 'devin', outcome: 'MERGED', ts: '2026-10-27T01:00:00Z', padding: 'x'.repeat(1_100_000) }),
    ].join('\n'));
    const snapshot = await getFleetLaneSnapshot({
      queueDir: dir, budgetsDir: join(scratch, 'budgets'), usageLogPaths: [], now: () => ANCHOR,
    });
    expect(snapshot.lanes.find(l => l.lane === 'devin')!.mergesPerHour).toBe(1);
    expect(snapshot.sources.ledger).toMatchObject({ state: 'healthy', events: 2 });
  });

  it('times colon-less dispatchd offsets and attributes merges via the job lane map', async () => {
    const dir = join(scratch, 'queue');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'jobs.jsonl'), [
      // dispatchd stamps rows with a basic-format offset (-0400, no colon);
      // outcome rows carry no lane, so the merge resolves through the same
      // job's earlier launch row — the lane that actually ran it.
      JSON.stringify({ event: 'launch', job: 'RQ-OFFSET', lane: 'codex-cmp', ts: '2026-10-27T21:30:00-0400' }),
      JSON.stringify({ event: 'outcome', job: 'RQ-OFFSET', state: 'MERGED', ts: '2026-10-27T21:45:00-0400' }),
      JSON.stringify({ event: 'outcome', job: 'RQ-UNLANED', state: 'MERGED', ts: '2026-10-27T21:50:00-0400' }),
    ].join('\n'));
    const snapshot = await getFleetLaneSnapshot({
      queueDir: dir, budgetsDir: join(scratch, 'budgets'), usageLogPaths: [], now: () => ANCHOR,
    });
    const lane = snapshot.lanes.find(l => l.lane === 'codex-cmp')!;
    expect(lane.mergesPerHour).toBe(1);
    expect(lane.startsInWindow).toBe(1);
    expect(snapshot.sources.ledger.mergeWindow).toBe('complete');
  });

  it('reports merges from a truncated tail that still covers the window', async () => {
    const dir = join(scratch, 'queue');
    await mkdir(dir, { recursive: true });
    // The cut lands inside the padding row, so the first retained event is
    // the pre-window row — the tail provably reaches back past the window.
    const pad = JSON.stringify({ event: 'launch', job: 'RQ-PAD', lane: 'devin', ts: '2026-10-26T00:00:00Z', padding: 'x'.repeat(600) });
    await writeFile(join(dir, 'jobs.jsonl'), [
      pad,
      JSON.stringify({ event: 'outcome', job: 'RQ-PRE', state: 'MERGED', lane: 'devin', ts: '2026-10-28T00:30:00Z' }),
      JSON.stringify({ event: 'outcome', job: 'RQ-IN', state: 'MERGED', lane: 'devin', ts: '2026-10-28T01:30:00Z' }),
    ].join('\n'));
    const snapshot = await getFleetLaneSnapshot({
      queueDir: dir, budgetsDir: join(scratch, 'budgets'), usageLogPaths: [], now: () => ANCHOR, ledgerBytes: 512,
    });
    expect(snapshot.sources.ledger.state).toBe('degraded');   // file read was partial — honest
    expect(snapshot.sources.ledger.mergeWindow).toBe('complete');
    expect(snapshot.lanes.find(l => l.lane === 'devin')!.mergesPerHour).toBe(1);
  });

  it('keeps merges unknown when the truncated tail cannot reach the window', async () => {
    const dir = join(scratch, 'queue');
    await mkdir(dir, { recursive: true });
    // The only pre-window event sits in the cut prefix; the retained tail
    // starts inside the window, so an earlier in-window merge could be lost.
    await writeFile(join(dir, 'jobs.jsonl'), [
      JSON.stringify({ event: 'outcome', job: 'RQ-CUT', state: 'MERGED', lane: 'devin', ts: '2026-10-28T01:30:00Z', padding: 'x'.repeat(500) }),
      JSON.stringify({ event: 'launch', job: 'RQ-LATE', lane: 'devin', ts: '2026-10-28T01:45:00Z' }),
    ].join('\n'));
    const snapshot = await getFleetLaneSnapshot({
      queueDir: dir, budgetsDir: join(scratch, 'budgets'), usageLogPaths: [], now: () => ANCHOR, ledgerBytes: 512,
    });
    expect(snapshot.sources.ledger.mergeWindow).toBe('partial');
    expect(snapshot.lanes.find(l => l.lane === 'devin')!.mergesPerHour).toBeNull();
  });

  it('marks the merge window partial when retained rows fail to parse', async () => {
    const dir = join(scratch, 'queue');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'jobs.jsonl'), [
      '{"event":"outcome","job":"RQ-BAD","state":"MERGED","lane":"devin","ts":"2026-10-28T01:30:00Z"}',
      'not json at all',
    ].join('\n'));
    const snapshot = await getFleetLaneSnapshot({
      queueDir: dir, budgetsDir: join(scratch, 'budgets'), usageLogPaths: [], now: () => ANCHOR,
    });
    expect(snapshot.sources.ledger).toMatchObject({ state: 'degraded', dropped: 1, mergeWindow: 'partial' });
    expect(snapshot.lanes.find(l => l.lane === 'devin')!.mergesPerHour).toBe(1); // observed merge still reports
  });

  it.each([
    { resetOffsetMs: 1, remainingPct: 0, state: 'drained' },
    { resetOffsetMs: 0, remainingPct: null, state: 'starved' },
    { resetOffsetMs: -1, remainingPct: null, state: 'starved' },
  ])('expires usage-journal credit at its reset ($resetOffsetMs ms from report time)', async ({ resetOffsetMs, remainingPct, state }) => {
    const dir = join(scratch, 'queue');
    await mkdir(dir, { recursive: true });
    const usagePath = join(dir, 'usage-readings.log');
    const resetAt = new Date(ANCHOR.getTime() + resetOffsetMs).toISOString();
    await writeFile(usagePath, JSON.stringify({
      pool: 'grok-ultra', pctUsed: 100, resetAt, burnRatePctPerHour: 5, projected100At: resetAt,
      observedAt: new Date(ANCHOR.getTime() - 60_000).toISOString(),
      staleAfter: new Date(ANCHOR.getTime() + 60_000).toISOString(),
    }));
    await writeFile(join(dir, 'ready.tsv'), '');
    await writeFile(join(dir, 'status.json'), JSON.stringify({
      last_tick: ANCHOR.toISOString(), lanes: { 'grok-ultra': { running: 0, target: 2 } },
    }));
    const snapshot = await getFleetLaneSnapshot({
      queueDir: dir, budgetsDir: join(scratch, 'budgets'), usageLogPaths: [usagePath], now: () => ANCHOR, starvedStateDir: scratch,
    });
    expect(snapshot.lanes.find(lane => lane.lane === 'grok-ultra')).toMatchObject({
      credit: {
        remainingPct, resetAt, state: remainingPct === null ? 'unknown' : 'observed',
        burnPerHour: resetOffsetMs > 0 ? 5 : null,
        projectedExhaustionAt: resetOffsetMs > 0 ? resetAt : null,
      },
      health: { state },
    });
  });

  it('projects credit, queue depth, live jobs and merges per lane', async () => {
    const snapshot = await getFleetLaneSnapshot(fixtureOptions);
    expect(snapshot.schema).toBe('fleet.lanes.v1');
    // The snapshot only reads queue, ledger, usage and budget sources — it
    // writes nothing — so the report carries the readOnly marker the sibling
    // fleet read reports set.
    expect(snapshot.readOnly).toBe(true);
    expect(snapshot.generatedAt).toBe('2026-10-28T02:00:00.000Z');
    expect(snapshot.mergeWindowMinutes).toBe(60);

    const byLane = new Map(snapshot.lanes.map(l => [l.lane, l]));

    const devin = byLane.get('devin')!;
    expect(devin.queueDepth).toBe(2);          // RQ-FIXTURE-001/002 READY in ready.tsv
    expect(devin.liveJobs).toBe(1);            // RQ-FIXTURE-007 CLAIMED in queue.v1.json
    expect(devin.mergesPerHour).toBe(1);       // RQ-FIXTURE-005 LAND at 01:30 (in window)
    expect(devin.credit).toMatchObject({
      state: 'observed', label: '12.5 ACU', remainingCredits: 12.5,
      creditsUnit: 'acus', source: 'budget-ledger',
    });

    const codex = byLane.get('codex-cmp')!;
    expect(codex.queueDepth).toBe(1);
    expect(codex.liveJobs).toBe(1);            // RQ-FIXTURE-008 PR-OPEN
    expect(codex.mergesPerHour).toBe(1);       // RQ-FIXTURE-008 → LAND at 01:40
    expect(codex.credit.label).toBe('unknown');
    expect(codex.credit.remainingPct).toBeNull();

    const local = byLane.get('local-omlx')!;
    expect(local.liveJobs).toBe(1);            // RQ-FIXTURE-009 CLAIMED
    expect(local.mergesPerHour).toBe(1);       // pr-merge event resolved via job→pool map
    expect(local.credit.state).toBe('unknown'); // capacity bucket never observed

    const grok = byLane.get('grok-ultra')!;
    expect(grok.queueDepth).toBe(1);
    expect(grok.liveJobs).toBe(0);
    expect(grok.mergesPerHour).toBe(0);        // FAILED is not a merge; evidence exists → 0 not null
    expect(grok.credit).toMatchObject({
      state: 'observed', label: '64% window', remainingPct: 64,
      burnPerHour: 1.2, source: 'usage-journal',
    });

    const terra = byLane.get('terra@cmp')!;    // usage-journal-only lane
    expect(terra.credit.state).toBe('unknown'); // pctUsed null → honestly unknown
    expect(terra.queueDepth).toBe(0);

    // Out-of-window LAND (20:00 previous day) contributes nothing.
    expect(byLane.get('codex-cmp')!.mergesPerHour).toBe(1);

    // Busiest lanes first; every known budget pool is present.
    expect(snapshot.lanes[0]!.lane).toBe('devin');
    for (const lane of ['codex-cmp', 'codex-personal', 'claude', 'grok-build', 'grok-ultra', 'local-omlx']) {
      expect(byLane.has(lane)).toBe(true);
    }
  });

  it('reports per-source health without leaking absolute paths', async () => {
    const snapshot = await getFleetLaneSnapshot(fixtureOptions);
    expect(snapshot.sources.queue).toMatchObject({ state: 'healthy', file: 'ready.tsv', rows: 6, dropped: 0 });
    expect(snapshot.sources.queueState).toMatchObject({ state: 'healthy', jobs: 8 });
    expect(snapshot.sources.ledger).toMatchObject({ state: 'healthy', events: 6, dropped: 0 });
    expect(snapshot.sources.usage).toMatchObject({ state: 'healthy', pools: 2 });
    expect(snapshot.sources.budgets.state).toBe('healthy');
    expect(JSON.stringify(snapshot)).not.toContain(FIXTURE_QUEUE);
    expect(JSON.stringify(snapshot)).not.toContain(scratch);
  });

  it.each([
    { resetOffset: 1, remaining: 0, starved: false },
    { resetOffset: 0, remaining: null, starved: true },
    { resetOffset: -1, remaining: null, starved: true },
    { resetOffset: null, remaining: 0, starved: false },
  ])('expires usage-journal quota at its recorded reset (%j)', async ({ resetOffset, remaining, starved }) => {
    const queueDir = join(scratch, 'queue');
    await mkdir(queueDir);
    const usagePath = join(queueDir, 'usage-readings.jsonl');
    const nowMs = ANCHOR.getTime();
    const resetAt = resetOffset === null ? null : new Date(nowMs + resetOffset).toISOString();
    await writeFile(usagePath, JSON.stringify({
      pool: 'claude', pctUsed: 100, resetAt, observedAt: new Date(nowMs - 60_000).toISOString(),
      staleAfter: new Date(nowMs + 60_000).toISOString(),
    }));
    await writeFile(join(queueDir, 'ready.tsv'), '');
    await writeFile(join(queueDir, 'status.json'), JSON.stringify({
      last_tick: ANCHOR.toISOString(),
      lanes: { claude: { running: 0, target: 2, queued: 0, held: false } },
    }));

    const snapshot = await getFleetLaneSnapshot({
      queueDir, budgetsDir: join(scratch, 'budgets'), usageLogPaths: [usagePath],
      now: () => ANCHOR, starvedStateDir: scratch,
    });
    expect(snapshot.lanes.find(lane => lane.lane === 'claude')).toMatchObject({
      credit: { remainingPct: remaining, resetAt, state: remaining === null ? 'unknown' : 'observed' },
      health: { state: starved ? 'starved' : 'drained' },
    });
    expect(snapshot.starved.lanes.claude?.starved).toBe(starved);
  });

  it('attaches injected emptyNotes to lane health tooltips', async () => {
    const seen: Array<readonly [string, number]> = [];
    const snapshot = await getFleetLaneSnapshot({
      ...fixtureOptions,
      emptyNotes: async (runsDir, nowMs) => {
        seen.push([runsDir, nowMs]);
        return new Map([['devin', 'top empty reason: timeout (2 of 3 empty jobs)']]);
      },
    });
    const byLane = new Map(snapshot.lanes.map(l => [l.lane, l]));
    expect(byLane.get('devin')!.health?.emptyNote).toBe('top empty reason: timeout (2 of 3 empty jobs)');
    expect(byLane.get('grok-ultra')!.health?.emptyNote).toBeUndefined();
    expect(seen).toEqual([[dirname(FIXTURE_QUEUE), ANCHOR.getTime()]]);
  });

  it('leaves emptyNote absent without a provider and survives a throwing one', async () => {
    const bare = await getFleetLaneSnapshot(fixtureOptions);
    expect(bare.lanes.every(l => l.health?.emptyNote === undefined)).toBe(true);
    const broken = await getFleetLaneSnapshot({
      ...fixtureOptions,
      emptyNotes: async () => { throw new Error('provider exploded'); },
    });
    expect(broken.lanes.every(l => l.health?.emptyNote === undefined)).toBe(true);
    expect(broken.schema).toBe('fleet.lanes.v1');
  });

  it('degrades cleanly when the queue directory does not exist', async () => {
    const snapshot = await getFleetLaneSnapshot({
      queueDir: join(scratch, 'no-such-queue'),
      budgetsDir: join(scratch, 'no-such-budgets'),
      usageLogPaths: [join(scratch, 'no-such-log')],
      now: () => ANCHOR,
    });
    expect(snapshot.schema).toBe('fleet.lanes.v1');
    expect(snapshot.sources.queue.state).toBe('missing');
    expect(snapshot.sources.queueState.state).toBe('missing');
    expect(snapshot.sources.ledger.state).toBe('missing');
    expect(snapshot.sources.usage.state).toBe('missing');
    for (const lane of snapshot.lanes) {
      expect(lane.queueDepth).toBeNull();   // no source — honest null, not a fake 0
      expect(lane.liveJobs).toBeNull();
      expect(lane.mergesPerHour).toBeNull();
      expect(lane.credit.state).toBe('unknown');
    }
  });

  it('reports unknown health for a lane only budget evidence can name', async () => {
    // The budget ledger alone puts 'devin' on the lane list: its quota is
    // observed, but no queue, live-job, launch or merge read exists, so the
    // health verdict is unknown — never a green 'ok' the missing sources
    // cannot support.
    const budgetsDir = join(scratch, 'budgets');
    await mkdir(budgetsDir, { recursive: true });
    await writeFile(join(budgetsDir, '11111111-2222-4333-8444-555555555555.json'), JSON.stringify([
      { pool: 'devin', bucket: 'acus', remaining: 12.5, resetAt: null, timestamp: '2026-10-28T01:55:00Z', source: 'manual' },
    ]));
    const snapshot = await getFleetLaneSnapshot({
      queueDir: join(scratch, 'no-such-queue'),
      budgetsDir,
      usageLogPaths: [join(scratch, 'no-such-log')],
      now: () => ANCHOR,
      starvedStateDir: scratch,
    });
    const devin = snapshot.lanes.find(lane => lane.lane === 'devin');
    expect(devin).toBeDefined();
    expect(devin!.queueDepth).toBeNull();
    expect(devin!.liveJobs).toBeNull();
    expect(devin!.credit.state).toBe('observed');
    expect(devin!.health).toMatchObject({ state: 'unknown', number: null });
    expect(devin!.health.reason).toMatch(/^unknown: /);
  });

  it('falls back to queue.v1 READY counts when ready.tsv is absent', async () => {
    const dir = join(scratch, 'queue');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'queue.v1.json'), JSON.stringify({
      schema: 'queue.v1',
      jobs: [
        { id: 'RQ-1', status: 'READY', pool: 'devin' },
        { id: 'RQ-2', status: 'READY', pool: 'devin' },
        { id: 'RQ-3', status: 'CLAIMED', pool: 'claude' },
      ],
    }));
    const snapshot = await getFleetLaneSnapshot({
      queueDir: dir, budgetsDir: join(scratch, 'budgets'),
      usageLogPaths: [], now: () => ANCHOR,
    });
    const byLane = new Map(snapshot.lanes.map(l => [l.lane, l]));
    expect(snapshot.sources.queue.state).toBe('missing');
    expect(byLane.get('devin')!.queueDepth).toBe(2);   // queue.v1 fallback
    expect(byLane.get('devin')!.liveJobs).toBe(0);
    expect(byLane.get('claude')!.liveJobs).toBe(1);
  });

  it('attributes dispatcher-dialect queue rows to their lane, not their repo', async () => {
    // Live ready.tsv rows are job<TAB>repo<TAB>lane<TAB>tier<TAB>prompt —
    // the lane is the third cell, the repo the second. Before the dialect
    // was parsed natively, repo names surfaced as lanes and real lanes
    // reported depth 0.
    const dir = join(scratch, 'queue');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'ready.tsv'), [
      'RQ-PHX-NODETASKRECOVER615S\tphantom\tclaude\tmid\t/Users/x/prompts/a.md',
      'RQ-PHX-PLAN-01\tphantom\tclaude\twork\t/Users/x/prompts/b.md\t{"preferred_lane":"claude"}',
      'RQ-WEYV-COLOR-1\tweyv\tcodex-personal\twork\t/Users/x/prompts/c.md',
      'RQ-PARK-A\tphantom\tPARKED-DEP.claude\twork\t/Users/x/prompts/d.md',
      'PARKED-DEP.codex-personal\tRQ-PARK-B\tcodex-personal\tmid\tphantom\t/Users/x/prompts/e.md',
    ].join('\n'));
    const snapshot = await getFleetLaneSnapshot({
      queueDir: dir, budgetsDir: join(scratch, 'budgets'), usageLogPaths: [], now: () => ANCHOR,
    });
    const byLane = new Map(snapshot.lanes.map(l => [l.lane, l]));
    expect(byLane.get('claude')!.queueDepth).toBe(2);
    expect(byLane.get('codex-personal')!.queueDepth).toBe(1);
    expect(byLane.has('phantom')).toBe(false);   // repo name, not a lane
    expect(byLane.has('weyv')).toBe(false);
    // Parked rows (PARKED-DEP.* encodings) are not READY queue depth.
    expect(snapshot.sources.queue).toMatchObject({ state: 'healthy', rows: 5, dropped: 0 });
    expect(JSON.stringify(snapshot)).not.toContain('/Users/x/prompts');
  });

  it('surfaces lane-open ready.tsv rows as unhinted, never as a lane', async () => {
    const dir = join(scratch, 'queue');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'ready.tsv'), [
      'RQ-OPEN-A\tphantom\t\twork\t/Users/x/prompts/a.md',
      'RQ-OPEN-B\tphantom\t\tmid\tprompts/b.md\t{"preferred_lane":null}',
      'RQ-OPEN-C\tphantom\t\tfrontier\tprompts/c.md\t{"preferred_lane":"claude"}',
      'RQ-LANED\tphantom\tdevin\twork\t/Users/x/prompts/d.md',
    ].join('\n'));
    const snapshot = await getFleetLaneSnapshot({
      queueDir: dir, budgetsDir: join(scratch, 'budgets'), usageLogPaths: [], now: () => ANCHOR,
    });
    const byLane = new Map(snapshot.lanes.map(l => [l.lane, l]));
    expect(byLane.get('claude')!.queueDepth).toBe(1);  // declared preferred_lane is the honest lane
    expect(byLane.get('devin')!.queueDepth).toBe(1);
    expect(byLane.has('phantom')).toBe(false);         // repo name, not a lane
    expect(snapshot.sources.queue).toMatchObject({ state: 'healthy', rows: 2, dropped: 0, unhinted: 2 });
    expect(snapshot.starved.open_rows).toBe(2);
    expect(JSON.stringify(snapshot)).not.toContain('/Users/x/prompts');
  });

  it('counts each READY job once across lane hints and open supply', async () => {
    const dir = join(scratch, 'queue');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'ready.tsv'), [
      'RQ-A\tphantom\tclaude\twork\tprompts/a.md',
      'RQ-A\tphantom\tdevin\twork\tprompts/a.md',
      'RQ-A\tphantom\t\twork\tprompts/a.md',
      'RQ-B\tphantom\t\twork\tprompts/b.md',
      'RQ-B\tphantom\tclaude\twork\tprompts/b.md',
      'RQ-C\tphantom\tdevin\twork\tprompts/c.md',
    ].join('\n'));
    const snapshot = await getFleetLaneSnapshot({
      queueDir: dir, budgetsDir: join(scratch, 'budgets'), usageLogPaths: [], now: () => ANCHOR,
    });
    const byLane = new Map(snapshot.lanes.map(l => [l.lane, l]));
    expect(byLane.get('claude')!.queueDepth).toBe(1);
    expect(byLane.get('devin')!.queueDepth).toBe(1);
    expect(snapshot.sources.queue).toMatchObject({ state: 'healthy', rows: 2, dropped: 0, unhinted: 1 });
    expect(snapshot.starved.open_rows).toBe(1);
  });

  it('resolves spec-less rows through a router-queue.md past the ready.tsv bound', async () => {
    // router-queue.md is append-mostly history and outgrows the 4 MiB
    // ready.tsv bound in normal operation. The lane view reads it with the
    // wider bound the other market readers use, so the (attrs) envelope
    // still decides the hint instead of degrading the whole queue read.
    const dir = join(scratch, 'queue');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'ready.tsv'), 'RQ-ENV-BIG\tphantom\tdevin\twork\tprompts/big.md\n');
    const padding = '# archive\n'.repeat(Math.ceil((5 * 1024 * 1024) / 10));
    await writeFile(join(dir, 'router-queue.md'),
      '- READY RQ-ENV-BIG (preferred_lane=claude): hinted job\n' + padding);
    const snapshot = await getFleetLaneSnapshot({
      queueDir: dir, budgetsDir: join(scratch, 'budgets'), usageLogPaths: [], now: () => ANCHOR,
    });
    const byLane = new Map(snapshot.lanes.map(l => [l.lane, l]));
    expect(snapshot.sources.queue).toMatchObject({ state: 'healthy', rows: 1, dropped: 0, unhinted: 0 });
    expect(byLane.get('claude')!.queueDepth).toBe(1);
    expect(snapshot.starved.open_rows).toBe(0);
  });

  it('marks the queue read degraded when router-queue.md exceeds its bound', async () => {
    // Past the envelope bound the file is unreadable evidence: the snapshot
    // reports degraded queue sources and null supply counts, never a
    // lane-column guess.
    const dir = join(scratch, 'queue');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'ready.tsv'), 'READY\tRQ-1\tdevin\n');
    await writeFile(join(dir, 'router-queue.md'), '- READY RQ-1 (preferred_lane=devin): job\n');
    await truncate(join(dir, 'router-queue.md'), 33 * 1024 * 1024);
    const snapshot = await getFleetLaneSnapshot({
      queueDir: dir, budgetsDir: join(scratch, 'budgets'), usageLogPaths: [], now: () => ANCHOR,
    });
    expect(snapshot.sources.queue).toMatchObject({ state: 'degraded', rows: 0 });
    expect(snapshot.starved.open_rows).toBeNull();
  });

  it('marks a present-but-corrupt file degraded and still projects its rows', async () => {
    const dir = join(scratch, 'queue');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'ready.tsv'), 'READY\tRQ-1\tdevin\n\x00binary junk\x00\n');
    const snapshot = await getFleetLaneSnapshot({
      queueDir: dir, budgetsDir: join(scratch, 'budgets'),
      usageLogPaths: [], now: () => ANCHOR,
    });
    expect(snapshot.sources.queue.state).toBe('degraded');
    expect(snapshot.sources.queue.dropped).toBe(1);
    const devin = snapshot.lanes.find(l => l.lane === 'devin')!;
    expect(devin.queueDepth).toBe(1);      // surviving row still counts
    expect(devin.liveJobs).toBeNull();      // surviving ready rows cannot establish running count
  });
});

// ---------------------------------------------------------------------------
// formatFleetLanes + cmdFleet lanes
// ---------------------------------------------------------------------------

describe('formatFleetLanes', () => {
  it('renders the lane table and source line without color', async () => {
    const snapshot = await getFleetLaneSnapshot(fixtureOptions);
    const out = formatFleetLanes(snapshot);
    expect(out).toContain('lane');
    expect(out).toContain('merges/h');
    expect(out).toContain('devin');
    expect(out).toContain('12.5 ACU');
    expect(out).not.toContain('64% weekly · 3 credits');
    expect(out).toContain('sources: ready.tsv healthy (6 rows)');
    expect(out).not.toContain('\x1b[');
  });
});

describe('cmdFleet lanes', () => {
  it('prints the raw snapshot as JSON against the fixture', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    expect(await cmdFleet(['lanes', '--queue-dir', FIXTURE_QUEUE, '--json'])).toBe(0);
    expect(log).toHaveBeenCalledTimes(1);
    const snapshot = JSON.parse(log.mock.calls[0]![0] as string) as FleetLaneSnapshot;
    expect(snapshot.schema).toBe('fleet.lanes.v1');
    expect(snapshot.lanes.find(l => l.lane === 'devin')).toMatchObject({ queueDepth: 2, liveJobs: 1 });
  });

  it('prints the human table against the fixture', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    expect(await cmdFleet(['lanes', '--queue-dir', FIXTURE_QUEUE])).toBe(0);
    const out = log.mock.calls.map(c => String(c[0])).join('\n');
    expect(out).toContain('devin');
    expect(out).toContain('12.5 ACU');
  });

  it('exits 2 on a relative --queue-dir and on unknown options', async () => {
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    expect(await cmdFleet(['lanes', '--queue-dir', 'relative/dir'])).toBe(2);
    expect(err.mock.calls.map(c => String(c[0])).join('')).toContain('absolute path');
    err.mockClear();
    expect(await cmdFleet(['lanes', '--bogus'])).toBe(2);
    expect(err.mock.calls.map(c => String(c[0])).join('')).toContain('unknown option');
    err.mockClear();
    expect(await cmdFleet(['lanes', '--queue-dir'])).toBe(2); // missing value
  });

  it('never throws when every source is absent', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    expect(await cmdFleet(['lanes', '--queue-dir', join(scratch, 'absent'), '--json'])).toBe(0);
    const snapshot = JSON.parse(log.mock.calls[0]![0] as string) as FleetLaneSnapshot;
    expect(snapshot.sources.queue.state).toBe('missing');
    expect(snapshot.lanes.every(l => l.queueDepth === null)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// GET /api/fleet/lanes — loopback route serves the same projection.
// ---------------------------------------------------------------------------

describe('GET /api/fleet/lanes', () => {
  function get(url: string, port: number): Promise<{ statusCode: number; body: string }> {
    return new Promise((resolvePromise, reject) => {
      const parsed = new URL(url);
      const req = http.request(
        {
          hostname: parsed.hostname, port, path: parsed.pathname + parsed.search,
          method: 'GET', headers: { Host: `127.0.0.1:${port}`, ...readAuthHeaders(port) },
        },
        (res) => {
          let data = '';
          res.on('data', (c: Buffer) => { data += c.toString(); });
          res.on('end', () => resolvePromise({ statusCode: res.statusCode ?? 0, body: data }));
        },
      );
      req.on('error', reject);
      req.end();
    });
  }

  it('returns a fleet.lanes.v1 snapshot on the loopback server', async () => {
    const h = await startServer(makeCfg(), { port: 0, open: false, allowDispatch: false });
    openHandles.push(h);
    const res = await get(`${h.url}/api/fleet/lanes`, h.port);
    expect(res.statusCode).toBe(200);
    const snapshot = JSON.parse(res.body) as FleetLaneSnapshot;
    expect(snapshot.schema).toBe('fleet.lanes.v1');
    expect(snapshot.readOnly).toBe(true);
    expect(Array.isArray(snapshot.lanes)).toBe(true);
    // Default queue dir is absent under the isolated test HOME → honest nulls.
    expect(snapshot.sources.queue.state).toBe('missing');
    expect(JSON.stringify(snapshot)).not.toContain(process.env.HOME ?? 'IMPOSSIBLE');
  });
});
