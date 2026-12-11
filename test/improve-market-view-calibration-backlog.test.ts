import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MARKET_VIEW_CAL_GAP_BAR,
  MARKET_VIEW_CAL_MAX_ITEMS,
  MARKET_VIEW_CAL_MIN_SCORED,
  marketViewCalibrationBacklogItems,
  type MarketViewCalibrationItemsOptions,
} from '../src/core/improve/market-view-calibration-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const J = (o: Record<string, unknown>): string => JSON.stringify(o);

/**
 * A jobs.jsonl outcome row: lane/model/tier/phase fields the outcome
 * fold resolves — MERGED holds, CLOSED resolves merged:false,
 * VERIFIED leaves merged:null (unknown, never a failure). `empty`
 * rides the row verbatim as the recorded empty-diff verdict.
 */
const job = (id: string, lane: string, phase: string, empty?: boolean): string =>
  J({
    job: id, lane, model: 'synthetic-model', tier: 'work', work_class: 'judgment',
    phase, ...(empty === undefined ? {} : { empty }),
  });

/**
 * The job's newest work-market route_decision row carrying the
 * ranking_inputs entry for the lane that ran it — the market_view the
 * outcome fold attaches. `view` is the raw ranking_inputs[lane]
 * record; absent fields read unrecorded.
 */
const decision = (id: string, lane: string, view: Record<string, unknown>, ts: number): string =>
  J({
    schema: 'work-market.v1', event: 'route_decision', job: id,
    chosen_lane: lane, preferred_lane: lane, work_class: 'judgment',
    override: null, rejected_lanes: [], reason_codes: ['preferred_lane'],
    ranking_inputs: { [lane]: view }, ts,
  });

describe('marketViewCalibrationBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'market-view-cal-backlog-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  async function runsDir(name: string, jobs?: string[], market?: string[]): Promise<string> {
    const dir = join(home, name);
    await mkdir(join(dir, 'metrics'), { recursive: true });
    if (jobs !== undefined) await writeFile(join(dir, 'metrics', 'jobs.jsonl'), jobs.join('\n') + '\n');
    if (market !== undefined) await writeFile(join(dir, 'metrics', 'work-market.jsonl'), market.join('\n') + '\n');
    return dir;
  }
  const ashlar = (): string => join(home, 'ashlr');
  const opts = (dir: string, extra: Partial<MarketViewCalibrationItemsOptions> = {}): MarketViewCalibrationItemsOptions => ({
    repo: 'ashlrai/phantom', runsDir: dir, ashlarDir: ashlar(), authorityEvidence: [], ...extra,
  });

  /** n jobs on one lane, `merged` of them MERGED and the rest CLOSED; every job's decision records `view`. */
  async function biasedLane(name: string, lane: string, n: number, merged: number, view: Record<string, unknown>, empty?: boolean): Promise<string> {
    const jobs: string[] = [];
    const market: string[] = [];
    for (let i = 0; i < n; i++) {
      const id = `${name}-${lane}-${i}`;
      jobs.push(job(id, lane, i < merged ? 'MERGED' : 'CLOSED', empty));
      market.push(decision(id, lane, view, 3_000 + i));
    }
    return runsDir(name, jobs, market);
  }

  it('emits one item for a lane whose recorded yield estimate overestimates realized merges', async () => {
    // 14 scored pairs on codex: yield_rate 0.9 recorded, 5 of 14 held
    // merges realized — gap ~ +0.54, far over the 0.25 bar. A
    // calibrated lane alongside: yield 0.5 against a 50/50 realized
    // rate — inside the bar, never an item.
    const jobs: string[] = [];
    const market: string[] = [];
    for (let i = 0; i < 14; i++) {
      const bad = `bad-codex-${i}`;
      jobs.push(job(bad, 'codex', i < 5 ? 'MERGED' : 'CLOSED'));
      market.push(decision(bad, 'codex', { yield_rate: 0.9 }, 3_000 + i));
      const good = `good-claude-${i}`;
      jobs.push(job(good, 'claude', i < 7 ? 'MERGED' : 'CLOSED'));
      market.push(decision(good, 'claude', { yield_rate: 0.5 }, 4_000 + i));
    }
    const dir = await runsDir('runs-bad', jobs, market);

    const items = await marketViewCalibrationBacklogItems(opts(dir));
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'market-view-calibration' });
    expect(item.id).toMatch(/^market-view-calibration-[0-9a-f]{16}$/);
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.title).toContain('codex');
    expect(item.title).toContain('overestimates');
    expect(item.prompt).toContain("'yield_rate'");
    expect(item.prompt).toContain('0.900');
    expect(item.prompt).toContain('+0.543');
    expect(item.prompt).toContain('14 scored pairs');
    expect(item.prompt).toContain('phm router outcomes');
    expect(item.prompt).toContain('held-merge');
    // The calibrated lane's tallies stay out of the item.
    expect(item.prompt).not.toContain('claude');
  });

  it('emits for an underestimated yield and names the empty_rate breach independently', async () => {
    // Lane underestimates merges: yield 0.2 recorded, 12 of 14 held —
    // gap ~ -0.54.
    const under = await biasedLane('runs-under', 'devin', 14, 12, { yield_rate: 0.2 });
    const underItems = await marketViewCalibrationBacklogItems(opts(under));
    expect(underItems).toHaveLength(1);
    expect(underItems[0]!.title).toContain('underestimates');
    expect(underItems[0]!.title).toContain('devin');

    // Lane overestimates empties: empty_rate 0.9 recorded, only 2 of
    // 14 finishes actually empty — gap ~ +0.75, yield unrecorded.
    const emptyJobs: string[] = [];
    const emptyMarket: string[] = [];
    for (let i = 0; i < 14; i++) {
      const id = `empty-cursor-${i}`;
      emptyJobs.push(job(id, 'cursor', 'MERGED', i >= 12));
      emptyMarket.push(decision(id, 'cursor', { empty_rate: 0.9 }, 5_000 + i));
    }
    const emptyDir = await runsDir('runs-empty-signal', emptyJobs, emptyMarket);
    const emptyItems = await marketViewCalibrationBacklogItems(opts(emptyDir));
    expect(emptyItems).toHaveLength(1);
    expect(emptyItems[0]!.prompt).toContain("'empty_rate'");
    expect(emptyItems[0]!.prompt).toContain('empty rate');
    expect(emptyItems[0]!.prompt).not.toContain('yield_rate:');
  });

  it('stays quiet below the scored-pair floor or the gap bar', async () => {
    // Big bias but only 6 scored pairs — under MARKET_VIEW_CAL_MIN_SCORED.
    const few = await biasedLane('runs-few', 'codex', 6, 1, { yield_rate: 0.9 });
    expect(await marketViewCalibrationBacklogItems(opts(few))).toEqual([]);

    // Enough pairs but the estimate is honest: yield 0.55 against 8 of
    // 14 held — gap ~ +0.08, inside the bar.
    const honest = await biasedLane('runs-honest', 'claude', 14, 8, { yield_rate: 0.55 });
    expect(await marketViewCalibrationBacklogItems(opts(honest))).toEqual([]);
  });

  it('emits nothing for another repository or a missing ledger', async () => {
    const dir = await biasedLane('runs-repo', 'codex', 14, 5, { yield_rate: 0.9 });
    expect(await marketViewCalibrationBacklogItems(opts(dir, { repo: 'ashlrai/other' }))).toEqual([]);
    expect(await marketViewCalibrationBacklogItems(opts(dir, { repo: 'AshlrAI/Phantom' }))).toHaveLength(1);

    const empty = await runsDir('runs-empty-dir');
    expect(await marketViewCalibrationBacklogItems(opts(empty))).toEqual([]);
    expect(await marketViewCalibrationBacklogItems(opts(join(home, 'no-such')))).toEqual([]);
  });

  it('honours the scored floor, gap bar, item limit and stable ids', async () => {
    const dir = await biasedLane('runs-stable', 'codex', 14, 5, { yield_rate: 0.9 });
    const o = opts(dir);
    const first = await marketViewCalibrationBacklogItems(o);
    const second = await marketViewCalibrationBacklogItems(o);
    expect(first.map((i) => i.id)).toEqual(second.map((i) => i.id));
    expect(first).toHaveLength(1);
    // A raised floor above the fixture's 14 scored pairs emits nothing.
    expect(await marketViewCalibrationBacklogItems(opts(dir, { minScored: 20 }))).toEqual([]);
    // A raised bar above the fixture's ~0.54 gap emits nothing.
    expect(await marketViewCalibrationBacklogItems(opts(dir, { gapBar: 0.6 }))).toEqual([]);
    expect(await marketViewCalibrationBacklogItems(opts(dir, { limit: 0 }))).toHaveLength(1);
    expect(MARKET_VIEW_CAL_MIN_SCORED).toBeGreaterThan(0);
    expect(MARKET_VIEW_CAL_GAP_BAR).toBeGreaterThan(0);
    expect(MARKET_VIEW_CAL_MAX_ITEMS).toBeGreaterThan(0);
  });

  it('names the degraded market join in the coverage clause', async () => {
    // Jobs ledger only — every outcome's market_view stays null, so
    // nothing scores and no item emits; the feed's silence is honest.
    const jobsOnly = await runsDir('runs-no-market', [
      job('nm-0', 'codex', 'MERGED'), job('nm-1', 'codex', 'CLOSED'),
    ]);
    expect(await marketViewCalibrationBacklogItems(opts(jobsOnly))).toEqual([]);
  });

  it('appends calibration items through discovery and dedupes on refresh', async () => {
    const runs = join(home, '.ashlr-runs');
    await mkdir(join(runs, 'metrics'), { recursive: true });
    const jobs: string[] = [];
    const market: string[] = [];
    for (let i = 0; i < 14; i++) {
      const id = `disc-codex-${i}`;
      jobs.push(job(id, 'codex', i < 5 ? 'MERGED' : 'CLOSED'));
      market.push(decision(id, 'codex', { yield_rate: 0.9 }, 6_000 + i));
    }
    await writeFile(join(runs, 'metrics', 'jobs.jsonl'), jobs.join('\n') + '\n');
    await writeFile(join(runs, 'metrics', 'work-market.jsonl'), market.join('\n') + '\n');
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    const calItems = first.items.filter((i) => i.id.startsWith('market-view-calibration-'));
    expect(calItems).toHaveLength(1);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(calItems)).toBe(1);
    const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('market-view-calibration-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('market-view-calibration-'))).toHaveLength(1);
  });
});
