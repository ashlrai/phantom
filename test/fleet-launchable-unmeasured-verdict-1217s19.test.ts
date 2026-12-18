import { describe, expect, it } from 'vitest';
import { launchableExitCode, planLaunchable } from '../src/core/fleet/launchable.js';

/**
 * RQ-PHX-LAUNCHABLEUNMEASURED1217S19: an unmeasured work market must never
 * produce a launchability verdict. `planLaunchable` still counts the
 * prompt-filtered hint approximation into the report rows, but
 * `launchableExitCode` answers 2 — unknown — whether that approximation
 * reads as sufficient supply or as a shortage, exactly like a stale or
 * unproven-fresh status snapshot. Only a measured, fresh plan keeps the
 * 0/1 verdicts.
 */

const NOW = Date.parse('2026-12-17T12:00:00.000Z');
const TICK = new Date(NOW).toISOString();

const statusJson = (lanes: Record<string, { running: number; target: number }>, lastTick = TICK) =>
  JSON.stringify({ schema: 'dispatchd.status.v1', last_tick: lastTick, lanes });

// Dispatcher dialect: job, repo, lane, tier, prompt.
const row = (id: string, lane: string, prompt: string) => [id, 'repo', lane, 'work', prompt].join('\t');
const plan = (status: string, readyTsv: string, market?: Parameters<typeof planLaunchable>[0]['market']) =>
  planLaunchable({ statusJson: status, readyTsv, market }, { promptExists: () => true, now: NOW });

describe('fleet launchable unmeasured-market verdict', () => {
  it('exits 2 on an unmeasured market even when hinted supply appears sufficient', async () => {
    // claude has one free slot and one surviving hinted row: the
    // approximation would read sufficient (exit 0) — but with no
    // slots.json the market never ran, so the verdict is unknown.
    for (const market of [{}, { slots: null }, { slots: 'not json' }]) {
      const p = await plan(
        statusJson({ claude: { running: 0, target: 1 } }),
        row('RQ-ONE', 'claude', '/p/one.md'),
        market,
      );
      expect(p.marketMeasured).toBe(false);
      expect(p.statusFresh).toBe(true);
      expect(p.lanes[0]).toMatchObject({ lane: 'claude', free: 1, launchable: 1, openSupply: null });
      expect(launchableExitCode(p)).toBe(2);
    }
  });

  it('exits 2 on an unmeasured market even when supply appears insufficient', async () => {
    // Four free slots against one hinted row plus one lane-open row: the
    // approximation would read a shortage (exit 1) — still not a verdict.
    const p = await plan(
      statusJson({ claude: { running: 0, target: 4 } }),
      [row('RQ-HINT', 'claude', '/p/hint.md'), row('RQ-OPEN', '', '/p/open.md')].join('\n'),
      {},
    );
    expect(p.marketMeasured).toBe(false);
    expect(p.openRows).toBe(1);
    expect(p.lanes[0]).toMatchObject({ lane: 'claude', free: 4, launchable: 1, openSupply: null });
    expect(launchableExitCode(p)).toBe(2);
  });

  it('keeps the measured 0/1 verdicts on a fresh snapshot', async () => {
    // slots.json parses: claude is a builtin lane, so the market measures
    // supply exactly — sufficient supply exits 0, a shortage exits 1.
    const sufficient = await plan(
      statusJson({ claude: { running: 0, target: 1 } }),
      row('RQ-ONE', 'claude', '/p/one.md'),
      { slots: '{}' },
    );
    expect(sufficient.marketMeasured).toBe(true);
    expect(sufficient.lanes[0]).toMatchObject({ lane: 'claude', launchable: 1, openSupply: 0 });
    expect(launchableExitCode(sufficient)).toBe(0);

    const short = await plan(
      statusJson({ claude: { running: 0, target: 4 } }),
      row('RQ-ONE', 'claude', '/p/one.md'),
      { slots: '{}' },
    );
    expect(short.marketMeasured).toBe(true);
    expect(launchableExitCode(short)).toBe(1);
  });

  it('still exits 2 on a measured plan whose status snapshot is not fresh', async () => {
    const stale = new Date(NOW - 10 * 60_000).toISOString();
    const p = await plan(
      statusJson({ claude: { running: 0, target: 1 } }, stale),
      row('RQ-ONE', 'claude', '/p/one.md'),
      { slots: '{}' },
    );
    expect(p.marketMeasured).toBe(true);
    expect(p.statusFresh).toBe(false);
    expect(launchableExitCode(p)).toBe(2);
  });
});
