import { chmod, mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { cmdUsagePools } from '../src/cli/usage-pools.js';
import {
  ANTHROPIC_COST_SOURCE,
  BALANCE_POOLS,
  POOLS_BALANCE_SCHEMA,
  ROUTER_LANES,
  anthropicOrgRow,
  ANTHROPIC_PROMO_EXPIRES_AT,
  OPENAI_PROMO_EXPIRES_AT,
  parsePoolsAttest,
  spendCeiling,
  READER_OWNS_FILE,
  hardLimitConfirmed,
  openAiOrgRow,
  parseAnthropicCostReport,
  parseClaudeBalance,
  parseCodexBalance,
  parseDevinBalance,
  parseOpenAiCosts,
  parseOpenAiSpendLimit,
  parseSubscriptionPercent,
  parseUltraReading,
  parseZaiResources,
  poolsBalanceDocument,
} from '../src/core/usage/pools-balance.js';
import { collectPoolBalances, poolsBalancePath, readAndWritePoolsBalance } from '../src/core/usage/pools-balance-read.js';

const NOW = Date.parse('2026-12-07T05:30:00.000Z');
const RESET = Math.floor(NOW / 1000) + 86_400;
const SECRET = 'sk-admin-EXAMPLESECRETVALUE';
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function scratch(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pools-balance-'));
  dirs.push(dir);
  return dir;
}

const spendLimit = (cents = 10_000, status: 'enforcing' | 'inactive' = 'enforcing') => ({
  object: 'organization.spend_limit',
  threshold_amount: cents,
  currency: 'USD',
  interval: 'month',
  enforcement: { status },
});

const costs = {
  object: 'page',
  data: [{
    object: 'bucket',
    start_time: 1,
    end_time: 2,
    results: [{ object: 'organization.costs.result', amount: { value: 0.06, currency: 'usd' }, line_item: null }],
  }],
  has_more: false,
  next_page: null,
};

function claudeEvent(capturedAt = '2026-12-07T05:29:00.000Z') {
  return {
    type: 'rate_limit_event', status: 'allowed', rateLimitType: 'seven_day',
    utilization: 0.25, resetsAt: RESET, capturedAt,
  };
}

function codexPayload(minutes = 10_080) {
  return { rateLimits: { limitId: 'codex', primary: { usedPercent: 25, resetsAt: RESET, windowDurationMins: minutes } } };
}

describe('pools-balance.v1 parsers', () => {
  it('parses the OpenAI spend limit in cents and does not treat costs as remaining credit', () => {
    expect(parseOpenAiSpendLimit(spendLimit())).toEqual({ usd: 100, stopsUsage: true });
    expect(parseOpenAiSpendLimit(spendLimit(5_000, 'inactive'))).toEqual({ usd: 50, stopsUsage: false });
    expect(parseOpenAiSpendLimit({ object: 'organization.spend_limit', threshold_amount: 1, currency: 'EUR', enforcement: { status: 'enforcing' } })).toBeNull();
    expect(parseOpenAiCosts(costs)).toEqual({ spendUsd: 0.06 });
    expect(parseOpenAiCosts({ object: 'page', data: [{ object: 'bucket', results: [{ object: 'nope' }] }] })).toBeNull();
    const row = openAiOrgRow({ spendLimit: spendLimit(), costs, nowMs: NOW });
    expect(row).toMatchObject({
      pool: 'openai-org-promo', lane: 'codex-api', kind: 'promo', remaining: null, unit: 'USD',
      hard_limit: 100, hard_limit_confirmed: false, hard_limit_basis: 'none', expires_at: OPENAI_PROMO_EXPIRES_AT,
      confidence: 'not_measurable',
    });
    expect(row.reason).toContain('https://platform.openai.com/settings/organization/billing/overview');
  });

  it('confirms a hard spend limit only when the provider API shows it at or below the balance', () => {
    const live = { fromThisRead: true, userStated: false, cached: false };
    expect(hardLimitConfirmed({ remaining: 112, hardLimit: 100, stopsUsage: true, ...live })).toBe(true);
    expect(hardLimitConfirmed({ remaining: 100, hardLimit: 100, stopsUsage: true, ...live })).toBe(true);
    expect(hardLimitConfirmed({ remaining: 200, hardLimit: 500, stopsUsage: true, ...live })).toBe(false);
    expect(hardLimitConfirmed({ remaining: 200, hardLimit: 200, stopsUsage: true, fromThisRead: true, userStated: true })).toBe(false);
    expect(hardLimitConfirmed({ remaining: 112, hardLimit: 100, stopsUsage: true, fromThisRead: true, userStated: false, cached: true })).toBe(false);
    expect(hardLimitConfirmed({ remaining: null, hardLimit: null, stopsUsage: false, fromThisRead: true, userStated: false, noPaymentMethod: true })).toBe(true);
    expect(hardLimitConfirmed({ remaining: null, hardLimit: 100, stopsUsage: true, ...live })).toBe(false);
    const confirmed = openAiOrgRow({ spendLimit: spendLimit(), costs, nowMs: NOW, remainingUsd: 112 });
    expect(confirmed.hard_limit_confirmed).toBe(true);
    expect(confirmed.hard_limit_basis).toBe('provider_api');
    expect(confirmed.confidence).toBe('verified');
    expect(confirmed.reason).toBeUndefined();
    const stated = openAiOrgRow({ spendLimit: spendLimit(20_000), costs, nowMs: NOW, remainingUsd: 200, userStated: true });
    expect(stated.hard_limit_confirmed).toBe(false);
    expect(stated.reason).toContain('user-stated balance does not confirm a hard spend limit');
    expect(stated.hard_limit_confirmed).toBe(false);
  });

  it('parses the Anthropic cost report as spend and leaves the promo unconfirmed', () => {
    const payload = { data: [{ starting_at: '2026-12-01T00:00:00Z', ending_at: '2026-12-07T00:00:00Z', results: [{ amount: '12345.5', currency: 'USD' }] }] };
    expect(parseAnthropicCostReport(payload)).toEqual({ spendUsd: 123.455 });
    expect(parseAnthropicCostReport({ data: [{ results: [{ amount: 'nope', currency: 'USD' }] }] })).toBeNull();
    const row = anthropicOrgRow(payload, NOW);
    expect(row).toMatchObject({
      pool: 'anthropic-org-promo', lane: 'claude-api', kind: 'promo', remaining: null, unit: 'USD',
      hard_limit_confirmed: false, hard_limit_basis: 'none',
      expires_at: ANTHROPIC_PROMO_EXPIRES_AT, source: ANTHROPIC_COST_SOURCE, confidence: 'not_measurable',
    });
    expect(row.hard_limit).toBeUndefined();
    expect(row.reason).toContain('https://console.anthropic.com/settings/billing');
  });

  it('parses Claude, Codex, Devin, subscription percent, z.ai and Grok fixtures', () => {
    const claude = parseClaudeBalance(claudeEvent(), NOW);
    expect(claude).toMatchObject({
      pool: 'claude', remaining: 75, unit: 'percent_of_weekly_window', hard_limit_confirmed: false, confidence: 'verified',
    });
    expect(claude?.reset_at).toBe(new Date(RESET * 1000).toISOString());
    expect(parseClaudeBalance(claudeEvent('2026-12-07T04:00:00.000Z'), NOW)?.confidence).toBe('stale');
    expect(parseClaudeBalance({ utilization: 2 }, NOW)).toBeNull();

    const codex = parseCodexBalance(codexPayload(), NOW);
    expect(codex).toMatchObject({ pool: 'codex-personal', remaining: 75, unit: 'percent_of_weekly_window', hard_limit_confirmed: false });
    expect(parseCodexBalance(codexPayload(300), NOW)?.unit).toBe('percent_of_five_hour_window');
    expect(parseCodexBalance({ rateLimits: { limitId: 'other' } }, NOW)).toBeNull();

    const devin = parseDevinBalance({
      pool: 'devin', source: 'devin-api-v3-org-cycle', acuUsed: 10, acuLimit: 30, pctUsed: 100 / 3,
      resetAt: new Date(RESET * 1000).toISOString(), fetchedAt: new Date(NOW - 1000).toISOString(),
    }, NOW);
    expect(devin).toMatchObject({ pool: 'devin', remaining: 20, unit: 'ACU', hard_limit: 30, hard_limit_confirmed: false, confidence: 'verified' });
    expect(parseDevinBalance({ status: 'unknown', reason: 'missing-key' }, NOW).reason).toBe('credential DEVIN_API_KEY not configured');
    expect(parseDevinBalance({ status: 'unknown', reason: 'missing-organization' }, NOW).reason).toBe('credential DEVIN_ORG_ID not configured');
    expect(parseDevinBalance({ status: 'unknown', reason: SECRET }, NOW).reason).not.toContain(SECRET);

    const gemini = parseSubscriptionPercent('gemini', { usedPercent: 10, resetAt: new Date(RESET * 1000).toISOString() }, NOW, 'gemini-cli');
    expect(gemini).toMatchObject({ pool: 'gemini', remaining: 90, hard_limit_confirmed: false });
    expect(parseSubscriptionPercent('cursor', { usedPercent: 101, resetAt: new Date(RESET * 1000).toISOString() }, NOW, 'cursor')).toBeNull();

    const zai = parseZaiResources({ lanes: { zai: { used_frac: 0.4, reset_at: RESET } } }, NOW - 1000, NOW);
    expect(zai).toMatchObject({ pool: 'zai', remaining: 60, unit: 'percent', hard_limit_confirmed: false, confidence: 'not_measurable' });
    expect(parseZaiResources({ zai: { used_frac: 1, reset_at: 'not-a-date' } }, NOW - 1_000_000, NOW)?.confidence).toBe('stale');
    expect(parseZaiResources({}, NOW, NOW)).toBeNull();

    const fresh = parseUltraReading({ pct: 25, ts: Math.floor((NOW - 1000) / 1000), reset_at: RESET, src: 'grok-bot' }, NOW);
    expect(fresh?.cursor).toMatchObject({ pool: 'cursor', remaining: 75, unit: 'pct', hard_limit_confirmed: false, confidence: 'verified', expires_at: null });
    expect(fresh?.grok).toMatchObject({ pool: 'grok', remaining: 75, unit: 'pct', source: 'queue/ultra.reading.json:grok-bot' });
    expect(fresh?.cursor.reset_at).toBe(new Date(RESET * 1000).toISOString().replace(/Z$/, '+00:00'));
    const stale = parseUltraReading({ pct: 80, ts: Math.floor((NOW - 901_000) / 1000), reset_at: RESET, src: 'grok-bot' }, NOW);
    expect(stale?.grok.confidence).toBe('stale');
    expect(stale?.cursor.reason).toBe('ultra reading older than 900 seconds');
    expect(parseUltraReading({ pct: 10, ts: 'now', reset_at: RESET, src: 'grok-bot' }, NOW)).toBeNull();
    expect(parseUltraReading({ remainingPoints: 12, totalPoints: 40 }, NOW)).toBeNull();
  });
});

describe('collect and write', () => {
  it('writes the router document under state and refuses operator Codex homes', async () => {
    const runs = await scratch();
    const readCodex = () => { throw new Error('codex reader must not run'); };
    const { path, document } = await readAndWritePoolsBalance({
      nowMs: NOW,
      runsDir: runs,
      env: { PHANTOM_SENSOR_CODEX_PERSONAL_HOME: join('/tmp', '.codex'), HOME: '/tmp/op' },
      operatorHome: '/tmp/op',
      loadCredential: async () => null,
      getJson: () => { throw new Error('network'); },
      readCodex,
      readClaudeEvent: () => claudeEvent(),
      readDevin: async () => ({ status: 'unknown', reason: 'missing-key' }),
      readText: async () => null,
      mtimeMs: async () => null,
    });
    expect(path).toBe(join(runs, 'state', 'pools-balance.json'));
    expect(poolsBalancePath(runs, {})).toBe(path);
    expect(document.schema).toBe(POOLS_BALANCE_SCHEMA);
    expect(document.generated_at).toBe(new Date(NOW).toISOString());
    expect(document.pools.map(row => row.pool)).toEqual([...BALANCE_POOLS]);
    const promo = document.pools.find(row => row.pool === 'openai-org-promo');
    expect(promo).toMatchObject({
      lane: ROUTER_LANES['openai-org-promo'], hard_limit_confirmed: false, remaining: null,
      expires_at: OPENAI_PROMO_EXPIRES_AT, hard_limit_basis: 'none',
    });
    expect(promo?.reason).toContain('credential OPENAI_ADMIN_KEY not configured');
    const anthropic = document.pools.find(row => row.pool === 'anthropic-org-promo');
    expect(anthropic?.reason).toContain('credential ANTHROPIC_ADMIN_KEY not configured');
    expect(anthropic).toMatchObject({ expires_at: ANTHROPIC_PROMO_EXPIRES_AT, hard_limit_confirmed: false, remaining: null });
    expect(document.pools.find(row => row.pool === 'codex-personal')?.reason).toContain('operator Codex directory');
    expect(document.pools.find(row => row.pool === 'claude')).toMatchObject({ remaining: 75, pool: 'claude' });
    expect(document.pools.find(row => row.pool === 'devin')?.reason).toBe('credential DEVIN_API_KEY not configured');
    expect(document.pools.find(row => row.pool === 'gemini')?.reason).toContain('https://one.google.com/ai');
    expect(document.pools.find(row => row.pool === 'cursor')?.reason).toContain('queue/ultra.reading.json');
    expect(document.pools.find(row => row.pool === 'zai')?.reason).toContain('https://z.ai/manage-apikey/subscription');
    expect(document.pools.find(row => row.pool === 'grok')?.reason).toContain('queue/ultra.reading.json');
    expect(document.pools.every(row => 'expires_at' in row)).toBe(true);
    const raw = await readFile(path, 'utf8');
    expect(raw).not.toContain('\u2014');
    expect(JSON.parse(raw).schema).toBe('pools-balance.v1');
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await readdir(join(runs, 'state'))).some(name => name.includes('.tmp'))).toBe(false);
    const marker = JSON.parse(await readFile(join(runs, 'state', READER_OWNS_FILE), 'utf8')) as { schema: string };
    expect(marker.schema).toBe('pools-balance.reader-owns.v1');
    const markerStat = await stat(join(runs, 'state', READER_OWNS_FILE));
    const jsonStat = await stat(path);
    expect(markerStat.mtimeMs).toBeLessThanOrEqual(jsonStat.mtimeMs);
  });

  it('redacts a credential echoed by a failed request and honors ASHLR_POOLS_BALANCE', async () => {
    const runs = await scratch();
    const override = join(runs, 'custom-pools-balance.json');
    const rows = await collectPoolBalances({
      nowMs: NOW,
      runsDir: runs,
      env: {},
      operatorHome: '/tmp/op',
      loadCredential: async name => name === 'OPENAI_ADMIN_KEY' ? SECRET : null,
      getJson: async url => {
        if (url.includes('spend_limit')) throw new Error(`rejected ${SECRET}`);
        return costs;
      },
      readClaudeEvent: () => null,
      readDevin: async () => ({ status: 'unknown', reason: 'missing-organization' }),
      readCodex: async () => ({ pctUsed: null, resetAt: null }),
      readText: async () => null,
    });
    const openai = rows.find(row => row.pool === 'openai-org-promo');
    expect(openai?.reason).not.toContain(SECRET);
    expect(openai?.reason).not.toContain('SUPERSECRET');
    expect(JSON.stringify(rows)).not.toContain(SECRET);
    const written = await readAndWritePoolsBalance({
      nowMs: NOW, runsDir: runs, env: { ASHLR_POOLS_BALANCE: override },
      operatorHome: '/tmp/op',
      loadCredential: async () => null,
      readClaudeEvent: () => null,
      readDevin: async () => ({ status: 'unknown', reason: 'missing-key' }),
      readText: async () => null,
    });
    expect(written.path).toBe(override);
    expect(written.document.pools).toHaveLength(BALANCE_POOLS.length);
  });

  it('reads a personal Codex home that is not an operator Codex directory', async () => {
    const runs = await scratch();
    let seen = '';
    const rows = await collectPoolBalances({
      nowMs: NOW,
      runsDir: runs,
      env: { PHANTOM_SENSOR_CODEX_PERSONAL_HOME: '/tmp/pool-home' },
      operatorHome: '/tmp/op',
      loadCredential: async () => null,
      readCodex: async home => { seen = home; return { pctUsed: 25, resetAt: new Date(RESET * 1000).toISOString(), payload: codexPayload() }; },
      readClaudeEvent: () => null,
      readDevin: async () => ({ status: 'unknown', reason: 'api-unreachable' }),
      readText: async path => path.endsWith('queue/resources.json')
        ? JSON.stringify({ lanes: { zai: { used_frac: 0.2, reset_at: RESET } } })
        : path.endsWith('queue/ultra.reading.json')
          ? JSON.stringify({ pct: 30, ts: Math.floor((NOW - 1000) / 1000), reset_at: RESET, src: 'grok-bot' })
          : null,
      mtimeMs: async () => NOW - 1000,
    });
    expect(seen).toBe('/tmp/pool-home');
    expect(rows.find(row => row.pool === 'codex-personal')).toMatchObject({ remaining: 75, hard_limit_confirmed: false });
    expect(rows.find(row => row.pool === 'zai')).toMatchObject({ remaining: 80, source: 'queue/resources.json' });
    expect(rows.find(row => row.pool === 'grok')).toMatchObject({ remaining: 70, unit: 'pct', confidence: 'verified', hard_limit_confirmed: false });
    expect(rows.find(row => row.pool === 'cursor')).toMatchObject({ remaining: 70, unit: 'pct', confidence: 'verified' });
    const doc = poolsBalanceDocument(rows, NOW);
    expect(doc.pools.map(row => row.pool)).toEqual([...BALANCE_POOLS]);
  });
});

describe('phm usage pools', () => {
  it('prints help, rejects a bad flag, and writes JSON', async () => {
    expect(await cmdUsagePools(['--help'])).toBe(0);
    expect(await cmdUsagePools(['--nope'])).toBe(2);
    const runs = await scratch();
    const lines: string[] = [];
    const log = console.log;
    console.log = (line?: unknown) => { lines.push(String(line)); };
    try {
      expect(await cmdUsagePools(['--json', '--runs-dir', runs], {
        nowMs: NOW,
        env: {},
        operatorHome: '/tmp/op',
        loadCredential: async () => null,
        readClaudeEvent: () => null,
        readDevin: async () => ({ status: 'unknown', reason: 'missing-key' }),
        readText: async () => null,
      })).toBe(0);
    } finally {
      console.log = log;
    }
    const doc = JSON.parse(lines[0] ?? '') as { schema: string; pools: unknown[] };
    expect(doc.schema).toBe('pools-balance.v1');
    expect(doc.pools).toHaveLength(9);
    await chmod(join(runs, 'state'), 0o700);
  });
});

describe('promo attestation', () => {
  const live = Date.parse('2026-12-07T12:00:00.000Z');
  const coreRow = (pool: string, expires: string, extra: Record<string, unknown> = {}) => ({
    pool,
    hard_limit_confirmed: true,
    basis: 'no payment method on file (billing page read 2026-12-07T05:42Z)',
    attested_by: 'core',
    expires_at: expires,
    ...extra,
  });
  const usdCosts = (spend: number) => ({
    object: 'page', has_more: false,
    data: [{ object: 'bucket', start_time: 1, end_time: 2, results: [{ object: 'organization.costs.result', amount: { value: spend, currency: 'usd' } }] }],
  });
  const file = {
    pools: [coreRow('openai-org-promo', OPENAI_PROMO_EXPIRES_AT), coreRow('anthropic-org-promo', ANTHROPIC_PROMO_EXPIRES_AT)],
  };

  it('reads Core\'s pools-attest.json shape and defaults promo_usd to 200', () => {
    const parsed = parsePoolsAttest(file);
    expect(parsed.get('openai-org-promo')).toMatchObject({
      attested_by: 'core', promo_usd: 200, expires_at: OPENAI_PROMO_EXPIRES_AT, valid_until: OPENAI_PROMO_EXPIRES_AT,
    });
    expect(parsed.get('anthropic-org-promo')?.attested_at).toBe('2026-12-07T05:42:00.000+00:00');
    expect(parsePoolsAttest({ pools: [{ ...coreRow('openai-org-promo', OPENAI_PROMO_EXPIRES_AT), hard_limit_confirmed: false }] }).size).toBe(0);
    expect(parsePoolsAttest({ pools: 'nope' }).size).toBe(0);
    expect(spendCeiling(200)).toBe(190);
  });

  it('confirms only while the attestation is open and spend is under the margin', () => {
    const att = parsePoolsAttest(file).get('openai-org-promo') ?? null;
    const under = openAiOrgRow({ spendLimit: spendLimit(), costs: usdCosts(10), nowMs: live, attestation: att });
    expect(under).toMatchObject({
      remaining: 190, hard_limit_confirmed: true, hard_limit_basis: 'attested_no_payment_method',
      attested_by: 'core', confidence: 'verified',
    });
    expect(under.reason).toBeUndefined();
    const atMargin = openAiOrgRow({ spendLimit: spendLimit(), costs: usdCosts(190), nowMs: live, attestation: att });
    expect(atMargin.hard_limit_confirmed).toBe(false);
    expect(atMargin.remaining).toBe(10);
    expect(atMargin.reason).toContain('5 percent margin');
    const justUnder = openAiOrgRow({ spendLimit: spendLimit(), costs: usdCosts(189.99), nowMs: live, attestation: att });
    expect(justUnder.hard_limit_confirmed).toBe(true);
    expect(justUnder.remaining).toBe(10.01);
  });

  it('fails closed on expiry, valid_until, a missing key, and an API failure', () => {
    const att = parsePoolsAttest(file).get('openai-org-promo') ?? null;
    const expired = openAiOrgRow({
      spendLimit: spendLimit(), costs: usdCosts(1), nowMs: Date.parse('2027-01-01T06:00:00.000Z'), attestation: att,
    });
    expect(expired.hard_limit_confirmed).toBe(false);
    expect(expired.reason).toContain('expired');
    const earlyUntil = parsePoolsAttest({
      pools: [coreRow('openai-org-promo', OPENAI_PROMO_EXPIRES_AT, { valid_until: '2026-12-07T00:00:00-05:00' })],
    }).get('openai-org-promo') ?? null;
    const until = openAiOrgRow({ spendLimit: spendLimit(), costs: usdCosts(1), nowMs: live, attestation: earlyUntil });
    expect(until.hard_limit_confirmed).toBe(false);
    expect(until.valid_until).toBe('2026-12-07T00:00:00-05:00');
    const failed = openAiOrgRow({ spendLimit: null, costs: null, nowMs: live, attestation: att, apiFailed: true });
    expect(failed).toMatchObject({ hard_limit_confirmed: false, remaining: null, attested_by: 'core', hard_limit_basis: 'none' });
    const anthropic = anthropicOrgRow({ data: [{ results: [{ amount: '100', currency: 'USD' }] }] }, live, parsePoolsAttest(file).get('anthropic-org-promo') ?? null);
    expect(anthropic).toMatchObject({ remaining: 199, hard_limit_confirmed: true, hard_limit_basis: 'attested_no_payment_method' });
  });

  it('does not confirm from the attestation file when the admin key is missing', async () => {
    const runs = await scratch();
    const rows = await collectPoolBalances({
      nowMs: live,
      runsDir: runs,
      env: {},
      operatorHome: '/tmp/op',
      loadCredential: async () => null,
      getJson: () => { throw new Error('should not be called'); },
      readClaudeEvent: () => null,
      readDevin: async () => ({ status: 'unknown', reason: 'missing-key' }),
      readText: async path => path.endsWith('state/pools-attest.json') ? JSON.stringify(file) : null,
    });
    const promo = rows.find(row => row.pool === 'openai-org-promo');
    expect(promo).toMatchObject({ hard_limit_confirmed: false, remaining: null, attested_by: 'core', hard_limit_basis: 'none' });
    expect(promo?.reason).toContain('credential OPENAI_ADMIN_KEY not configured');
    expect(rows.find(row => row.pool === 'anthropic-org-promo')?.hard_limit_confirmed).toBe(false);
  });
});

describe('launchd template', () => {
  it('rewrites on a 900 second interval', () => {
    const plist = readFileSync(new URL('../contrib/mac/com.ashlr.pools-balance.plist.in', import.meta.url), 'utf8');
    expect(plist).toContain('<key>StartInterval</key><integer>900</integer>');
    expect(plist).toContain('<string>usage</string>');
    expect(plist).toContain('<string>pools</string>');
    expect(plist).not.toMatch(/sk-|cog_|api[_-]?key\s*=/i);
  });
});
