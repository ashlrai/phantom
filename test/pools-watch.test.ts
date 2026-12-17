/** `phm pools --watch`: frames, waste alerts, interval parsing and stop. Synthetic ledgers only, no real home or clock. */
import { describe, expect, it, vi } from 'vitest';
import { buildPoolsView, type PoolsViewV1 } from '../src/core/fleet/pools-view.js';
import type { ResourceLaneRow, ResourceLedgerV1 } from '../src/core/fleet/runs-resource-ledger.js';
import {
  formatPoolsWatchFrame, parsePoolsWatchInterval, poolsWatchAlerts, POOLS_WATCH_MAX_INTERVAL_S, POOLS_WATCH_MIN_INTERVAL_S, runPoolsWatch,
} from '../src/core/fleet/pools-watch.js';

const NOW = Date.parse('2026-12-14T20:00:00.000Z');
const at = (hours: number) => new Date(NOW + hours * 3_600_000).toISOString();
const lane = (name: string, patch: Partial<ResourceLaneRow> = {}): ResourceLaneRow => ({
  lane: name, running: 1, target: 2, held: false, window: 'weekly', usedPct: 50, creditsRemaining: null, resetAt: at(84),
  burnPctPerHour: null, tokensPerHour6h: null, projectedExhaustion: null, source: null, deadSignal: null,
  observation: { source: 'claude-native-usage', asOf: at(-0.1) }, ...patch,
});
const view = (...lanes: ResourceLaneRow[]): PoolsViewV1 => buildPoolsView({
  v: 1, generatedAt: at(0), sources: { status: 'healthy', apiSpend: 'missing', jobs: 'missing' }, asOf: at(0), lanes, apiSpend: null, jobsMalformedRows: null,
} satisfies ResourceLedgerV1, NOW);

// codex-personal: 7% used with ~4 days left and barely burning, the case the watch exists for.
const BEHIND = lane('codex-personal', { usedPct: 7, resetAt: at(96), burnPctPerHour: 0.2 });
const ON_PACE = lane('claude', { usedPct: 60, resetAt: at(40), burnPctPerHour: 1 });
const SLIGHT = lane('devin', { usedPct: 80, resetAt: at(10), burnPctPerHour: 1 }); // exactly 10% unused: not over the line
const HELD = lane('agy', { usedPct: 30, resetAt: at(20), held: true, burnPctPerHour: 2 });

describe('parsePoolsWatchInterval', () => {
  it('takes whole seconds within range and nothing else', () => {
    expect(parsePoolsWatchInterval('30')).toBe(30);
    expect(parsePoolsWatchInterval(String(POOLS_WATCH_MIN_INTERVAL_S))).toBe(POOLS_WATCH_MIN_INTERVAL_S);
    expect(parsePoolsWatchInterval(String(POOLS_WATCH_MAX_INTERVAL_S))).toBe(POOLS_WATCH_MAX_INTERVAL_S);
    for (const bad of [undefined, '', '4', '3601', '1.5', '-5', '10s', ' 10', '1e2', '000000010']) expect(parsePoolsWatchInterval(bad)).toBeNull();
  });
});

describe('poolsWatchAlerts', () => {
  it('names each pool over 10% projected unused, largest first, with the burn it has and the burn it needs', () => {
    const alerts = poolsWatchAlerts(view(ON_PACE, SLIGHT, HELD, BEHIND));
    expect(alerts).toEqual([
      'ALERT Codex personal: 74% will go unused at reset in 96 h (burn 0.2%/h, needs 0.97%/h)',
      'ALERT Agy: 70% will go unused at reset in 20 h (burn 0%/h, needs 3.5%/h; lane is held)',
    ]);
  });

  it('is empty when nothing would be wasted, and ignores pools with no current reading', () => {
    expect(poolsWatchAlerts(view(ON_PACE, SLIGHT))).toEqual([]);
    expect(poolsWatchAlerts(view(lane('missing', { usedPct: null }), lane('stale', { observation: { source: 'claude-native-usage', asOf: at(-3) } })))).toEqual([]);
  });
});

describe('formatPoolsWatchFrame', () => {
  it('leads with the cadence and the alerts, then the full pools text', () => {
    const frame = formatPoolsWatchFrame(view(ON_PACE, BEHIND), 15).split('\n');
    expect(frame[0]).toBe('phm pools --watch: every 15 s, Ctrl-C to stop. Alerts when a pool would leave over 10% unused.');
    expect(frame[1]).toMatch(/^ALERT Codex personal: 74%/);
    expect(frame[2]).toBe('');
    expect(frame[3]).toBe(`Pools as of ${at(0)} (most at risk of waste first)`);
  });

  it('says when nothing is at risk, and that waste is unknown when nothing has a reading', () => {
    expect(formatPoolsWatchFrame(view(ON_PACE), 30).split('\n')[1]).toBe('No pool is projected to leave over 10% unused.');
    expect(formatPoolsWatchFrame(view(lane('missing', { usedPct: null })), 30).split('\n')[1]).toBe('No pool has a current reading, so waste is unknown.');
  });
});

describe('runPoolsWatch', () => {
  const noSleep = vi.fn(async () => {});

  it('re-reads every frame, redraws a terminal, and sleeps the interval between frames only', async () => {
    const out: string[] = [];
    const read = vi.fn(async () => view(BEHIND));
    const sleep = vi.fn(async () => {});
    expect(await runPoolsWatch({ read, write: text => out.push(text), intervalS: 20, json: false, clear: true, frames: 3, sleep })).toBe(3);
    expect(read).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(20_000, undefined);
    expect(out[0]!.startsWith('\u001b[2J\u001b[Hphm pools --watch')).toBe(true);
    expect(out.every(frame => frame.endsWith('\n'))).toBe(true);
  });

  it('appends plain frames when not clearing, and writes one pools.v1 object per line for --json', async () => {
    const text: string[] = [];
    await runPoolsWatch({ read: async () => view(BEHIND), write: t => text.push(t), intervalS: 30, json: false, clear: false, frames: 1, sleep: noSleep });
    expect(text[0]!.startsWith('phm pools --watch')).toBe(true);
    const json: string[] = [];
    await runPoolsWatch({ read: async () => view(BEHIND), write: t => json.push(t), intervalS: 30, json: true, clear: true, frames: 2, sleep: noSleep });
    expect(json).toHaveLength(2);
    for (const line of json) {
      expect(line.endsWith('\n') && !line.slice(0, -1).includes('\n')).toBe(true);
      expect(JSON.parse(line)).toMatchObject({ schema: 'pools.v1', pools: [{ id: 'codex-personal', wasteAlert: true, burnTargetPctPerHour: 0.97 }] });
    }
  });

  it('reports a failed read in place, without home paths, and keeps watching', async () => {
    const home = process.env.HOME ?? '/home/someone';
    const read = vi.fn()
      .mockRejectedValueOnce(new Error(`EACCES: open ${home}/.ashlr-runs/queue/status.json`))
      .mockResolvedValueOnce(view(ON_PACE));
    const out: string[] = [];
    expect(await runPoolsWatch({ read, write: t => out.push(t), intervalS: 30, json: false, clear: false, frames: 2, sleep: noSleep })).toBe(2);
    expect(out[0]).toMatch(/^phm pools --watch: could not read pools \(EACCES: .*\); retrying in 30 s\.\n$/);
    expect(out[0]).not.toContain(home);
    expect(out[1]).toContain('No pool is projected to leave over 10% unused.');
    const json: string[] = [];
    await runPoolsWatch({ read: async () => { throw new Error('boom'); }, write: t => json.push(t), intervalS: 30, json: true, clear: false, frames: 1, sleep: noSleep });
    expect(JSON.parse(json[0]!)).toMatchObject({ schema: 'pools.watch.error.v1', error: 'boom' });
  });

  it('stops on abort: before the first frame, during the wait, and without writing a frame read after the abort', async () => {
    const stopped = new AbortController(); stopped.abort();
    const never = vi.fn(async () => view(ON_PACE));
    expect(await runPoolsWatch({ read: never, write: () => {}, intervalS: 30, json: false, clear: false, signal: stopped.signal })).toBe(0);
    expect(never).not.toHaveBeenCalled();

    // Real timer-backed sleep: an abort during the 1 h wait ends the watch at once.
    const stop = new AbortController();
    const out: string[] = [];
    const running = runPoolsWatch({ read: async () => view(ON_PACE), write: t => { out.push(t); stop.abort(); }, intervalS: 3_600, json: false, clear: false, signal: stop.signal });
    await expect(running).resolves.toBe(1);

    const late = new AbortController();
    const written: string[] = [];
    expect(await runPoolsWatch({ read: async () => { late.abort(); return view(ON_PACE); }, write: t => written.push(t), intervalS: 30, json: false, clear: false, signal: late.signal })).toBe(0);
    expect(written).toEqual([]);
  });
});
