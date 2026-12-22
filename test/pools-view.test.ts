/** Fixture tests for pools.v1 (`phm pools`): synthetic ledger rows, temp runs dir, no real home. */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cmdPools, POOLS_USAGE } from '../src/cli/pools.js';
import { handleApi } from '../src/core/web/api.js';
import { buildPoolsView, formatPoolsText, POOLS_PATH, POOLS_STALE_AFTER_MINUTES, wasteLevel } from '../src/core/fleet/pools-view.js';
import { readResourceLedger, type ResourceLaneRow, type ResourceLedgerV1 } from '../src/core/fleet/runs-resource-ledger.js';

const NOW = Date.parse('2026-11-17T12:00:00.000Z');
const at = (hours: number) => new Date(NOW + hours * 3_600_000).toISOString();
const lane = (name: string, patch: Partial<ResourceLaneRow> = {}, asOfHours: number | null = -0.1): ResourceLaneRow => ({
  lane: name, running: 1, target: 2, held: false, window: 'weekly', usedPct: 50, creditsRemaining: null, resetAt: at(84),
  burnPctPerHour: null, tokensPerHour6h: null, projectedExhaustion: null, source: null, deadSignal: null,
  ...(asOfHours === null ? {} : { observation: { source: 'claude-native-usage' as const, asOf: at(asOfHours) } }), ...patch,
});
const ledger = (...lanes: ResourceLaneRow[]): ResourceLedgerV1 => ({
  v: 1, generatedAt: at(0), sources: { status: 'healthy', apiSpend: 'missing', jobs: 'missing' }, asOf: at(0), lanes, apiSpend: null, jobsMalformedRows: null,
});
const one = (row: ResourceLaneRow) => buildPoolsView(ledger(row), NOW).pools[0]!;

const FIXTURE = [
  lane('missing', { usedPct: null }),
  lane('on-pace', { usedPct: 60, resetAt: at(60), burnPctPerHour: 0.7 }),
  lane('stale', { usedPct: 10, resetAt: at(2) }, -2),
  lane('behind-later', { usedPct: 20, resetAt: at(48), burnPctPerHour: 0.5 }),
  lane('expired', { usedPct: 90, resetAt: at(-3) }),
  lane('behind-sooner', { usedPct: 20, resetAt: at(24), burnPctPerHour: 0.5 }),
  lane('average', { usedPct: 40, resetAt: at(84), burnPctPerHour: 0.4 }),
  lane('devin', { window: 'credits', usedPct: null, creditsRemaining: 120, resetAt: null }),
];

describe('buildPoolsView', () => {
  it('uses unrounded reported burn and usage for the projection and risk', () => {
    expect(one(lane('reported', { usedPct: 20.049, resetAt: at(24), burnPctPerHour: 0.5005 }))).toMatchObject({
      usedPct: 20, burnPctPerHour: 0.5, projectedUnusedPct: 67.9,
    });
    expect(one(lane('threshold', { usedPct: 85.04, held: true }))).toMatchObject({
      projectedUnusedPct: 15, wasteRisk: 'low', summary: 'Threshold: on pace',
    });
    expect(one(lane('almost-used', { usedPct: 99.96, held: true })).summary).toBe('Almost used: on pace');
  });

  it('never falls back to the window average: with no readings and no reported burn it says so', () => {
    const data = ledger(lane('average', { usedPct: 40, resetAt: at(84) }, 0));
    expect(buildPoolsView(data, NOW).pools[0]!).toMatchObject({
      burnPctPerHour: null, burnBasis: null, projectedUnusedPct: null, projectedEmptyAt: null, wasteRisk: 'unknown',
      verdict: 'not enough readings', summary: 'Average: not enough readings (1 of 3 in the last 6 h)',
      burn: { samples: 1, window_h: 0, method: 'least-squares-6h' },
    });
  });

  it('reports an on-pace pool with every field measured', () => {
    expect(one(FIXTURE[1]!)).toEqual({
      id: 'on-pace', kind: 'subscription', usedPct: 60, state: 'measured', resetAt: at(60), hoursLeft: 60, elapsedPct: 64.3, burnPctPerHour: 0.7,
      burnBasis: 'reported', burn: { samples: 1, window_h: 0, method: 'reported' }, projectedUnusedPct: 0, burnTargetPctPerHour: 0.67, wasteAlert: false, projectedEmptyAt: at(60 + 0) === '' ? null : expect.any(String), verdict: 'on pace', wasteRisk: 'low', creditsRemaining: null, held: false,
      running: 1, target: 2, source: 'claude-native-usage', scopes: [], asOf: at(-0.1), reason: null, summary: 'On pace: on pace',
    });
  });

  it('carries running jobs, the reader and per-model windows, and drops the windows with a stale reading', () => {
    const quotaScopes = [{ id: 'fable', usedPct: 41.26, resetAt: at(30) }, { id: 'opus', usedPct: 90, resetAt: at(-1) }, { id: 'sonnet', usedPct: 130, resetAt: null }];
    expect(one(lane('claude', { running: 3, target: null, quotaScopes }))).toMatchObject({ running: 3, target: null, source: 'claude-native-usage', scopes: [
      { id: 'fable', usedPct: 41.3, resetAt: at(30), hoursLeft: 30 },
      { id: 'opus', usedPct: null, resetAt: at(-1), hoursLeft: null },
      { id: 'sonnet', usedPct: 100, resetAt: null, hoursLeft: null },
    ] });
    expect(formatPoolsText(buildPoolsView(ledger(lane('claude', { quotaScopes })), NOW)))
      .toContain(`  fable: used 41.3%; resets ${at(30)} (30h left)\n  opus: used unknown; resets ${at(-1)} (unknown left)`);
    expect(one(lane('claude', { quotaScopes }, -2))).toMatchObject({ usedPct: null, scopes: [], running: 1, target: 2 });
    expect(one(lane('status-only', { source: 'dispatchd budget' }, null)).source).toBe('dispatchd budget');
  });

  it('says how much a behind pool would leave unused', () => {
    expect(one(FIXTURE[5]!)).toMatchObject({ projectedUnusedPct: 68, wasteRisk: 'high', verdict: 'add work', summary: 'Behind sooner: 68% will go unused: add work', reason: null });
  });

  it('sets the burn target to what is left over the hours to reset, and alerts only above 10% projected unused', () => {
    // 80% left over 24 h: spend 3.33%/h to end the window at about 100%.
    expect(one(FIXTURE[5]!)).toMatchObject({ burnTargetPctPerHour: 3.33, wasteAlert: true });
    // 90% used, 10 h left, burning 0.9%/h: exactly 1% unused, no alert. At 0.8%/h, 2% unused: still under the line.
    expect(one(lane('close', { usedPct: 90, resetAt: at(10), burnPctPerHour: 0.9 }))).toMatchObject({ burnTargetPctPerHour: 1, projectedUnusedPct: 1, wasteAlert: false });
    // 10% exactly is not over 10%; 10.5% is.
    expect(one(lane('edge', { usedPct: 80, resetAt: at(10), burnPctPerHour: 1 }))).toMatchObject({ projectedUnusedPct: 10, wasteAlert: false });
    expect(one(lane('over', { usedPct: 80, resetAt: at(10), burnPctPerHour: 0.95 }))).toMatchObject({ projectedUnusedPct: 10.5, wasteAlert: true });
    // A held lane spends nothing, so its whole remainder is projected waste.
    expect(one(lane('held', { held: true, usedPct: 30, burnPctPerHour: 2 }))).toMatchObject({ wasteAlert: true, burnTargetPctPerHour: 0.83 });
    // No burn yet: the target is known, the projection and the alert are not.
    expect(one(lane('fresh', { usedPct: 40, resetAt: at(84) }, 0))).toMatchObject({ burnTargetPctPerHour: 0.71, projectedUnusedPct: null, wasteAlert: false });
    // Unknown usage or reset: no target, no alert.
    expect(one(FIXTURE[0]!)).toMatchObject({ burnTargetPctPerHour: null, wasteAlert: false });
    expect(one(lane('no-reset', { resetAt: null }))).toMatchObject({ burnTargetPctPerHour: null, wasteAlert: false });
    expect(one(FIXTURE[2]!)).toMatchObject({ burnTargetPctPerHour: null, wasteAlert: false });
    // Refilled: the whole window is left over the hours to the next weekly reset.
    expect(buildPoolsView(ledger(lane('claude', { usedPct: 100, resetAt: at(-1) }, -2.5)), NOW).pools[0]).toMatchObject({ state: 'refilled', burnTargetPctPerHour: 0.6, wasteAlert: false });
    expect(formatPoolsText(buildPoolsView(ledger(FIXTURE[5]!), NOW))).toContain('; target 3.33%/h; unused at reset 68%');
  });

  it('treats a held lane as spending nothing', () => {
    expect(one(lane('held', { held: true, usedPct: 30, burnPctPerHour: 2 }))).toMatchObject({ burnPctPerHour: 0, burnBasis: 'held', projectedUnusedPct: 70, wasteRisk: 'high', summary: 'Held: 70% will go unused: add work (lane is held)' });
    expect(one(lane('spent', { held: true, usedPct: 100 }))).toMatchObject({ wasteRisk: 'low', summary: 'Spent: fully used' });
  });

  it('shows an expired window as unknown, never as the old percentage', () => {
    expect(one(FIXTURE[4]!)).toMatchObject({ usedPct: null, hoursLeft: null, projectedUnusedPct: null, wasteRisk: 'unknown',
      reason: `window reset at ${at(-3)}; no reading for the new window`, summary: `Expired: unknown: window reset at ${at(-3)}; no reading for the new window` });
  });

  it('counts a pool whose reset passed after its reading as refilled, not exhausted', () => {
    const row = buildPoolsView(ledger(lane('claude', { usedPct: 100, resetAt: at(-1) }, -2.5)), NOW).pools[0]!;
    expect(row).toMatchObject({ state: 'refilled', usedPct: 0, verdict: 'add work', hoursLeft: 167, reason: 'reset passed; treating as refilled until the next sensor reading' });
    expect(row.resetAt).toBe(at(167));
    expect(row.summary).toMatch(/^Claude: refilled at .*, waiting for first reading$/);
    expect(formatPoolsText({ ...buildPoolsView(ledger(lane('claude', { usedPct: 100, resetAt: at(-1) }, -2.5)), NOW) })).toContain('waiting for first reading');
    expect(row.summary).not.toMatch(/ask|Mason/i);
  });

  it('lets a newer sensor reading replace the refill assumption', () => {
    const samples = [{ pool: 'claude', used_pct: 5, observed_at: at(-0.2), reset_at: at(167) }];
    const view = buildPoolsView(ledger(lane('claude', { usedPct: 100, resetAt: at(-1) }, -2.5)), NOW, samples);
    expect(view.pools[0]).toMatchObject({ state: 'measured', usedPct: 5, asOf: at(-0.2), resetAt: at(167) });
  });

  it('marks a normal reading measured and an unreadable one unknown', () => {
    expect(one(lane('ok'))).toMatchObject({ state: 'measured', usedPct: 50 });
    expect(one(lane('none', { usedPct: null }))).toMatchObject({ state: 'unknown' });
  });

  it('shows a stale reading as unknown with the time of the last reading', () => {
    expect(one(FIXTURE[2]!)).toMatchObject({ usedPct: null, wasteRisk: 'unknown', asOf: at(-2), summary: `Stale: unknown: no reading since ${at(-2)}` });
    const edge = -POOLS_STALE_AFTER_MINUTES / 60;
    expect(one(lane('edge', { burnPctPerHour: 0.5 }, edge)).wasteRisk).not.toBe('unknown');
  });

  it('shows missing readings, capture times, reset times and percentages as unknown with a reason', () => {
    expect(one(FIXTURE[0]!)).toMatchObject({ usedPct: null, projectedUnusedPct: null, wasteRisk: 'unknown', reason: 'no reading' });
    expect(one(lane('untimed', {}, null))).toMatchObject({ usedPct: null, asOf: null, reason: 'reading has no capture time' });
    expect(one(lane('future', {}, 1))).toMatchObject({ usedPct: null, reason: `reading is dated in the future (${at(1)})` });
    expect(one(lane('no-reset', { resetAt: null }))).toMatchObject({ usedPct: 50, hoursLeft: null, wasteRisk: 'unknown', reason: 'reset time not reported' });
    expect(one(FIXTURE[7]!)).toMatchObject({ kind: 'credits', usedPct: null, creditsRemaining: 120, wasteRisk: 'unknown' });
    expect(one(lane('local', { window: 'none', usedPct: null, resetAt: null }))).toMatchObject({ kind: 'unmetered', reason: 'no usage window reported' });
    for (const row of buildPoolsView(ledger(...FIXTURE), NOW).pools) {
      if (row.wasteRisk === 'unknown') expect(row.projectedUnusedPct).toBeNull();
      expect(['unknown', 'not enough readings'].includes(row.verdict)).toBe(row.wasteRisk === 'unknown');
    }
  });

  it('prefers the measured capture time and falls back to the status one', () => {
    const measurement = { lane: 'q', window: 'weekly' as const, usedPct: 50, resetAt: at(84), source: null };
    const evidence = { state: 'unknown' as const, reason: 'status-quota' as const, holdConflict: null, maxAgeMs: 300_000 };
    expect(one(lane('q', { quotaEvidence: { ...evidence, statusQuota: { ...measurement, observedAt: at(-0.5) }, measuredQuota: null } }, null)).asOf).toBe(at(-0.5));
    expect(one(lane('q', { quotaEvidence: { ...evidence, statusQuota: { ...measurement, observedAt: at(-9) }, measuredQuota: { ...measurement, observedAt: at(-0.2) } } }, null)).asOf).toBe(at(-0.2));
  });

  it('sorts by waste risk, then soonest reset, in a stable JSON order', () => {
    const view = buildPoolsView(ledger(...FIXTURE), NOW);
    expect(view.pools.map(row => [row.id, row.wasteRisk])).toEqual([
      ['behind-sooner', 'high'], ['behind-later', 'high'], ['average', 'medium'], ['on-pace', 'low'],
      ['expired', 'unknown'], ['stale', 'unknown'], ['missing', 'unknown'], ['devin', 'unknown'],
    ]);
    expect(JSON.stringify(buildPoolsView(ledger(...[...FIXTURE].reverse()), NOW))).toBe(JSON.stringify(view));
    expect(Object.keys(view)).toEqual(['schema', 'generatedAt', 'staleAfterMinutes', 'pools', 'gaps']);
    expect(Object.keys(view.pools[4]!)).toEqual(Object.keys(view.pools[0]!));
    expect(view).toMatchObject({ schema: 'pools.v1', generatedAt: at(0), staleAfterMinutes: 60 });
  });

  it('names what it cannot see', () => {
    const missing = { ...ledger(), sources: { status: 'missing' as const, apiSpend: 'missing' as const, jobs: 'missing' as const } };
    expect(buildPoolsView(missing, NOW).gaps).toEqual([expect.stringContaining('dispatcher status is missing'), expect.stringContaining('cloud credits')]);
    expect(buildPoolsView(ledger(), NOW).gaps).toHaveLength(1);
  });

  it('keeps one waste threshold', () => {
    expect([0, 14.9, 15, 49.9, 50, 100].map(wasteLevel)).toEqual(['low', 'low', 'medium', 'medium', 'high', 'high']);
  });

  it('prints the same rows in the same order as text', () => {
    const text = formatPoolsText(buildPoolsView(ledger(...FIXTURE), NOW)).split('\n');
    expect(text[0]).toBe(`Pools as of ${at(0)} (most at risk of waste first)`);
    expect(text[1]).toBe('Behind sooner: 68% will go unused: add work');
    expect(text[2]).toBe(`  risk high; used 20%; resets ${at(24)} (24h left); burn 0.5%/h (reported); target 3.33%/h; unused at reset 68%; empty not before reset; as of ${at(-0.1)}`);
    expect(text).toContain('Missing: unknown: no reading');
    expect(text).toContain(`  risk unknown; used unknown; resets ${at(84)} (unknown left); burn unknown; target unknown; unused at reset unknown; empty unknown; as of ${at(-0.1)}`);
    expect(formatPoolsText(buildPoolsView(ledger(), NOW))).toContain('No resources reported.');
  });
});

describe('pools over a runs directory', () => {
  const dirs: string[] = [];
  beforeEach(() => {
    const home = mkdtempSync(join(tmpdir(), 'pools-home-')); dirs.push(home);
    vi.stubEnv('HOME', home);
    vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const queue = join(home, '.ashlr-runs', 'queue');
    mkdirSync(queue, { recursive: true });
    writeFileSync(join(queue, 'status.json'), JSON.stringify({ last_tick: at(0),
      lanes: { 'codex-cmp': { running: 1, target: 2, held: false } },
      budget: { 'codex-cmp': { weekly_used_pct: 20, reset_at: at(24), burn_pct_per_hour: 0.5, observed_at: at(0) } } }));
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

  it('derives rows from the dispatcher status the ledger already reads', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pools-view-')); dirs.push(root);
    mkdirSync(join(root, 'queue'));
    writeFileSync(join(root, 'queue/status.json'), JSON.stringify({ last_tick: at(0),
      lanes: { 'codex-cmp': { running: 2, target: 4, held: false }, devin: { running: 0, target: 0, held: true } },
      budget: { 'codex-cmp': { weekly_used_pct: 20, reset_at: at(24), burn_pct_per_hour: 0.5, observed_at: at(-0.2) } } }));
    const view = buildPoolsView(await readResourceLedger({ runsDir: root, now: () => NOW, personalCodexHome: join(root, 'no-codex') }), NOW);
    expect(view.pools.map(row => [row.id, row.wasteRisk, row.asOf])).toEqual([['codex-cmp', 'high', at(-0.2)], ['devin', 'unknown', null]]);
  });

  it('prints JSON by default, text on request, and rejects other flags', async () => {
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await cmdPools([])).toBe(0);
    const json = JSON.parse(String(out.mock.calls[0]![0]));
    expect(json.generatedAt).toBe(at(0));
    expect(json).toMatchObject({ schema: 'pools.v1', pools: [{ id: 'codex-cmp', wasteRisk: 'high', projectedUnusedPct: 68, asOf: at(0) }] });
    expect(json.gaps).toHaveLength(1);
    expect(await cmdPools(['--text'])).toBe(0);
    expect(String(out.mock.calls[1]![0])).toMatch(/^Pools as of 2026-11-17T12:00:00.000Z .*\nCodex cmp: 68% will go unused: add work/);
    expect(await cmdPools(['--help'])).toBe(0);
    expect(String(out.mock.calls[2]![0])).toContain('Usage: phm pools [--text]');
    expect(await cmdPools(['--bogus'])).toBe(2);
    // --watch is a mode, not a free flag: a bad interval or a stray flag is refused before any frame is read.
    expect(await cmdPools(['--watch', '--interval', '1'])).toBe(2);
    expect(await cmdPools(['--watch', '--interval'])).toBe(2);
    expect(await cmdPools(['--watch', '--bogus'])).toBe(2);
    expect(await cmdPools(['--interval', '30'])).toBe(2);
    // Each refusal names what was wrong on an `error:` line, then prints the usage.
    expect(err).toHaveBeenCalledTimes(10);
    const lines = err.mock.calls.map(call => String(call[0]));
    expect(lines[0]).toContain('unknown option "--bogus"');
    expect(lines[0]).toContain('phm pools --help');
    expect(lines[1]).toBe(POOLS_USAGE);
    expect(lines[2]).toContain('--interval takes whole seconds from 5 to 3600, e.g. `phm pools --watch --interval 30`');
    expect(lines[4]).toBe(lines[2]);
    expect(lines[6]).toContain('unknown option "--bogus"');
  });

  it('serves the same view over GET /api/app/pools and refuses writes', async () => {
    const call = async (method: string) => {
      let body = '';
      const writeHead = vi.fn();
      const res = { writeHead, setHeader: vi.fn(), end: vi.fn((chunk?: string) => { body = chunk ?? ''; }) } as unknown as ServerResponse;
      const handled = await handleApi({ url: POOLS_PATH, method, headers: {} } as IncomingMessage, res, {} as never, { token: 'test', allowDispatch: false });
      return { handled, status: writeHead.mock.calls[0]?.[0] as number, body: body ? JSON.parse(body) as Record<string, unknown> : null };
    };
    const read = await call('GET');
    expect(read).toMatchObject({ handled: true, status: 200, body: { schema: 'pools.v1', generatedAt: at(0),
      pools: [{ id: 'codex-cmp', wasteRisk: 'high', projectedUnusedPct: 68, asOf: at(0) }], staleAfterMinutes: 60 } });
    expect(await call('POST')).toMatchObject({ handled: true, status: 405 });
  });

  it('shows the GLM Lite quota on the CLI and desktop endpoint from the same publication', async () => {
    const root = join(dirs[0]!, '.ashlr-runs');
    vi.stubEnv('ASHLR_RUNS_DIR', root);
    const path = join(root, 'queue/resources.json');
    const publication = (observed: string, reset: string) => writeFileSync(path, JSON.stringify({ lanes: {
      zai: { used_frac: 0.25, observed_at: observed, reset_at: reset,
        weekly: { used_frac: 0.8, reset_at: at(36) } },
    } }));
    publication(at(-0.1), at(2));
    const expected = { id: 'zai', kind: 'subscription', usedPct: 25, elapsedPct: 60,
      resetAt: at(2), hoursLeft: 2, burnTargetPctPerHour: 37.5, source: 'zai-lane-resources', asOf: at(-0.1),
      scopes: [{ id: 'weekly', usedPct: 80, resetAt: at(36), hoursLeft: 36 }] };
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await cmdPools(['--json'])).toBe(0);
    expect(JSON.parse(log.mock.calls.at(-1)![0]).pools).toContainEqual(expect.objectContaining(expected));
    expect(await cmdPools(['--text'])).toBe(0);
    expect(log.mock.calls.at(-1)![0]).toContain('Z.ai GLM Coding Lite');
    expect(log.mock.calls.at(-1)![0]).toContain(`resets ${at(2)} (2h left)`);
    expect(log.mock.calls.at(-1)![0]).toContain(`as of ${at(-0.1)}`);
    const end = vi.fn();
    const res = { writeHead: vi.fn(), setHeader: vi.fn(), end } as unknown as ServerResponse;
    await handleApi({ url: POOLS_PATH, method: 'GET', headers: {} } as IncomingMessage, res, {} as never,
      { token: 'test', allowDispatch: false });
    expect(JSON.parse(end.mock.calls[0]![0]).pools).toContainEqual(expect.objectContaining(expected));

    writeFileSync(join(root, 'queue/status.json'), JSON.stringify({ last_tick: at(0), lanes: { zai: { running: 1, target: 3 } },
      budget: { zai: { weekly_used_pct: 92, as_of: at(0), reset_at: at(36) } } }));
    for (const [observed, reset] of [[at(-1), at(2)], [at(-0.1), at(0)], [at(1), at(4)], [at(-0.1), at(36)]] as const) {
      publication(observed, reset);
      const view = buildPoolsView(await readResourceLedger({ now: () => NOW }), NOW);
      expect(view.pools).toContainEqual(expect.objectContaining({ id: 'zai', kind: 'subscription',
        usedPct: null, resetAt: null, asOf: null, running: 1, target: 3, state: 'unknown' }));
    }
    // A stale publication recycles no times on either rendered surface.
    expect(await cmdPools(['--json'])).toBe(0);
    expect(JSON.parse(log.mock.calls.at(-1)![0]).pools).toContainEqual(expect.objectContaining(
      { id: 'zai', state: 'unknown', usedPct: null, resetAt: null, asOf: null }));
    expect(await cmdPools(['--text'])).toBe(0);
    const stale = log.mock.calls.at(-1)![0] as string;
    expect(stale).toContain('Z.ai GLM Coding Lite: unknown: no reading');
    expect(stale).toContain('resets unknown');
    expect(stale).toContain('as of unknown');
  });

  it('shows published account usage identically on the CLI and desktop endpoint', async () => {
    const root = join(dirs[0]!, '.ashlr-runs');
    vi.stubEnv('ASHLR_RUNS_DIR', root);
    mkdirSync(join(root, 'state'));
    writeFileSync(join(root, 'state/resource-live.json'), JSON.stringify({ schema: 'resource-live.v1', readings: [{
      id: 'devin', verified: true, used: 30, limit: 200, unit: 'acu', observed_at: at(-0.1), stale_after: at(0.1),
      reset_at: at(48), source: 'devin-api-v3-org-cycle', source_tier: 'official',
    }] }));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await cmdPools(['--json'])).toBe(0);
    const cli = JSON.parse(log.mock.calls.at(-1)![0]);
    const end = vi.fn();
    const res = { writeHead: vi.fn(), setHeader: vi.fn(), end } as unknown as ServerResponse;
    await handleApi({ url: POOLS_PATH, method: 'GET', headers: {} } as IncomingMessage, res, {} as never,
      { token: 'test', allowDispatch: false });
    expect(JSON.parse(end.mock.calls[0]![0])).toEqual(cli);
    expect(cli.pools).toContainEqual(expect.objectContaining({ id: 'devin', state: 'measured', usedPct: 15,
      usage: { used: 30, limit: 200, unit: 'acu' }, source: 'devin-api-v3-org-cycle', asOf: at(-0.1) }));
    expect(await cmdPools(['--text'])).toBe(0);
    expect(log.mock.calls.at(-1)![0]).toContain('30 of 200 acu used');
  });
});
