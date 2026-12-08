import { describe, expect, it } from 'vitest';
import {
  RECUT_ALREADY_MERGED, RECUT_IN_FLIGHT, readReadyRecuts, recutIdentities,
} from '../src/core/fleet/ready-recut.js';
import { currentUnfed } from '../src/core/fleet/unfed-capacity.js';
import {
  derivedRowCodes, marketContext, marketLaneView, parseReadyMarketRows, readyMarketLine,
} from '../src/core/fleet/unfed-market.js';

const HEAD = 'a'.repeat(40);
const HEAD2 = 'b'.repeat(40);
const RECUT_ROW = (id: string, repo = 'phantom') =>
  `${id}\t${repo}\tclaude\twork\t/runs/queue/prompts/${id}.md`;
const READY = [
  RECUT_ROW('RQ-PHX-RECUT5L2'),
  RECUT_ROW('RQ-PHX-RECUT5L3'),
  RECUT_ROW('RQ-PHX-RECUT7L1'),
  RECUT_ROW('RQ-PHX-RECUT9L1', 'otherrepo'),
  'RQ-T-1\tphantom\tdevin\tmid\t/runs/queue/prompts/RQ-T-1.md',
].join('\n') + '\n';
const LOOP = [
  { at: '2026-11-20T00:00:00Z', pr: 5, id: 'RECUT5L2', headSha: HEAD, file: 'a.md' },
  { at: '2026-11-20T00:01:00Z', pr: 5, id: 'RECUT5L3', headSha: HEAD, file: 'b.md' },
  { at: '2026-11-20T00:02:00Z', pr: 7, id: 'RECUT7L1', headSha: HEAD2, file: 'c.md' },
  { at: '2026-11-20T00:03:00Z', pr: 9, id: 'RECUT9L1', headSha: HEAD, file: 'd.md' },
].map(row => JSON.stringify(row)).join('\n') + '\n';
const ioFor = (loop: string | null) => ({
  readText: async (path: string) => path.endsWith('recut-loop.jsonl') ? loop : null,
});

describe('recutIdentities', () => {
  it('maps valid ledger rows to RQ-PHX job ids keyed by pr+headSha', () => {
    const ids = recutIdentities(LOOP);
    expect(ids.get('RQ-PHX-RECUT5L2')).toBe(`5\u0000${HEAD}`);
    expect(ids.get('RQ-PHX-RECUT5L3')).toBe(`5\u0000${HEAD}`);
    expect(ids.get('RQ-PHX-RECUT7L1')).toBe(`7\u0000${HEAD2}`);
    expect(ids.get('RQ-PHX-RECUT9L1')).toBe(`9\u0000${HEAD}`);
  });

  it('drops rows whose pr disagrees with the RECUT number, leased rows, and bad heads', () => {
    const rows = [
      { pr: 6, id: 'RECUT5L2', headSha: HEAD },
      { pr: 5, id: 'RECUT5L4', headSha: HEAD, leaseUntil: 123 },
      { pr: 5, id: 'RECUT5L5', headSha: 'notasha' },
      { pr: 5, id: 'RECUT5L6', headSha: HEAD.toUpperCase() },
      { pr: '5', id: 'RECUT5L7', headSha: HEAD },
      { pr: 5, id: 'recut5l8', headSha: HEAD },
      { pr: 5, id: `RECUT5L${'9'.repeat(70)}`, headSha: HEAD },
      'not json',
      [1, 2],
      null,
    ];
    const text = rows.map(r => typeof r === 'string' ? r : JSON.stringify(r)).join('\n');
    expect(recutIdentities(text).size).toBe(0);
  });

  it('drops a job id whose rows disagree on the key and keeps a consistent repeat', () => {
    const rows = [
      { pr: 5, id: 'RECUT5L2', headSha: HEAD },
      { pr: 5, id: 'RECUT5L2', headSha: HEAD },
      { pr: 5, id: 'RECUT5L3', headSha: HEAD2 },
      { pr: 5, id: 'RECUT5L3', headSha: HEAD },
    ];
    const text = rows.map(r => JSON.stringify(r)).join('\n');
    const ids = recutIdentities(text);
    expect(ids.get('RQ-PHX-RECUT5L2')).toBe(`5\u0000${HEAD}`);
    expect(ids.has('RQ-PHX-RECUT5L3')).toBe(false);
  });

  it('reads missing text as dispatchd\'s empty ledger', () => {
    expect(recutIdentities(null).size).toBe(0);
    expect(recutIdentities('').size).toBe(0);
  });
});

describe('readReadyRecuts', () => {
  it('returns undefined without ready text and an empty map for clean input', async () => {
    await expect(readReadyRecuts('/runs', null, null, null)).resolves.toBeUndefined();
    await expect(readReadyRecuts('/runs', '# nothing\n', null, null)).resolves.toEqual(new Map());
    await expect(readReadyRecuts('/runs', READY, null, null, null, { io: ioFor(null) }))
      .resolves.toEqual(new Map());
  });

  it('names the merged key\'s skip verdict for a phantom-column row', async () => {
    const jobs = JSON.stringify({ event: 'outcome', job: 'RQ-PHX-RECUT5L3', repo: 'phantom', state: 'MERGED' });
    const recuts = await readReadyRecuts('/runs', READY, null, jobs, null, { io: ioFor(LOOP) });
    expect(recuts?.get('RQ-PHX-RECUT5L2')).toBe(RECUT_ALREADY_MERGED);
    expect(recuts?.get('RQ-PHX-RECUT5L3')).toBe(RECUT_ALREADY_MERGED);
    expect(recuts?.has('RQ-PHX-RECUT7L1')).toBe(false);
    expect(recuts?.has('RQ-PHX-RECUT9L1')).toBe(false);
    expect(recuts?.has('RQ-T-1')).toBe(false);
  });

  it('matches a repo-less merged receipt like merged_jobs\' (None, job) leg', async () => {
    const jobs = JSON.stringify({ event: 'outcome', job: 'RQ-PHX-RECUT7L1', state: 'MERGED' });
    const recuts = await readReadyRecuts('/runs', READY, null, jobs, null, { io: ioFor(LOOP) });
    expect(recuts?.get('RQ-PHX-RECUT7L1')).toBe(RECUT_ALREADY_MERGED);
  });

  it('names the in-flight defer for a different active owner of the same key', async () => {
    const recuts = await readReadyRecuts('/runs', READY, null, null,
      new Set(['RQ-PHX-RECUT5L3']), { io: ioFor(LOOP) });
    expect(recuts?.get('RQ-PHX-RECUT5L2')).toBe(RECUT_IN_FLIGHT);
    // The owner itself never defers against itself (owner != j).
    expect(recuts?.has('RQ-PHX-RECUT5L3')).toBe(false);
  });

  it('lets the merged verdict outrank an active owner, like decide()', async () => {
    const jobs = JSON.stringify({ event: 'outcome', job: 'RQ-PHX-RECUT5L3', repo: 'phantom', state: 'MERGED' });
    const recuts = await readReadyRecuts('/runs', READY, null, jobs,
      new Set(['RQ-PHX-RECUT5L3']), { io: ioFor(LOOP) });
    expect(recuts?.get('RQ-PHX-RECUT5L2')).toBe(RECUT_ALREADY_MERGED);
  });

  it('ignores non-phantom repo cells even when the identity exists', async () => {
    const jobs = JSON.stringify({ event: 'outcome', job: 'RQ-PHX-RECUT9L1', repo: 'phantom', state: 'MERGED' });
    const recuts = await readReadyRecuts('/runs', READY, null, jobs, null, { io: ioFor(LOOP) });
    // RQ-PHX-RECUT9L1's ready row names otherrepo — decide() never sees it.
    expect(recuts?.has('RQ-PHX-RECUT9L1')).toBe(false);
  });

  it('keeps only each job\'s first valid row, like dispatchd\'s seen dedup', async () => {
    const ready = RECUT_ROW('RQ-PHX-RECUT7L1', 'other-repo') + '\n' + RECUT_ROW('RQ-PHX-RECUT7L1');
    const jobs = JSON.stringify({ event: 'outcome', job: 'RQ-PHX-RECUT7L1', repo: 'phantom', state: 'MERGED' });
    const recuts = await readReadyRecuts('/runs', ready, null, jobs, null, { io: ioFor(LOOP) });
    expect(recuts?.has('RQ-PHX-RECUT7L1')).toBe(false);
  });
});

describe('recut admission through the market replay', () => {
  const ctx = marketContext({ slots: '{}', nowMs: Date.parse('2026-11-26T12:00:00Z') })!;
  const recuts = new Map([
    ['RQ-PHX-RECUT5L2', RECUT_ALREADY_MERGED],
    ['RQ-PHX-RECUT5L3', RECUT_IN_FLIGHT],
  ]);
  // recuts is the seventeenth positional argument, after parks.
  const rowFor = (map: ReadonlyMap<string, string> | null = recuts) =>
    parseReadyMarketRows(READY, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null, map).rows;

  it('populates recutCode from the map and leaves clean rows null', () => {
    const rows = rowFor();
    expect(rows[0]!.recutCode).toBe(RECUT_ALREADY_MERGED);
    expect(rows[1]!.recutCode).toBe(RECUT_IN_FLIGHT);
    expect(rows[2]!.recutCode ?? null).toBeNull();
    expect(rows.find(r => r.id === 'RQ-T-1')!.recutCode ?? null).toBeNull();
  });

  it('emits the verdict alone on every lane view, like the other pre-market gates', () => {
    const rows = rowFor();
    const view = marketLaneView('claude', 0, 2, false, ctx);
    expect(derivedRowCodes(rows[0]!, 'claude', view)).toEqual([RECUT_ALREADY_MERGED]);
    expect(derivedRowCodes(rows[1]!, 'claude', view)).toEqual([RECUT_IN_FLIGHT]);
    const devin = marketLaneView('devin', 0, 2, false, ctx);
    expect(derivedRowCodes(rows[0]!, 'devin', devin)).toEqual([RECUT_ALREADY_MERGED]);
  });

  it('keeps genuine market rejections beside the verdict', () => {
    const [row] = rowFor();
    const view = marketLaneView('codex-local', 0, 2, false, ctx);
    const codes = derivedRowCodes(row!, 'codex-local', view);
    expect(codes).toContain('tier_unavailable');
    expect(codes).toContain(RECUT_ALREADY_MERGED);
    expect(codes).not.toContain('deferred_after_selection');
  });

  it('runs after retired() and before the duplicate-request check, like dispatchd', () => {
    const view = marketLaneView('claude', 0, 2, false, ctx);
    // retired wins: dispatchd drops the row before recuts.decide runs.
    const dead = new Map([['RQ-PHX-RECUT5L2', 'retired']]);
    const [retiredRow] = parseReadyMarketRows(READY, null, null, null, null, null, dead, null, null, null, null, null, null, null, null, null, recuts).rows;
    expect(derivedRowCodes(retiredRow!, 'claude', view)).toEqual(['retired']);
    // recut wins over a duplicate-request deferral: decide() runs first.
    const dup = new Map([['RQ-PHX-RECUT5L2', 'RQ-OTHER-1']]);
    const [dupRow] = parseReadyMarketRows(READY, null, null, null, null, null, null, null, null, dup, null, null, null, null, null, null, recuts).rows;
    expect(derivedRowCodes(dupRow!, 'claude', view)).toEqual([RECUT_ALREADY_MERGED]);
  });

  it('yields to the earlier DONE-NOOP, pause, recovery, parent and active-attempt verdicts', () => {
    const view = marketLaneView('claude', 0, 2, false, ctx);
    const [noopRow] = parseReadyMarketRows(READY, null, null, null, null, null, null, null, null, null, null, null, new Map([['RQ-PHX-RECUT5L2', 'already_merged']]), null, null, null, recuts).rows;
    expect(derivedRowCodes(noopRow!, 'claude', view)).toEqual(['already_merged']);
    const active = new Set(['RQ-PHX-RECUT5L2']);
    const [activeRow] = parseReadyMarketRows(READY, null, null, null, null, null, null, null, active, null, null, null, null, null, null, null, recuts).rows;
    expect(derivedRowCodes(activeRow!, 'claude', view)).toEqual(['active_attempt']);
  });

  it('leaves rows unchanged when no recut evidence is supplied', () => {
    const [row] = rowFor(null);
    expect(row!.recutCode ?? null).toBeNull();
    const view = marketLaneView('claude', 0, 2, false, ctx);
    expect(derivedRowCodes(row!, 'claude', view)).toEqual(['deferred_after_selection']);
  });

  it('readyMarketLine resolves the same recutCode field', () => {
    const row = readyMarketLine(READY.split('\n')[0]!, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null, recuts);
    expect(row !== null && row !== 'invalid' ? row.recutCode : null).toBe(RECUT_ALREADY_MERGED);
  });
});

describe('recut admission through currentUnfed', () => {
  const row = (job: string, lane: string) => [job, 'phantom', lane, 'work', `/q/prompts/${job}.md`].join('\t');
  const statusWith = (lanes: Record<string, unknown>) => JSON.stringify({ lanes });
  const LANES = {
    claude: { running: 0, target: 2, held: false },
    'codex-personal': { running: 0, target: 2, held: false },
  };
  const NOW_MS = Date.parse('2026-11-26T12:00:00Z');

  it('names the recut verdicts instead of feedable deferred_after_selection', () => {
    const ready = row('RQ-PHX-RECUT5L2', 'claude') + '\n' + row('RQ-PHX-RECUT5L3', 'codex-personal') + '\n';
    const report = currentUnfed(statusWith(LANES), ready, {
      slots: '{}',
      recuts: new Map([
        ['RQ-PHX-RECUT5L2', RECUT_ALREADY_MERGED],
        ['RQ-PHX-RECUT5L3', RECUT_IN_FLIGHT],
      ]),
      nowMs: NOW_MS,
    });
    const claude = report.resources.find(r => r.lane === 'claude')!;
    // Each row answers "why did my hinted work not run here" on its own
    // lane and feeds the other lane's blocked counts.
    expect(claude.hintedBlocked?.[RECUT_ALREADY_MERGED]).toBe(1);
    expect(claude.blocked[RECUT_IN_FLIGHT]).toBe(1);
    expect(claude.hintedBlocked?.['deferred_after_selection']).toBeUndefined();
    const personal = report.resources.find(r => r.lane === 'codex-personal')!;
    expect(personal.hintedBlocked?.[RECUT_IN_FLIGHT]).toBe(1);
    expect(personal.blocked[RECUT_ALREADY_MERGED]).toBe(1);
    expect(personal.blocked['deferred_after_selection']).toBeUndefined();
    expect(personal.feedable).toBe(0);
  });
});
