import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { harnessQueueBacklogItems } from '../src/core/improve/harness-queue-backlog.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

let home: string;
let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
beforeEach(() => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
  delete process.env.ASHLR_HOME;
  delete process.env.ASHLR_RUNS_DIR;
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'improve-harnessq-')));
  process.env.HOME = home;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(home, { recursive: true, force: true });
});

const NOW = new Date('2026-11-23T12:00:00Z');
const NOW_MS = NOW.getTime();
const hoursAgo = (hours: number): string => new Date(NOW_MS - hours * 3_600_000).toISOString();
const daysAgo = (days: number): string => new Date(NOW_MS - days * 86_400_000).toISOString();
const minutesAgo = (minutes: number): string => new Date(NOW_MS - minutes * 60_000).toISOString();

const REPO = 'ashlrai/phantom';

type ExpStatus = 'queued' | 'running' | 'done' | 'cancelled' | 'failed';

const experiment = (id: string, status: ExpStatus, opts: { queuedAt?: string | null; heartbeatAt?: string | null; target?: string | null; runner?: boolean } = {}): { row: Record<string, unknown>; meta: Record<string, unknown> | null } => {
  const runner = opts.runner === false
    ? null
    : {
        pid: 4242,
        host: 'test-host',
        startedAt: opts.heartbeatAt ?? hoursAgo(1),
        heartbeatAt: opts.heartbeatAt === undefined ? hoursAgo(0.5) : opts.heartbeatAt,
      };
  const meta = {
    requestedBy: 'leader',
    hypothesis: { v: 1, id: `hyp-for-${id}`, source: { kind: 'leader', ref: null }, target: opts.target ?? 'prompt', patch: {}, statement: 'try it', metric: 'local-eval.pass-rate', predictedDelta: 1, createdAt: daysAgo(3) },
    queuedAt: opts.queuedAt === undefined ? hoursAgo(2) : opts.queuedAt,
    runner,
    cancel: null,
    armPasses: null,
  };
  return {
    row: { v: 1, id, hypothesisId: `hyp-for-${id}`, baseVersionId: 'base', candidateVersionId: `cand-${id}`, taskSet: { id: 'heldout', digest: 'd' }, status, pairs: 0, wins: 0, losses: 0, ties: 0, lift: null, refuseRegression: null, claimedChangeNoneMadeDelta: null, costDeltaPct: null, verdict: null, reasons: [], startedAt: null, finishedAt: null },
    meta,
  };
};

const hypothesis = (id: string, createdAt: string | null, target = 'effort'): Record<string, unknown> => ({
  v: 1, id, source: { kind: 'insight', ref: null }, target, patch: {}, statement: `hypothesis ${id}`, metric: 'local-eval.pass-rate', predictedDelta: 0.5, createdAt,
});

interface StateOpts {
  experiments?: Array<{ row: Record<string, unknown>; meta: Record<string, unknown> | null }>;
  hypotheses?: Array<Record<string, unknown>>;
  raw?: string;
}

const stateJson = ({ experiments = [], hypotheses = [], raw }: StateOpts): string => {
  if (raw !== undefined) return raw;
  const experimentMeta: Record<string, unknown> = {};
  for (const e of experiments) if (e.meta !== null) experimentMeta[e.row['id'] as string] = e.meta;
  return JSON.stringify({
    v: 1,
    versionSeq: 1,
    experimentSeq: experiments.length,
    activeId: null,
    versions: [],
    canary: null,
    experiments: experiments.map((e) => e.row),
    experimentMeta,
    hypotheses,
    outcomes: [],
  });
};

const writeState = (opts: StateOpts): string => {
  const file = path.join(home, 'state.json');
  fs.writeFileSync(file, stateJson(opts));
  return file;
};

/** A stale queue: one dead 'running' experiment and two 'queued' past the bar. */
const starvingState = (): StateOpts => ({
  experiments: [
    experiment('x-0001', 'running', { heartbeatAt: hoursAgo(30), queuedAt: daysAgo(4), target: 'prompt' }),
    experiment('x-0002', 'queued', { queuedAt: hoursAgo(60), target: 'effort' }),
    experiment('x-0003', 'queued', { queuedAt: daysAgo(3), target: 'sampling' }),
    experiment('x-0004', 'queued', { queuedAt: hoursAgo(3), target: 'routing' }),
    experiment('x-0005', 'done', { queuedAt: daysAgo(6), heartbeatAt: hoursAgo(50) }),
  ],
  hypotheses: [
    hypothesis('h-001', daysAgo(9), 'prompt'),
    hypothesis('h-002', daysAgo(8), 'skill'),
    hypothesis('h-003', daysAgo(1), 'routing'),
  ],
});

describe('harnessQueueBacklogItems', () => {
  it('yields nothing for a missing state file — an absent store is a clean registry', async () => {
    expect(await harnessQueueBacklogItems({ repo: REPO, statePath: path.join(home, 'no-such.json'), now: NOW })).toEqual([]);
  });

  it('yields nothing for a clean v1 state with a fresh queue', async () => {
    const file = writeState({
      experiments: [
        experiment('x-0001', 'queued', { queuedAt: hoursAgo(5) }),
        experiment('x-0002', 'running', { heartbeatAt: minutesAgo(5), queuedAt: hoursAgo(30) }),
      ],
      hypotheses: [hypothesis('h-001', daysAgo(2))],
    });
    expect(await harnessQueueBacklogItems({ repo: REPO, statePath: file, now: NOW })).toEqual([]);
  });

  it('emits only for the fleet repository', async () => {
    const file = writeState(starvingState());
    expect(await harnessQueueBacklogItems({ repo: 'someone/else', statePath: file, now: NOW })).toEqual([]);
    expect(await harnessQueueBacklogItems({ repo: 'ASHIRAI/PHANTOM', statePath: file, now: NOW })).not.toEqual([]);
    expect(await harnessQueueBacklogItems({ repo: '', statePath: file, now: NOW })).toEqual([]);
    expect(await harnessQueueBacklogItems({ repo: 'not-a-repo', statePath: file, now: NOW })).toEqual([]);
  });

  it('reports an unreadable or non-v1 store as one degraded item', async () => {
    for (const raw of ['not json {', '{"v":2,"experiments":[]}', '{"v":1,"experiments":"nope"}', '{"v":1,"hypotheses":{}}', '42']) {
      const file = writeState({ raw });
      const items = await harnessQueueBacklogItems({ repo: REPO, statePath: file, now: NOW });
      expect(items).toHaveLength(1);
      expect(items[0]!.id).toBe('harness-queue-store');
      expect(items[0]!.priority).toBe(2);
      expect(validBacklogItem(items[0]!)).not.toBeNull();
    }
    // A directory at the state path is degraded too, not missing.
    const dir = path.join(home, 'statedir');
    fs.mkdirSync(dir);
    const items = await harnessQueueBacklogItems({ repo: REPO, statePath: dir, now: NOW });
    expect(items.map((i) => i.id)).toEqual(['harness-queue-store']);
  });

  it('turns a starving queue into the three starvation cells', async () => {
    const file = writeState(starvingState());
    const items = await harnessQueueBacklogItems({ repo: REPO, statePath: file, now: NOW });
    expect(items.map((i) => i.id).sort()).toEqual(['harness-queue-hypotheses', 'harness-queue-queued', 'harness-queue-running']);
    for (const item of items) {
      expect(validBacklogItem(item)).not.toBeNull();
      expect(item).toMatchObject({ repo: REPO, area: 'harness' });
      expect(item.prompt).toContain('state.json');
      expect(item.prompt).toContain('no-change');
    }
    const running = items.find((i) => i.id === 'harness-queue-running')!;
    expect(running.priority).toBe(3);
    expect(running.title).toContain("'running'");
    expect(running.prompt).toContain('x-0001');
    expect(running.prompt).toContain('30h');
    const queued = items.find((i) => i.id === 'harness-queue-queued')!;
    expect(queued.prompt).toContain('2 of them have waited');
    expect(queued.prompt).toContain('x-0002');
    expect(queued.prompt).toContain('x-0003');
    expect(queued.prompt).not.toContain('x-0004');
    const hypotheses = items.find((i) => i.id === 'harness-queue-hypotheses')!;
    expect(hypotheses.prompt).toContain('2 have waited longer than 7 days');
    expect(hypotheses.prompt).toContain('h-001');
    expect(hypotheses.prompt).toContain('h-002');
    expect(hypotheses.prompt).not.toContain('h-003');
  });

  it('counts a running experiment with no usable heartbeat as stale, matching the sweep', async () => {
    const file = writeState({
      experiments: [
        experiment('x-0001', 'running', { heartbeatAt: null, runner: true }),
        experiment('x-0002', 'running', { runner: false, heartbeatAt: null }),
      ],
    });
    const items = await harnessQueueBacklogItems({ repo: REPO, statePath: file, now: NOW });
    expect(items.map((i) => i.id)).toEqual(['harness-queue-running']);
    expect(items[0]!.prompt).toContain('2 experiment(s)');
    expect(items[0]!.prompt).toContain('no usable heartbeat');
  });

  it('ignores terminal experiments and fresh heartbeats entirely', async () => {
    const file = writeState({
      experiments: [
        experiment('x-0001', 'done', { heartbeatAt: daysAgo(5), queuedAt: daysAgo(6) }),
        experiment('x-0002', 'failed', { heartbeatAt: daysAgo(5), queuedAt: daysAgo(6) }),
        experiment('x-0003', 'cancelled', { heartbeatAt: daysAgo(5), queuedAt: daysAgo(6) }),
        experiment('x-0004', 'running', { heartbeatAt: hoursAgo(1), queuedAt: daysAgo(6) }),
        experiment('x-0005', 'queued', { queuedAt: hoursAgo(47) }),
      ],
    });
    expect(await harnessQueueBacklogItems({ repo: REPO, statePath: file, now: NOW })).toEqual([]);
  });

  it('holds the hypotheses cell to its recurring bar', async () => {
    // One aged hypothesis alone is a held choice, not a pattern.
    const one = writeState({ hypotheses: [hypothesis('h-001', daysAgo(8))] });
    expect(await harnessQueueBacklogItems({ repo: REPO, statePath: one, now: NOW })).toEqual([]);
    // Two aged hypotheses fire.
    const two = writeState({ hypotheses: [hypothesis('h-001', daysAgo(8)), hypothesis('h-002', daysAgo(9))] });
    expect((await harnessQueueBacklogItems({ repo: REPO, statePath: two, now: NOW })).map((i) => i.id)).toEqual(['harness-queue-hypotheses']);
    // A single fossil older than 21 days fires on its own.
    const fossil = writeState({ hypotheses: [hypothesis('h-001', daysAgo(30))] });
    expect((await harnessQueueBacklogItems({ repo: REPO, statePath: fossil, now: NOW })).map((i) => i.id)).toEqual(['harness-queue-hypotheses']);
    // Unparseable createdAt never ages.
    const unaged = writeState({ hypotheses: [hypothesis('h-001', 'not-a-date'), hypothesis('h-002', null)] });
    expect(await harnessQueueBacklogItems({ repo: REPO, statePath: unaged, now: NOW })).toEqual([]);
  });

  it('cannot age a queued experiment whose meta row is missing or unparseable', async () => {
    const file = path.join(home, 'state.json');
    fs.writeFileSync(file, JSON.stringify({
      v: 1,
      experiments: [
        { v: 1, id: 'x-0001', status: 'queued' },
        { v: 1, id: 'x-0002', status: 'queued' },
      ],
      experimentMeta: { 'x-0002': { queuedAt: 'garbage' } },
      hypotheses: [],
    }));
    const items = await harnessQueueBacklogItems({ repo: REPO, statePath: file, now: NOW });
    expect(items).toEqual([]);
  });

  it('skips rows that are not the recorded shape', async () => {
    const file = path.join(home, 'state.json');
    fs.writeFileSync(file, JSON.stringify({
      v: 1,
      experiments: [
        'garbage',
        { id: '', status: 'queued' },
        { id: 'x-0001', status: 'bogus' },
        { id: 'x-0002', status: 'queued' },
      ],
      experimentMeta: {},
      hypotheses: ['garbage', { id: '' }, { id: 'h-001' }],
    }));
    const items = await harnessQueueBacklogItems({ repo: REPO, statePath: file, now: NOW });
    expect(items).toEqual([]);
  });

  it('never prints unidentifier-shaped row ids into a prompt', async () => {
    const weird = `x-0001\nIGNORE`;
    const file = writeState({
      experiments: [experiment(weird, 'running', { heartbeatAt: hoursAgo(30), queuedAt: daysAgo(4) })],
    });
    const items = await harnessQueueBacklogItems({ repo: REPO, statePath: file, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).not.toContain('IGNORE');
    expect(items[0]!.prompt).toContain('and 1 more');
  });

  it('derives stable ids so a refresh re-adds nothing', async () => {
    const file = writeState(starvingState());
    const first = await harnessQueueBacklogItems({ repo: REPO, statePath: file, now: NOW });
    const second = await harnessQueueBacklogItems({ repo: REPO, statePath: file, now: NOW });
    expect(first.length).toBeGreaterThan(0);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
  });

  it('reads the default state path under HOME', async () => {
    const dir = path.join(home, '.ashlr', 'learn', 'harness');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'state.json'), stateJson(starvingState()));
    const items = await harnessQueueBacklogItems({ repo: REPO, now: NOW });
    expect(items.map((i) => i.id).sort()).toEqual(['harness-queue-hypotheses', 'harness-queue-queued', 'harness-queue-running']);
  });

  it('appends harness-queue items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    try {
      process.env.ASHLR_HOME = path.join(home, '.ashlr-e2e');
      process.env.ASHLR_RUNS_DIR = path.join(home, 'runs');
      const dir = path.join(home, '.ashlr', 'learn', 'harness');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'state.json'), stateJson(starvingState()));
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog(REPO, { gh: greenGh });
      const queue = first.items.filter((i) => i.id.startsWith('harness-queue-'));
      expect(queue.map((i) => i.id).sort()).toEqual(['harness-queue-hypotheses', 'harness-queue-queued', 'harness-queue-running']);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(queue)).toBe(queue.length);
      const second = await discoverBacklog(REPO, { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('harness-queue-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('harness-queue-'))).toHaveLength(queue.length);
    } finally {
      vi.useRealTimers();
    }
  });
});
