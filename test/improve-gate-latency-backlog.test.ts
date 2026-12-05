import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { gateLatencyBacklogItems } from '../src/core/improve/gate-latency-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

let home: string;
let saved: { HOME?: string; ASHLR_HOME?: string };
beforeEach(() => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME };
  delete process.env.ASHLR_HOME;
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'improve-gate-latency-')));
  process.env.HOME = home;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(home, { recursive: true, force: true });
});

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);

/** One LocalGateReport row: total seconds plus per-step durations. */
const report = (seconds: number, steps: Record<string, number>, verdict: 'pass' | 'fail' = 'pass'): string =>
  JSON.stringify({
    verdict, headSha: HEAD, baseSha: BASE, seconds,
    steps: Object.entries(steps).map(([name, s]) => ({ name, ok: true, seconds: s })),
  });

const gateFile = (runsDir: string, lines: string[]): string => {
  const p = path.join(runsDir, 'metrics', 'local-gate.jsonl');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, `${lines.join('\n')}\n`);
  return runsDir;
};

/**
 * `earlier` reports then `later` reports. Default step mix mirrors the
 * writer: typecheck and verify-changed on every run, merge readiness on
 * installs that enable it. `budget`/`git identity` are the outcome-
 * conditioned pseudo-steps the fold must never treat as timed steps.
 */
const runs = (earlier: Record<string, number>, later: Record<string, number>, totalEarlier = 110, totalLater = 115): string[] => {
  const base = { typecheck: 40, 'verify-changed': 30, 'merge readiness': 2 };
  const rows: string[] = [];
  for (let i = 0; i < 6; i++) rows.push(report(totalEarlier, { ...base, ...earlier }));
  for (let i = 0; i < 6; i++) rows.push(report(totalLater, { ...base, ...later }));
  return rows;
};

describe('local-gate wall-time regression items', () => {
  it('turns a sustained per-step slowdown into a valid priority-3 backlog item', async () => {
    // verify-changed median 30s → 80s (2.7x, +50s): over both bars.
    const runsDir = gateFile(path.join(home, 'runs-a'), runs({}, { 'verify-changed': 80 }));
    const items = await gateLatencyBacklogItems({ repo: 'ashlrai/phantom', runsDir });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item!.id).toMatch(/^gate-latency-[0-9a-f]{16}$/);
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'local-gate' });
    expect(item!.title).toContain('verify-changed');
    expect(item!.prompt).toContain('30s');
    expect(item!.prompt).toContain('80s');
    expect(item!.prompt).toContain('6 recorded runs');
    expect(item!.prompt).toContain('12 gate report(s)');
    expect(item!.prompt).toContain('metrics/local-gate.jsonl');
    expect(item!.prompt).toContain('no-change');
  });

  it('emits the whole-gate item only when the total regresses without a single step crossing the bar', async () => {
    // Total 100s → 170s (1.7x, +70s); every step grows a little but stays under the bar.
    const runsDir = gateFile(path.join(home, 'runs-b'), runs(
      { typecheck: 42, 'verify-changed': 32, 'merge readiness': 3 },
      { typecheck: 48, 'verify-changed': 38, 'merge readiness': 4 },
      100, 170,
    ));
    const items = await gateLatencyBacklogItems({ repo: 'ashlrai/phantom', runsDir });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item!.title).toBe('Local gate wall time keeps growing');
    expect(item!.prompt).toContain('100s');
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'local-gate' });
    expect(validBacklogItem(item)).not.toBeNull();
  });

  it('suppresses the whole-gate item when a step item already carries the regression', async () => {
    // verify-changed 30s → 80s AND total 110s → 190s: only the step item emits.
    const runsDir = gateFile(path.join(home, 'runs-c'), runs({}, { 'verify-changed': 80 }, 110, 190));
    const items = await gateLatencyBacklogItems({ repo: 'ashlrai/phantom', runsDir });
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('verify-changed');
    expect(items[0]!.prompt).toContain('190s');
  });

  it('emits nothing for flat, shrinking or sub-bar growth', async () => {
    // Flat durations.
    const flat = gateFile(path.join(home, 'runs-d'), runs({}, {}));
    expect(await gateLatencyBacklogItems({ repo: 'ashlrai/phantom', runsDir: flat })).toEqual([]);
    // Shrinking step and total.
    const down = gateFile(path.join(home, 'runs-e'), runs({ 'verify-changed': 20 }, {}, 140, 100));
    expect(await gateLatencyBacklogItems({ repo: 'ashlrai/phantom', runsDir: down })).toEqual([]);
    // verify-changed +10s: under the 20s absolute bar even at 1.33x… and under the ratio too.
    const small = gateFile(path.join(home, 'runs-f'), runs({}, { 'verify-changed': 40 }));
    expect(await gateLatencyBacklogItems({ repo: 'ashlrai/phantom', runsDir: small })).toEqual([]);
    // Ratio met but delta under 20s on a fast step (2s → 4s is 2x but +2s).
    const fast = gateFile(path.join(home, 'runs-g'), runs(
      { 'merge readiness': 2 }, { 'merge readiness': 4 }, 60, 62,
    ));
    expect(await gateLatencyBacklogItems({ repo: 'ashlrai/phantom', runsDir: fast })).toEqual([]);
  });

  it('never treats the outcome-conditioned pseudo-steps as timed steps', async () => {
    // 'budget' echoes the report total and only records on over-budget runs;
    // 'git identity' only records on SHA-lookup failure. Both explode here
    // while every real step stays flat — no item may name them.
    const rows = runs({}, {}).map((line, i) => {
      if (i < 6) return line;
      const row = JSON.parse(line) as { steps: { name: string; ok: boolean; seconds: number }[] };
      row.steps.push({ name: 'budget', ok: false, seconds: 999 }, { name: 'git identity', ok: false, seconds: 800 });
      return JSON.stringify(row);
    });
    const runsDir = gateFile(path.join(home, 'runs-h'), rows);
    expect(await gateLatencyBacklogItems({ repo: 'ashlrai/phantom', runsDir })).toEqual([]);
  });

  it('emits nothing below the sample bar, for a missing ledger, or on degraded rows', async () => {
    // Eight reports can never fill two six-report halves.
    const thin = gateFile(path.join(home, 'runs-i'), runs({}, { 'verify-changed': 80 }).slice(0, 8));
    expect(await gateLatencyBacklogItems({ repo: 'ashlrai/phantom', runsDir: thin })).toEqual([]);
    // A missing ledger is unknown, never an empty success with items.
    expect(await gateLatencyBacklogItems({
      repo: 'ashlrai/phantom', runsDir: path.join(home, 'no-such-runs'),
    })).toEqual([]);
    // One unparseable row degrades the whole read: unknown stays unknown.
    const degraded = gateFile(path.join(home, 'runs-j'), [...runs({}, { 'verify-changed': 80 }), 'not json']);
    expect(await gateLatencyBacklogItems({ repo: 'ashlrai/phantom', runsDir: degraded })).toEqual([]);
  });

  it('emits nothing for another repository — the gate rows carry no repo and the gate is this repo\'s machinery', async () => {
    const runsDir = gateFile(path.join(home, 'runs-k'), runs({}, { 'verify-changed': 80 }));
    expect(await gateLatencyBacklogItems({ repo: 'ashlrai/other', runsDir })).toEqual([]);
  });

  it('derives stable ids so a refresh re-adds nothing and honours the limit', async () => {
    // Both steps gain +50s; the name tiebreak puts typecheck first.
    const runsDir = gateFile(path.join(home, 'runs-l'), runs({}, { 'verify-changed': 80, typecheck: 90 }));
    const first = await gateLatencyBacklogItems({ repo: 'ashlrai/phantom', runsDir });
    expect(first).toHaveLength(2);
    const second = await gateLatencyBacklogItems({ repo: 'ashlrai/phantom', runsDir });
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(first[0]!.title).toContain('typecheck');
    const one = await gateLatencyBacklogItems({ repo: 'ashlrai/phantom', runsDir, limit: 1 });
    expect(one).toHaveLength(1);
  });

  it('appends gate-latency items through discovery and dedupes on refresh', async () => {
    gateFile(path.join(home, '.ashlr-runs'), runs({}, { 'verify-changed': 80 }));
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    const latency = first.items.filter((i) => i.id.startsWith('gate-latency-'));
    expect(latency).toHaveLength(1);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(latency)).toBe(1);
    const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('gate-latency-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('gate-latency-'))).toHaveLength(1);
  });
});
