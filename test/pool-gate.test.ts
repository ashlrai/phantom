/**
 * `phm pool gate` — the TypeScript mirror of contrib/mac/pool_balance.py
 * blocked_lanes. Hermetic: injected readFile/nowMs/path only; nothing reads
 * the real ~/.ashlr-runs or touches the network.
 */
import { describe, expect, it, vi } from 'vitest';
import { cmdPool } from '../src/cli/pool.js';
import { cmdPoolGate } from '../src/cli/pool-gate.js';
import {
  POOL_GATE_SCHEMA,
  evaluatePoolGate,
  formatPoolGateText,
  readPoolGate,
  type PoolGateRead,
  type PoolGateReport,
} from '../src/core/usage/pool-gate.js';

const NOW = Date.parse('2026-12-10T12:00:00.000Z');
const NOW_S = NOW / 1000;
const iso = (ms: number) => new Date(ms).toISOString();
const ago = (ms: number) => iso(NOW - ms);
const ahead = (ms: number) => iso(NOW + ms);

const readOk = (value: unknown): PoolGateRead => ({ state: 'ok', text: JSON.stringify(value) });
const promoRow = (pool: string, over: Record<string, unknown> = {}) => ({
  pool, remaining: 100, unit: 'USD', reset_at: null,
  hard_limit_confirmed: true, read_at: ago(1_000), ...over,
});
const subRow = (pool: string, over: Record<string, unknown> = {}) => ({
  pool, remaining: 40, unit: 'percent', reset_at: ahead(86_400_000),
  read_at: ago(1_000), ...over,
});
const doc = (pools: unknown, over: Record<string, unknown> = {}) => ({
  schema: 'pools-balance.v1', generated_at: ago(1_000), pools, ...over,
});
const bothPromo = () => [promoRow('anthropic-org-promo'), promoRow('openai-org-promo')];

const blockedByLane = (result: { blocked: { lane: string; reason: string; hard: boolean }[] }) =>
  new Map(result.blocked.map(block => [block.lane, block]));

describe('evaluatePoolGate — file states fail promo lanes closed', () => {
  it.each(['missing', 'oversized', 'unreadable', 'bad-schema'] as const)('%s blocks both promo lanes and nothing else', file => {
    const result = evaluatePoolGate({ file, nowS: NOW_S });
    expect(result.file).toBe(file);
    expect(result.blocked).toEqual([
      { lane: 'claude-api', reason: `pools-balance ${file}`, hard: true },
      { lane: 'codex-api', reason: `pools-balance ${file}`, hard: true },
    ]);
    expect(result.rows).toBe(0);
    expect(result.maxAge).toBe(900);
    expect(result.skew).toBe(60);
  });

  it('a document whose generated_at aged out is stale and fails promo lanes closed', () => {
    const result = evaluatePoolGate({ doc: doc(bothPromo(), { generated_at: ago(901_000) }), nowS: NOW_S });
    expect(result.file).toBe('stale');
    expect(result.blocked.map(block => block.reason)).toEqual(['pools-balance stale', 'pools-balance stale']);
  });

  it('generated_at exactly max_age old is still fresh; one second older is stale', () => {
    const edge = evaluatePoolGate({ doc: doc(bothPromo(), { generated_at: ago(900_000) }), nowS: NOW_S });
    expect(edge.file).toBe('ok');
    const past = evaluatePoolGate({ doc: doc(bothPromo(), { generated_at: ago(900_001) }), nowS: NOW_S });
    expect(past.file).toBe('stale');
  });

  it('clock skew lets a slightly-future generated_at stay fresh, capped at 60s', () => {
    const skewed = evaluatePoolGate({ doc: doc(bothPromo(), { generated_at: ahead(30_000), clock_skew_s: 60 }), nowS: NOW_S });
    expect(skewed.file).toBe('ok');
    const beyond = evaluatePoolGate({ doc: doc(bothPromo(), { generated_at: ahead(61_000), clock_skew_s: 60 }), nowS: NOW_S });
    expect(beyond.file).toBe('stale');
    const clamped = evaluatePoolGate({ doc: doc(bothPromo(), { generated_at: ahead(90_000), clock_skew_s: 3_600 }), nowS: NOW_S });
    expect(clamped.file).toBe('stale');
    const zero = evaluatePoolGate({ doc: doc(bothPromo(), { generated_at: ahead(1_000), clock_skew_s: 0 }), nowS: NOW_S });
    expect(zero.file).toBe('stale');
  });

  it('cadence_s widens max_age to 3x cadence clamped to 300..1800', () => {
    const wide = evaluatePoolGate({ doc: doc(bothPromo(), { generated_at: ago(1_500_000), cadence_s: 600 }), nowS: NOW_S });
    expect(wide.file).toBe('ok');
    expect(wide.maxAge).toBe(1800);
    const narrow = evaluatePoolGate({ doc: doc(bothPromo(), { generated_at: ago(400_000), cadence_s: 10 }), nowS: NOW_S });
    expect(narrow.maxAge).toBe(300);
    expect(narrow.file).toBe('stale');
    const garbage = evaluatePoolGate({ doc: doc(bothPromo(), { generated_at: ago(950_000), cadence_s: 'fast' }), nowS: NOW_S });
    expect(garbage.maxAge).toBe(900);
    expect(garbage.file).toBe('stale');
  });

  it('epoch-second timestamps count the same as ISO strings', () => {
    const epoch = evaluatePoolGate({
      doc: { schema: 'pools-balance.v1', generated_at: NOW_S - 10, pools: bothPromo().map(row => ({ ...row, read_at: NOW_S - 10 })) },
      nowS: NOW_S,
    });
    expect(epoch.file).toBe('ok');
    expect(epoch.blocked).toEqual([]);
  });
});

describe('evaluatePoolGate — promo row verdicts', () => {
  it('fresh confirmed positive promo rows clear their lanes', () => {
    const result = evaluatePoolGate({ doc: doc(bothPromo()), nowS: NOW_S });
    expect(result.file).toBe('ok');
    expect(result.blocked).toEqual([]);
    expect(result.rows).toBe(2);
  });

  it('a promo lane with no row stays blocked as no promo row', () => {
    const result = evaluatePoolGate({ doc: doc([promoRow('anthropic-org-promo')]), nowS: NOW_S });
    expect(blockedByLane(result).get('codex-api')).toEqual({ lane: 'codex-api', reason: 'no promo row', hard: true });
    expect(blockedByLane(result).has('claude-api')).toBe(false);
  });

  it('promo rows fail closed on stale, unknown, exhausted or unconfirmed balances', () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ read_at: ago(901_000) }, 'promo reading missing or stale'],
      [{ remaining: null }, 'promo balance unknown'],
      [{ remaining: 0 }, 'promo balance exhausted'],
      [{ remaining: -5 }, 'promo balance exhausted'],
      [{ hard_limit_confirmed: false }, 'promo hard limit not confirmed'],
      [{ hard_limit_confirmed: 1 }, 'promo hard limit not confirmed'],
      [{ hard_limit_confirmed: undefined }, 'promo hard limit not confirmed'],
    ];
    for (const [over, reason] of cases) {
      const result = evaluatePoolGate({ doc: doc([promoRow('openai-org-promo', over)]), nowS: NOW_S });
      expect(blockedByLane(result).get('codex-api')).toEqual({ lane: 'codex-api', reason, hard: true });
    }
  });

  it('promo-ness follows kind, the builtin pool map and the resolved lane', () => {
    const byKind = evaluatePoolGate({ doc: doc([{ pool: 'acme-credit', lane: 'claude-api', kind: 'promo', remaining: 5, read_at: ago(1_000), hard_limit_confirmed: true }]), nowS: NOW_S });
    expect(blockedByLane(byKind).has('claude-api')).toBe(false);
    const byLane = evaluatePoolGate({ doc: doc([{ pool: 'misc', lane: 'codex-api', remaining: 0, read_at: ago(1_000), hard_limit_confirmed: true }]), nowS: NOW_S });
    expect(blockedByLane(byLane).get('codex-api')?.reason).toBe('promo balance exhausted');
    const byPool = evaluatePoolGate({ doc: doc([{ pool: 'openai-org-promo', lane: 'other', remaining: 0, read_at: ago(1_000), hard_limit_confirmed: true }]), nowS: NOW_S });
    expect(blockedByLane(byPool).get('other')).toEqual({ lane: 'other', reason: 'promo balance exhausted', hard: true });
  });
});

describe('evaluatePoolGate — subscription rows fail open', () => {
  it('a fresh exhausted row blocks its lane until reset_at', () => {
    const result = evaluatePoolGate({ doc: doc([...bothPromo(), subRow('claude', { remaining: 0 })]), nowS: NOW_S });
    expect(blockedByLane(result).get('claude')).toEqual({ lane: 'claude', reason: 'exhausted until reset', hard: false });
  });

  it('reset_at already passed, missing, or a stale/unknown balance never blocks', () => {
    const cases: Record<string, unknown>[] = [
      { remaining: 0, reset_at: ago(1_000) },
      { remaining: 0, reset_at: null },
      { remaining: null, reset_at: ahead(86_400_000) },
      { remaining: 0, read_at: ago(901_000), reset_at: ahead(86_400_000) },
      { remaining: 10, reset_at: ahead(86_400_000) },
    ];
    // reset_at null with remaining 0 and a fresh read DOES block (unknown reset: while the reading is fresh).
    const blocked = evaluatePoolGate({ doc: doc([...bothPromo(), subRow('claude', cases[1]!)]), nowS: NOW_S });
    expect(blockedByLane(blocked).get('claude')?.reason).toBe('exhausted until reset');
    for (const over of [cases[0]!, cases[2]!, cases[3]!, cases[4]!]) {
      const result = evaluatePoolGate({ doc: doc([...bothPromo(), subRow('claude', over)]), nowS: NOW_S });
      expect(blockedByLane(result).has('claude')).toBe(false);
    }
  });

  it('pools may be an object keyed by pool name; the key wins over a row pool field', () => {
    const result = evaluatePoolGate({
      doc: doc({
        'openai-org-promo': { remaining: 5, read_at: ago(1_000), hard_limit_confirmed: true },
        claude: { remaining: 0, reset_at: ahead(86_400_000), read_at: ago(1_000), pool: 'ignored-name' },
      }),
      nowS: NOW_S,
    });
    const lanes = blockedByLane(result);
    expect(lanes.get('claude')?.reason).toBe('exhausted until reset');
    // The promo row cleared codex-api; claude-api has no row and stays blocked.
    expect(lanes.has('codex-api')).toBe(false);
    expect(lanes.get('claude-api')?.reason).toBe('no promo row');
    expect(lanes.has('ignored-name')).toBe(false);
  });

  it('malformed rows are skipped; two rows for one lane let any block win, last block wins', () => {
    const result = evaluatePoolGate({
      doc: doc([
        'not-a-row',
        { remaining: 0 },
        subRow('claude', { remaining: 50 }),
        subRow('claude', { remaining: 0 }),
        subRow('zai', { remaining: 0 }),
        subRow('zai', { remaining: 0, reset_at: ago(1_000) }),
      ]),
      nowS: NOW_S,
    });
    const lanes = blockedByLane(result);
    expect(lanes.get('claude')?.reason).toBe('exhausted until reset');
    // zai: first row blocks, second clears — the earlier block stands.
    expect(lanes.get('zai')?.reason).toBe('exhausted until reset');
  });

  it('blocked lanes sort by lane name for stable output', () => {
    const result = evaluatePoolGate({
      doc: doc([subRow('zai', { remaining: 0 }), subRow('claude', { remaining: 0 }), promoRow('openai-org-promo', { remaining: 0 })]),
      nowS: NOW_S,
    });
    expect(result.blocked.map(block => block.lane)).toEqual(['claude', 'claude-api', 'codex-api', 'zai']);
  });
});

describe('readPoolGate — file reading and path resolution', () => {
  it('reads, parses and reports a fresh document', async () => {
    const report = await readPoolGate({
      nowMs: NOW,
      path: '/runs/state/pools-balance.json',
      readFile: async () => readOk(doc(bothPromo())),
    });
    expect(report).toMatchObject({
      schema: POOL_GATE_SCHEMA,
      file: 'ok',
      documentFresh: true,
      generatedAt: ago(1_000),
      maxAgeSeconds: 900,
      clockSkewSeconds: 60,
      rows: 2,
      blocked: [],
      eligiblePromoLanes: ['claude-api', 'codex-api'],
    });
  });

  it('unparseable JSON is unreadable; a wrong schema or non-object is bad-schema', async () => {
    const unreadable = await readPoolGate({ nowMs: NOW, path: '/p', readFile: async () => ({ state: 'ok', text: '{nope' }) });
    expect(unreadable.file).toBe('unreadable');
    expect(unreadable.documentFresh).toBeNull();
    const wrongSchema = await readPoolGate({ nowMs: NOW, path: '/p', readFile: async () => readOk({ schema: 'other.v1' }) });
    expect(wrongSchema.file).toBe('bad-schema');
    const arrayDoc = await readPoolGate({ nowMs: NOW, path: '/p', readFile: async () => readOk([1, 2]) });
    expect(arrayDoc.file).toBe('bad-schema');
  });

  it('filesystem states pass through and generated_at survives a stale verdict', async () => {
    for (const state of ['missing', 'oversized', 'unreadable'] as const) {
      const report = await readPoolGate({ nowMs: NOW, path: '/p', readFile: async () => ({ state }) });
      expect(report.file).toBe(state);
      expect(report.blocked).toHaveLength(2);
      expect(report.eligiblePromoLanes).toEqual([]);
    }
    const stale = await readPoolGate({
      nowMs: NOW, path: '/p',
      readFile: async () => readOk(doc(bothPromo(), { generated_at: ago(901_000) })),
    });
    expect(stale.file).toBe('stale');
    expect(stale.documentFresh).toBe(false);
    expect(stale.generatedAt).toBe(ago(901_000));
    expect(stale.blocked.every(block => block.reason === 'pools-balance stale')).toBe(true);
  });

  it('path resolution: explicit path, then ASHLR_POOLS_BALANCE, then <runs>/state', async () => {
    const seen: string[] = [];
    const spy = async (path: string): Promise<PoolGateRead> => { seen.push(path); return { state: 'missing' }; };
    await readPoolGate({ nowMs: NOW, path: '/explicit.json', env: { ASHLR_POOLS_BALANCE: '/env.json' }, readFile: spy });
    await readPoolGate({ nowMs: NOW, env: { ASHLR_POOLS_BALANCE: '/env.json' }, runsDir: '/runs', readFile: spy });
    await readPoolGate({ nowMs: NOW, env: {}, runsDir: '/runs', home: '/home/x', readFile: spy });
    expect(seen).toEqual(['/explicit.json', '/env.json', '/runs/state/pools-balance.json']);
  });

  it('generated_at as epoch seconds normalizes to ISO in the report', async () => {
    const report = await readPoolGate({
      nowMs: NOW, path: '/p',
      readFile: async () => readOk({ schema: 'pools-balance.v1', generated_at: NOW_S - 10, pools: bothPromo() }),
    });
    expect(report.generatedAt).toBe(iso(NOW - 10_000));
  });
});

describe('formatPoolGateText', () => {
  it('names the file state, each blocked lane with its reason and the clear promo lanes', async () => {
    const report = await readPoolGate({
      nowMs: NOW, path: '/runs/state/pools-balance.json',
      readFile: async () => readOk(doc([promoRow('openai-org-promo', { remaining: 0 })])),
    });
    const text = formatPoolGateText(report);
    expect(text).toContain('generated 2026-12-10T11:59:59.000Z (fresh; max age 900s, skew 60s)');
    expect(text).toContain('codex-api — promo balance exhausted [hard]');
    expect(text).toContain('claude-api — no promo row [hard]');
    expect(text).toContain('eligible promo lanes: none');
    const missing = formatPoolGateText({ ...report, file: 'missing', blocked: [
      { lane: 'claude-api', reason: 'pools-balance missing', hard: true },
      { lane: 'codex-api', reason: 'pools-balance missing', hard: true },
    ], eligiblePromoLanes: [] });
    expect(missing).toContain('file missing — promo lanes fail closed');
  });
});

describe('phm pool gate command surface', () => {
  const report: PoolGateReport = {
    schema: POOL_GATE_SCHEMA, asOf: iso(NOW), path: '/runs/state/pools-balance.json',
    file: 'ok', generatedAt: ago(1_000), documentFresh: true,
    maxAgeSeconds: 900, clockSkewSeconds: 60, rows: 2, blocked: [], eligiblePromoLanes: ['claude-api', 'codex-api'],
  };

  it('prints pool.gate.v1 JSON with --json and text otherwise', async () => {
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await cmdPoolGate(['--json'], { readGate: async () => report })).toBe(0);
      expect(JSON.parse(out.mock.calls[0]![0] as string)).toMatchObject({ schema: 'pool.gate.v1', file: 'ok' });
      expect(await cmdPoolGate([], { readGate: async () => report })).toBe(0);
      expect(out.mock.calls[1]![0] as string).toContain('pool gate (pools-balance.v1)');
      expect(out.mock.calls[1]![0] as string).toContain('eligible promo lanes: claude-api, codex-api');
      expect(await cmdPoolGate(['--bogus'], { readGate: async () => report })).toBe(2);
      expect(err).toHaveBeenCalled();
      expect(await cmdPoolGate(['--help'], { readGate: async () => report })).toBe(0);
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  });

  it('forwards --runs-dir to the reader and rejects a missing value', async () => {
    const seen: (string | undefined)[] = [];
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await cmdPoolGate(['--runs-dir', '/tmp/runs'], { readGate: async io => { seen.push(io.runsDir); return report; } });
      expect(seen).toEqual(['/tmp/runs']);
      expect(await cmdPoolGate(['--runs-dir'], { readGate: async () => report })).toBe(2);
      expect(await cmdPoolGate(['--runs-dir', '--json'], { readGate: async () => report })).toBe(2);
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  });

  it('cmdPool dispatches the gate verb', async () => {
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await cmdPool(['gate', '--json'], { readGate: async () => report })).toBe(0);
      expect(JSON.parse(out.mock.calls[0]![0] as string).schema).toBe('pool.gate.v1');
    } finally {
      out.mockRestore();
    }
  });
});
