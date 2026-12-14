import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RESOURCE_LIVE_MAX_ALLOWANCE_ITEMS,
  RESOURCE_LIVE_OVERDUE_MS,
  RESOURCE_LIVE_SCHEDULE_LEAD_MAX_MS,
  RESOURCE_LIVE_SIDECAR_RELATIVE,
  RESOURCE_LIVE_HISTORY_RELATIVE,
  RESOURCE_LIVE_EVIDENCE_RELATIVE,
  resourceLiveBacklogItems,
  resourceLiveSidecarProblems,
} from '../src/core/improve/resource-live-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { readCustomResources } from '../src/core/usage/resource-live/custom.js';
import { RESOURCE_LIVE_STALE_MS } from '../src/core/usage/resource-live/types.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const iso = (ms: number): string => new Date(ms).toISOString();

const verifiedReading = (id: string, observedMs: number): Record<string, unknown> => ({
  id, verified: true, used: 40, limit: 100, unit: 'percent',
  reset_at: null, expires_at: null, source: 'test-source', source_tier: 'own-call',
  observed_at: iso(observedMs), stale_after: iso(observedMs + 15 * MIN),
});
const unverifiedReading = (id: string, reason: string): Record<string, unknown> => ({
  id, verified: false, used: null, limit: null, unit: null,
  reset_at: null, expires_at: null, source: null, source_tier: null,
  observed_at: null, stale_after: null, reason,
});
const pollState = (lastMs: number, nextMs: number): Record<string, unknown> => ({
  last_polled_at: iso(lastMs), next_poll_at: iso(nextMs), interval_s: 600, active: false, fingerprint: 'fp',
});
const sidecarSample = (obsMs: number): Record<string, unknown> => ({ observed_at: iso(obsMs), used: 40, reset_at: null });
const filePoint = (obsMs: number): Record<string, unknown> => ({
  observed_at: iso(obsMs), used: 40, left: 60, limit: 100, unit: 'percent',
  reset_at: null, source: 'test-source', source_tier: 'own-call', confidence: 'medium',
});

interface SidecarOpts {
  generatedMs?: number;
  nextPollMs?: number;
  readings?: unknown[];
  poll?: Record<string, unknown>;
  history?: Record<string, unknown>;
  schema?: string;
  writer?: string;
  drop?: string[];
}
const sidecarDoc = (o: SidecarOpts = {}): string => {
  const doc: Record<string, unknown> = {
    schema: o.schema ?? 'resource-live.v1',
    generated_at: iso(o.generatedMs ?? NOW_MS - 5 * MIN),
    writer: o.writer ?? 'phm usage resource-live',
    readings: o.readings ?? [verifiedReading('claude-weekly', NOW_MS - 5 * MIN)],
    burn_down: { generated_at: iso(NOW_MS), lane_order: [], allowances: [] },
    reset_rule: { fable: null, weekly: null, last_decision_file: null },
    poll: o.poll ?? {},
    history: o.history ?? {},
    next_poll_at: iso(o.nextPollMs ?? NOW_MS + 5 * MIN),
  };
  for (const key of o.drop ?? []) delete doc[key];
  return JSON.stringify(doc);
};
const historyDoc = (allowances: Record<string, unknown[]>): string =>
  JSON.stringify({ schema: 'resource-live.history.v1', allowances });
const evidenceDoc = (readings: Record<string, unknown>): string =>
  JSON.stringify({ schema: 'resource-evidence.v1', readings });

const NOW = new Date('2026-11-29T12:00:00.000Z');
const NOW_MS = NOW.getTime();

describe('resourceLiveSidecarProblems', () => {
  it('accepts the engine contract and names every deviation', () => {
    expect(resourceLiveSidecarProblems(JSON.parse(sidecarDoc()))).toEqual([]);
    expect(resourceLiveSidecarProblems([1, 2])).toEqual(['the file is not a JSON object']);
    expect(resourceLiveSidecarProblems(null)).toEqual(['the file is not a JSON object']);
    const wrongSchema = resourceLiveSidecarProblems(JSON.parse(sidecarDoc({ schema: 'resource-live.v2' })));
    expect(wrongSchema).toHaveLength(1);
    expect(wrongSchema[0]).toContain('resource-live.v2');
    const missing = resourceLiveSidecarProblems(JSON.parse(sidecarDoc({ drop: ['next_poll_at', 'burn_down'] })));
    expect(missing.join('\n')).toContain('next_poll_at');
    expect(missing.join('\n')).toContain('burn_down');
    const badWriter = resourceLiveSidecarProblems(JSON.parse(sidecarDoc({ writer: 'other-tool' })));
    expect(badWriter.join('\n')).toContain('other-tool');
  });
});

describe('resourceLiveBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'resource-live-backlog-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  interface Fixture { sidecar?: string; history?: string; evidence?: string; customResources?: unknown }
  /** A runs dir holding state/resource-live*.json (and optionally ~/.ashlr/custom-resources.json). */
  async function runsDir(name: string, fx: Fixture = {}): Promise<string> {
    const dir = join(home, name);
    await mkdir(join(dir, 'state'), { recursive: true });
    if (fx.sidecar !== undefined) await writeFile(join(dir, RESOURCE_LIVE_SIDECAR_RELATIVE), fx.sidecar);
    if (fx.history !== undefined) await writeFile(join(dir, RESOURCE_LIVE_HISTORY_RELATIVE), fx.history);
    if (fx.evidence !== undefined) await writeFile(join(dir, RESOURCE_LIVE_EVIDENCE_RELATIVE), fx.evidence);
    if (fx.customResources !== undefined) {
      await mkdir(join(home, '.ashlr'), { recursive: true });
      await writeFile(join(home, '.ashlr', 'custom-resources.json'), JSON.stringify(fx.customResources));
    }
    return dir;
  }
  const items = (dir: string, now: Date = NOW) => resourceLiveBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now });

  it('emits nothing for a missing store, a healthy sidecar, or another repository', async () => {
    expect(await items(join(home, 'no-such'))).toEqual([]);

    const healthy = await runsDir('runs-healthy', {
      sidecar: sidecarDoc({
        poll: { 'claude-weekly': pollState(NOW_MS - 5 * MIN, NOW_MS + 5 * MIN) },
        history: { 'claude-weekly': [sidecarSample(NOW_MS - 10 * MIN)] },
      }),
      history: historyDoc({ 'claude-weekly': [filePoint(NOW_MS - 10 * MIN)] }),
    });
    expect(await items(healthy)).toEqual([]);

    expect(await resourceLiveBacklogItems({ repo: 'ashlrai/other', runsDir: healthy, now: NOW })).toEqual([]);
    const anyRepo = await resourceLiveBacklogItems({ repo: 'AshlrAI/Phantom', runsDir: healthy, now: NOW });
    expect(anyRepo).toEqual([]);
  });

  it('emits one schedule item when next_poll_at passed unmet or leads generated_at absurdly', async () => {
    const overdue = await runsDir('runs-overdue', {
      sidecar: sidecarDoc({ generatedMs: NOW_MS - 40 * MIN, nextPollMs: NOW_MS - RESOURCE_LIVE_OVERDUE_MS - MIN }),
    });
    const overdueItems = await items(overdue);
    expect(overdueItems).toHaveLength(1);
    expect(overdueItems[0]!.id).toMatch(/^resource-live-schedule-[0-9a-f]{16}$/);
    expect(overdueItems[0]).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'resource-live' });
    expect(validBacklogItem(overdueItems[0]!)).not.toBeNull();
    expect(overdueItems[0]!.prompt).toContain('next_poll_at');
    expect(overdueItems[0]!.prompt).toContain('no-change');

    const lead = await runsDir('runs-lead', {
      sidecar: sidecarDoc({ generatedMs: NOW_MS - 5 * MIN, nextPollMs: NOW_MS + RESOURCE_LIVE_SCHEDULE_LEAD_MAX_MS + HOUR }),
    });
    const leadItems = await items(lead);
    expect(leadItems).toHaveLength(1);
    expect(leadItems[0]!.id).toBe(overdueItems[0]!.id); // one stable cell id regardless of direction
    expect(leadItems[0]!.prompt).toContain('absurd');
  });

  it('suppresses per-allowance cells while the sidecar itself is stale', async () => {
    // generated_at 40 minutes old, next_poll_at 35 minutes past: the schedule
    // cell owns the "loop dark" story; frozen readings are not live failures.
    const dir = await runsDir('runs-stale-loop', {
      sidecar: sidecarDoc({
        generatedMs: NOW_MS - 40 * MIN,
        nextPollMs: NOW_MS - 35 * MIN,
        readings: [unverifiedReading('claude-weekly', 'needs-signin')],
        history: { 'claude-weekly': [sidecarSample(NOW_MS - 30 * HOUR)] },
      }),
      history: historyDoc({ 'claude-weekly': [filePoint(NOW_MS - 30 * HOUR)] }),
    });
    const result = await items(dir);
    expect(result).toHaveLength(1);
    expect(result[0]!.id.startsWith('resource-live-schedule-')).toBe(true);
  });

  it('flags contract drift: oversized, unparseable, wrong-schema and off-shape sidecars', async () => {
    const big = await runsDir('runs-big', { sidecar: `{"pad":"${'x'.repeat(600 * 1024)}"}` });
    const bigItems = await items(big);
    expect(bigItems).toHaveLength(1);
    expect(bigItems[0]!.id).toMatch(/^resource-live-contract-[0-9a-f]{16}$/);
    expect(bigItems[0]!.prompt).toContain('too-large');

    const corrupt = await runsDir('runs-corrupt', { sidecar: '{not json' });
    const corruptItems = await items(corrupt);
    expect(corruptItems).toHaveLength(1);
    expect(corruptItems[0]!.prompt).toContain('JSON.parse failed');

    const wrongSchema = await runsDir('runs-schema', { sidecar: sidecarDoc({ schema: 'resource-live.v2' }) });
    const schemaItems = await items(wrongSchema);
    expect(schemaItems).toHaveLength(1);
    expect(schemaItems[0]!.prompt).toContain('resource-live.v2');

    const offShape = await runsDir('runs-offshape', { sidecar: sidecarDoc({ drop: ['next_poll_at'] }) });
    const offItems = await items(offShape);
    expect(offItems).toHaveLength(1);
    expect(offItems[0]!.prompt).toContain('next_poll_at');

    const literal = await runsDir('runs-literal', { sidecar: 'null' });
    const literalItems = await items(literal);
    expect(literalItems).toHaveLength(1);
    expect(literalItems[0]!.prompt).toContain('not a JSON object');
  });

  it('emits an allowance item on a dark>24h unverified reading with recorded history', async () => {
    const dir = await runsDir('runs-dark', {
      sidecar: sidecarDoc({
        readings: [unverifiedReading('claude-weekly', 'needs-signin')],
        poll: { 'claude-weekly': pollState(NOW_MS - 2 * MIN, NOW_MS + 8 * MIN) },
        history: { 'claude-weekly': [sidecarSample(NOW_MS - 30 * HOUR)] },
      }),
      history: historyDoc({ 'claude-weekly': [filePoint(NOW_MS - 30 * HOUR)] }),
    });
    const result = await items(dir);
    const item = result[0]!;
    expect(item.id).toMatch(/^resource-live-allowance-[0-9a-f]{16}$/);
    expect(item.title).toContain('claude-weekly');
    expect(item.prompt).toContain('needs-signin');
    expect(item.prompt).toContain('Claude Max');
    expect(item.prompt).toContain('no-change');
    expect(validBacklogItem(item)).not.toBeNull();

    // The fleet-repo gate: another repository inherits nothing, the fleet's
    // own name in any case does.
    expect(await resourceLiveBacklogItems({ repo: 'ashlrai/other', runsDir: dir, now: NOW })).toEqual([]);
    expect(await resourceLiveBacklogItems({ repo: 'AshlrAI/Phantom', runsDir: dir, now: NOW })).toHaveLength(1);
  });

  it('emits a regression item at the shorter bar only while the allowance is still being polled', async () => {
    const samples = [sidecarSample(NOW_MS - 3 * HOUR - 10 * MIN), sidecarSample(NOW_MS - 3 * HOUR - 5 * MIN), sidecarSample(NOW_MS - 3 * HOUR)];
    const points = [filePoint(NOW_MS - 3 * HOUR - 10 * MIN), filePoint(NOW_MS - 3 * HOUR - 5 * MIN), filePoint(NOW_MS - 3 * HOUR)];
    const fresh = await runsDir('runs-regress', {
      sidecar: sidecarDoc({
        readings: [unverifiedReading('codex-personal', 'source-timeout')],
        poll: { 'codex-personal': pollState(NOW_MS - 2 * MIN, NOW_MS + 8 * MIN) },
        history: { 'codex-personal': samples },
      }),
      history: historyDoc({ 'codex-personal': points }),
    });
    const freshItems = await items(fresh);
    expect(freshItems).toHaveLength(1);
    expect(freshItems[0]!.prompt).toContain('source-timeout');

    // Same darkness but the last poll is outside the fresh bound — the
    // failure is not proven current, so the shorter bar does not apply.
    const stale = await runsDir('runs-regress-stale', {
      sidecar: sidecarDoc({
        readings: [unverifiedReading('codex-personal', 'source-timeout')],
        poll: { 'codex-personal': pollState(NOW_MS - 2 * HOUR, NOW_MS - HOUR) },
        history: { 'codex-personal': samples },
      }),
      history: historyDoc({ 'codex-personal': points }),
    });
    expect(await items(stale)).toEqual([]);
  });

  it('stays silent on window-reset, missing history, expired allowances and verified readings', async () => {
    // window-reset is the designed transient between quota windows.
    const reset = await runsDir('runs-reset', {
      sidecar: sidecarDoc({
        readings: [unverifiedReading('claude-weekly', 'window-reset')],
        history: { 'claude-weekly': [sidecarSample(NOW_MS - 30 * HOUR)] },
      }),
      history: historyDoc({ 'claude-weekly': [filePoint(NOW_MS - 30 * HOUR)] }),
    });
    expect(await items(reset)).toEqual([]);

    // No recorded verified history at all — a never-working source is
    // unknown, not a regression.
    const noHistory = await runsDir('runs-nohist', {
      sidecar: sidecarDoc({ readings: [unverifiedReading('grok', 'needs-signin')] }),
    });
    expect(await items(noHistory)).toEqual([]);

    // devin-flash's catalog expires_at (2026-12-01T05:00Z) has passed — a
    // designed ending, not a failure.
    const later = new Date('2026-12-02T12:00:00.000Z');
    const expired = await runsDir('runs-expired', {
      sidecar: sidecarDoc({
        generatedMs: later.getTime() - 5 * MIN,
        nextPollMs: later.getTime() + 5 * MIN,
        readings: [unverifiedReading('devin-flash', 'source-error')],
        history: { 'devin-flash': [sidecarSample(later.getTime() - 30 * HOUR)] },
      }),
      history: historyDoc({ 'devin-flash': [filePoint(later.getTime() - 30 * HOUR)] }),
    });
    expect(await items(expired, later)).toEqual([]);

    // A verified reading is never folded — observed_at staleness is the
    // consumer's own stale_after check.
    const verified = await runsDir('runs-verified', {
      sidecar: sidecarDoc({
        readings: [verifiedReading('claude-weekly', NOW_MS - 30 * HOUR)],
        history: { 'claude-weekly': [sidecarSample(NOW_MS - 30 * HOUR)] },
      }),
      history: historyDoc({ 'claude-weekly': [filePoint(NOW_MS - 30 * HOUR)] }),
    });
    expect(await items(verified)).toEqual([]);
  });

  it('caps allowance items at RESOURCE_LIVE_MAX_ALLOWANCE_ITEMS', async () => {
    const ids = ['claude-weekly', 'codex-personal', 'devin', 'glm-lite', 'gemini', 'antigravity'];
    const dir = await runsDir('runs-cap', {
      sidecar: sidecarDoc({
        readings: ids.map(id => unverifiedReading(id, 'source-error')),
        history: Object.fromEntries(ids.map(id => [id, [sidecarSample(NOW_MS - 30 * HOUR)]])),
      }),
      history: historyDoc(Object.fromEntries(ids.map(id => [id, [filePoint(NOW_MS - 30 * HOUR)]]))),
    });
    const result = await items(dir);
    const allowanceItems = result.filter(item => item.id.startsWith('resource-live-allowance-'));
    expect(allowanceItems).toHaveLength(RESOURCE_LIVE_MAX_ALLOWANCE_ITEMS);
    expect(allowanceItems.every(item => validBacklogItem(item) !== null)).toBe(true);
  });

  it('flags the 7-day history file losing samples the sidecar still carries', async () => {
    const ids = ['claude-weekly', 'codex-personal', 'devin'];
    const sidecar = sidecarDoc({
      readings: ids.map(id => verifiedReading(id, NOW_MS - 5 * MIN)),
      history: Object.fromEntries(ids.map(id => [id, [sidecarSample(NOW_MS - HOUR)]])),
    });
    const dark = await runsDir('runs-hist-dark', { sidecar, history: historyDoc({}) });
    const darkItems = await items(dark);
    expect(darkItems).toHaveLength(1);
    expect(darkItems[0]!.id).toMatch(/^resource-live-history-[0-9a-f]{16}$/);
    expect(darkItems[0]!.prompt).toContain('claude-weekly');
    expect(darkItems[0]!.prompt).toContain('codex-personal');

    // A missing history file is the same evidence with a stronger state.
    const missing = await runsDir('runs-hist-missing', { sidecar });
    const missingItems = await items(missing);
    expect(missingItems).toHaveLength(1);
    expect(missingItems[0]!.prompt).toContain('missing');

    // Fewer than three mismatched ids and a readable file: not enough
    // evidence to call the store dark.
    const one = await runsDir('runs-hist-one', {
      sidecar: sidecarDoc({
        readings: [verifiedReading('claude-weekly', NOW_MS - 5 * MIN)],
        history: { 'claude-weekly': [sidecarSample(NOW_MS - HOUR)] },
      }),
      history: historyDoc({}),
    });
    expect(await items(one)).toEqual([]);
  });

  it('folds the codex reset-bank status inside the consumer currency bound', async () => {
    const fresh = await runsDir('runs-reset-fresh', {
      sidecar: sidecarDoc(),
      evidence: evidenceDoc({
        'codex-personal-reset-status': { observed_at: iso(NOW_MS - 5 * MIN), unknown_reason: 'codex-cli-too-old (<0.172.0)' },
      }),
    });
    const freshItems = await items(fresh);
    expect(freshItems).toHaveLength(1);
    expect(freshItems[0]!.id).toMatch(/^resource-live-reset-status-[0-9a-f]{16}$/);
    expect(freshItems[0]!.prompt).toContain('codex-cli-too-old');
    expect(freshItems[0]!.prompt).toContain('Upgrade codex-cli');

    // Older than RESOURCE_LIVE_STALE_MS the consumer already ignores the
    // row — the allowance cells own that story instead.
    const stale = await runsDir('runs-reset-stale', {
      sidecar: sidecarDoc(),
      evidence: evidenceDoc({
        'codex-personal-reset-status': { observed_at: iso(NOW_MS - RESOURCE_LIVE_STALE_MS - 5 * MIN), unknown_reason: 'codex-cli-too-old (<0.172.0)' },
      }),
    });
    expect(await items(stale)).toEqual([]);

    const healthy = await runsDir('runs-reset-ok', {
      sidecar: sidecarDoc(),
      evidence: evidenceDoc({
        'codex-personal-reset-status': { observed_at: iso(NOW_MS - 5 * MIN), unknown_reason: null },
      }),
    });
    expect(await items(healthy)).toEqual([]);
  });

  it('flags resource-evidence.json contract problems and stays silent when absent', async () => {
    const corrupt = await runsDir('runs-ev-corrupt', { sidecar: sidecarDoc(), evidence: '{bad' });
    const corruptItems = await items(corrupt);
    expect(corruptItems).toHaveLength(1);
    expect(corruptItems[0]!.id).toMatch(/^resource-live-evidence-[0-9a-f]{16}$/);
    expect(corruptItems[0]!.prompt).toContain('corrupt');

    const wrongSchema = await runsDir('runs-ev-schema', {
      sidecar: sidecarDoc(),
      evidence: JSON.stringify({ schema: 'other.v1', readings: {} }),
    });
    const schemaItems = await items(wrongSchema);
    expect(schemaItems).toHaveLength(1);
    expect(schemaItems[0]!.prompt).toContain('other.v1');

    // No evidence file at all: the feature simply never published.
    const absent = await runsDir('runs-ev-absent', { sidecar: sidecarDoc() });
    expect(await items(absent)).toEqual([]);
  });

  it('covers custom allowances through the sidecar history they do keep', async () => {
    const customResources = {
      schema: 'custom-resources.v1',
      resources: [{
        id: 'acme', name: 'Acme', provider: 'Acme', kind: 'subscription', source: 'official-endpoint',
        unit: 'percent', limit: 100, window_hours: null, reset_at: null, expires_at: null, metered_opt_in: false,
      }],
    };
    // readCustomResources reads ~/.ashlr/custom-resources.json — write it
    // first, then load the exact custom object the sidecar row must carry.
    await runsDir('runs-custom-seed', { customResources });
    const loaded = await readCustomResources();
    expect(loaded).toHaveLength(1);
    const row = loaded[0]!;
    const customId = row.id;
    const dir = await runsDir('runs-custom', {
      customResources,
      sidecar: sidecarDoc({
        readings: [{
          ...unverifiedReading(customId, 'source-returned-nothing'),
          custom: row.custom,
        }],
        history: { [customId]: [sidecarSample(NOW_MS - 30 * HOUR)] },
      }),
    });
    const result = await items(dir);
    const allowanceItems = result.filter(item => item.id.startsWith('resource-live-allowance-'));
    expect(allowanceItems).toHaveLength(1);
    expect(allowanceItems[0]!.prompt).toContain(customId);
    expect(allowanceItems[0]!.prompt).toContain('sidecar history samples');
  });

  it('derives stable ids so a refresh re-adds nothing', async () => {
    const dir = await runsDir('runs-stable', {
      sidecar: sidecarDoc({
        readings: [unverifiedReading('claude-weekly', 'needs-signin')],
        history: { 'claude-weekly': [sidecarSample(NOW_MS - 30 * HOUR)] },
      }),
      history: historyDoc({ 'claude-weekly': [filePoint(NOW_MS - 30 * HOUR)] }),
    });
    const first = await items(dir);
    const second = await items(dir);
    expect(first.length).toBeGreaterThan(0);
    expect(second.map(item => item.id)).toEqual(first.map(item => item.id));
  });

  it('appends the item through discovery and dedupes on refresh', async () => {
    // discoverBacklog reads the real clock: the sidecar must be fresh at
    // real now, and the reset-status row must sit inside the consumer's
    // RESOURCE_LIVE_STALE_MS currency bound.
    const runs = join(home, '.ashlr-runs');
    await mkdir(join(runs, 'state'), { recursive: true });
    const generated = Date.now() - 60_000;
    await writeFile(join(runs, RESOURCE_LIVE_SIDECAR_RELATIVE), sidecarDoc({
      generatedMs: generated,
      nextPollMs: Date.now() + 5 * MIN,
      readings: [verifiedReading('claude-weekly', generated)],
    }));
    await writeFile(join(runs, RESOURCE_LIVE_EVIDENCE_RELATIVE), evidenceDoc({
      'codex-personal-reset-status': { observed_at: iso(Date.now() - 60_000), unknown_reason: 'codex-reset-bank-unavailable' },
    }));
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    const mine = first.items.filter(item => item.id.startsWith('resource-live-'));
    expect(mine).toHaveLength(1);
    expect(mine[0]!.id).toMatch(/^resource-live-reset-status-[0-9a-f]{16}$/);
    expect(first.items.every(item => validBacklogItem(item) !== null)).toBe(true);
    expect(appendUserBacklogItems(mine)).toBe(1);
    const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter(item => item.id.startsWith('resource-live-')))).toBe(0);
    expect(readUserBacklogItems().filter(item => item.id.startsWith('resource-live-'))).toHaveLength(1);
  });
});
