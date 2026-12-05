import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdUsageResourceLive } from '../src/cli/usage-resource-live.js';
import { projectResourceLiveFeed } from '../src/core/usage/resource-live/feed.js';
import { projectProviderBalances } from '../src/core/usage/resource-live/provider-balances.js';
import { RESOURCE_LIVE_STALE_MS } from '../src/core/usage/resource-live/types.js';

const NOW = Date.parse('2026-11-20T11:00:00.000Z');
const iso = (time: number) => new Date(time).toISOString();
const digest = 'a'.repeat(64);
const expires = iso(NOW + 60_000);
const openaiScope = { provider: 'openai-api', scope_sha256: digest } as const;
const claudeScope = { provider: 'claude-api', scope_sha256: digest } as const;
const antigravityScope = { provider: 'antigravity', scope_sha256: digest } as const;
const devinScope = { provider: 'devin', scope_sha256: digest } as const;
const api = {
  ...openaiScope, observed_at: iso(NOW), origin: 'https://platform.openai.com',
  scope: 'api-organization', section: 'credit-grants',
  promotional: { remaining_usd_micros: 0, expires_at: expires },
  purchased: { remaining_usd_micros: 1_250_001 },
};
const claude = {
  ...api, ...claudeScope, origin: 'https://platform.claude.com', section: 'promotional-credits',
};
const devin = {
  ...devinScope, observed_at: iso(NOW), origin: 'https://app.devin.ai',
  scope: 'personal-account', section: 'usage-limits',
  included_weekly: { remaining_bps: 2_500, reset_at: expires },
  on_demand: { remaining_usd_micros: 50_000_000 },
};
const antigravity = {
  ...antigravityScope, observed_at: iso(NOW), origin: 'https://antigravity.google',
  scope: 'personal-account', plan: 'google-ai-ultra', section: 'usage-limits',
  included_5h: { remaining_bps: 0, reset_at: expires },
  included_weekly: { remaining_bps: 10_000 },
};
const receipts = (...rows: unknown[]) => ({ schema: 'resource-provider-balances.v1', receipts: rows });

const dirs: string[] = [];
function tempState(): string {
  const runsDir = mkdtempSync(join(realpathSync(tmpdir()), 'resource-provider-balances-'));
  dirs.push(runsDir);
  mkdirSync(join(runsDir, 'state'), { mode: 0o700 });
  return runsDir;
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('account-scoped readback display', () => {
  it('reports fresh zero, purchased money, and each Devin window separately', () => {
    const [openaiRow, claudeRow, devinRow] = projectProviderBalances(
      receipts(api, claude, devin), [openaiScope, claudeScope, devinScope], NOW);
    expect(openaiRow).toMatchObject({ source: 'operator-supplied-readback', balances: [
      { kind: 'promotional', unit: 'usd-micros', remaining: 0, state: 'current', ends_at: expires },
      { kind: 'purchased', unit: 'usd-micros', remaining: 1_250_001, state: 'current', ends_at: null },
    ] });
    expect(claudeRow).toMatchObject({ provider: 'claude-api', observed_at: iso(NOW),
      balances: [{ remaining: 0 }, { remaining: 1_250_001 }] });
    expect(devinRow).toMatchObject({ balances: [
      { kind: 'included_daily', state: 'unknown', reason: 'not-observed', remaining: null },
      { kind: 'included_weekly', unit: 'basis-points', remaining: 2_500, state: 'current' },
      { kind: 'on_demand', unit: 'usd-micros', remaining: 50_000_000, state: 'current' },
    ] });
    expect(JSON.stringify([openaiRow, claudeRow, devinRow])).not.toContain(digest);
  });

  it('refuses wrong scope, origins, sections, future, duplicate, and unknown data fields', () => {
    const inspect = (data: unknown) => projectProviderBalances(data, [openaiScope], NOW)[0];
    for (const [data, reason] of [
      [null, 'missing'],
      [receipts({ ...api, scope_sha256: 'b'.repeat(64) }), 'scope-mismatch'],
      [receipts({ ...api, origin: 'https://platform.openai.com.invalid' }), 'invalid'],
      [receipts({ ...api, section: 'costs' }), 'invalid'],
      [receipts({ ...api, scope: 'personal-account' }), 'invalid'],
      [receipts({ ...api, observed_at: iso(NOW + 1) }), 'future'],
      [receipts(api, { ...api, scope_sha256: 'b'.repeat(64) }), 'duplicate'],
      [receipts({ ...api, unexpected: 'do-not-project' }), 'invalid'],
    ] as const) {
      const row = inspect(data);
      expect(row).toMatchObject({ source: null, observed_at: null, balances: [
        { state: 'unknown', remaining: null, reason }, { state: 'unknown', remaining: null, reason },
      ] });
      expect(JSON.stringify(row)).not.toContain('do-not-project');
    }
    expect(projectProviderBalances(receipts({ ...devin, scope: 'team-organization' }), [devinScope], NOW)[0]?.balances)
      .toEqual(expect.arrayContaining([expect.objectContaining({ remaining: null, reason: 'invalid' })]));
  });

  it('makes an ended window stale at its boundary without blanking independent funding', () => {
    const data = receipts(api, devin);
    const [openaiRow, devinRow] = projectProviderBalances(data, [openaiScope, devinScope], Date.parse(expires));
    expect(openaiRow?.balances).toMatchObject([
      { state: 'stale', remaining: null, reason: 'window-ended' }, { state: 'current', remaining: 1_250_001 },
    ]);
    expect(devinRow?.balances[1]).toMatchObject({ state: 'stale', remaining: null, reason: 'window-ended' });
    expect(projectProviderBalances(data, [openaiScope], NOW + RESOURCE_LIVE_STALE_MS)[0]?.balances[1])
      .toMatchObject({ state: 'stale', remaining: null, reason: 'stale-observation' });
    const invalid = receipts({ ...api, promotional: { ...api.promotional, expires_at: iso(NOW) } });
    expect(projectProviderBalances(invalid, [openaiScope], NOW)[0]?.balances[0])
      .toMatchObject({ state: 'unknown', remaining: null, reason: 'invalid' });
  });

  it('preserves a date-only grant and stops reporting it at the earliest possible start of that date', () => {
    const earliest = Date.parse('2026-12-01T10:00:00.000Z');
    const dateOnly = {
      ...api, observed_at: iso(earliest - 60_000),
      promotional: { remaining_usd_micros: 200_000, expires_on: '2026-12-02' },
    };
    const project = (row: unknown, at: number) => projectProviderBalances(receipts(row), [openaiScope], at)[0]?.balances;
    expect(project(dateOnly, earliest - 1)).toMatchObject([
      { remaining: 200_000, ends_at: null, ends_on: '2026-12-02', state: 'current' },
      { remaining: 1_250_001, state: 'current' },
    ]);
    expect(project(dateOnly, earliest)).toMatchObject([
      { remaining: null, ends_at: null, ends_on: '2026-12-02', state: 'stale', reason: 'expiry-date-boundary' },
      { remaining: 1_250_001, state: 'current' },
    ]);
    for (const promotional of [
      { remaining_usd_micros: 200_000, expires_on: '2026-11-31' },
      { ...dateOnly.promotional, expires_at: iso(earliest + 10_000) },
    ]) {
      expect(project({ ...dateOnly, promotional }, earliest - 1)?.[0]).toMatchObject({ state: 'unknown', reason: 'invalid' });
    }
  });

  it('keeps observed Devin quota without inventing a reset, and allows negative only for Devin extra usage', () => {
    const data = receipts({
      ...devin, included_weekly: { remaining_bps: 3_675 }, on_demand: { remaining_usd_micros: -125_000 },
    }, { ...api, purchased: { remaining_usd_micros: -125_000 } }, {
      ...claude, promotional: { ...claude.promotional, remaining_usd_micros: -125_000 },
    });
    const [devinRow, openaiRow, claudeRow] = projectProviderBalances(data, [devinScope, openaiScope, claudeScope], NOW);
    expect(devinRow?.balances).toMatchObject([
      { kind: 'included_daily', state: 'unknown' },
      { kind: 'included_weekly', state: 'current', remaining: 3_675, ends_at: null, ends_on: null },
      { kind: 'on_demand', state: 'current', remaining: -125_000 },
    ]);
    expect(openaiRow?.balances[1]).toMatchObject({ state: 'unknown', remaining: null, reason: 'invalid' });
    expect(claudeRow?.balances[0]).toMatchObject({ state: 'unknown', remaining: null, reason: 'invalid' });
    expect(projectProviderBalances(data, [devinScope], NOW + RESOURCE_LIVE_STALE_MS)[0]?.balances[1])
      .toMatchObject({ state: 'stale', remaining: null, ends_at: null, reason: 'stale-observation' });
  });

  it('requires a matching personal Ultra scope and never mixes window values', () => {
    const project = (row: unknown, at = NOW) => projectProviderBalances(receipts(row), [antigravityScope], at)[0];
    expect(project(antigravity)?.balances).toMatchObject([
      { kind: 'included_5h', unit: 'basis-points', state: 'current', remaining: 0, ends_at: expires },
      { kind: 'included_weekly', unit: 'basis-points', state: 'current', remaining: 10_000, ends_at: null },
    ]);
    expect(project(antigravity, Date.parse(expires))?.balances).toMatchObject([
      { state: 'stale', reason: 'window-ended', remaining: null }, { state: 'current', remaining: 10_000 },
    ]);
    expect(project(antigravity, NOW + RESOURCE_LIVE_STALE_MS)?.balances[1])
      .toMatchObject({ state: 'stale', reason: 'stale-observation', remaining: null });
    for (const row of [{ ...antigravity, scope: 'workspace' }, { ...antigravity, plan: 'google-ai-pro' },
      { ...antigravity, origin: 'https://antigravity.google.invalid' }, { ...antigravity, plan: undefined }]) {
      expect(project(row)?.balances[0]).toMatchObject({ reason: 'invalid', remaining: null });
    }
    expect(project({ ...antigravity, scope_sha256: 'b'.repeat(64) })?.balances[0])
      .toMatchObject({ reason: 'scope-mismatch', remaining: null });
  });

  it('does not route imported receipts into legacy usage sensor or pace rows', () => {
    const sidecar = { schema: 'resource-live.v1', readings: [], provider_balances: receipts(api, claude, devin) };
    expect(projectResourceLiveFeed(sidecar, NOW)).toEqual({ readings: [], pace: [] });
  });
});

describe('resource-live --show --provider-balance', () => {
  const opt = `openai-api=${digest}`;
  it('reports the projection without a legacy sidecar or provider reader', async () => {
    const runsDir = tempState();
    const stateDir = join(runsDir, 'state');
    const file = join(stateDir, 'resource-provider-balances.json');
    writeFileSync(file, JSON.stringify(receipts(api, antigravity)), { mode: 0o600 });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const launch = vi.fn(() => { throw new Error('must not launch browser'); });
    const sources = new Proxy({}, { get() { throw new Error('must not read a provider'); } });
    expect(await cmdUsageResourceLive(['--show', '--provider-balance', opt, '--provider-balance', `antigravity=${digest}`, '--json', '--runs-dir', runsDir],
      { now: () => NOW, launch, sources })).toBe(0);
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toEqual({
      provider_balances: projectProviderBalances(receipts(api, antigravity), [openaiScope, antigravityScope], NOW),
    });
    expect(launch).not.toHaveBeenCalled();
    expect(existsSync(join(stateDir, 'resource-live.json'))).toBe(false);
  });

  it('formats the signed Devin balance and an explicitly unknown reset for people', async () => {
    const runsDir = tempState();
    const file = join(runsDir, 'state', 'resource-provider-balances.json');
    writeFileSync(file, JSON.stringify(receipts({
      ...devin, included_weekly: { remaining_bps: 3_675 }, on_demand: { remaining_usd_micros: -125_000 },
    }, {
      ...api, promotional: { remaining_usd_micros: 0, expires_on: '2026-11-22' },
    })), { mode: 0o600 });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await cmdUsageResourceLive(['--show', '--provider-balance', `devin=${digest}`, '--provider-balance', opt,
      '--runs-dir', runsDir], { now: () => NOW })).toBe(0);
    expect(log).toHaveBeenCalledWith(`devin on_demand: -$0.125 USD source=operator-supplied-readback observed=${iso(NOW)} ends=unknown`);
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/^devin included_weekly: 36\.75% .* ends=unknown$/));
    expect(log).toHaveBeenCalledWith(`openai-api promotional: $0 USD source=operator-supplied-readback observed=${iso(NOW)} ends=2026-11-22 (date only)`);
  });

  it('leaves missing, oversized and symlinked receipts unknown', async () => {
    const runsDir = tempState();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const read = async () => {
      expect(await cmdUsageResourceLive(['--show', '--provider-balance', opt, '--json', '--runs-dir', runsDir],
        { now: () => NOW })).toBe(0);
      expect(JSON.parse(String(log.mock.lastCall?.[0]))).toMatchObject({ provider_balances: [{ balances: [
        { state: 'unknown', remaining: null }, { state: 'unknown', remaining: null },
      ] }] });
    };
    await read();
    const path = join(runsDir, 'state', 'resource-provider-balances.json');
    writeFileSync(path, JSON.stringify(receipts(api)).padEnd(16 * 1024 + 1), { mode: 0o600 });
    await read();
    // Windows may not allow symlink creation without Developer Mode.
    if (process.platform !== 'win32') {
      const target = join(runsDir, 'state', 'target.json');
      writeFileSync(target, JSON.stringify(receipts(api)), { mode: 0o600 });
      rmSync(path);
      symlinkSync(target, path);
      await read();
    }
  });

  it('requires explicit snapshot-only selection and refuses duplicate scopes', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const args of [['--provider-balance', opt], ['--show', '--provider-balance', 'openai-api=label'],
      ['--show', '--watch', '--provider-balance', opt],
      ['--show', '--provider-balance', opt, '--provider-balance', opt]]) {
      expect(await cmdUsageResourceLive(args)).toBe(2);
    }
    expect(error).toHaveBeenCalledTimes(4);
  });
});
