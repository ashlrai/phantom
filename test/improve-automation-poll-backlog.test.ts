import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { emptyCursor } from '../src/core/automations/store.js';
import { normaliseAutomation } from '../src/core/automations/validate.js';
import type { AutomationCursor, AutomationV1 } from '../src/core/automations/types.js';
import {
  AUTOMATION_POLL_MIN_STREAK,
  automationPollBacklogItems,
  foldAutomationPollCells,
} from '../src/core/improve/automation-poll-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

let home: string;
let saved: Record<string, string | undefined>;
beforeEach(async () => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME };
  delete process.env.ASHLR_HOME;
  home = await mkdtemp(join(tmpdir(), 'improve-automation-poll-'));
  process.env.HOME = home;
});
afterEach(async () => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  await rm(home, { recursive: true, force: true });
});

/** A stored-shape automation definition (what writeAutomations persists). */
const def = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  v: 1,
  id: 'au_labelled',
  name: 'Labelled',
  enabled: true,
  trigger: { kind: 'github-issues', labels: ['ashlr'], query: null, includePrs: false, pollMinutes: 15 },
  lane: 'fleet',
  playbookId: null,
  repos: ['acme/app'],
  instructions: 'Fix it.',
  maxConcurrent: 5,
  maxPerDay: 20,
  queueDepth: 10,
  spendCapUsd: 0,
  dedupeKey: null,
  triage: null,
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
  ...over,
});

/** A stored-shape cursor carrying a live failure streak. */
const cursor = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  lastPolledAt: '2026-11-30T10:00:00.000Z',
  nextRunAt: null,
  since: {},
  etags: {},
  branches: {},
  lastError: 'acme/app: GitHub poll failed (HTTP 404); it will retry on the next interval.',
  pollErrorStreak: AUTOMATION_POLL_MIN_STREAK,
  pollErrorSince: '2026-11-30T09:00:00.000Z',
  ...over,
});

const writeStore = async (defs: readonly unknown[], cursors: Record<string, unknown>): Promise<void> => {
  const dir = join(home, '.ashlr', 'automations');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'automations.json'), `${JSON.stringify({ v: 1, automations: defs })}\n`);
  await writeFile(join(dir, 'state.json'), `${JSON.stringify({ v: 1, cursors, firings: [], seen: {} })}\n`);
};

const typedDef = (over: Record<string, unknown> = {}): AutomationV1 =>
  normaliseAutomation(def(over), { now: new Date('2026-12-01T00:00:00Z'), stored: true });

const typedCursor = (over: Partial<AutomationCursor> = {}): AutomationCursor => ({
  ...emptyCursor(),
  lastPolledAt: '2026-11-30T10:00:00.000Z',
  lastError: 'acme/app: GitHub poll failed (HTTP 404).',
  pollErrorStreak: AUTOMATION_POLL_MIN_STREAK,
  pollErrorSince: '2026-11-30T09:00:00.000Z',
  ...over,
});

describe('foldAutomationPollCells', () => {
  it('emits one cell per enabled polling automation at the streak bar covering the target', () => {
    const cells = foldAutomationPollCells(
      [typedDef(), typedDef({ id: 'au_watch', name: 'Watch', trigger: { kind: 'watch', rrule: 'FREQ=HOURLY;BYMINUTE=30', command: ['gh', 'pr', 'view', '1', '--repo', 'acme/app', '--json', 'state,number'], condition: { path: '$.state', equals: 'OPEN' }, repeat: true } })],
      {
        au_labelled: typedCursor(),
        au_watch: typedCursor({ pollErrorStreak: 9 }),
      },
      { repo: 'acme/app' },
    );
    expect(cells.map((c) => c.automationId)).toEqual(['au_watch', 'au_labelled']);
    expect(cells[0]!.streak).toBe(9);
    expect(cells[0]!.triggerKind).toBe('watch');
    expect(cells[1]!.lastError).toContain('404');
  });

  it('skips sub-bar streaks, recovered cursors, disabled and orphaned definitions, push triggers and the global holds', () => {
    const cells = foldAutomationPollCells(
      [
        typedDef(),
        typedDef({ id: 'au_off', name: 'Off', enabled: false }),
        typedDef({ id: 'au_hook', name: 'Hook', trigger: { kind: 'webhook' } }),
        typedDef({ id: 'au_other', name: 'Other', repos: ['acme/web'] }),
      ],
      {
        au_labelled: typedCursor({ pollErrorStreak: AUTOMATION_POLL_MIN_STREAK - 1 }),
        au_off: typedCursor(),
        au_hook: typedCursor(),
        au_other: typedCursor(),
        au_gone: typedCursor(),
        au_labelled2: typedCursor({ lastError: null, pollErrorStreak: 0, pollErrorSince: null }),
      },
      { repo: 'acme/app' },
    );
    expect(cells).toEqual([]);

    // The two fleet-wide empty-grant sentences never join a cell.
    for (const lastError of ['No repos to check — the standing grant lists none.', 'No repos to run on — the standing grant lists none.']) {
      expect(foldAutomationPollCells([typedDef()], { au_labelled: typedCursor({ lastError }) }, { repo: 'acme/app' })).toEqual([]);
    }

    // '*' scope covers any target; explicit scope is case-insensitive owner/name.
    const star = foldAutomationPollCells([typedDef({ repos: ['*'] })], { au_labelled: typedCursor() }, { repo: 'ashlrai/phantom' });
    expect(star).toHaveLength(1);
    expect(star[0]!.repos).toEqual(['*']);
    const cased = foldAutomationPollCells([typedDef()], { au_labelled: typedCursor() }, { repo: 'ACME/App' });
    expect(cased).toHaveLength(1);
    expect(foldAutomationPollCells([typedDef()], { au_labelled: typedCursor() }, { repo: '' })).toEqual([]);
  });
});

describe('automationPollBacklogItems', () => {
  it('emits one item per failing automation with stable ids, prompts and metadata', async () => {
    await writeStore(
      [
        def(),
        def({ id: 'au_watch', name: 'Watch', trigger: { kind: 'watch', rrule: 'FREQ=HOURLY;BYMINUTE=30', command: ['gh', 'pr', 'view', '1', '--repo', 'acme/app', '--json', 'state,number'], condition: { path: '$.state', equals: 'OPEN' }, repeat: true } }),
        def({ id: 'au_off', name: 'Off', enabled: false }),
        def({ id: 'au_hook', name: 'Hook', trigger: { kind: 'webhook' } }),
        'not-an-object',
      ],
      {
        au_labelled: cursor({ pollErrorStreak: 7 }),
        au_watch: cursor({ pollErrorStreak: 4, lastError: 'Watch probe failed or returned invalid JSON; output withheld.' }),
        au_off: cursor(),
        au_hook: cursor(),
        au_gone: cursor(),
      },
    );
    const items = await automationPollBacklogItems({ repo: 'acme/app', now: new Date('2026-12-01T12:00:00Z') });
    expect(items).toHaveLength(2);
    for (const item of items) {
      expect(item.id).toMatch(/^automation-poll-[0-9a-f]{16}$/);
      expect(item.priority).toBe(3);
      expect(item.area).toBe('automations');
      expect(item.repo).toBe('acme/app');
      expect(validBacklogItem(item)).not.toBeNull();
      expect(item.prompt).toContain('state.json');
      expect(item.prompt).toContain('no-change');
    }
    const labelled = items.find((i) => i.prompt.includes('au_labelled'))!;
    expect(labelled.prompt).toContain('7 consecutive failed checks');
    expect(labelled.prompt).toContain('HTTP 404');
    expect(labelled.prompt).toContain('Failing since 2026-11-30T09:00:00.000Z');
    const watch = items.find((i) => i.prompt.includes('au_watch'))!;
    expect(watch.prompt).toContain('Watch probe failed');
    expect(watch.prompt).toContain('1 stored definition(s) failed validation');
    // Deterministic ids: a refresh re-derives the same set.
    const again = await automationPollBacklogItems({ repo: 'acme/app', now: new Date('2026-12-01T12:00:00Z') });
    expect(again.map((i) => i.id)).toEqual(items.map((i) => i.id));
    const limited = await automationPollBacklogItems({ repo: 'acme/app', now: new Date('2026-12-01T12:00:00Z'), limit: 1 });
    expect(limited).toHaveLength(1);
    expect(limited[0]!.prompt).toContain('au_labelled');
  });

  it('emits nothing below the bar, on recovered cursors, missing or corrupt stores, or for uncovered repos', async () => {
    // Below the streak bar.
    await writeStore([def()], { au_labelled: cursor({ pollErrorStreak: AUTOMATION_POLL_MIN_STREAK - 1 }) });
    expect(await automationPollBacklogItems({ repo: 'acme/app' })).toEqual([]);

    // Recovered: no lastError, zero streak.
    await writeStore([def()], { au_labelled: cursor({ lastError: null, pollErrorStreak: 0, pollErrorSince: null }) });
    expect(await automationPollBacklogItems({ repo: 'acme/app' })).toEqual([]);

    // The automation covers another repo only.
    await writeStore([def()], { au_labelled: cursor() });
    expect(await automationPollBacklogItems({ repo: 'acme/web' })).toEqual([]);
    expect(await automationPollBacklogItems({ repo: 'ashlrai/phantom' })).toEqual([]);
    expect(await automationPollBacklogItems({ repo: 'not-a-repo' })).toEqual([]);
    expect(await automationPollBacklogItems({ repo: '' })).toEqual([]);

    // '*' scope emits for any valid target.
    await writeStore([def({ repos: ['*'] })], { au_labelled: cursor() });
    const star = await automationPollBacklogItems({ repo: 'ashlrai/phantom' });
    expect(star).toHaveLength(1);
    expect(star[0]!.prompt).toContain("'*' (every repo in the standing grant)");

    // Missing store entirely.
    await rm(join(home, '.ashlr'), { recursive: true, force: true });
    expect(await automationPollBacklogItems({ repo: 'acme/app' })).toEqual([]);

    // Corrupt documents read as the store's empty state — same as the engine sees.
    const dir = join(home, '.ashlr', 'automations');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'automations.json'), 'not json\n');
    await writeFile(join(dir, 'state.json'), 'not json\n');
    expect(await automationPollBacklogItems({ repo: 'acme/app' })).toEqual([]);
  });

  it('scrubs secret-shaped text out of the recorded error before it reaches a prompt', async () => {
    const token = '123456789:AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHJ';
    await writeStore([def()], { au_labelled: cursor({ lastError: `acme/app: fetch failed ${token}` }) });
    const items = await automationPollBacklogItems({ repo: 'acme/app' });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).not.toContain(token);
    expect(items[0]!.prompt).toContain('[REDACTED]');
  });

  it('appends poll items through discovery and dedupes on refresh', async () => {
    await writeStore([def()], { au_labelled: cursor({ pollErrorStreak: 6 }) });
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/acme/app') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog('acme/app', { gh: greenGh });
    const pollItems = first.items.filter((i) => i.id.startsWith('automation-poll-'));
    expect(pollItems).toHaveLength(1);
    expect(pollItems[0]!.prompt).toContain('au_labelled');
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(pollItems)).toBe(1);
    const second = await discoverBacklog('acme/app', { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('automation-poll-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('automation-poll-'))).toHaveLength(1);
  });
});
