import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BANDIT_OUTCOME_MAX_ITEMS,
  BANDIT_OUTCOME_MIN_DAYS,
  BANDIT_OUTCOME_MIN_PICKS,
  BANDIT_OUTCOME_REGISTRY_MAX_BYTES,
  banditOutcomeBacklogItems,
  inspectArmRegistry,
  parseBanditOutcomePasses,
} from '../src/core/improve/bandit-outcome-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const SCHEMA = 'comms-agent.run.v1';
const NOW = Date.parse('2026-11-23T12:00:00.000Z');
const CUTOFF = NOW - 7 * 24 * 60 * 60 * 1000;
const BANDIT_REASON = 'bandit[work/phantom/medium] sampled claude:sonnet (merge a=1.0 b=1.0, cost s=1.0 r=1.0, score=0.500)';
const STATIC_REASON = 'learned-router: base decision confirmed (static policy pick)';

const run = (at: string, laneReason: string, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({
    at,
    schema: SCHEMA,
    lane: 'comms',
    laneReason,
    triage: { kept: 1, archived: 0, drafted: 0, deleted: 0 },
    sends: [],
    ...extra,
  });
const FLAT_POSTERIOR = { merge: { alpha: 1, beta: 1 }, cost: { shape: 1, rate: 1 } };
const registry = (arms: [string, unknown][]): string => `${JSON.stringify({ v: 1, arms }, null, 2)}\n`;

describe('parseBanditOutcomePasses', () => {
  it('keeps valid records and marks the bandit reason prefix', () => {
    const rows = [
      run('2026-11-23T10:00:00.000Z', BANDIT_REASON),
      run('2026-11-23T11:00:00.000Z', STATIC_REASON),
      // laneReason may carry the bandit receipt inside a longer composed reason
      run('2026-11-23T11:30:00.000Z', `The router named 'x', which is not an available lane. Router reason: ${BANDIT_REASON}`),
      // foreign schema
      run('2026-11-23T11:45:00.000Z', BANDIT_REASON, { schema: 'other.v1' }),
      // missing laneReason / non-string
      run('2026-11-23T11:50:00.000Z', BANDIT_REASON, { laneReason: undefined }),
      JSON.stringify({ at: '2026-11-23T11:55:00.000Z', schema: SCHEMA, laneReason: BANDIT_REASON }),
      // outside window / future / bad timestamp / malformed
      run('2026-11-10T10:00:00.000Z', BANDIT_REASON),
      run('2026-11-24T10:00:00.000Z', BANDIT_REASON),
      run('not-a-date', BANDIT_REASON),
      'not json at all',
      '',
    ].join('\n');
    const passes = parseBanditOutcomePasses(rows, CUTOFF, NOW);
    expect(passes).toHaveLength(3);
    expect(passes.map((p) => p.bandit)).toEqual([true, false, true]);
  });
});

describe('inspectArmRegistry', () => {
  let home: string;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'bandit-registry-'));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  const writeRegistry = async (name: string, content: string): Promise<string> => {
    const dir = join(home, '.ashlr', 'routing');
    await mkdir(dir, { recursive: true });
    const path = join(dir, name);
    await writeFile(path, content);
    return path;
  };

  it('reports absent for a missing file', () => {
    expect(inspectArmRegistry(join(home, 'no-such', 'arms.json'))).toEqual({ kind: 'absent' });
  });

  it('reports prior-only for an empty registry and for all-flat posteriors', async () => {
    const empty = await writeRegistry('empty.json', registry([]));
    expect(inspectArmRegistry(empty)).toEqual({ kind: 'prior-only', entries: 0 });
    const flat = await writeRegistry('flat.json', registry([
      ['codex:swe-2:mid', FLAT_POSTERIOR],
      ['claude:sonnet:low', { merge: { alpha: 1, beta: 1 }, cost: { shape: 1, rate: 1 } }],
    ]));
    expect(inspectArmRegistry(flat)).toEqual({ kind: 'prior-only', entries: 2 });
  });

  it('reports recorded when any posterior departs from the flat prior', async () => {
    const learned = await writeRegistry('learned.json', registry([
      ['codex:swe-2:mid', FLAT_POSTERIOR],
      // one recorded outcome: cost.shape moved 1 -> 2
      ['claude:sonnet:low', { merge: { alpha: 1, beta: 1 }, cost: { shape: 2, rate: 1.4 } }],
    ]));
    expect(inspectArmRegistry(learned)).toEqual({ kind: 'recorded', entries: 2, learned: 1 });
    // A seeded prior (non-unit alpha/beta, unit cost) is still a departure — suppressed, honestly.
    const seeded = await writeRegistry('seeded.json', registry([
      ['codex:swe-2:mid', { merge: { alpha: 3.5, beta: 2.5 }, cost: { shape: 1, rate: 1 } }],
    ]));
    expect(inspectArmRegistry(seeded)).toEqual({ kind: 'recorded', entries: 1, learned: 1 });
  });

  it('reports unreadable for malformed registry content', async () => {
    const badJson = await writeRegistry('bad.json', '{not json');
    expect(inspectArmRegistry(badJson)).toEqual({ kind: 'unreadable', detail: 'the registry is not valid JSON' });
    const wrongShape = await writeRegistry('shape.json', JSON.stringify({ arms: [] }));
    expect(inspectArmRegistry(wrongShape)).toEqual({ kind: 'unreadable', detail: 'the registry is not a v1 arms registry' });
    const badEntry = await writeRegistry('entry.json', registry([['codex:swe-2:mid', { merge: { alpha: 'x' } }]]));
    expect(inspectArmRegistry(badEntry)).toEqual({ kind: 'unreadable', detail: 'the registry holds a malformed entry' });
    const notObject = await writeRegistry('list.json', '[]');
    expect(inspectArmRegistry(notObject)).toEqual({ kind: 'unreadable', detail: 'the registry is not a JSON object' });
  });

  it('mirrors the producer\'s own byte bound', () => {
    // MAX_BYTES in src/core/routing/arms.ts is private; the fold
    // duplicates it rather than importing the router chain into the
    // Tier-1 closure — asserted literally so a drift fails loudly.
    expect(BANDIT_OUTCOME_REGISTRY_MAX_BYTES).toBe(1024 * 1024);
  });
});

describe('banditOutcomeBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
  const NOW_MS = Date.now();
  const iso = (minAgo: number): string => new Date(NOW_MS - minAgo * 60_000).toISOString();

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'bandit-outcome-backlog-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  /** A scratch comms journal at an explicit path. */
  async function journal(name: string, rows: string[]): Promise<string> {
    const dir = join(home, name);
    await mkdir(dir, { recursive: true });
    const path = join(dir, 'runs.jsonl');
    await writeFile(path, rows.join('\n') + '\n');
    return path;
  }
  /** An explicit registry path (the feed reads it verbatim when given). */
  async function registryFile(name: string, content: string | null): Promise<string> {
    const dir = join(home, 'registry');
    await mkdir(dir, { recursive: true });
    const path = join(dir, name);
    if (content !== null) await writeFile(path, content);
    return path;
  }
  /** Three bandit-sampled passes on two UTC days plus one static pass for context. */
  const recurring = (): string[] => [
    run(iso(60), BANDIT_REASON), run(iso(120), BANDIT_REASON), run(iso(2000), BANDIT_REASON),
    run(iso(150), STATIC_REASON),
  ];

  it('emits one item for recurring bandit picks with an absent registry', async () => {
    const journalPath = await journal('j1', recurring());
    const registryPath = await registryFile('arms.json', null);
    const items = await banditOutcomeBacklogItems({
      repo: 'ashlrai/phantom', journalPath, registryPath, now: new Date(NOW_MS),
    });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'bandit-routing' });
    expect(item!.id).toMatch(/^fleet-bandit-outcome-[0-9a-f]{16}$/);
    expect(item!.title).toContain('Bandit');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item!.prompt).toContain('comms-agent.run.v1');
    expect(item!.prompt).toContain('arms.json');
    expect(item!.prompt).toContain('recordOutcome');
    expect(item!.prompt).toContain('no-change');
    // The recorded reason text itself is never quoted into the prompt.
    expect(item!.prompt).not.toContain('claude:sonnet');
    expect(item!.prompt).not.toContain('score=0.500');
  });

  it('emits for prior-only and unreadable registries, naming the state', async () => {
    const journalPath = await journal('j2', recurring());
    const flat = await registryFile('flat.json', registry([
      ['codex:swe-2:mid', FLAT_POSTERIOR],
    ]));
    const items = await banditOutcomeBacklogItems({
      repo: 'ashlrai/phantom', journalPath, registryPath: flat, now: new Date(NOW_MS),
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('flat uninformative prior');
    expect(items[0]!.prompt).toContain('3 of 4');

    const broken = await registryFile('broken.json', '{not json');
    const brokenItems = await banditOutcomeBacklogItems({
      repo: 'ashlrai/phantom', journalPath, registryPath: broken, now: new Date(NOW_MS),
    });
    expect(brokenItems).toHaveLength(1);
    expect(brokenItems[0]!.prompt).toContain('could not be read as a valid arm registry');
  });

  it('suppresses the item when any posterior departs from the flat prior', async () => {
    const journalPath = await journal('j3', recurring());
    const learned = await registryFile('learned.json', registry([
      ['claude:sonnet:low', { merge: { alpha: 1, beta: 2 }, cost: { shape: 2, rate: 1.5 } }],
    ]));
    expect(await banditOutcomeBacklogItems({
      repo: 'ashlrai/phantom', journalPath, registryPath: learned, now: new Date(NOW_MS),
    })).toEqual([]);
  });

  it('emits nothing below the recurring bars of picks and days', async () => {
    const registryPath = await registryFile('absent-target.json', null);
    // Two bandit picks only — under the pick bar even across two days.
    const thin = await journal('j4a', [run(iso(60), BANDIT_REASON), run(iso(2000), BANDIT_REASON)]);
    expect(await banditOutcomeBacklogItems({ repo: 'ashlrai/phantom', journalPath: thin, registryPath, now: new Date(NOW_MS) })).toEqual([]);
    // Three picks all inside one UTC day — under the day bar.
    const sameDay = await journal('j4b', [
      run('2026-11-23T01:00:00.000Z', BANDIT_REASON),
      run('2026-11-23T05:00:00.000Z', BANDIT_REASON),
      run('2026-11-23T09:00:00.000Z', BANDIT_REASON),
    ]);
    expect(await banditOutcomeBacklogItems({ repo: 'ashlrai/phantom', journalPath: sameDay, registryPath, now: new Date('2026-11-23T12:00:00.000Z') })).toEqual([]);
    // Static-routing passes only — the sampler never ran.
    const staticOnly = await journal('j4c', [run(iso(60), STATIC_REASON), run(iso(120), STATIC_REASON), run(iso(2000), STATIC_REASON)]);
    expect(await banditOutcomeBacklogItems({ repo: 'ashlrai/phantom', journalPath: staticOnly, registryPath, now: new Date(NOW_MS) })).toEqual([]);
    expect(BANDIT_OUTCOME_MIN_PICKS).toBe(3);
    expect(BANDIT_OUTCOME_MIN_DAYS).toBe(2);
  });

  it('emits nothing for a missing journal or another repository', async () => {
    const registryPath = await registryFile('absent2.json', null);
    expect(await banditOutcomeBacklogItems({
      repo: 'ashlrai/phantom', journalPath: join(home, 'no-such.jsonl'), registryPath, now: new Date(NOW_MS),
    })).toEqual([]);
    const journalPath = await journal('j5', recurring());
    expect(await banditOutcomeBacklogItems({ repo: 'ashlrai/other', journalPath, registryPath, now: new Date(NOW_MS) })).toEqual([]);
    expect(await banditOutcomeBacklogItems({ repo: 'AshlrAI/Phantom', journalPath, registryPath, now: new Date(NOW_MS) })).toHaveLength(1);
  });

  it('reads the default journal and registry under the home dirs when no override is given', async () => {
    const dir = join(home, '.ashlr-runs', 'comms-agent');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'runs.jsonl'), recurring().join('\n') + '\n');
    // No ~/.ashlr/routing/arms.json under the scratch home — the absent state.
    const items = await banditOutcomeBacklogItems({ repo: 'ashlrai/phantom', now: new Date(NOW_MS) });
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('Bandit');
    expect(items[0]!.prompt).toContain('does not exist');
  });

  it('honours ASHLR_RUNS_DIR for the journal while the registry stays home-rooted', async () => {
    const custom = join(home, 'custom-runs');
    await mkdir(join(custom, 'comms-agent'), { recursive: true });
    await writeFile(join(custom, 'comms-agent', 'runs.jsonl'), recurring().join('\n') + '\n');
    process.env.ASHLR_RUNS_DIR = custom;
    const items = await banditOutcomeBacklogItems({ repo: 'ashlrai/phantom', now: new Date(NOW_MS) });
    expect(items).toHaveLength(1);
    // Explicit runsDir wins over the env.
    const other = join(home, 'other-runs');
    await mkdir(join(other, 'comms-agent'), { recursive: true });
    await writeFile(join(other, 'comms-agent', 'runs.jsonl'), [run(iso(60), BANDIT_REASON)].join('\n') + '\n');
    const viaOpt = await banditOutcomeBacklogItems({ repo: 'ashlrai/phantom', runsDir: other, now: new Date(NOW_MS) });
    expect(viaOpt).toEqual([]);
  });

  it('states truncation as a lower bound in the prompt', async () => {
    const journalPath = await journal('j6', recurring());
    const registryPath = await registryFile('absent3.json', null);
    const pad = 'x'.repeat(1_200 * 1024);
    await writeFile(journalPath, pad + '\n' + recurring().join('\n') + '\n');
    const items = await banditOutcomeBacklogItems({
      repo: 'ashlrai/phantom', journalPath, registryPath, now: new Date(NOW_MS),
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('lower bound');
  });

  it('derives a stable id across refreshes and honours the item cap', async () => {
    const journalPath = await journal('j7', recurring());
    const registryPath = await registryFile('absent4.json', null);
    const opts = { repo: 'ashlrai/phantom', journalPath, registryPath, now: new Date(NOW_MS) };
    const first = await banditOutcomeBacklogItems(opts);
    const second = await banditOutcomeBacklogItems(opts);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(first.length).toBe(BANDIT_OUTCOME_MAX_ITEMS);
    expect(first.length).toBeLessThanOrEqual(1);
  });

  it('appends the item through discovery and dedupes on refresh', async () => {
    const dir = join(home, '.ashlr-runs', 'comms-agent');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'runs.jsonl'), recurring().join('\n') + '\n');
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    const banditItems = first.items.filter((i) => i.id.startsWith('fleet-bandit-outcome-'));
    expect(banditItems).toHaveLength(1);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(banditItems)).toBe(1);
    const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-bandit-outcome-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-bandit-outcome-'))).toHaveLength(1);
  });
});
