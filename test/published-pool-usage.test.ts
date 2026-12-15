import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readPublishedPoolUsage } from '../src/core/fleet/published-pool-usage.js';
import { readResourceLedger } from '../src/core/fleet/runs-resource-ledger.js';
import { buildPoolsView } from '../src/core/fleet/pools-view.js';
import { RESOURCE_LIVE_SCHEMA } from '../src/core/usage/resource-live/types.js';

const NOW = Date.parse('2026-12-15T03:00:00.000Z');
const at = (hours: number) => new Date(NOW + hours * 3_600_000).toISOString();
const pools = ['codex-cmp', 'codex-personal', 'claude', 'claude-api', 'devin', 'zai', 'gemini', 'agy', 'codex-local', 'cursor'];
let root: string;
const write = (file: string, data: unknown) => writeFileSync(join(root, file), JSON.stringify(data));
const reading = (id: string, patch: Record<string, unknown> = {}) => ({ id, verified: true, used: 25, limit: 100,
  unit: 'percent', reset_at: at(2), expires_at: null, source: 'fixture-usage-endpoint', source_tier: 'official',
  observed_at: at(-0.1), stale_after: at(0.1), ...patch });
const publish = (...readings: unknown[]) => write('state/resource-live.json', { schema: RESOURCE_LIVE_SCHEMA, generated_at: at(0), readings });
const view = async (now = NOW) => buildPoolsView(await readResourceLedger({ runsDir: root, now: () => now, personalCodexHome: '' }), now);
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'published-pools-'));
  mkdirSync(join(root, 'state')); mkdirSync(join(root, 'queue'));
  vi.spyOn(Date, 'now').mockReturnValue(NOW);
  write('queue/status.json', { last_tick: at(0), lanes: Object.fromEntries(pools.map(id => [id, { running: 1, target: 2, held: false }])) });
});
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

describe('published pool usage in the shared desktop/CLI ledger', () => {
  it('turns ten unknown fixtures into measured values without inventing an account-wide or local quota', async () => {
    expect((await view()).pools.every(row => row.state === 'unknown')).toBe(true);
    publish(reading('codex-personal'), reading('claude-weekly'), reading('glm-lite'), reading('gemini'), reading('cursor'),
      reading('claude-api', { used: 12, limit: 50, unit: 'usd', reset_at: null, expires_at: at(100) }),
      reading('devin', { used: 30, limit: 200, unit: 'acu' }),
      reading('local', { used: null, limit: 3, unit: 'models', reset_at: null }),
      reading('antigravity', { used: null, limit: null, source: 'antigravity-cli-status', execution_context: 'gui-resident',
        groups: [{ name: 'Model A', buckets: [{ id: 'pro', window: '5h', remaining: 0.4, reset_at: at(1) }] }] }));
    write('queue/codex-cmp-reading.json', { pct: 40, ts: NOW / 1000 - 60, reset_at: NOW / 1000 + 7200, src: 'usage endpoint' });
    const before = readFileSync(join(root, 'state/resource-live.json'), 'utf8');
    const result = await view();
    expect(result.pools).toHaveLength(10);
    expect(result.pools.every(row => row.state === 'measured')).toBe(true);
    const rows = Object.fromEntries(result.pools.map(row => [row.id, row]));
    expect(rows['codex-cmp']).toMatchObject({ usedPct: 40, source: 'queue/codex-cmp-reading.json' });
    expect(rows['claude-api']).toMatchObject({ usedPct: 24, creditsRemaining: 38, creditUnit: 'usd', resetAt: at(100) });
    expect(rows.devin).toMatchObject({ usedPct: 15, usage: { used: 30, limit: 200, unit: 'acu' } });
    expect(rows.zai).toMatchObject({ resetAt: at(2), asOf: at(-0.1), hoursLeft: 2, usedPct: 25 });
    expect(rows['codex-local']).toMatchObject({ usedPct: null, usage: { used: null, limit: 3, unit: 'models' } });
    expect(rows.agy).toMatchObject({ usedPct: null, scopes: [{ id: 'Model A / pro / 5h', usedPct: 60, resetAt: at(1) }] });
    expect(result.pools.every(row => row.burnPctPerHour === null && row.elapsedPct === null && !row.wasteAlert)).toBe(true);
    expect(readFileSync(join(root, 'state/resource-live.json'), 'utf8')).toBe(before);
  });

  it.each([
    { verified: false }, { observed_at: at(1) }, { observed_at: null }, { used: -1 }, { used: 101 },
    { used: null }, { source: null }, { source_tier: null }, { unit: 'tokens' }, { unit: 'models' },
  ])('rejects invalid or unverified observations: %j', async patch => {
    publish(reading('cursor', patch));
    expect((await view()).pools.find(row => row.id === 'cursor')).toMatchObject({ state: 'unknown', usedPct: null });
  });

  it.each([
    { stale_after: at(0) }, { observed_at: at(-2), stale_after: at(10) },
    { reset_at: at(0) }, { expires_at: at(-0.01) },
  ])('does not refresh old measurements using a new publication time: %j', async patch => {
    publish(reading('cursor', patch));
    const row = (await view()).pools.find(row => row.id === 'cursor');
    expect(row).toMatchObject({ state: 'unknown', usedPct: null });
    expect(row?.usage).toBeUndefined();
    expect(row?.reason).toMatch(/no current reading|window ended/);
  });

  it('keeps measured spend with an unknown total and a measured zero without fabricating a percentage', async () => {
    publish(reading('devin', { used: 9, limit: null, unit: 'acu' }), reading('cursor', { used: 0 }));
    const rows = (await view()).pools;
    expect(rows.find(row => row.id === 'devin')).toMatchObject({ state: 'measured', usedPct: null, usage: { used: 9, limit: null } });
    expect(rows.find(row => row.id === 'cursor')).toMatchObject({ state: 'measured', usedPct: 0 });
  });

  it('uses the first allowance deadline and rejects a fractional local model count', async () => {
    publish(reading('claude-api', { unit: 'usd', reset_at: at(1), expires_at: at(24) }),
      reading('local', { unit: 'models', used: null, limit: 1.5 }));
    expect((await view()).pools.find(row => row.id === 'claude-api')).toMatchObject({ state: 'measured', resetAt: at(1), hoursLeft: 1 });
    expect((await readPublishedPoolUsage(root, NOW)).has('codex-local')).toBe(false);
  });

  it('keeps holds and closed gift credit visible when a newer dollar measurement arrives', async () => {
    write('queue/status.json', { last_tick: at(0), lanes: { 'claude-api': { running: 0, target: 0, held: true } },
      budget: { 'claude-api': { pools: { gift: { balance: 10, open: false } } } } });
    publish(reading('claude-api', { unit: 'usd', used: 12, limit: 50 }));
    expect((await view()).pools[0]).toMatchObject({ state: 'measured', usedPct: 24, held: true, creditClosed: true, running: 0, target: 0 });
  });

  it('prefers the newest capture, preserves dispatcher slots, and does not relabel another allowance', async () => {
    publish(reading('claude-weekly', { used: 25 }), reading('claude-fable', { used: 90, observed_at: at(0) }),
      reading('codex-personal-5h', { used: 99, observed_at: at(0) }));
    expect((await view()).pools.find(row => row.id === 'claude')).toMatchObject({ usedPct: 25, running: 1, target: 2 });
    expect((await readPublishedPoolUsage(root, NOW)).has('codex-personal')).toBe(false);
    write('queue/claude-reading.json', { pct: 42, ts: NOW / 1000 - 30, reset_at: NOW / 1000 + 7200, src: 'fixture' });
    expect((await view()).pools.find(row => row.id === 'claude')).toMatchObject({ usedPct: 42, source: 'queue/claude-reading.json' });
    write('queue/status.json', { last_tick: at(0), lanes: { claude: { running: 3, target: 4 } },
      budget: { claude: { weekly_used_pct: 47, observed_at: at(0), reset_at: at(48) } } });
    expect((await view()).pools.find(row => row.id === 'claude')).toMatchObject({ usedPct: 47, running: 3, target: 4 });
    write('queue/status.json', { last_tick: at(0), lanes: { claude: {} },
      budget: { claude: { weekly_used_pct: 100, observed_at: at(-0.001), reset_at: at(0) } } });
    expect((await view()).pools.find(row => row.id === 'claude')).toMatchObject({ state: 'measured', usedPct: 42 });
  });

  it('does not borrow a grouped account quota from SSH or an expired model bucket', async () => {
    for (const pool of ['agy', 'codex-local']) write(`queue/${pool}-reading.json`,
      { pct: 20, ts: NOW / 1000, reset_at: NOW / 1000 + 7200, src: 'unscoped' });
    expect((await readPublishedPoolUsage(root, NOW)).size).toBe(0);
    const groups = [{ name: 'Pro', buckets: [{ id: 'pro', window: '5h', remaining: 0.1, reset_at: at(0) }] }];
    publish(reading('antigravity', { groups, execution_context: 'ssh', source: 'antigravity-cli-status' }));
    expect((await readPublishedPoolUsage(root, NOW)).has('agy')).toBe(false);
    publish(reading('antigravity', { groups, execution_context: 'gui-resident', source: 'antigravity-cli-status' }));
    expect((await view()).pools.find(row => row.id === 'agy')).toMatchObject({ state: 'unknown', usedPct: null });
  });

  it('reads publications without dispatcher status and strips account identity and free-form file source text', async () => {
    rmSync(join(root, 'queue/status.json'));
    publish(reading('cursor', { account_id: 'private-account', model: 'private-model' }));
    write('queue/codex-cmp-reading.json', { pct: 0, ts: NOW / 1000, reset_at: NOW / 1000 + 7200, src: 'private-source-text' });
    const result = await view();
    expect(result.pools).toHaveLength(2);
    expect(JSON.stringify(result)).not.toMatch(/private-account|private-model|private-source-text/);
  });

  it('refuses malformed, oversized, symlinked and non-regular publications', async () => {
    const file = join(root, 'state/resource-live.json');
    for (const text of ['{', ' '.repeat(512 * 1024 + 1)]) {
      writeFileSync(file, text);
      expect((await readPublishedPoolUsage(root, NOW)).size).toBe(0);
    }
    rmSync(file); symlinkSync(join(root, 'queue/status.json'), file);
    expect((await readPublishedPoolUsage(root, NOW)).size).toBe(0);
    rmSync(file); mkdirSync(file);
    expect((await readPublishedPoolUsage(root, NOW)).size).toBe(0);
  });
});
