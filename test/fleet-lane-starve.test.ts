import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';
import { cmdFleetLaneStarve, findStarvedLanes as cliFindStarvedLanes } from '../src/cli/fleet-lane-starve.js';
import { DISKGUARD_SUFFIX, FILLER_ID, diskGuardedJobIds, findStarvedLanes, isParkedReadyRow } from '../src/core/fleet/lane-starve.js';
import { readyAdmissionKey } from '../src/core/fleet/unfed-market.js';

let dir: string;
const saved = process.env.ASHLR_RUNS_DIR;
const savedDiskFree = process.env.DISKGUARD_FREE_GB;
const NOW = Date.parse('2026-11-26T12:00:00Z');

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lane-starve-'));
  mkdirSync(join(dir, 'queue'));
  process.env.ASHLR_RUNS_DIR = dir;
  delete process.env.DISKGUARD_FREE_GB;
  vi.spyOn(Date, 'now').mockReturnValue(NOW);
});
afterEach(() => {
  vi.restoreAllMocks();
  if (saved === undefined) delete process.env.ASHLR_RUNS_DIR;
  else process.env.ASHLR_RUNS_DIR = saved;
  if (savedDiskFree === undefined) delete process.env.DISKGUARD_FREE_GB;
  else process.env.DISKGUARD_FREE_GB = savedDiskFree;
  rmSync(dir, { recursive: true, force: true });
});

/** Pins the disk-gate reading through dispatchd's own DISKGUARD_TEST seam: `freeGb` stands in for statfs. */
function diskGuardSeam(freeGb: number): void {
  writeFileSync(join(dir, 'DISKGUARD_TEST'), '');
  process.env.DISKGUARD_FREE_GB = String(freeGb);
}

const STATUS = JSON.stringify({
  last_tick: new Date(NOW).toISOString(),
  lanes: {
    'claude-api': { running: 1, target: 3, queued: 4 },
    codex: { running: 2, target: 2, queued: 9 },
    devin: { running: 0, target: 2, queued: 0 },
  },
});
const READY = [
  ['RQ-X-A123456Q8', 'p1', 'claude-api'],
  ['RQ-Y-A12345Q8', 'p1', 'claude-api'],
  ['RQ-Z-A9999999Q8', 'p2', 'claude-api'],
  ['RQ-W', 'p1', 'codex'],
].map(r => r.join('\t')).join('\n') + '\n';

async function run(args: string[] = ['--json']) {
  const out = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  out.mockClear();
  const code = await cmdFleetLaneStarve(args);
  return { code, lines: out.mock.calls.map(c => String(c[0])) };
}

describe('FILLER_ID', () => {
  it('needs A, 6+ digits and Q8 at the end', () => {
    expect(FILLER_ID.test('RQ-A123456Q8')).toBe(true);
    expect(FILLER_ID.test('RQ-A12345Q8')).toBe(false);
    expect(FILLER_ID.test('RQ-A123456Q8X')).toBe(false);
  });
});

describe('findStarvedLanes', () => {
  it('keeps only lanes below target with queued work and splits ready rows', () => {
    expect(findStarvedLanes(STATUS, READY)).toEqual({
      lanes: [
        { lane: 'claude-api', running: 1, target: 3, queued: 4, ready: 3, filler: 2, real: 1, blocked: null, scored: null, diskguarded: null },
      ],
      openRows: 0,
      openFiller: 0,
      openReal: 0,
      diskGuardedRows: null,
      fleetStop: null,
      fleetStopWhy: null,
      admissionClosed: false,
    });
  });
  it('does not count parked or comment rows as ready supply', () => {
    const ready = [
      'RQ-A123456Q8\tp1\tclaude-api\twork\tprompt',
      'RQ-REAL\tp1\tclaude-api\twork\tprompt',
      // Status-first parked dialect: the marker leads and the real lane sits in the lane cell.
      'PARKED-DEP.claude-api\tRQ-PARKED-1\tclaude-api\twork\tphantom\tprompt',
      // Lane-column parked dialect: the marker sits in the lane cell.
      'RQ-PARKED-2\tphantom\tPARKED-DEP.codex\twork\tprompt',
      'RQ-PARKED-3\tphantom\tPARKED-HOLD.devin\twork\tprompt',
      // Comments are not rows, even when they contain tabs.
      '# fleet note\twith\ttabs',
    ].join('\n');
    expect(findStarvedLanes(STATUS, ready)).toEqual({
      lanes: [
        { lane: 'claude-api', running: 1, target: 3, queued: 4, ready: 2, filler: 1, real: 1, blocked: null, scored: null, diskguarded: null },
      ],
      openRows: 0,
      openFiller: 0,
      openReal: 0,
      diskGuardedRows: null,
      fleetStop: null,
      fleetStopWhy: null,
      admissionClosed: false,
    });
  });
  it('does not count parked rows or comments as runnable work', () => {
    const ready = [
      'RQ-X-A123456Q8\tp1\tclaude-api',
      'PARKED-DEP.claude-api\tRQ-PD1\tclaude-api\twork\tphantom\t/prompt',
      'RQ-PD2\tphantom\tPARKED-DEP.claude-api\twork\t/prompt',
      'PARKED-MERGERATE.codex\tRQ-PM1\tcodex\twork\trepo\t/prompt',
      '# note\tbogus\tclaude-api',
    ].join('\n');
    expect(findStarvedLanes(STATUS, ready)).toEqual({
      lanes: [
        { lane: 'claude-api', running: 1, target: 3, queued: 4, ready: 1, filler: 1, real: 0, blocked: null, scored: null, diskguarded: null },
      ],
      openRows: 0,
      openFiller: 0,
      openReal: 0,
      diskGuardedRows: null,
      fleetStop: null,
      fleetStopWhy: null,
      admissionClosed: false,
    });
  });
  it('keeps the CLI reader export compatible', () => {
    expect(cliFindStarvedLanes).toBe(findStarvedLanes);
  });
  it.each(['PARKED-DEP', 'parked-hold', 'PARKEDx'])('recognizes %s in either parked encoding', marker => {
    expect(isParkedReadyRow([marker, 'job', 'claude-api'])).toBe(true);
    expect(isParkedReadyRow(['job', 'repo', marker])).toBe(true);
    expect(isParkedReadyRow(['job', 'repo', 'claude-api'])).toBe(false);
  });
  it('reads the job id from status-first rows', () => {
    const ready = 'READY\tRQ-SF-A123456Q8\tclaude-api\twork\tphantom\t/prompt';
    expect(findStarvedLanes(STATUS, ready)).toEqual({
      lanes: [
        { lane: 'claude-api', running: 1, target: 3, queued: 4, ready: 1, filler: 1, real: 0, blocked: null, scored: null, diskguarded: null },
      ],
      openRows: 0,
      openFiller: 0,
      openReal: 0,
      diskGuardedRows: null,
      fleetStop: null,
      fleetStopWhy: null,
      admissionClosed: false,
    });
  });
  it('counts only bare and ready rows when the snapshot includes other statuses', () => {
    const ready = [
      'RQ-BARE\tp1\tclaude-api\twork\tprompt',
      'ready\tRQ-SF-A123456Q8\tclaude-api\twork\tphantom\t/prompt',
      'CLAIMED\tRQ-CLAIMED-A123456Q8\tclaude-api\twork\tphantom\t/prompt',
      'running\tRQ-RUNNING\tclaude-api\twork\tphantom\t/prompt',
      'DONE\tRQ-DONE\tclaude-api\twork\tphantom\t/prompt',
    ].join('\n');
    expect(findStarvedLanes(STATUS, ready)).toEqual({
      lanes: [
        { lane: 'claude-api', running: 1, target: 3, queued: 4, ready: 2, filler: 1, real: 1, blocked: null, scored: null, diskguarded: null },
      ],
      openRows: 0,
      openFiller: 0,
      openReal: 0,
      diskGuardedRows: null,
      fleetStop: null,
      fleetStopWhy: null,
      admissionClosed: false,
    });
  });
  it('counts dispatcher rows by the market-resolved lane hint, not the lane column', () => {
    const both = JSON.stringify({
      lanes: {
        'claude-api': { running: 1, target: 3, queued: 4 },
        codex: { running: 0, target: 2, queued: 3 },
      },
    });
    const ready = [
      // The requirements preferred_lane wins over the lane column.
      'RQ-MOVED-1\tphantom\tclaude-api\twork\t/prompt\t{"preferred_lane":"codex"}',
      'RQ-STAY-1\tphantom\tclaude-api\twork\t/prompt',
      // A spec-less row resolves its hint through the router-queue envelope.
      'RQ-ENV-1\tphantom\tclaude-api\twork\t/prompt',
    ].join('\n');
    const router = '- READY RQ-ENV-1 (lane=codex tier=work): envelope-hinted job\n';
    expect(findStarvedLanes(both, ready, router)).toEqual({
      lanes: [
        { lane: 'claude-api', running: 1, target: 3, queued: 4, ready: 1, filler: 0, real: 1, blocked: null, scored: null, diskguarded: null },
        { lane: 'codex', running: 0, target: 2, queued: 3, ready: 2, filler: 0, real: 2, blocked: null, scored: null, diskguarded: null },
      ],
      openRows: 0,
      openFiller: 0,
      openReal: 0,
      diskGuardedRows: null,
      fleetStop: null,
      fleetStopWhy: null,
      admissionClosed: false,
    });
  });
  it('reports lane-open market rows once as openRows and never counts market-invalid rows', () => {
    const ready = [
      // Explicit null preferred_lane is lane-open shared supply.
      'RQ-OPEN-1\tphantom\tclaude-api\twork\t/prompt\t{"preferred_lane":null}',
      // An empty lane cell with no spec is lane-open too.
      'RQ-OPEN-2\tphantom\t\twork\t/prompt',
      // Rows the market would reject are dead work: bad preferred_lane and bad JSON.
      'RQ-DEAD-1\tphantom\tclaude-api\twork\t/prompt\t{"preferred_lane":"NOT_A_LANE"}',
      'RQ-DEAD-2\tphantom\tclaude-api\twork\t/prompt\tnot-json',
      'RQ-KEEP-A123456Q8\tphantom\tclaude-api\twork\t/prompt',
    ].join('\n');
    expect(findStarvedLanes(STATUS, ready)).toEqual({
      lanes: [
        { lane: 'claude-api', running: 1, target: 3, queued: 4, ready: 1, filler: 1, real: 0, blocked: null, scored: null, diskguarded: null },
      ],
      openRows: 2,
      openFiller: 0,
      openReal: 2,
      diskGuardedRows: null,
      fleetStop: null,
      fleetStopWhy: null,
      admissionClosed: false,
    });
  });
  it('counts a market hint naming no status lane as lane-open supply', () => {
    const ready = [
      // The market routes an unknown-lane hint like open work
      // (unknown_preference override, identical eligibility): shared supply.
      'RQ-GHOST\tphantom\tclaude-api\twork\t/prompt\t{"preferred_lane":"ghost"}',
      // A local-execution hint whose lane is not running is dead supply on
      // every lane (local_execution_required), never open work.
      'RQ-LOCALGHOST\tphantom\tclaude-api\twork\t/prompt\t{"preferred_lane":"omlx"}',
      'RQ-KEEP-A123456Q8\tphantom\tclaude-api\twork\t/prompt',
    ].join('\n');
    expect(findStarvedLanes(STATUS, ready)).toEqual({
      lanes: [
        { lane: 'claude-api', running: 1, target: 3, queued: 4, ready: 1, filler: 1, real: 0, blocked: null, scored: null, diskguarded: null },
      ],
      openRows: 1,
      openFiller: 0,
      openReal: 1,
      diskGuardedRows: null,
      fleetStop: null,
      fleetStopWhy: null,
      admissionClosed: false,
    });
  });
  it('splits lane-open rows into filler and real under the same FILLER_ID rule', () => {
    const ready = [
      // Lane-open filler: the id marks autopilot padding, so it lands in openFiller.
      'RQ-FILL-A123456Q8\tphantom\t\twork\t/prompt',
      // Lane-open real work and a lane-bound filler row for contrast.
      'RQ-OPEN-REAL\tphantom\t\twork\t/prompt',
      'RQ-LANE-FILL-A7654321Q8\tphantom\tclaude-api\twork\t/prompt',
    ].join('\n');
    expect(findStarvedLanes(STATUS, ready)).toEqual({
      lanes: [
        { lane: 'claude-api', running: 1, target: 3, queued: 4, ready: 1, filler: 1, real: 0, blocked: null, scored: null, diskguarded: null },
      ],
      openRows: 2,
      openFiller: 1,
      openReal: 1,
      diskGuardedRows: null,
      fleetStop: null,
      fleetStopWhy: null,
      admissionClosed: false,
    });
  });
  it('resolves a spec-less row through its router-queue envelope lane attr', () => {
    const both = JSON.stringify({
      lanes: {
        'claude-api': { running: 1, target: 3, queued: 4 },
        codex: { running: 0, target: 2, queued: 3 },
      },
    });
    const ready = 'RQ-ENV-2\tphantom\tclaude-api\twork\t/prompt';
    const router = '- READY RQ-ENV-2 (preferred_lane=codex): envelope job\n';
    expect(findStarvedLanes(both, ready, router).lanes).toEqual([
      { lane: 'claude-api', running: 1, target: 3, queued: 4, ready: 0, filler: 0, real: 0, blocked: null, scored: null, diskguarded: null },
      { lane: 'codex', running: 0, target: 2, queued: 3, ready: 1, filler: 0, real: 1, blocked: null, scored: null, diskguarded: null },
    ]);
    // Without the envelope the lane column stands, exactly like the market's fallback.
    expect(findStarvedLanes(both, ready).lanes).toEqual([
      { lane: 'claude-api', running: 1, target: 3, queued: 4, ready: 1, filler: 0, real: 1, blocked: null, scored: null, diskguarded: null },
      { lane: 'codex', running: 0, target: 2, queued: 3, ready: 0, filler: 0, real: 0, blocked: null, scored: null, diskguarded: null },
    ]);
  });
  it('attributes each job to its first valid ready row across queue formats and lane hints', () => {
    const status = JSON.stringify({ lanes: {
      'claude-api': { running: 1, target: 3, queued: 4 },
      codex: { running: 0, target: 2, queued: 3 },
    } });
    const ready = [
      'RQ-OPEN\tphantom\tclaude-api\twork\t/prompt\tnot-json',
      'RQ-OPEN\tphantom\t\twork\t/prompt',
      'READY\tRQ-OPEN\tcodex\twork\tphantom\t/prompt',
      'PARKED-DEP.codex\tRQ-FIRST-A123456Q8\tcodex\twork\tphantom\t/prompt',
      'READY\tRQ-FIRST-A123456Q8\tclaude-api\twork\tphantom\t/prompt',
      'RQ-FIRST-A123456Q8\tphantom\t\twork\t/prompt',
      'RQ-FIRST-A123456Q8\tphantom\tcodex\twork\t/prompt',
      'RQ-SECOND\tphantom\tcodex\twork\t/prompt',
      'RQ-SECOND\tphantom\tcodex\twork\t/prompt',
    ].join('\n');
    expect(findStarvedLanes(status, ready)).toEqual({
      lanes: [
        { lane: 'claude-api', running: 1, target: 3, queued: 4, ready: 1, filler: 1, real: 0, blocked: null, scored: null, diskguarded: null },
        { lane: 'codex', running: 0, target: 2, queued: 3, ready: 1, filler: 0, real: 1, blocked: null, scored: null, diskguarded: null },
      ],
      openRows: 1,
      openFiller: 0,
      openReal: 1,
      diskGuardedRows: null,
      fleetStop: null,
      fleetStopWhy: null,
      admissionClosed: false,
    });
  });
  it('rejects malformed status', () => {
    expect(() => findStarvedLanes('{"lanes":{"a":{"running":"1"}}}', '')).toThrow();
  });
  it('skips a lane at its shed launch ceiling', () => {
    const shed = JSON.stringify({ lanes: { codex: { running: 1, target: 3, effective_target: 1, queued: 4 } } });
    expect(findStarvedLanes(shed, '')).toEqual({ lanes: [], openRows: 0, openFiller: 0, openReal: 0, diskGuardedRows: null, fleetStop: null, fleetStopWhy: null, admissionClosed: false });
    const room = JSON.stringify({ lanes: { codex: { running: 0, target: 3, effective_target: 1, queued: 4 } } });
    expect(findStarvedLanes(room, '')).toEqual({
      lanes: [
        { lane: 'codex', running: 0, target: 1, queued: 4, ready: 0, filler: 0, real: 0, blocked: null, scored: null, diskguarded: null },
      ],
      openRows: 0,
      openFiller: 0,
      openReal: 0,
      diskGuardedRows: null,
      fleetStop: null,
      fleetStopWhy: null,
      admissionClosed: false,
    });
  });
  it('reports openRows null when ready.tsv is absent', () => {
    expect(findStarvedLanes(STATUS, null)).toEqual({
      lanes: [
        { lane: 'claude-api', running: 1, target: 3, queued: 4, ready: null, filler: null, real: null, blocked: null, scored: null, diskguarded: null },
      ],
      openRows: null,
      openFiller: null,
      openReal: null,
      diskGuardedRows: null,
      fleetStop: null,
      fleetStopWhy: null,
      admissionClosed: false,
    });
  });
  it('tallies work-market blocked codes over each starved lane\'s own ready rows', () => {
    const status = JSON.stringify({
      last_tick: new Date(NOW).toISOString(),
      lanes: {
        claude: { running: 1, target: 3, queued: 2 },
        'codex-personal': { running: 0, target: 1, queued: 1 },
      },
    });
    const ready = [
      'RQ-B1\tphantom\tclaude\twork\t/prompt',
      'RQ-B2\tphantom\tclaude\twork\t/prompt\t{"preferred_lane":"claude","needs":["secrets:x"]}',
      'RQ-CP1\tphantom\tcodex-personal\twork\t/prompt',
    ].join('\n');
    const market = {
      slots: '{}',
      budget: JSON.stringify({ claude: { weekly_used_pct: 100 } }),
      nowMs: NOW,
    };
    expect(findStarvedLanes(status, ready, null, NOW, market)).toEqual({
      lanes: [
        {
          lane: 'claude', running: 1, target: 3, queued: 2, ready: 2, filler: 0, real: 2,
          blocked: { missing_capability: 1, quota_exhausted: 2 }, scored: 2, diskguarded: null,
        },
        {
          lane: 'codex-personal', running: 0, target: 1, queued: 1, ready: 1, filler: 0, real: 1,
          blocked: { deferred_after_selection: 1 }, scored: 1, diskguarded: null,
        },
      ],
      openRows: 0,
      openFiller: 0,
      openReal: 0,
      diskGuardedRows: null,
      fleetStop: null,
      fleetStopWhy: null,
      admissionClosed: false,
    });
  });
  it('tallies a prototype-named journal reason code numerically', () => {
    // MARKET_REASON_CODE admits 'constructor' — the one Object.prototype
    // member matching its shape. The blocked tally must count it as an own
    // numeric key: a plain `{}` tally resolving the inherited constructor
    // through `?? 0` writes "function Object() { [native code] }1" — a
    // string — into a field the report types as numbers.
    const status = JSON.stringify({
      last_tick: new Date(NOW).toISOString(),
      lanes: { claude: { running: 1, target: 3, queued: 1 } },
    });
    const ready = 'RQ-A\tphantom\tclaude\twork\t/prompt';
    const market = { slots: '{}', nowMs: NOW, emptySkips: new Map([['RQ-A', 'constructor']]) };
    const { lanes } = findStarvedLanes(status, ready, null, NOW, market);
    expect(lanes[0]!.blocked).toEqual({ constructor: 1 });
    expect(typeof lanes[0]!.blocked!['constructor']).toBe('number');
  });
  it('scores only market-evaluated rows: tolerant dialects leave scored at zero', () => {
    const market = { slots: '{}', nowMs: NOW };
    const { lanes } = findStarvedLanes(STATUS, READY, null, NOW, market);
    expect(lanes).toEqual([
      { lane: 'claude-api', running: 1, target: 3, queued: 4, ready: 3, filler: 2, real: 1, blocked: {}, scored: 0, diskguarded: null },
    ]);
  });
  it('drops dispatchd candidate-gate rejections from every tally like the dispatcher', () => {
    // A row whose (repo, prompt) pair failed dispatchd's filesystem gate never
    // reaches the market or _waiting there, so it leaves ready/real/scored
    // here too — the surviving row alone is scored supply.
    const status = JSON.stringify({
      last_tick: new Date(NOW).toISOString(),
      lanes: { claude: { running: 1, target: 3, queued: 2 } },
    });
    const ready = [
      'RQ-OK\tphantom\tclaude\twork\t/prompt-ok',
      'RQ-DEAD\tphantom\tclaude\twork\t/prompt-dead',
    ].join('\n');
    const market = {
      slots: '{}', nowMs: NOW,
      admission: new Map([[readyAdmissionKey('phantom', '/prompt-dead'), 'repo_missing' as const]]),
    };
    const { lanes } = findStarvedLanes(status, ready, null, NOW, market);
    expect(lanes).toEqual([
      {
        lane: 'claude', running: 1, target: 3, queued: 2, ready: 1, filler: 0, real: 1,
        blocked: { deferred_after_selection: 1 }, scored: 1, diskguarded: null,
      },
    ]);
  });
  it('keeps blocked null when the market inputs cannot be read', () => {
    for (const market of [{}, { slots: 'not json' }, { slots: null }]) {
      const { lanes } = findStarvedLanes(STATUS, READY, null, NOW, market);
      expect(lanes[0]).toMatchObject({ blocked: null, scored: null, diskguarded: null });
    }
  });
  it('judges adaptive signals against the report instant by default', () => {
    const status = JSON.stringify({
      last_tick: new Date(NOW).toISOString(),
      lanes: { claude: { running: 1, target: 3, queued: 1 } },
    });
    const ready = 'RQ-AD\tphantom\tclaude\twork\t/prompt';
    const stale = JSON.stringify({ ts: NOW / 1000 - 400, lanes: { claude: { backoff: true } } });
    const fresh = JSON.stringify({ ts: NOW / 1000 - 60, lanes: { claude: { backoff: true } } });
    const base = { slots: '{}', nowMs: NOW };
    expect(findStarvedLanes(status, ready, null, NOW, { ...base, adaptive: stale }).lanes[0]!.blocked)
      .toEqual({ deferred_after_selection: 1 });
    expect(findStarvedLanes(status, ready, null, NOW, { ...base, adaptive: fresh }).lanes[0]!.blocked)
      .toEqual({ provider_backoff: 1 });
    // nowMs omitted falls back to the now argument.
    const { nowMs: _drop, ...noNow } = base;
    expect(findStarvedLanes(status, ready, null, NOW, { ...noNow, adaptive: fresh }).lanes[0]!.blocked)
      .toEqual({ provider_backoff: 1 });
  });
  it('collects job ids from .diskguard marker names only', () => {
    expect(DISKGUARD_SUFFIX).toBe('.diskguard');
    expect([...diskGuardedJobIds(['RQ-A.diskguard', 'RQ-B.rc', 'notes.txt', 'RQ-C.diskguard', 'x.diskguard.bak'])].sort())
      .toEqual(['RQ-A', 'RQ-C']);
    expect(diskGuardedJobIds([]).size).toBe(0);
  });
  it('counts disk-guarded market rows per lane and in total, skipping tolerant dialects', () => {
    const status = JSON.stringify({
      last_tick: new Date(NOW).toISOString(),
      lanes: {
        claude: { running: 1, target: 3, queued: 3 },
        codex: { running: 0, target: 2, queued: 2 },
      },
    });
    const ready = [
      'RQ-D1\tphantom\tclaude\twork\t/prompt',
      'RQ-D2\tphantom\tclaude\twork\t/prompt',
      'RQ-D3\tphantom\tcodex\twork\t/prompt',
      // A tolerant three-cell row is not a dispatcher job: its mark never counts.
      'RQ-D4\tp1\tcodex',
      // Lane-open market rows count in the total but in no lane's tally.
      'RQ-OPEN-D\tphantom\tclaude\twork\t/prompt\t{"preferred_lane":null}',
    ].join('\n');
    const marks = new Set(['RQ-D1', 'RQ-D3', 'RQ-D4', 'RQ-OPEN-D', 'RQ-GONE']);
    const { lanes, openRows, diskGuardedRows } = findStarvedLanes(status, ready, null, NOW, undefined, marks);
    expect(openRows).toBe(1);
    // claude: RQ-D1 marked; codex: RQ-D3 marked (RQ-D4 is tolerant); the open
    // row is marked too, so the total is 3 while the per-lane sum is 2.
    expect(diskGuardedRows).toBe(3);
    expect(lanes).toEqual([
      { lane: 'claude', running: 1, target: 3, queued: 3, ready: 2, filler: 0, real: 2, blocked: null, scored: null, diskguarded: 1 },
      { lane: 'codex', running: 0, target: 2, queued: 2, ready: 2, filler: 0, real: 2, blocked: null, scored: null, diskguarded: 1 },
    ]);
  });
  it('keeps disk-guard counts null when no mark set is provided', () => {
    for (const marks of [undefined, null]) {
      const { lanes, diskGuardedRows } = findStarvedLanes(STATUS, READY, null, NOW, undefined, marks);
      expect(diskGuardedRows).toBeNull();
      expect(lanes[0]!.diskguarded).toBeNull();
    }
    // A provided empty listing is a real zero, not unknown.
    const { lanes, diskGuardedRows } = findStarvedLanes(STATUS, READY, null, NOW, undefined, new Set());
    expect(diskGuardedRows).toBe(0);
    expect(lanes[0]!.diskguarded).toBe(0);
  });
});

describe('cmdFleetLaneStarve', () => {
  it('prints JSON and exits 1 with FILLER_HOLD reported', async () => {
    writeFileSync(join(dir, 'queue', 'status.json'), STATUS);
    writeFileSync(join(dir, 'queue', 'ready.tsv'), READY);
    writeFileSync(join(dir, 'queue', 'FILLER_HOLD'), '');
    const { code, lines } = await run();
    expect(code).toBe(1);
    const report = JSON.parse(lines[0]!);
    expect(report.filler_hold).toBe(true);
    expect(report.open_rows).toBe(0);
    expect(report.lanes[0]).toMatchObject({ lane: 'claude-api', filler: 2, real: 1 });
  });
  it('resolves spec-less rows through router-queue.md and reports open_rows', async () => {
    writeFileSync(join(dir, 'queue', 'status.json'), STATUS);
    writeFileSync(join(dir, 'queue', 'ready.tsv'), [
      'RQ-ENV-1\tphantom\tclaude-api\twork\t/prompt',
      'RQ-OPEN-1\tphantom\tclaude-api\twork\t/prompt\t{"preferred_lane":null}',
    ].join('\n'));
    writeFileSync(join(dir, 'queue', 'router-queue.md'), '- READY RQ-ENV-1 (lane=codex): job\n');
    const { code, lines } = await run();
    expect(code).toBe(1);
    const report = JSON.parse(lines[0]!);
    expect(report.open_rows).toBe(1);
    expect(report.open_filler).toBe(0);
    expect(report.open_real).toBe(1);
    expect(report.lanes[0]).toMatchObject({ lane: 'claude-api', ready: 0, filler: 0, real: 0 });
  });
  it('prints the lane-open count split into filler and real in text output', async () => {
    writeFileSync(join(dir, 'queue', 'status.json'), STATUS);
    writeFileSync(join(dir, 'queue', 'ready.tsv'), [
      'RQ-OPEN-1\tphantom\tclaude-api\twork\t/prompt\t{"preferred_lane":null}',
      'RQ-OPEN-A123456Q8\tphantom\tclaude-api\twork\t/prompt\t{"preferred_lane":null}',
    ].join('\n'));
    const { code, lines } = await run([]);
    expect(code).toBe(1);
    expect(lines).toContain('2 lane-open row(s) can run on any lane (1 filler + 1 real).');
  });
  it('prints unknown in plain text when ready.tsv is missing', async () => {
    writeFileSync(join(dir, 'queue', 'status.json'), STATUS);
    const { code, lines } = await run([]);
    expect(code).toBe(1);
    expect(lines).toEqual(['claude-api: 1/3 running, 4 queued; ready unknown; blocked unknown; disk-guard unknown']);
  });
  it.each([
    { readyFile: null, count: null },
    { readyFile: '', count: 0 },
  ])('reports $count in JSON with ready.tsv contents $readyFile', async ({ readyFile, count }) => {
    writeFileSync(join(dir, 'queue', 'status.json'), STATUS);
    if (readyFile !== null) writeFileSync(join(dir, 'queue', 'ready.tsv'), readyFile);
    const { code, lines } = await run();
    expect(code).toBe(1);
    const report = JSON.parse(lines[0]!);
    expect(report.lanes).toEqual([
      { lane: 'claude-api', running: 1, target: 3, queued: 4, ready: count, filler: count, real: count, blocked: null, scored: null, diskguarded: null },
    ]);
    expect(report.open_rows).toBe(readyFile === null ? null : 0);
    expect(report.open_filler).toBe(readyFile === null ? null : 0);
    expect(report.open_real).toBe(readyFile === null ? null : 0);
    expect(report.disk_guarded_rows).toBeNull();
  });
  it('reports disk-guarded rows from queue/run marks in JSON', async () => {
    writeFileSync(join(dir, 'queue', 'status.json'), JSON.stringify({
      last_tick: new Date(NOW).toISOString(),
      lanes: { claude: { running: 1, target: 3, queued: 2 } },
    }));
    writeFileSync(join(dir, 'queue', 'ready.tsv'), [
      'RQ-D1\tphantom\tclaude\twork\t/prompt',
      'RQ-D2\tphantom\tclaude\twork\t/prompt',
    ].join('\n'));
    mkdirSync(join(dir, 'queue', 'run'), { recursive: true });
    writeFileSync(join(dir, 'queue', 'run', 'RQ-D1.diskguard'), '');
    // Non-mark run entries are ignored, and a mark for a job not waiting does not count.
    writeFileSync(join(dir, 'queue', 'run', 'RQ-D2.rc'), '0');
    writeFileSync(join(dir, 'queue', 'run', 'RQ-GONE.diskguard'), '');
    const { code, lines } = await run();
    expect(code).toBe(1);
    const report = JSON.parse(lines[0]!);
    expect(report.disk_guarded_rows).toBe(1);
    expect(report.lanes[0]).toMatchObject({ lane: 'claude', diskguarded: 1 });
  });
  it('prints disk-guarded counts and the disk-guard footer in text', async () => {
    writeFileSync(join(dir, 'queue', 'status.json'), JSON.stringify({
      last_tick: new Date(NOW).toISOString(),
      lanes: { claude: { running: 1, target: 3, queued: 2 } },
    }));
    writeFileSync(join(dir, 'queue', 'ready.tsv'), 'RQ-D1\tphantom\tclaude\twork\t/prompt');
    mkdirSync(join(dir, 'queue', 'run'), { recursive: true });
    writeFileSync(join(dir, 'queue', 'run', 'RQ-D1.diskguard'), '');
    // Below the reuse-only threshold the marks are live deferral evidence.
    diskGuardSeam(5);
    const { code, lines } = await run([]);
    expect(code).toBe(1);
    expect(lines[0]).toContain('disk-guarded 1');
    expect(lines.join('\n')).toContain('Disk guard: 1 waiting row(s) carry queue/run/*.diskguard');
    expect(lines.join('\n')).not.toContain('stale leftovers');
  });
  it('reports the measured disk gate and calls recovered-volume marks stale leftovers', async () => {
    writeFileSync(join(dir, 'queue', 'status.json'), JSON.stringify({
      last_tick: new Date(NOW).toISOString(),
      lanes: { claude: { running: 1, target: 3, queued: 2 } },
    }));
    writeFileSync(join(dir, 'queue', 'ready.tsv'), 'RQ-D1\tphantom\tclaude\twork\t/prompt');
    mkdirSync(join(dir, 'queue', 'run'), { recursive: true });
    writeFileSync(join(dir, 'queue', 'run', 'RQ-D1.diskguard'), '');
    // Above the reuse-only threshold the carried mark is a stale leftover.
    diskGuardSeam(5000);
    const { code, lines } = await run();
    expect(code).toBe(1);
    const report = JSON.parse(lines[0]!);
    expect(report.disk_guarded_rows).toBe(1);
    expect(report.disk_gate).toEqual({ free_gb: 5000, reuse_only_below_gb: 100, reuse_only: false });
    const text = (await run([])).lines.join('\n');
    expect(text).toContain('still carry queue/run/*.diskguard marks (reads 5000.0 GB free, reuse-only below 100 GB)');
    expect(text).toContain('stale leftovers, not a live block');
  });
  it('prefers dispatchd\'s published disk_free_gb over the live seam for disk_gate', async () => {
    // dispatchd froze disk_free_gb at process start and republishes it on
    // the admission block — the figure its reuse-only verdict derives
    // from. The live seam can disagree with that frozen verdict in both
    // directions; the published sample is the evidence the marks answer to.
    writeFileSync(join(dir, 'queue', 'ready.tsv'), 'RQ-D1\tphantom\tclaude\twork\t/prompt');
    mkdirSync(join(dir, 'queue', 'run'), { recursive: true });
    writeFileSync(join(dir, 'queue', 'run', 'RQ-D1.diskguard'), '');
    const status = (freeGb: number) => JSON.stringify({
      last_tick: new Date(NOW).toISOString(),
      lanes: { claude: { running: 1, target: 3, queued: 2 } },
      admission: { disk_free_gb: freeGb },
    });
    // Published high over a live-low seam: dispatchd is not disk-gating,
    // so the carried mark is a stale leftover even though the volume
    // reads below threshold now.
    writeFileSync(join(dir, 'queue', 'status.json'), status(5000));
    diskGuardSeam(5);
    const stale = JSON.parse((await run()).lines[0]!);
    expect(stale.disk_gate).toEqual({ free_gb: 5000, reuse_only_below_gb: 100, reuse_only: false });
    const staleText = (await run([])).lines.join('\n');
    expect(staleText).toContain('stale leftovers, not a live block');
    // Published low over a live-high seam: the daemon's frozen verdict
    // still holds — the mark is live evidence, not a stale leftover.
    writeFileSync(join(dir, 'queue', 'status.json'), status(5));
    diskGuardSeam(5000);
    const live = JSON.parse((await run()).lines[0]!);
    expect(live.disk_gate).toEqual({ free_gb: 5, reuse_only_below_gb: 100, reuse_only: true });
    const liveText = (await run([])).lines.join('\n');
    expect(liveText).toContain('Disk guard: 1 waiting row(s) carry queue/run/*.diskguard');
    expect(liveText).not.toContain('stale leftovers');
  });
  it('keeps marks as evidence and disk_gate null when no gate reading is supplied', async () => {
    writeFileSync(join(dir, 'queue', 'status.json'), JSON.stringify({
      last_tick: new Date(NOW).toISOString(),
      lanes: { claude: { running: 1, target: 3, queued: 2 } },
    }));
    writeFileSync(join(dir, 'queue', 'ready.tsv'), 'RQ-D1\tphantom\tclaude\twork\t/prompt');
    mkdirSync(join(dir, 'queue', 'run'), { recursive: true });
    writeFileSync(join(dir, 'queue', 'run', 'RQ-D1.diskguard'), '');
    const io = {
      read: async (path: string) => {
        try { return readFileSync(path, 'utf8'); } catch { return null; }
      },
      list: async (dirPath: string) => {
        try { return readdirSync(dirPath); } catch { return null; }
      },
    };
    const out = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const code = await cmdFleetLaneStarve(['--json'], io);
    const report = JSON.parse(String(out.mock.calls[0]![0]));
    expect(code).toBe(1);
    expect(report.disk_guarded_rows).toBe(1);
    expect(report.disk_gate).toBeNull();
  });
  it('reports an unmeasured gate as null fields and keeps the fail-closed footer', async () => {
    writeFileSync(join(dir, 'queue', 'status.json'), JSON.stringify({
      last_tick: new Date(NOW).toISOString(),
      lanes: { claude: { running: 1, target: 3, queued: 2 } },
    }));
    writeFileSync(join(dir, 'queue', 'ready.tsv'), 'RQ-D1\tphantom\tclaude\twork\t/prompt');
    mkdirSync(join(dir, 'queue', 'run'), { recursive: true });
    writeFileSync(join(dir, 'queue', 'run', 'RQ-D1.diskguard'), '');
    const io = {
      read: async (path: string) => {
        try { return readFileSync(path, 'utf8'); } catch { return null; }
      },
      list: async (dirPath: string) => {
        try { return readdirSync(dirPath); } catch { return null; }
      },
      diskGate: async () => ({ freeGb: null, reuseOnlyBelowGb: null, reuseOnly: null }),
    };
    const out = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const code = await cmdFleetLaneStarve([], io);
    expect(code).toBe(1);
    const lines = out.mock.calls.map(c => String(c[0]));
    expect(lines.join('\n')).toContain('Disk guard: 1 waiting row(s) carry queue/run/*.diskguard');
    expect(lines.join('\n')).not.toContain('stale leftovers');
  });
  it('keeps disk-guard counts null when queue/run cannot be listed', async () => {
    writeFileSync(join(dir, 'queue', 'status.json'), STATUS);
    writeFileSync(join(dir, 'queue', 'ready.tsv'), READY);
    const io = {
      read: async (path: string) => {
        try { return readFileSync(path, 'utf8'); } catch { return null; }
      },
      list: async () => null,
    };
    const out = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const code = await cmdFleetLaneStarve(['--json'], io);
    const report = JSON.parse(String(out.mock.calls[0]![0]));
    expect(code).toBe(1);
    expect(report.disk_guarded_rows).toBeNull();
    expect(report.lanes[0].diskguarded).toBeNull();
  });
  it('reports blocked reason codes in JSON when market inputs are readable', async () => {
    writeFileSync(join(dir, 'queue', 'status.json'), JSON.stringify({
      last_tick: new Date(NOW).toISOString(),
      lanes: { claude: { running: 1, target: 3, queued: 2 } },
    }));
    writeFileSync(join(dir, 'queue', 'ready.tsv'), [
      'RQ-B1\tphantom\tclaude\twork\t/prompt',
      'RQ-B2\tphantom\tclaude\twork\t/prompt\t{"preferred_lane":"claude","needs":["secrets:x"]}',
    ].join('\n'));
    writeFileSync(join(dir, 'queue', 'slots.json'), '{}');
    writeFileSync(join(dir, 'queue', 'budget-overrides.json'), JSON.stringify({ claude: { weekly_used_pct: 100 } }));
    const { code, lines } = await run();
    expect(code).toBe(1);
    const report = JSON.parse(lines[0]!);
    expect(report.lanes[0]).toMatchObject({
      lane: 'claude', scored: 2, blocked: { missing_capability: 1, quota_exhausted: 2 },
    });
  });
  it('names dispatchd dead-supply verdicts in blocked codes like fleet unfed', async () => {
    writeFileSync(join(dir, 'queue', 'status.json'), JSON.stringify({
      last_tick: new Date(NOW).toISOString(),
      lanes: { claude: { running: 1, target: 3, queued: 3 } },
    }));
    writeFileSync(join(dir, 'queue', 'ready.tsv'), [
      'RQ-DEAD\tphantom\tclaude\twork\t/prompt',
      'RQ-BATCHED\tphantom\tclaude\twork\t/prompt',
      'RQ-LIVE\tphantom\tclaude\twork\t/prompt',
    ].join('\n'));
    writeFileSync(join(dir, 'queue', 'slots.json'), '{}');
    writeFileSync(join(dir, 'queue', 'router-queue.md'), '# router queue\n');
    // dispatchd drops these before the market: RQ-DEAD's publish receipt
    // already carries RESULT PR and RQ-BATCHED sits under a .batched lease.
    writeFileSync(join(dir, 'RQ-DEAD.publish'), 'RESULT PR https://example.invalid/pull/1\n');
    mkdirSync(join(dir, 'queue', 'run'), { recursive: true });
    writeFileSync(join(dir, 'queue', 'run', 'RQ-BATCHED.batched'), '');
    const { code, lines } = await run();
    expect(code).toBe(1);
    const report = JSON.parse(lines[0]!);
    // Dead rows stay visible as waiting supply (ready/scored) exactly like
    // fleet unfed's waiting count, but their blocked codes name the recorded
    // drop instead of deferred_after_selection.
    expect(report.lanes[0]).toMatchObject({
      lane: 'claude', ready: 3, scored: 3,
      blocked: { result_pr: 1, batch_leased: 1, deferred_after_selection: 1 },
    });
  });
  it('reads prompt-file size declarations for envelope-less rows like dispatchd', async () => {
    const promptDir = join(dir, 'queue', 'prompts');
    mkdirSync(promptDir, { recursive: true });
    const promptPath = join(promptDir, 'RQ-A.md');
    writeFileSync(join(dir, 'queue', 'status.json'), JSON.stringify({
      last_tick: new Date(NOW).toISOString(),
      lanes: { 'codex-local': { running: 0, target: 2, queued: 1 } },
    }));
    writeFileSync(join(dir, 'queue', 'slots.json'), '{}');
    writeFileSync(join(dir, 'queue', 'ready.tsv'),
      ['RQ-A', 'phantom', 'codex-local', 'mid', promptPath].join('\t') + '\n');
    const lane = async () => JSON.parse((await run()).lines[0]!).lanes[0];

    // An oversize prompt declaration fires the local scope gate exactly like
    // dispatchd's _size_hint prompt leg — and like `phm fleet unfed` reports.
    writeFileSync(promptPath, 'RQ-A (P1, pool=codex-local, size<=100): too big for local\n');
    expect((await lane()).blocked).toEqual({ local_scope_unavailable: 1 });

    // A small declared size passes the gate.
    writeFileSync(promptPath, 'RQ-A (P1, pool=codex-local, size<=40): scoped local work\n');
    expect((await lane()).blocked).toEqual({ deferred_after_selection: 1 });

    // No prompt file at all resolves like dispatchd's empty read: unbounded,
    // so the scope gate still fires — never a guessed pass.
    rmSync(promptPath);
    expect((await lane()).blocked).toEqual({ local_scope_unavailable: 1 });
  });
  it('replays dispatchd\'s codex-local mid-cap and loopback verdicts from status admission', async () => {
    const promptDir = join(dir, 'queue', 'prompts');
    mkdirSync(promptDir, { recursive: true });
    const promptPath = join(promptDir, 'RQ-A.md');
    writeFileSync(promptPath, 'RQ-A (P1, pool=codex-local, size<=40): scoped local work\n');
    writeFileSync(join(dir, 'queue', 'slots.json'), '{}');
    writeFileSync(join(dir, 'queue', 'ready.tsv'),
      ['RQ-A', 'phantom', 'codex-local', 'mid', promptPath].join('\t') + '\n');
    const lanes = { 'codex-local': { running: 1, target: 4, queued: 1 } };
    const status = (admission: Record<string, unknown>) => JSON.stringify({
      last_tick: new Date(NOW).toISOString(), lanes, admission,
    });
    const lane = async () => JSON.parse((await run()).lines[0]!).lanes[0];

    // dispatchd publishes local_mid/local_mid_cap/codex_local_healthy beside
    // the admission verdicts; the replay applies the same per-row gates.
    writeFileSync(join(dir, 'queue', 'status.json'), status({ local_mid: 4, local_mid_cap: 4, codex_local_healthy: true }));
    expect((await lane()).blocked).toEqual({ local_scope_unavailable: 1 });

    writeFileSync(join(dir, 'queue', 'status.json'), status({ local_mid: 0, local_mid_cap: 4, codex_local_healthy: false }));
    expect((await lane()).blocked).toEqual({ local_unhealthy: 1 });

    // A stale admission block (ts != last_tick) is not this tick's evidence.
    writeFileSync(join(dir, 'queue', 'status.json'), JSON.stringify({
      last_tick: new Date(NOW).toISOString(), lanes,
      admission: { ts: '2000-01-01T00:00:00.000Z', local_mid: 9, local_mid_cap: 1, codex_local_healthy: false },
    }));
    expect((await lane()).blocked).toEqual({ deferred_after_selection: 1 });
  });
  it('prints the top blocked codes in plain text', async () => {
    writeFileSync(join(dir, 'queue', 'status.json'), JSON.stringify({
      last_tick: new Date(NOW).toISOString(),
      lanes: { claude: { running: 1, target: 3, queued: 2 } },
    }));
    writeFileSync(join(dir, 'queue', 'ready.tsv'), [
      'RQ-B1\tphantom\tclaude\twork\t/prompt',
      'RQ-B2\tphantom\tclaude\twork\t/prompt\t{"preferred_lane":"claude","needs":["secrets:x"]}',
    ].join('\n'));
    writeFileSync(join(dir, 'queue', 'slots.json'), '{}');
    writeFileSync(join(dir, 'queue', 'budget-overrides.json'), JSON.stringify({ claude: { weekly_used_pct: 100 } }));
    const { code, lines } = await run([]);
    expect(code).toBe(1);
    expect(lines[0]).toContain('blocked quota_exhausted 2, missing_capability 1');
  });
  it('keeps blocked null when slots.json is missing or unreadable', async () => {
    writeFileSync(join(dir, 'queue', 'status.json'), STATUS);
    writeFileSync(join(dir, 'queue', 'ready.tsv'), READY);
    // budget-overrides.json alone cannot derive codes: slots.json anchors the market view.
    writeFileSync(join(dir, 'queue', 'budget-overrides.json'), JSON.stringify({ 'claude-api': { weekly_used_pct: 100 } }));
    const { code, lines } = await run();
    expect(code).toBe(1);
    expect(JSON.parse(lines[0]!).lanes[0]).toMatchObject({ blocked: null, scored: null, diskguarded: null });
  });
  it('says blocked unknown in plain text when market inputs are unreadable', async () => {
    writeFileSync(join(dir, 'queue', 'status.json'), STATUS);
    writeFileSync(join(dir, 'queue', 'ready.tsv'), READY);
    const { code, lines } = await run([]);
    expect(code).toBe(1);
    expect(lines[0]).toContain('blocked unknown');
  });
  it('exits 0 when nothing is starved', async () => {
    writeFileSync(join(dir, 'queue', 'status.json'), JSON.stringify({ last_tick: new Date(NOW).toISOString(), lanes: {} }));
    const { code, lines } = await run([]);
    expect(code).toBe(0);
    expect(lines).toEqual(['No starved lanes.']);
  });
  it('withholds lane verdicts when the operator HOLD file cannot be read', async () => {
    writeFileSync(join(dir, 'queue', 'status.json'), STATUS);
    mkdirSync(join(dir, 'HOLD'));
    const { code, lines } = await run();
    expect(code).toBe(2);
    const report = JSON.parse(lines[0]!);
    expect(report.error).toContain('HOLD');
    expect(report).not.toHaveProperty('lanes');
  });

  it.each([
    { hold: 'other\tclaude-api\n', lanes: ['devin'], code: 1 },
    { hold: 'claude-api\tdevin\n', lanes: [], code: 0 },
  ])('honors operator holds between dispatcher ticks (%j)', async ({ hold, lanes, code }) => {
    const status = JSON.parse(STATUS);
    status.lanes.devin.queued = 2;
    writeFileSync(join(dir, 'queue', 'status.json'), JSON.stringify(status));
    writeFileSync(join(dir, 'queue', 'ready.tsv'), 'RQ-OPEN\tphantom\t\twork\t/prompt');
    writeFileSync(join(dir, 'HOLD'), hold);

    const result = await run();
    expect(result.code).toBe(code);
    const report = JSON.parse(result.lines[0]!);
    expect(report.lanes.map((lane: { lane: string }) => lane.lane)).toEqual(lanes);
    expect(report).toMatchObject({ filler_hold: false, open_rows: 1 });
  });

  it('excludes held lanes with queued work from starvation alerts', async () => {
    writeFileSync(join(dir, 'queue', 'status.json'), JSON.stringify({
      last_tick: new Date(NOW).toISOString(),
      lanes: { 'claude-api': { running: 1, target: 3, queued: 4, held: true } },
    }));
    writeFileSync(join(dir, 'queue', 'ready.tsv'), READY);
    const { code, lines } = await run();
    expect(code).toBe(0);
    expect(JSON.parse(lines[0]!).lanes).toEqual([]);
  });
  it('exits 2 naming the probed path and the no-fleet fix when status.json is missing', async () => {
    const { code, lines } = await run();
    expect(code).toBe(2);
    const error = JSON.parse(lines[0]!).error as string;
    expect(error).toContain(`No dispatcher status at ${join(dir, 'queue', 'status.json')}`);
    expect(error).toContain('phm fleet lane-starve reads the local dispatcher');
    expect(error).toContain('set ASHLR_RUNS_DIR');
  });
  it('exits 2 naming the probed path when status.json cannot be read or is invalid', async () => {
    // A directory where the file belongs reads as present-but-unreadable.
    mkdirSync(join(dir, 'queue', 'status.json'));
    const unreadable = await run();
    expect(unreadable.code).toBe(2);
    expect(JSON.parse(unreadable.lines[0]!).error).toBe(
      `Cannot read queue status: ${join(dir, 'queue', 'status.json')} exists but cannot be read.`);
    rmSync(join(dir, 'queue', 'status.json'), { recursive: true });
    writeFileSync(join(dir, 'queue', 'status.json'), 'not json');
    const invalid = await run();
    expect(invalid.code).toBe(2);
    expect(JSON.parse(invalid.lines[0]!).error).toBe(
      `Cannot read queue status: ${join(dir, 'queue', 'status.json')} is not a valid dispatchd status document.`);
  });
  it('degrades an unreadable ready.tsv to unknown instead of failing or blaming status.json', async () => {
    writeFileSync(join(dir, 'queue', 'status.json'), STATUS);
    mkdirSync(join(dir, 'queue', 'ready.tsv'));
    const { code, lines } = await run();
    expect(code).toBe(1);
    const report = JSON.parse(lines[0]!);
    expect(report.lanes[0]).toMatchObject({ lane: 'claude-api', ready: null, filler: null, real: null });
    expect(report.open_rows).toBeNull();
  });
  it('honors a new operator hold before the dispatcher updates, while keeping other lane alerts', async () => {
    const status = JSON.parse(STATUS);
    status.lanes['claude-api'].held = false;
    status.lanes.devin.queued = 1;
    writeFileSync(join(dir, 'queue', 'status.json'), JSON.stringify(status));
    writeFileSync(join(dir, 'queue', 'ready.tsv'), 'RQ-OPEN-1\tphantom\tclaude-api\twork\t/prompt\t{"preferred_lane":null}');
    writeFileSync(join(dir, 'HOLD'), '  claude-api\tcodex\n devin-other\n');
    const { code, lines } = await run();
    expect(code).toBe(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      lanes: [{ lane: 'devin' }],
      open_rows: 1,
    });
  });
  it('exits 2 without a verdict when operator holds cannot be read', async () => {
    writeFileSync(join(dir, 'queue', 'status.json'), STATUS);
    mkdirSync(join(dir, 'HOLD'));
    const { code, lines } = await run();
    expect(code).toBe(2);
    expect(JSON.parse(lines[0]!)).toEqual({
      schema: 'fleet.lane-starve.v1', readOnly: true, error: 'Cannot read the runs directory HOLD file.',
    });
  });
  it('exits 2 naming FILLER_HOLD when the hold file cannot be read', async () => {
    writeFileSync(join(dir, 'queue', 'status.json'), STATUS);
    mkdirSync(join(dir, 'queue', 'FILLER_HOLD'));
    const { code, lines } = await run();
    expect(code).toBe(2);
    expect(JSON.parse(lines[0]!).error).toContain(join(dir, 'queue', 'FILLER_HOLD'));
    expect(JSON.parse(lines[0]!).error).toContain('cannot be read');
  });
  it.each([
    { evidence: { paused: true }, stop: 'admission_stopped', why: 'pause file on' },
    { evidence: { paused: 'operator pause' }, stop: 'admission_stopped', why: 'pause file: operator pause' },
    { evidence: { admission: { cap: 3, running: 3 } }, stop: 'global_admission', why: 'fleet cap reached: running 3 >= cap 3' },
    { evidence: { admission: { admit: false } }, stop: 'global_admission', why: null },
    { evidence: { admission: { decision: 'stop', cap: 4, running: 3 } }, stop: 'global_admission', why: null },
    { evidence: { admission: { gate_reason: 'disk guard' } }, stop: 'admission_stopped', why: 'admission gate: disk guard' },
  ])('suppresses alerts under closed fleet admission ($evidence) and names the stop', async ({ evidence, stop, why }) => {
    writeFileSync(join(dir, 'queue', 'status.json'), JSON.stringify({ ...JSON.parse(STATUS), ...evidence }));
    writeFileSync(join(dir, 'queue', 'ready.tsv'), 'RQ-OPEN-1\tphantom\tclaude-api\twork\t/prompt\t{"preferred_lane":null}');
    const { code, lines } = await run();
    expect(code).toBe(2);
    // The empty lanes list is the stop's verdict, never an evaluated
    // all-clear: fleet_stop/fleet_stop_why carry the recorded verdict and
    // admission_closed marks the suppression itself.
    expect(JSON.parse(lines[0]!)).toMatchObject({
      lanes: [], open_rows: 1, admission_closed: true, fleet_stop: stop, fleet_stop_why: why,
    });
  });
  it('reports a spent launch budget as a stop without suppressing lane verdicts', async () => {
    // launched >= claim_limit is global_admission, but the market still ran:
    // admission stays open, lanes are evaluated and a starved lane still
    // reports — the stop fields explain the tick without claiming suppression.
    writeFileSync(join(dir, 'queue', 'status.json'), JSON.stringify({
      ...JSON.parse(STATUS),
      launched_this_tick: ['RQ-A'],
      admission: { claim_limit: 1 },
    }));
    writeFileSync(join(dir, 'queue', 'ready.tsv'), READY);
    const { code, lines } = await run();
    expect(code).toBe(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      admission_closed: false,
      fleet_stop: 'global_admission',
      fleet_stop_why: 'launch budget spent: 1 launches reached claim_limit 1',
    });
    expect(JSON.parse(lines[0]!).lanes).toMatchObject([{ lane: 'claude-api', target: 3 }]);
  });
  it('prints the fleet stop line instead of an all-clear when admission is closed', async () => {
    writeFileSync(join(dir, 'queue', 'status.json'), JSON.stringify({ ...JSON.parse(STATUS), paused: 'operator pause' }));
    writeFileSync(join(dir, 'queue', 'ready.tsv'), 'RQ-OPEN-1\tphantom\tclaude-api\twork\t/prompt\t{"preferred_lane":null}');
    const { code, lines } = await run([]);
    expect(code).toBe(2);
    expect(lines).toEqual([
      'Fleet admission stopped (pause file: operator pause): the launch gate kept this tick\'s work from starting; lane verdicts suppressed.',
      '1 lane-open row(s) can run on any lane (0 filler + 1 real).',
    ]);
  });
  it.each([
    { ts: new Date(NOW).toISOString(), cap: 4, running: 3 },
    { ts: new Date(NOW - 1).toISOString(), admit: false },
  ])('keeps the lane verdict when current admission does not establish a stop (%j)', async (admission) => {
    writeFileSync(join(dir, 'queue', 'status.json'), JSON.stringify({ ...JSON.parse(STATUS), admission }));
    const { code, lines } = await run();
    expect(code).toBe(1);
    expect(JSON.parse(lines[0]!).lanes).toMatchObject([{ lane: 'claude-api', target: 3 }]);
  });
  it.each([
    ['missing', undefined],
    ['invalid', 'bad timestamp'],
    ['future', new Date(NOW + 1).toISOString()],
    ['stale', new Date(NOW - 60_001).toISOString()],
  ])('exits 2 without lane counts when the dispatcher tick is %s', async (_label, tick) => {
    writeFileSync(join(dir, 'queue', 'status.json'), JSON.stringify({ ...JSON.parse(STATUS), last_tick: tick }));
    writeFileSync(join(dir, 'queue', 'ready.tsv'), READY);
    const { code, lines } = await run();
    expect(code).toBe(2);
    const error = JSON.parse(lines[0]!).error as string;
    expect(error).toContain('last_tick');
    expect(error).toContain(join(dir, 'queue', 'status.json'));
  });
  it('still reports starvation at the inclusive freshness boundary', async () => {
    vi.mocked(Date.now).mockReturnValue(NOW + 60_000);
    writeFileSync(join(dir, 'queue', 'status.json'), STATUS);
    const { code, lines } = await run();
    expect(code).toBe(1);
    expect(JSON.parse(lines[0]!).lanes[0]).toMatchObject({ lane: 'claude-api', queued: 4 });
  });
  it('rejects unknown arguments and prints help', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect((await run(['--bogus'])).code).toBe(2);
    expect((await run(['--help'])).code).toBe(0);
    expect((await run(['--json', '--help'])).code).toBe(0);
    expect((await run(['--help', '--json'])).code).toBe(0);
  });
  it('answers --json usage refusals with the report envelope on stdout', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // --json can sit after the flag that fails, so the envelope reads it off
    // raw argv — the same rule fleet supply's work mode follows.
    for (const args of [['--json', '--bogus'], ['--bogus', '--json'], ['--json', '--json']]) {
      const { code, lines } = await run(args);
      expect(code).toBe(2);
      expect(JSON.parse(lines[0]!)).toMatchObject({
        schema: 'fleet.lane-starve.v1', readOnly: true, error: expect.stringContaining('Usage: ashlr fleet lane-starve'),
      });
    }
  });
  it('is registered', () => {
    expect(FLEET_SUBCOMMAND_LOADERS['lane-starve']).toBeTypeOf('function');
  });
});
